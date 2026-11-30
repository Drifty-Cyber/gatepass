<?php

namespace App\Console\Commands;

use App\Actions\Payments\VerifyPayment;
use App\Enums\PaymentStatus;
use App\Jobs\ProcessRefund;
use App\Models\Payment;
use App\Models\Refund;
use App\Payments\Paystack\PaystackClient;
use App\Payments\Paystack\PaystackException;
use Illuminate\Console\Attributes\Description;
use Illuminate\Console\Attributes\Signature;
use Illuminate\Console\Command;

/**
 * Safety net for lost webhooks and buyers who close the tab after paying.
 * Asks Paystack about every payment still open, and retries stuck refunds.
 */
#[Signature('gatepass:reconcile-payments {--limit=100}')]
#[Description('Check open Paystack payments and stuck refunds')]
class ReconcilePayments extends Command
{
    /** Give webhooks a head start before polling. */
    private const MIN_AGE_MINUTES = 3;

    /** Paystack sessions do not live this long; after it, stop asking. */
    private const GIVE_UP_AFTER_HOURS = 48;

    public function handle(VerifyPayment $verify, PaystackClient $paystack): int
    {
        if (! $paystack->isConfigured()) {
            $this->info('Paystack is not configured; nothing to reconcile.');

            return self::SUCCESS;
        }

        $checked = 0;
        $failures = 0;

        $payments = Payment::where('status', PaymentStatus::Initialized)
            ->where('created_at', '<=', now()->subMinutes(self::MIN_AGE_MINUTES))
            ->orderByRaw('last_checked_at NULLS FIRST')
            ->limit((int) $this->option('limit'))
            ->get();

        foreach ($payments as $payment) {
            try {
                $verify($payment);
                $checked++;
            } catch (PaystackException $e) {
                $failures++;
                $this->warn("Could not verify {$payment->reference}: {$e->getMessage()}");
            }

            if ($payment->fresh()->status === PaymentStatus::Initialized && $payment->created_at->lt(now()->subHours(self::GIVE_UP_AFTER_HOURS))) {
                $payment->forceFill(['status' => PaymentStatus::Abandoned])->save();
            }
        }

        Refund::whereIn('status', ['pending', 'failed'])
            ->where('attempts', '<', 6)
            ->where('updated_at', '<=', now()->subMinutes(10))
            ->pluck('id')
            ->each(fn (int $id) => ProcessRefund::dispatch($id));

        $this->info("Checked {$checked} payment(s), {$failures} could not be reached.");

        return self::SUCCESS;
    }
}
