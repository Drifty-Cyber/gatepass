<?php

namespace App\Actions\Checkout;

use App\Models\Order;

final readonly class ReservationResult
{
    public function __construct(
        public Order $order,
        public bool $replayed,
    ) {}
}
