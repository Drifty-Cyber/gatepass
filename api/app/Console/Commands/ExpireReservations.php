<?php

namespace App\Console\Commands;

use App\Actions\Checkout\ReleaseReservation;
use App\Enums\OrderStatus;
use App\Models\Order;
use Illuminate\Console\Attributes\Description;
use Illuminate\Console\Attributes\Signature;
use Illuminate\Console\Command;

#[Signature('gatepass:expire-reservations {--limit=1000 : Most orders to release in one run}')]
#[Description('Release tickets held by checkouts that were not paid in time')]
class ExpireReservations extends Command
{
    public function handle(ReleaseReservation $release): int
    {
        $released = 0;

        Order::where('status', OrderStatus::Pending)
            ->where('expires_at', '<=', now())
            ->orderBy('expires_at')
            ->limit((int) $this->option('limit'))
            ->get(['id'])
            ->each(function (Order $order) use ($release, &$released) {
                if ($release($order, OrderStatus::Expired)) {
                    $released++;
                }
            });

        $this->info("Released {$released} expired reservation(s).");

        return self::SUCCESS;
    }
}
