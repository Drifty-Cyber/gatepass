<?php

namespace App\Http\Controllers\Api\V1\Scanner;

use App\Actions\Scanning\ScanTicket;
use App\Enums\EventStatus;
use App\Http\Controllers\Controller;
use App\Models\Event;
use App\Models\Scan;
use App\Models\ScannerDevice;
use App\Models\Ticket;
use App\Tickets\TicketSigner;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Gate;
use Illuminate\Validation\ValidationException;

class ScannerController extends Controller
{
    private const MAX_DEVICES_PER_USER_PER_EVENT = 5;

    /** Device tokens keep working this long after the event ends (late exits, re-entry checks). */
    private const GRACE_HOURS_AFTER_EVENT = 12;

    /**
     * Turns a staff member's login into a narrow, per-event device token.
     * The token can only scan this event and expires after it ends.
     */
    public function registerDevice(Request $request, Event $event, TicketSigner $signer): JsonResponse
    {
        Gate::authorize('view', $event);

        $data = $request->validate(['name' => ['required', 'string', 'min:1', 'max:60']]);
        $user = $request->user();

        if ($event->status !== EventStatus::Published) {
            throw ValidationException::withMessages(['event' => 'Only published events can be scanned.']);
        }

        $expiresAt = $event->ends_at->addHours(self::GRACE_HOURS_AFTER_EVENT);
        if ($expiresAt->isPast()) {
            throw ValidationException::withMessages(['event' => 'This event has finished.']);
        }

        $active = ScannerDevice::where('event_id', $event->id)->where('user_id', $user->id)->whereNull('revoked_at')->count();
        if ($active >= self::MAX_DEVICES_PER_USER_PER_EVENT) {
            throw ValidationException::withMessages(['name' => 'You already have '.self::MAX_DEVICES_PER_USER_PER_EVENT.' devices for this event. Remove one first.']);
        }

        $token = $user->createToken("scanner:{$event->id}", ["scan:{$event->id}"], $expiresAt);

        $device = new ScannerDevice;
        $device->event_id = $event->id;
        $device->user_id = $user->id;
        $device->name = $data['name'];
        $device->personal_access_token_id = $token->accessToken->getKey();
        $device->save();

        $key = $signer->keyFor($event->id);

        return response()->json([
            'device' => ['id' => $device->id, 'name' => $device->name],
            'token' => $token->plainTextToken,
            'expires_at' => $expiresAt->toIso8601String(),
            'event' => $this->eventSummary($event),
            // Lets the scanner reject forged codes without a network (M5).
            'signing_key' => ['key_id' => $key->key_id, 'public_key' => $key->public_key, 'algorithm' => 'Ed25519'],
        ], 201);
    }

    public function me(Request $request): JsonResponse
    {
        /** @var ScannerDevice $device */
        $device = $request->attributes->get('scanner_device');
        /** @var Event $event */
        $event = $request->attributes->get('scanner_event');

        return response()->json([
            'device' => ['id' => $device->id, 'name' => $device->name],
            'event' => $this->eventSummary($event),
            'stats' => [
                'admitted' => Ticket::where('event_id', $event->id)->where('status', 'used')->count(),
                'issued' => Ticket::where('event_id', $event->id)->where('status', '!=', 'void')->count(),
                'scanned_by_this_device' => Scan::where('device_id', $device->id)->where('result', 'admitted')->count(),
            ],
        ]);
    }

    public function scan(Request $request, ScanTicket $scan): JsonResponse
    {
        $data = $request->validate(['payload' => ['required', 'string', 'max:500']]);

        return response()->json($scan(
            $request->attributes->get('scanner_device'),
            $request->attributes->get('scanner_event'),
            $data['payload'],
        ));
    }

    /**
     * Revokes the calling device (for example, a phone handed back at the end of a shift).
     */
    public function signOut(Request $request): JsonResponse
    {
        /** @var ScannerDevice $device */
        $device = $request->attributes->get('scanner_device');
        $device->forceFill(['revoked_at' => now()])->save();
        $request->user()->currentAccessToken()->delete();

        return response()->json(['status' => 'signed_out']);
    }

    /**
     * @return array<string, mixed>
     */
    private function eventSummary(Event $event): array
    {
        return [
            'id' => $event->id,
            'title' => $event->title,
            'venue_name' => $event->venue_name,
            'starts_at' => $event->starts_at->toIso8601String(),
            'ends_at' => $event->ends_at->toIso8601String(),
            'timezone' => $event->timezone,
        ];
    }
}
