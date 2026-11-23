<?php

namespace App\Jobs;

use App\Actions\Payments\VerifyPayment;
use App\Enums\OrderStatus;
use App\Models\Order;
use App\Models\Payment;
use App\Models\Refund;
use App\Models\WebhookEvent;
use Illuminate\Contracts\Queue\ShouldBeUnique;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;

class ProcessPaystackWebhook implements ShouldBeUnique, ShouldQueue
{
    use Queueable;

    public int $tries = 5;

    public function __construct(public int $webhookEventId) {}

    public function uniqueId(): string
    {
        return (string) $this->webhookEventId;
    }

    /**
     * @return list<int>
     */
    public function backoff(): array
    {
        return [10, 60, 300, 900];
    }

    public function handle(VerifyPayment $verify): void
    {
        $event = WebhookEvent::find($this->webhookEventId);
        if (! $event || $event->processed_at) {
            return;
        }

        $data = $event->payload['data'] ?? [];

        try {
            match ($event->event_type) {
                // A signed webhook is trusted to say "go and check"; the
                // verify call is still what decides (defence in depth).
                'charge.success' => $this->chargeSucceeded($verify, (string) ($data['reference'] ?? '')),
                'refund.processed' => $this->refundUpdated($data, 'processed'),
                'refund.failed' => $this->refundUpdated($data, 'failed'),
                default => null,
            };
        } catch (\Throwable $e) {
            $event->forceFill(['processing_error' => mb_substr($e->getMessage(), 0, 1000)])->save();

            throw $e;
        }

        $event->forceFill(['processed_at' => now(), 'processing_error' => null])->save();
    }

    private function chargeSucceeded(VerifyPayment $verify, string $reference): void
    {
        $payment = Payment::where('reference', $reference)->first();

        if (! $payment) {
            Log::info('Paystack charge.success for an unknown reference', ['reference' => mb_substr($reference, 0, 40)]);

            return;
        }

        $verify($payment);
    }

    /**
     * @param  array<string, mixed>  $data
     */
    private function refundUpdated(array $data, string $status): void
    {
        $reference = (string) ($data['transaction_reference'] ?? $data['transaction']['reference'] ?? '');
        $payment = Payment::where('reference', $reference)->first();
        if (! $payment) {
            return;
        }

        DB::transaction(function () use ($payment, $status) {
            $refund = Refund::where('payment_id', $payment->id)->lockForUpdate()->first();
            if (! $refund || $refund->status === 'processed') {
                return;
            }

            $refund->forceFill([
                'status' => $status,
                'processed_at' => $status === 'processed' ? now() : null,
            ])->save();

            if ($status === 'processed') {
                Order::whereKey($payment->order_id)
                    ->where('status', OrderStatus::RefundPending)
                    ->update(['status' => OrderStatus::Refunded, 'updated_at' => now()]);
            } else {
                Log::critical('Paystack reports a refund failed; needs a person.', ['refund_id' => $refund->id]);
            }
        });
    }
}
