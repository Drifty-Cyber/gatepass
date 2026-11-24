<?php

namespace App\Events;

use App\Models\Ticket;
use App\Models\TicketType;
use Illuminate\Broadcasting\InteractsWithSockets;
use Illuminate\Broadcasting\PrivateChannel;
use Illuminate\Contracts\Broadcasting\ShouldBroadcast;
use Illuminate\Contracts\Events\ShouldDispatchAfterCommit;
use Illuminate\Foundation\Events\Dispatchable;

/**
 * Pushed to organiser dashboards when tickets are sold or admitted.
 * Carries only counts, read fresh when the queued broadcast runs, so a burst
 * of scans never shows numbers going backwards.
 */
class EventStatsChanged implements ShouldBroadcast, ShouldDispatchAfterCommit
{
    use Dispatchable, InteractsWithSockets;

    public function __construct(public int $eventId) {}

    public function broadcastOn(): PrivateChannel
    {
        return new PrivateChannel("events.{$this->eventId}.live");
    }

    public function broadcastAs(): string
    {
        return 'stats.changed';
    }

    /**
     * @return array<string, int|string>
     */
    public function broadcastWith(): array
    {
        return [
            'event_id' => $this->eventId,
            'admitted' => Ticket::where('event_id', $this->eventId)->where('status', 'used')->count(),
            'issued' => Ticket::where('event_id', $this->eventId)->where('status', '!=', 'void')->count(),
            'sold' => (int) TicketType::where('event_id', $this->eventId)->sum('sold'),
            'at' => now()->toIso8601String(),
        ];
    }
}
