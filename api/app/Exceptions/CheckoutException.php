<?php

namespace App\Exceptions;

use App\Models\TicketType;
use Illuminate\Http\JsonResponse;
use RuntimeException;

/**
 * A checkout the buyer can understand and act on. Rendered as JSON with a
 * stable machine-readable `code` so the web app can show the right message.
 */
class CheckoutException extends RuntimeException
{
    /**
     * @param  array<string, mixed>  $details
     */
    public function __construct(
        string $message,
        public readonly string $errorCode,
        public readonly int $status,
        public readonly array $details = [],
    ) {
        parent::__construct($message);
    }

    public static function soldOut(TicketType $type, int $remaining): self
    {
        return new self(
            $remaining > 0
                ? "Only {$remaining} {$type->name} ticket(s) left."
                : "{$type->name} is sold out.",
            'sold_out',
            409,
            ['ticket_type_id' => $type->id, 'remaining' => $remaining],
        );
    }

    public static function idempotencyMismatch(): self
    {
        return new self(
            'This Idempotency-Key was already used for a different request.',
            'idempotency_key_reused',
            409,
        );
    }

    public function render(): JsonResponse
    {
        return response()->json([
            'message' => $this->getMessage(),
            'code' => $this->errorCode,
            'details' => (object) $this->details,
        ], $this->status);
    }
}
