<?php

namespace App\Actions\Payments;

use App\Enums\EventStatus;
use App\Enums\OrderStatus;
use App\Enums\PaymentStatus;
use App\Jobs\ProcessRefund;
use App\Mail\TicketsIssued;
use App\Models\Event;
use App\Models\Order;
use App\Models\OrderItem;
use App\Models\Payment;
use App\Models\Refund;
use App\Models\Ticket;
use App\Payments\Paystack\VerifiedTransaction;
use App\Support\LiveStats;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\Mail;
use RuntimeException;

/**
 * Turns a verified Paystack payment into tickets, exactly once.
 *
 * Called from three places that can fire at the same moment: the webhook,
 * the buyer returning from Paystack, and the reconciliation job. All of them
 * lock the order row first, so they run one at a time and every later call
 * sees the order already handled.
 *
 * Outcomes for a successful charge:
 * - Order still pending: held stock becomes sold, tickets issued.
 * - Hold already expired or cancelled: try to take the stock again. If it
 *   is gone, or the event was cancelled, refund the buyer.
 * - Amount, currency or reference does not match: issue nothing and flag
 *   the order for a person to review.
 */
class ConfirmPayment
{
    public function __invoke(Payment $payment, VerifiedTransaction $tx): ConfirmOutcome
    {
        if (! $tx->succeeded()) {
            if ($tx->definitelyFailed()) {
                Payment::whereKey($payment->id)
                    ->whereIn('status', [PaymentStatus::Initializing, PaymentStatus::Initialized])
                    ->update(['status' => PaymentStatus::Failed, 'last_checked_at' => now(), 'updated_at' => now()]);
            }

            return ConfirmOutcome::NotPaid;
        }

        $outcome = DB::transaction(function () use ($payment, $tx) {
            /** @var Order $order */
            $order = Order::whereKey($payment->order_id)->lockForUpdate()->firstOrFail();
            $payment = Payment::whereKey($payment->id)->lockForUpdate()->firstOrFail();

            if (in_array($order->status, [OrderStatus::Paid, OrderStatus::RefundPending, OrderStatus::Refunded, OrderStatus::NeedsReview], true)) {
                return ConfirmOutcome::AlreadyHandled;
            }

            $wasHolding = $order->status === OrderStatus::Pending;

            $payment->status = PaymentStatus::Success;
            $payment->provider_transaction_id = $tx->transactionId;
            $payment->channel = $tx->channel;
            $payment->paid_amount_kobo = $tx->amountKobo;
            $payment->paid_at = $tx->paidAt ?? now();
            $payment->last_checked_at = now();
            $payment->save();

            $items = OrderItem::where('order_id', $order->id)->orderBy('ticket_type_id')->get();

            if ($tx->reference !== $payment->reference || $tx->amountKobo !== $order->total_kobo || $tx->currency !== $order->currency) {
                if ($wasHolding) {
                    $this->releaseHeld($items);
                }
                $this->setStatus($order, OrderStatus::NeedsReview);
                Log::critical('Payment does not match order; nothing issued.', [
                    'order_id' => $order->id,
                    'expected_kobo' => $order->total_kobo,
                    'paid_kobo' => $tx->amountKobo,
                    'expected_currency' => $order->currency,
                    'paid_currency' => $tx->currency,
                ]);

                return ConfirmOutcome::NeedsReview;
            }

            $eventCancelled = Event::whereKey($order->event_id)->first(['id', 'status'])?->status === EventStatus::Cancelled;

            if ($eventCancelled) {
                if ($wasHolding) {
                    $this->releaseHeld($items);
                }

                return $this->startRefund($order, $payment, 'event_cancelled');
            }

            if ($wasHolding) {
                $this->convertHeldToSold($items);
            } elseif (! $this->retakeStock($items)) {
                return $this->startRefund($order, $payment, 'sold_out_after_hold_expired');
            }

            $this->issueTickets($order, $items);
            $order->paid_at = now();
            $this->setStatus($order, OrderStatus::Paid);

            return ConfirmOutcome::Issued;
        });

        if ($outcome === ConfirmOutcome::Issued) {
            Mail::to(Order::whereKey($payment->order_id)->value('buyer_email'))->queue(new TicketsIssued($payment->order_id));
            LiveStats::changed((int) Order::whereKey($payment->order_id)->value('event_id'));
        }

        return $outcome;
    }

