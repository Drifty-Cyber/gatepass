<?php

namespace App\Support;

use App\Events\EventStatsChanged;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * Live dashboard updates are nice to have. A broken queue or websocket
 * server must never make a scan or a payment fail, so errors are logged
 * and swallowed here.
 */
class LiveStats
{
    public static function changed(int $eventId): void
    {
        try {
            EventStatsChanged::dispatch($eventId);
        } catch (Throwable $e) {
            Log::warning('Could not queue live stats update', ['event_id' => $eventId, 'error' => $e->getMessage()]);
        }
    }
}
