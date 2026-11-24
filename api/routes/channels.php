<?php

use App\Models\Event;
use App\Models\User;
use Illuminate\Support\Facades\Broadcast;

/*
 * Live sales and check-in numbers for one event. Only its owner and
 * managers may listen; scanners and everyone else are refused.
 */
Broadcast::channel('events.{eventId}.live', function (User $user, string $eventId) {
    $event = ctype_digit($eventId) ? Event::find((int) $eventId) : null;

    return (bool) $event?->roleFor($user)?->canManageEvent();
});
