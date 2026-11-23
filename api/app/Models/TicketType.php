<?php

namespace App\Models;

use Carbon\CarbonInterface;
use Database\Factories\TicketTypeFactory;
use Illuminate\Database\Eloquent\Attributes\Fillable;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

#[Fillable([
    'name', 'description', 'price_kobo', 'capacity', 'per_order_limit',
    'sales_starts_at', 'sales_ends_at', 'sort_order',
])]
class TicketType extends Model
{
    /** @use HasFactory<TicketTypeFactory> */
    use HasFactory;

    /**
     * @return array<string, string>
     */
    protected function casts(): array
    {
        return [
            'price_kobo' => 'integer',
            'capacity' => 'integer',
            'reserved' => 'integer',
            'sold' => 'integer',
            'per_order_limit' => 'integer',
            'sort_order' => 'integer',
            'sales_starts_at' => 'immutable_datetime',
            'sales_ends_at' => 'immutable_datetime',
        ];
    }

    /**
     * @return BelongsTo<Event, $this>
     */
    public function event(): BelongsTo
    {
        return $this->belongsTo(Event::class);
    }

    public function remaining(): int
    {
        return max(0, $this->capacity - $this->sold - $this->reserved);
    }

    public function committed(): int
    {
        return $this->sold + $this->reserved;
    }

    /**
     * on_sale, not_started, ended or sold_out. Ignores the event's own status.
     */
    public function salesState(?CarbonInterface $now = null): string
    {
        $now ??= now();

        if ($this->sales_starts_at && $now->lt($this->sales_starts_at)) {
            return 'not_started';
        }

        $endsAt = $this->sales_ends_at ?? $this->event->ends_at;
        if ($now->gte($endsAt)) {
            return 'ended';
        }

        return $this->remaining() > 0 ? 'on_sale' : 'sold_out';
    }
}
