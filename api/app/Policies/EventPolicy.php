<?php

namespace App\Policies;

use App\Models\Event;
use App\Models\User;
use Illuminate\Auth\Access\Response;

class EventPolicy
{
    /**
     * People with no role on an event get a 404, so sequential ids do not
     * reveal which events exist.
     */
    public function view(User $user, Event $event): Response
    {
        return $event->roleFor($user) !== null
            ? Response::allow()
            : Response::denyAsNotFound();
    }

    public function create(User $user): bool
    {
        return true;
    }

    /** Edit details and ticket types, and publish. */
    public function update(User $user, Event $event): bool
    {
        return ! $event->isCancelled() && (bool) $event->roleFor($user)?->canManageEvent();
    }

    public function delete(User $user, Event $event): Response
    {
        if ($event->organiser_id !== $user->id) {
            return Response::deny();
        }

        if (! $event->isDraft() || $event->hasSalesActivity()) {
            return Response::deny('Only draft events with no sales can be deleted. Cancel the event instead.');
        }

        return Response::allow();
    }

    public function cancel(User $user, Event $event): bool
    {
        return $event->organiser_id === $user->id && ! $event->isCancelled();
    }

    public function viewStaff(User $user, Event $event): bool
    {
        return (bool) $event->roleFor($user)?->canManageEvent();
    }

    public function manageStaff(User $user, Event $event): bool
    {
        return $event->organiser_id === $user->id;
    }
}
