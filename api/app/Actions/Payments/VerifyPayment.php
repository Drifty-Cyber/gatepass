<?php

namespace App\Actions\Payments;

use App\Enums\PaymentStatus;
use App\Models\Payment;
use App\Payments\Paystack\PaystackClient;

/**
 * Asks Paystack for the truth about a payment and acts on it. Used when the
 * buyer returns from checkout, by webhooks (as a second check) and by the
 * reconciliation job.
 */
class VerifyPayment
{
    public function __construct(
        private readonly PaystackClient $paystack,
        private readonly ConfirmPayment $confirm,
    ) {}

    public function __invoke(Payment $payment): ConfirmOutcome
    {
        if ($payment->status === PaymentStatus::Initializing) {
            return ConfirmOutcome::NotPaid;
        }

        $tx = $this->paystack->verify($payment->reference);

        Payment::whereKey($payment->id)->update(['last_checked_at' => now()]);

        if (! $tx) {
            return ConfirmOutcome::NotPaid;
        }

        return ($this->confirm)($payment, $tx);
    }
}
