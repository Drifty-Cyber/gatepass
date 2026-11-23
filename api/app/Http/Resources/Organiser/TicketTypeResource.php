<?php

namespace App\Http\Resources\Organiser;

use App\Models\TicketType;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** @mixin TicketType */
class TicketTypeResource extends JsonResource
{
    /**
     * @return array<string, mixed>
     */
    public function toArray(Request $request): array
    {
        return [
            'id' => $this->id,
            'name' => $this->name,
            'description' => $this->description,
            'price_kobo' => $this->price_kobo,
            'capacity' => $this->capacity,
            'sold' => $this->sold,
            'reserved' => $this->reserved,
            'remaining' => $this->remaining(),
            'per_order_limit' => $this->per_order_limit,
            'sales_starts_at' => $this->sales_starts_at?->toIso8601String(),
            'sales_ends_at' => $this->sales_ends_at?->toIso8601String(),
            'sort_order' => $this->sort_order,
        ];
    }
}
