<?php

namespace App\Http\Controllers\Api\V1\Organiser;

use App\Http\Controllers\Controller;
use App\Http\Resources\Organiser\EventStaffResource;
use App\Models\Event;
use App\Models\User;
use Illuminate\Http\Resources\Json\AnonymousResourceCollection;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\Gate;

/**
 * Adding staff is done through email invitations, which arrive with the
 * scanner work (M4). This controller lists and removes them.
 */
class EventStaffController extends Controller
{
    public function index(Event $event): AnonymousResourceCollection
    {
        Gate::authorize('view', $event);
        Gate::authorize('viewStaff', $event);

        return EventStaffResource::collection($event->staff()->with('user')->orderBy('id')->get());
    }

    public function destroy(Event $event, User $user): Response
    {
        Gate::authorize('view', $event);
        Gate::authorize('manageStaff', $event);

        $event->staff()->where('user_id', $user->id)->firstOrFail()->delete();

        // Revoking scanner device tokens for this event lands with M4.
        return response()->noContent();
    }
}
