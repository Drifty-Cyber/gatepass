<?php

namespace App\Enums;

/**
 * A user's role on one event. The owner is the event's organiser and is not
 * stored in event_staff; managers and scanners are.
 */
enum EventRole: string
{
    case Owner = 'owner';
    case Manager = 'manager';
    case Scanner = 'scanner';

    public function canManageEvent(): bool
    {
        return $this === self::Owner || $this === self::Manager;
    }

    /**
     * @return list<string>
     */
    public static function assignable(): array
    {
        return [self::Manager->value, self::Scanner->value];
    }
}
