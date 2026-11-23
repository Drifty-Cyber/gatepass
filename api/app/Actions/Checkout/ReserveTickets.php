<?php

namespace App\Actions\Checkout;

use App\Enums\EventStatus;
use App\Enums\OrderStatus;
use App\Exceptions\CheckoutException;
use App\Models\Event;
use App\Models\Order;
use App\Models\OrderItem;
use App\Models\TicketType;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Support\Collection;
use Illuminate\Support\Facades\DB;

/**
 * Holds tickets for a buyer for a short time while they pay.
 *
 * Overselling is prevented by one conditional UPDATE per ticket type:
 *
 *     UPDATE ticket_types SET reserved = reserved + :qty
 *     WHERE id = :id AND sold + reserved + :qty <= capacity
 *
 * Postgres takes a row lock for the UPDATE and re-checks the WHERE clause
 * against the latest committed row, so concurrent buyers queue on that row
 * and the last one sees the true remaining stock. Zero rows updated means
 * not enough stock, and the whole order rolls back (all or nothing).
 * Ticket types are always locked in ascending id order to avoid deadlocks.
 * The ticket_types CHECK constraint is the backstop if this is ever bypassed.
 */
class ReserveTickets
{
    public const HOLD_MINUTES = 15;

    public const MAX_TICKETS_PER_ORDER = 20;

    public const MAX_PENDING_ORDERS_PER_BUYER = 2;

    /**
     * @param  array<int, int>  $quantities  ticket_type_id => quantity
     */
    public function __invoke(
        Event $event,
        string $buyerName,
        string $buyerEmail,
        array $quantities,
        string $idempotencyKey,
    ): ReservationResult {
        ksort($quantities);
        $requestHash = $this->requestHash($event, $buyerName, $buyerEmail, $quantities);

        if ($existing = Order::where('idempotency_key', $idempotencyKey)->first()) {
            return $this->replay($existing, $requestHash);
        }

        $types = $this->validate($event, $buyerEmail, $quantities);

        try {
            $order = DB::transaction(fn () => $this->reserve(
                $event, $types, $buyerName, $buyerEmail, $quantities, $idempotencyKey, $requestHash,
            ));
        } catch (UniqueConstraintViolationException $e) {
            // A concurrent request with the same Idempotency-Key won the race.
            $existing = Order::where('idempotency_key', $idempotencyKey)->first();
            if (! $existing) {
                throw $e;
            }

            return $this->replay($existing, $requestHash);
        }

        return new ReservationResult($order, replayed: false);
    }

    /**
     * @param  array<int, int>  $quantities
     * @return Collection<int, TicketType>
     */
    private function validate(Event $event, string $buyerEmail, array $quantities): Collection
    {
        if ($event->status !== EventStatus::Published) {
            throw new CheckoutException('This event is not on sale.', 'event_not_on_sale', 409);
        }

        if (array_sum($quantities) > self::MAX_TICKETS_PER_ORDER) {
            throw new CheckoutException(
                'You can buy at most '.self::MAX_TICKETS_PER_ORDER.' tickets in one order.',
                'order_too_large',
                422,
            );
        }

        $types = $event->ticketTypes()->whereIn('id', array_keys($quantities))->get()->keyBy('id');

        if ($types->count() !== count($quantities)) {
            throw new CheckoutException('One of the ticket types does not belong to this event.', 'unknown_ticket_type', 422);
        }

        foreach ($quantities as $typeId => $quantity) {
            $type = $types[$typeId];
            $state = $type->salesState();

            if ($state === 'not_started' || $state === 'ended') {
                throw new CheckoutException("{$type->name} is not on sale.", 'not_on_sale', 409, ['ticket_type_id' => $type->id]);
            }

            if ($quantity > $type->per_order_limit) {
                throw new CheckoutException(
                    "You can buy at most {$type->per_order_limit} {$type->name} ticket(s) per order.",
                    'over_per_order_limit',
                    422,
                    ['ticket_type_id' => $type->id, 'limit' => $type->per_order_limit],
                );
            }
        }

        // Stops one buyer holding stock across many open checkouts. IP rate
        // limits cover the case of many made-up email addresses.
        $openOrders = Order::where('event_id', $event->id)
            ->where('buyer_email', $buyerEmail)
            ->where('status', OrderStatus::Pending)
            ->where('expires_at', '>', now())
            ->count();

        if ($openOrders >= self::MAX_PENDING_ORDERS_PER_BUYER) {
            throw new CheckoutException(
                'You already have tickets on hold for this event. Finish or cancel that checkout first.',
                'too_many_open_orders',
                429,
            );
        }

        return $types;
    }

