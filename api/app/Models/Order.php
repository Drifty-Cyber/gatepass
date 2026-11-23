<?php

namespace App\Models;

use App\Enums\OrderStatus;
use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Database\Eloquent\Relations\HasOne;

/**
 * Created only by ReserveTickets, so nothing here is mass assignable.
 */
class Order extends Model
{
    use HasUuids;

    /** @var list<string> */
    protected $hidden = ['access_token', 'idempotency_key', 'request_hash'];

    /**
     * @return array<string, string>
     */
    protected function casts(): array
    {
        return [
            'status' => OrderStatus::class,
            'total_kobo' => 'integer',
            'access_token' => 'encrypted',
            'expires_at' => 'immutable_datetime',
            'paid_at' => 'immutable_datetime',
            'released_at' => 'immutable_datetime',
        ];
    }

    /**
     * @return BelongsTo<Event, $this>
     */
    public function event(): BelongsTo
    {
        return $this->belongsTo(Event::class);
    }

    /**
     * @return HasMany<OrderItem, $this>
     */
    public function items(): HasMany
    {
        return $this->hasMany(OrderItem::class)->chaperone()->orderBy('id');
    }

    /**
     * @return HasOne<Payment, $this>
     */
    public function payment(): HasOne
    {
        return $this->hasOne(Payment::class);
    }

    /**
     * @return HasMany<Ticket, $this>
     */
    public function tickets(): HasMany
    {
        return $this->hasMany(Ticket::class)->orderBy('ticket_type_id')->orderBy('created_at');
    }

    public function isPending(): bool
    {
        return $this->status === OrderStatus::Pending;
    }

    public function tokenMatches(?string $token): bool
    {
        return is_string($token) && $token !== '' && hash_equals($this->access_token, $token);
    }
}
