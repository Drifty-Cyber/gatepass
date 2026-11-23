<?php

namespace App\Jobs;

use App\Models\Refund;
use App\Payments\Paystack\PaystackClient;
use App\Payments\Paystack\PaystackException;
use Illuminate\Contracts\Queue\ShouldBeUnique;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Foundation\Queue\Queueable;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;

/**
 * Submits a refund to Paystack. Paystack confirms it later with a
 * refund.processed webhook, which marks the order refunded.
 */
class ProcessRefund implements ShouldBeUnique, ShouldQueue
{
    use Queueable;

    public int $tries = 6;

    public function __construct(public int $refundId) {}

    public function uniqueId(): string
    {
        return (string) $this->refundId;
    }

    /**
     * @return list<int>
     */
    public function backoff(): array
    {
        return [30, 120, 600, 1800, 3600];
    }

    public function handle(PaystackClient $paystack): void
    {
        $refund = DB::transaction(function () {
            $refund = Refund::whereKey($this->refundId)->lockForUpdate()->first();

            // Only pending or previously failed refunds are (re)submitted.
            if (! $refund || ! in_array($refund->status, ['pending', 'failed'], true)) {
                return null;
            }

            $refund->increment('attempts');

            return $refund->load('payment');
        });

        if (! $refund) {
            return;
        }

        try {
            $providerId = $paystack->refund($refund->payment->reference, $refund->amount_kobo);
        } catch (PaystackException $e) {
            $refund->forceFill(['status' => 'failed', 'last_error' => mb_substr($e->getMessage(), 0, 500)])->save();
            Log::error('Refund submission failed', ['refund_id' => $refund->id, 'attempt' => $refund->attempts]);

            throw $e; // let the queue retry with backoff
        }

        $refund->forceFill([
            'status' => 'submitted',
            'provider_refund_id' => $providerId,
            'last_error' => null,
        ])->save();
    }

    public function failed(?\Throwable $e): void
    {
        Log::critical('Refund gave up after retries; needs a person.', ['refund_id' => $this->refundId]);
    }
}
