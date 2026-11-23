<?php

namespace App\Actions\Checkout;

use App\Enums\OrderStatus;
use App\Models\Order;
use App\Models\OrderItem;
use Illuminate\Support\Facades\DB;
use InvalidArgumentException;

/**
 * Gives a pending order's held tickets back to the pool.
 *
 * The status change is a compare-and-set (WHERE status = 'pending'), so if
 * the buyer cancels while the expiry job runs, or a payment lands at the
 * same moment (M3), only one of them wins and stock is released once.
 */
class ReleaseReservation
{
    public function __invoke(Order $order, OrderStatus $to): bool
    {
        if (! in_array($to, [OrderStatus::Expired, OrderStatus::Cancelled, OrderStatus::Failed], true)) {
            throw new InvalidArgumentException("Cannot release a reservation into status {$to->value}.");
        }

        $released = DB::transaction(function () use ($order, $to) {
            $won = Order::whereKey($order->id)
                ->where('status', OrderStatus::Pending)
                ->update(['status' => $to, 'released_at' => now(), 'updated_at' => now()]);

            if ($won === 0) {
                return false;
            }

            $items = OrderItem::where('order_id', $order->id)->orderBy('ticket_type_id')->get();
            foreach ($items as $item) {
                DB::update(
                    'UPDATE ticket_types SET reserved = reserved - ?, updated_at = ? WHERE id = ?',
                    [$item->quantity, now(), $item->ticket_type_id],
                );
            }

            return true;
        });

        $order->refresh();

        return $released;
    }
}
