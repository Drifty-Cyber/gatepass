<?php

namespace App\Http\Controllers\Api\V1\Organiser;

use App\Enums\EventRole;
use App\Http\Controllers\Controller;
use App\Mail\StaffInvited;
use App\Models\Event;
use App\Models\EventStaff;
use App\Models\StaffInvitation;
use App\Models\User;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;
use Illuminate\Support\Facades\Mail;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

/**
 * Owners invite people by email. The invitation link carries a random token
 * (only its hash is stored), expires after a week, works once, and only for
 * an account with the invited email address.
 */
class StaffInvitationController extends Controller
{
    private const EXPIRES_IN_DAYS = 7;

    public function index(Event $event): JsonResponse
    {
        Gate::authorize('view', $event);
        Gate::authorize('viewStaff', $event);

        $invitations = StaffInvitation::where('event_id', $event->id)
            ->whereNull('accepted_at')->whereNull('revoked_at')->where('expires_at', '>', now())
            ->orderBy('id')->get()
            ->map(fn (StaffInvitation $i) => [
                'id' => $i->id,
                'email' => $i->email,
                'role' => $i->role->value,
                'expires_at' => $i->expires_at->toIso8601String(),
            ]);

        return response()->json(['data' => $invitations]);
    }

    public function store(Request $request, Event $event): JsonResponse
    {
        Gate::authorize('view', $event);
        Gate::authorize('manageStaff', $event);

        if ($request->has('email')) {
            $request->merge(['email' => mb_strtolower(trim((string) $request->input('email')))]);
        }
        $data = $request->validate([
            'email' => ['required', 'string', 'email:rfc', 'max:254'],
            'role' => ['required', Rule::in(EventRole::assignable())],
        ]);

        $existingUser = User::where('email', $data['email'])->first();
        if ($existingUser && $event->roleFor($existingUser) !== null) {
            throw ValidationException::withMessages(['email' => 'This person already has a role on this event.']);
        }

        $token = bin2hex(random_bytes(32));

        $invitation = DB::transaction(function () use ($event, $data, $token, $request) {
            // A fresh invite replaces any earlier open one for the same address.
            StaffInvitation::where('event_id', $event->id)->where('email', $data['email'])
                ->whereNull('accepted_at')->whereNull('revoked_at')
                ->update(['revoked_at' => now()]);

            $invitation = new StaffInvitation;
            $invitation->event_id = $event->id;
            $invitation->email = $data['email'];
            $invitation->role = EventRole::from($data['role']);
            $invitation->token_hash = hash('sha256', $token);
            $invitation->invited_by = $request->user()->id;
            $invitation->expires_at = now()->addDays(self::EXPIRES_IN_DAYS);
            $invitation->save();

            return $invitation;
        });

        Mail::to($invitation->email)->queue(new StaffInvited($invitation->id, $token));

        return response()->json(['data' => [
            'id' => $invitation->id,
            'email' => $invitation->email,
            'role' => $invitation->role->value,
            'expires_at' => $invitation->expires_at->toIso8601String(),
        ]], 201);
    }

    public function destroy(Event $event, StaffInvitation $invitation): Response
    {
        Gate::authorize('view', $event);
        Gate::authorize('manageStaff', $event);

        $invitation->forceFill(['revoked_at' => now()])->save();

        return response()->noContent();
    }

    public function accept(Request $request): JsonResponse
    {
        $data = $request->validate(['token' => ['required', 'string', 'size:64', 'regex:/^[a-f0-9]{64}$/']]);
        $user = $request->user();

        return DB::transaction(function () use ($data, $user) {
            $invitation = StaffInvitation::where('token_hash', hash('sha256', $data['token']))->lockForUpdate()->first();

            if (! $invitation || ! $invitation->isOpen()) {
                return response()->json(['message' => 'This invitation is invalid or has expired.', 'code' => 'invitation_invalid'], 404);
            }

            // A forwarded link is useless to anyone signed in with a different address.
            if (! hash_equals($invitation->email, mb_strtolower($user->email))) {
                return response()->json(['message' => 'This invitation was sent to a different email address.', 'code' => 'invitation_wrong_account'], 403);
            }

            $event = Event::findOrFail($invitation->event_id);
            if ($event->organiser_id !== $user->id) {
                $staff = EventStaff::where('event_id', $event->id)->where('user_id', $user->id)->first() ?? new EventStaff;
                $staff->event_id = $event->id;
                $staff->user_id = $user->id;
                $staff->role = $invitation->role;
                $staff->save();
            }

            $invitation->forceFill(['accepted_at' => now(), 'accepted_by' => $user->id])->save();

            return response()->json(['data' => [
                'event' => ['id' => $event->id, 'title' => $event->title],
                'role' => $invitation->role->value,
            ]]);
        });
    }
}