    /**
     * Free orders skip Paystack but follow the same rules.
     */
    public function confirmFree(Order $order): ConfirmOutcome
    {
        $outcome = DB::transaction(function () use ($order) {
            $order = Order::whereKey($order->id)->lockForUpdate()->firstOrFail();

            if ($order->status !== OrderStatus::Pending || $order->total_kobo !== 0) {
                return ConfirmOutcome::AlreadyHandled;
            }

            $items = OrderItem::where('order_id', $order->id)->orderBy('ticket_type_id')->get();
            $this->convertHeldToSold($items);
            $this->issueTickets($order, $items);
            $order->paid_at = now();
            $this->setStatus($order, OrderStatus::Paid);

            return ConfirmOutcome::Issued;
        });

        if ($outcome === ConfirmOutcome::Issued) {
            Mail::to($order->buyer_email)->queue(new TicketsIssued($order->id));
            LiveStats::changed($order->event_id);
        }

        return $outcome;
    }

    /**
     * @param  Collection<int, OrderItem>  $items
     */
    private function convertHeldToSold(Collection $items): void
    {
        foreach ($items as $item) {
            DB::update(
                'UPDATE ticket_types SET reserved = reserved - ?, sold = sold + ?, updated_at = ? WHERE id = ?',
                [$item->quantity, $item->quantity, now(), $item->ticket_type_id],
            );
        }
    }

    /**
     * @param  Collection<int, OrderItem>  $items
     */
    private function releaseHeld(Collection $items): void
    {
        foreach ($items as $item) {
            DB::update(
                'UPDATE ticket_types SET reserved = reserved - ?, updated_at = ? WHERE id = ?',
                [$item->quantity, now(), $item->ticket_type_id],
            );
        }
    }

    /**
     * The hold lapsed before the money arrived. Take the stock again with
     * the same guard as checkout; all or nothing, inside a savepoint.
     *
     * @param  Collection<int, OrderItem>  $items
     */
    private function retakeStock(Collection $items): bool
    {
        try {
            DB::transaction(function () use ($items) {
                foreach ($items as $item) {
                    $updated = DB::update(
                        'UPDATE ticket_types SET sold = sold + ?, updated_at = ?
                          WHERE id = ? AND sold + reserved + ? <= capacity',
                        [$item->quantity, now(), $item->ticket_type_id, $item->quantity],
                    );
                    if ($updated === 0) {
                        throw new RuntimeException('retake_failed');
                    }
                }
            });

            return true;
        } catch (RuntimeException $e) {
            if ($e->getMessage() !== 'retake_failed') {
                throw $e;
            }

            return false;
        }
    }

    /**
     * @param  Collection<int, OrderItem>  $items
     */
    private function issueTickets(Order $order, Collection $items): void
    {
        $now = now();
        $rows = [];
        foreach ($items as $item) {
            for ($i = 0; $i < $item->quantity; $i++) {
                $rows[] = [
                    'id' => (string) (new Ticket)->newUniqueId(),
                    'order_id' => $order->id,
                    'ticket_type_id' => $item->ticket_type_id,
                    'event_id' => $order->event_id,
                    'status' => 'valid',
                    'created_at' => $now,
                    'updated_at' => $now,
                ];
            }
        }

        Ticket::insert($rows);
    }

    private function startRefund(Order $order, Payment $payment, string $reason): ConfirmOutcome
    {
        // The order row is locked, so no other call can create a second refund here.
        $refund = Refund::where('payment_id', $payment->id)->first();
        if (! $refund) {
            $refund = new Refund;
            $refund->payment_id = $payment->id;
            $refund->amount_kobo = $payment->paid_amount_kobo ?? $order->total_kobo;
            $refund->reason = $reason;
            $refund->status = 'pending';
            $refund->save();
        }
        $this->setStatus($order, OrderStatus::RefundPending);

        ProcessRefund::dispatch($refund->id)->afterCommit();

        return ConfirmOutcome::RefundStarted;
    }

    private function setStatus(Order $order, OrderStatus $status): void
    {
        $order->status = $status;
        $order->save();
    }
}
