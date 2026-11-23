<?php

namespace App\Payments\Paystack;

use Carbon\CarbonImmutable;

/**
 * What Paystack says about a transaction, read from its verify endpoint.
 * This, never the browser redirect, is what decides whether to issue tickets.
 */
final readonly class VerifiedTransaction
{
    public function __construct(
        public string $reference,
        /** success, failed, abandoned, ongoing, pending, processing, queued, reversed */
        public string $status,
        public int $amountKobo,
        public string $currency,
        public ?string $transactionId,
        public ?string $channel,
        public ?CarbonImmutable $paidAt,
    ) {}

    public function succeeded(): bool
    {
        return $this->status === 'success';
    }

    public function definitelyFailed(): bool
    {
        return in_array($this->status, ['failed', 'reversed'], true);
    }

    /**
     * @param  array<string, mixed>  $data
     */
    public static function fromApi(array $data): self
    {
        return new self(
            reference: (string) ($data['reference'] ?? ''),
            status: (string) ($data['status'] ?? 'unknown'),
            amountKobo: (int) ($data['amount'] ?? 0),
            currency: strtoupper((string) ($data['currency'] ?? '')),
            transactionId: isset($data['id']) ? (string) $data['id'] : null,
            channel: isset($data['channel']) ? (string) $data['channel'] : null,
            paidAt: ! empty($data['paid_at']) ? CarbonImmutable::parse($data['paid_at']) : null,
        );
    }
}
