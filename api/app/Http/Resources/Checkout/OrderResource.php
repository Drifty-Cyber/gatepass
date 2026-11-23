<?php

namespace App\Http\Resources\Checkout;

use App\Enums\OrderStatus;
use App\Models\Order;
use App\Models\OrderItem;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/**
 * The buyer's view of their own order. `access_token` is included only in
 * the checkout response, where the buyer needs it to come back later.
 *
 * @mixin Order
 */
class OrderResource extends JsonResource
{
    private bool $withToken = false;

    public function withAccessToken(): static
    {
        $this->withToken = true;

        return $this;
    }

    /**
     * @return array<string, mixed>
     */
    public function toArray(Request $request): array
    {
        // The expiry job runs every minute; show the hold as expired the
        // moment it lapses rather than up to a minute later.
        $status = $this->isPending() && $this->expires_at->isPast() ? OrderStatus::Expired : $this->status;

        return [
            'id' => $this->id,
            'reference' => $this->reference,
            'status' => $status->value,
            'buyer_name' => $this->buyer_name,
            'buyer_email' => $this->buyer_email,
            'total_kobo' => $this->total_kobo,
            'currency' => $this->currency,
            'expires_at' => $this->expires_at->toIso8601String(),
            'created_at' => $this->created_at->toIso8601String(),
            'event' => [
                'slug' => $this->event->slug,
                'title' => $this->event->title,
                'venue_name' => $this->event->venue_name,
                'starts_at' => $this->event->starts_at->toIso8601String(),
                'timezone' => $this->event->timezone,
            ],
            'items' => $this->items->map(fn (OrderItem $item) => [
                'ticket_type_id' => $item->ticket_type_id,
                'name' => $item->ticketType->name,
                'quantity' => $item->quantity,
                'unit_price_kobo' => $item->unit_price_kobo,
            ])->all(),
            'access_token' => $this->when($this->withToken, fn () => $this->access_token),
        ];
    }
}