    /**
     * @param  Collection<int, TicketType>  $types
     * @param  array<int, int>  $quantities
     */
    private function reserve(
        Event $event,
        Collection $types,
        string $buyerName,
        string $buyerEmail,
        array $quantities,
        string $idempotencyKey,
        string $requestHash,
    ): Order {
        foreach ($quantities as $typeId => $quantity) {
            $updated = DB::update(
                'UPDATE ticket_types
                    SET reserved = reserved + ?, updated_at = ?
                  WHERE id = ? AND event_id = ? AND sold + reserved + ? <= capacity',
                [$quantity, now(), $typeId, $event->id, $quantity],
            );

            if ($updated === 0) {
                $fresh = TicketType::find($typeId);
                throw CheckoutException::soldOut($types[$typeId], $fresh?->remaining() ?? 0);
            }
        }

        // Read prices after the rows are locked, so the price charged is the
        // price at the moment the stock was taken.
        $prices = TicketType::whereIn('id', array_keys($quantities))->pluck('price_kobo', 'id');
        $total = 0;
        foreach ($quantities as $typeId => $quantity) {
            $total += $prices[$typeId] * $quantity;
        }

        $order = new Order;
        $order->reference = $this->newReference();
        $order->event_id = $event->id;
        $order->buyer_name = $buyerName;
        $order->buyer_email = $buyerEmail;
        $order->status = OrderStatus::Pending;
        $order->total_kobo = $total;
        $order->currency = $event->currency;
        $order->idempotency_key = $idempotencyKey;
        $order->request_hash = $requestHash;
        $order->access_token = bin2hex(random_bytes(32));
        $order->expires_at = now()->addMinutes(self::HOLD_MINUTES);
        $order->save();

        foreach ($quantities as $typeId => $quantity) {
            $item = new OrderItem;
            $item->ticket_type_id = $typeId;
            $item->quantity = $quantity;
            $item->unit_price_kobo = $prices[$typeId];
            $order->items()->save($item);
        }

        return $order;
    }

    private function replay(Order $existing, string $requestHash): ReservationResult
    {
        if (! hash_equals($existing->request_hash, $requestHash)) {
            throw CheckoutException::idempotencyMismatch();
        }

        return new ReservationResult($existing, replayed: true);
    }

    /**
     * @param  array<int, int>  $quantities  sorted by key
     */
    private function requestHash(Event $event, string $buyerName, string $buyerEmail, array $quantities): string
    {
        return hash('sha256', json_encode([
            'event' => $event->id,
            'name' => $buyerName,
            'email' => $buyerEmail,
            'items' => $quantities,
        ], JSON_THROW_ON_ERROR));
    }

    /**
     * "GP-7KQ2M9XA": 8 characters from a 32-character alphabet without look-alikes (0, 1, I, O).
     */
    private function newReference(): string
    {
        $alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

        do {
            $reference = 'GP-';
            for ($i = 0; $i < 8; $i++) {
                $reference .= $alphabet[random_int(0, strlen($alphabet) - 1)];
            }
        } while (Order::where('reference', $reference)->exists());

        return $reference;
    }
}
