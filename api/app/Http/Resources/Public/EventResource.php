<?php

namespace App\Http\Resources\Public;

use App\Models\Event;
use App\Payments\Paystack\PaystackClient;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/**
 * What anyone on the internet may see. No ids, counts of sales or organiser details.
 *
 * @mixin Event
 */
class EventResource extends JsonResource
{
    /**
     * @return array<string, mixed>
     */
    public function toArray(Request $request): array
    {
        return [
            'slug' => $this->slug,
            'title' => $this->title,
            'description' => $this->description,
            'venue_name' => $this->venue_name,
            'venue_address' => $this->venue_address,
            'starts_at' => $this->starts_at->toIso8601String(),
            'ends_at' => $this->ends_at->toIso8601String(),
            'timezone' => $this->timezone,
            'currency' => $this->currency,
            'status' => $this->status->value,
            'organiser_name' => $this->organiser->name,
            'ticket_types' => TicketTypeResource::collection($this->whenLoaded('ticketTypes')),
            // False on a deploy without Paystack keys: the page says paid checkout is unavailable.
            'payments_available' => app(PaystackClient::class)->isConfigured(),
        ];
    }
}
