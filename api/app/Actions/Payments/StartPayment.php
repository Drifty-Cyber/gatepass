<?php

namespace App\Actions\Payments;

use App\Enums\EventStatus;
use App\Enums\OrderStatus;
use App\Enums\PaymentStatus;
use App\Exceptions\CheckoutException;
use App\Models\Event;
use App\Models\Order;
use App\Models\Payment;
use App\Payments\Paystack\PaystackClient;
use App\Payments\Paystack\PaystackException;
use Illuminate\Support\Facades\Log;

/**
 * Returns where to send the buyer to pay: Paystack's hosted checkout, or
 * null when the order was free and is already confirmed.
 *
 * One Paystack transaction per order, using the order reference. Two
 * clicks on "Pay" cannot start two transactions: the first request claims
 * the payment row (unique order_id) before calling Paystack.
 */
class StartPayment
{
    /** Time the buyer gets on Paystack's page, counted from when they start paying. */
    public const PAYMENT_WINDOW_MINUTES = 10;

    public function __construct(
        private readonly PaystackClient $paystack,
        private readonly ConfirmPayment $confirm,
    ) {}

    public function __invoke(Order $order): ?string
    {
        $order->refresh();

        if ($order->status !== OrderStatus::Pending || $order->expires_at->isPast()) {
            throw new CheckoutException('This order can no longer be paid. Please start a new checkout.', 'order_not_payable', 409);
        }

        if (Event::whereKey($order->event_id)->first(['id', 'status'])?->status !== EventStatus::Published) {
            throw new CheckoutException('This event is not on sale.', 'event_not_on_sale', 409);
        }

        if ($order->total_kobo === 0) {
            $this->confirm->confirmFree($order);

            return null;
        }

        if (! $this->paystack->isConfigured()) {
            throw new CheckoutException('Checkout is unavailable right now: online payments are not set up for this site.', 'payments_unavailable', 503);
        }

        $claimed = Payment::insertOrIgnore([
            'order_id' => $order->id,
            'provider' => 'paystack',
            'reference' => $order->reference,
            'amount_kobo' => $order->total_kobo,
            'currency' => $order->currency,
            'status' => PaymentStatus::Initializing->value,
            'created_at' => now(),
            'updated_at' => now(),
        ]) === 1;

        $payment = Payment::where('order_id', $order->id)->firstOrFail();

        if (! $claimed) {
            if ($payment->status === PaymentStatus::Initialized && $payment->authorization_url) {
                return $payment->authorization_url;
            }

            throw new CheckoutException(
                $payment->status === PaymentStatus::Initializing
                    ? 'Payment is starting. Please try again in a moment.'
                    : 'This order already has a completed payment attempt.',
                'payment_in_progress',
                409,
            );
        }

        try {
            $url = $this->paystack->initialize(
                $order->reference,
                $order->buyer_email,
                $order->total_kobo,
                $order->currency,
                config('gatepass.web_url')."/orders/{$order->id}/return",
                ['order_id' => $order->id],
            );
        } catch (PaystackException $e) {
            // Give the claim back so the buyer can try again.
            $payment->delete();
            Log::warning('Could not start Paystack payment', ['order_id' => $order->id, 'error' => $e->getMessage()]);

            throw new CheckoutException('The payment service is not responding. Please try again.', 'payment_provider_unavailable', 502);
        }

        $payment->forceFill(['status' => PaymentStatus::Initialized, 'authorization_url' => $url])->save();

        // Make sure the hold does not lapse while the buyer is on Paystack.
        // Only this first call extends it, so it cannot be stretched forever.
        Order::whereKey($order->id)
            ->where('status', OrderStatus::Pending)
            ->where('expires_at', '<', now()->addMinutes(self::PAYMENT_WINDOW_MINUTES))
            ->update(['expires_at' => now()->addMinutes(self::PAYMENT_WINDOW_MINUTES), 'updated_at' => now()]);

        return $url;
    }
}
