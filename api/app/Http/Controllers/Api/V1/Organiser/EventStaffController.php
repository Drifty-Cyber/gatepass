<?php

namespace App\Http\Controllers\Api\V1\Organiser;

use App\Http\Controllers\Controller;
use App\Http\Resources\Organiser\EventStaffResource;
use App\Models\Event;
use App\Models\ScannerDevice;
use App\Models\User;
use Illuminate\Http\Resources\Json\AnonymousResourceCollection;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;
use Laravel\Sanctum\PersonalAccessToken;

/**
 * Staff join through email invitations (StaffInvitationController). This
 * controller lists and removes them.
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

        DB::transaction(function () use ($event, $user) {
            $event->staff()->where('user_id', $user->id)->firstOrFail()->delete();

            // Their phones stop scanning straight away.
            $devices = ScannerDevice::where('event_id', $event->id)->where('user_id', $user->id)->whereNull('revoked_at')->get();
            PersonalAccessToken::whereIn('id', $devices->pluck('personal_access_token_id')->filter())->delete();
            ScannerDevice::whereIn('id', $devices->pluck('id'))->update(['revoked_at' => now()]);
        });

        return response()->noContent();
    }
}
