<?php

namespace App\Models;

use App\Enums\EventRole;
use App\Enums\EventStatus;
use Database\Factories\EventFactory;
use Illuminate\Database\Eloquent\Attributes\Fillable;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

#[Fillable([
    'title', 'description', 'venue_name', 'venue_address',
    'starts_at', 'ends_at', 'timezone',
])]
class Event extends Model
{
    /** @use HasFactory<EventFactory> */
    use HasFactory;

    /**
     * @return array<string, string>
     */
    protected function casts(): array
    {
        return [
            'status' => EventStatus::class,
            'starts_at' => 'immutable_datetime',
            'ends_at' => 'immutable_datetime',
            'published_at' => 'immutable_datetime',
            'cancelled_at' => 'immutable_datetime',
        ];
    }

    /**
     * @return BelongsTo<User, $this>
     */
    public function organiser(): BelongsTo
    {
        return $this->belongsTo(User::class, 'organiser_id');
    }

    /**
     * @return HasMany<TicketType, $this>
     */
    public function ticketTypes(): HasMany
    {
        return $this->hasMany(TicketType::class)->chaperone()->orderBy('sort_order')->orderBy('id');
    }

    /**
     * @return HasMany<EventStaff, $this>
     */
    public function staff(): HasMany
    {
        return $this->hasMany(EventStaff::class);
    }

    public function roleFor(?User $user): ?EventRole
    {
        if (! $user) {
            return null;
        }

        if ($this->organiser_id === $user->id) {
            return EventRole::Owner;
        }

        if ($this->relationLoaded('staff')) {
            return $this->staff->firstWhere('user_id', $user->id)?->role;
        }

        return $this->staff()->where('user_id', $user->id)->first(['id', 'role'])?->role;
    }

    public function isDraft(): bool
    {
        return $this->status === EventStatus::Draft;
    }

    public function isCancelled(): bool
    {
        return $this->status === EventStatus::Cancelled;
    }

    public function hasSalesActivity(): bool
    {
        return $this->ticketTypes()->where(fn (Builder $q) => $q->where('sold', '>', 0)->orWhere('reserved', '>', 0))->exists();
    }

    /**
     * Events the user owns or works on.
     *
     * @param  Builder<Event>  $query
     */
    public function scopeAccessibleBy(Builder $query, User $user): void
    {
        $query->where(fn (Builder $q) => $q
            ->where('organiser_id', $user->id)
            ->orWhereHas('staff', fn (Builder $s) => $s->where('user_id', $user->id)));
    }

    /**
     * Events visible on the public site.
     *
     * @param  Builder<Event>  $query
     */
    public function scopePubliclyVisible(Builder $query): void
    {
        $query->whereIn('status', [EventStatus::Published, EventStatus::Cancelled]);
    }
}
