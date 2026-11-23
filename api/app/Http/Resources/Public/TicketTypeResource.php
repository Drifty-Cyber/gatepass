<?php

namespace App\Http\Resources\Public;

use App\Enums\EventStatus;
use App\Models\TicketType;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** @mixin TicketType */
class TicketTypeResource extends JsonResource
{
    /** Below this many tickets left, the exact number is shown ("Only 7 left"). */
    private const LOW_STOCK_THRESHOLD = 20;

    /**
     * @return array<string, mixed>
     */
    public function toArray(Request $request): array
    {
        $state = $this->event->status === EventStatus::Cancelled ? 'cancelled' : $this->salesState();
        $remaining = $this->remaining();

        return [
            'id' => $this->id,
            'name' => $this->name,
            'description' => $this->description,
            'price_kobo' => $this->price_kobo,
            'sales_state' => $state,
            'remaining' => $state === 'on_sale' && $remaining <= self::LOW_STOCK_THRESHOLD ? $remaining : null,
            'max_per_order' => min($this->per_order_limit, $remaining),
            'sales_starts_at' => $this->sales_starts_at?->toIso8601String(),
            'sales_ends_at' => $this->sales_ends_at?->toIso8601String(),
        ];
    }
}
