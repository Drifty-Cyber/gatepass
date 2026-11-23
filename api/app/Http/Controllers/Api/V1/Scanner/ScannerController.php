<?php

namespace App\Http\Controllers\Api\V1\Scanner;

use App\Actions\Scanning\ScanTicket;
use App\Actions\Scanning\SyncOfflineScans;
use App\Enums\EventStatus;
use App\Http\Controllers\Controller;
use App\Models\Event;
use App\Models\Scan;
use App\Models\ScannerDevice;
use App\Models\Ticket;
use App\Models\TicketType;
use App\Tickets\TicketSigner;
use Carbon\CarbonImmutable;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Gate;
use Illuminate\Validation\Rule;
use Illuminate\Validation\ValidationException;

class ScannerController extends Controller
{
    private const MAX_DEVICES_PER_USER_PER_EVENT = 5;

    private const MAX_SYNC_BATCH = 200;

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
     * The ticket list a phone keeps for offline scanning. With ?since=<cursor>
     * only tickets that changed after that point are returned. Holder names
     * are shortened ("Chidi G.") to keep personal data on phones to a minimum.
     */
    public function manifest(Request $request, TicketSigner $signer): JsonResponse
    {
        $request->validate(['since' => ['nullable', 'date']]);
        /** @var Event $event */
        $event = $request->attributes->get('scanner_event');

        // Taken before the query, so a change made while it runs shows up next time.
        $cursor = now();
        $since = $request->filled('since') ? CarbonImmutable::parse($request->query('since')) : null;

        $tickets = Ticket::query()
            ->where('tickets.event_id', $event->id)
            ->when($since, fn ($q) => $q->where('tickets.updated_at', '>', $since))
            ->join('orders', 'orders.id', '=', 'tickets.order_id')
            ->leftJoin('scanner_devices', 'scanner_devices.id', '=', 'tickets.used_by_device_id')
            ->orderBy('tickets.id')
            ->get(['tickets.id', 'tickets.ticket_type_id', 'tickets.status', 'tickets.used_at', 'orders.buyer_name', 'scanner_devices.name as used_by'])
            ->map(fn ($t) => [
                'id' => $t->id,
                'type_id' => $t->ticket_type_id,
                'status' => $t->status,
                'used_at' => $t->used_at?->toIso8601String(),
                'used_by' => $t->used_by,
                'holder' => self::shortName((string) $t->buyer_name),
            ]);

        $key = $signer->keyFor($event->id);

        return response()->json([
            'event' => $this->eventSummary($event),
            'signing_key' => ['key_id' => $key->key_id, 'public_key' => $key->public_key, 'algorithm' => 'Ed25519'],
            'ticket_types' => TicketType::where('event_id', $event->id)->pluck('name', 'id'),
            'tickets' => $tickets,
            'full' => $since === null,
            'cursor' => $cursor->toIso8601String(),
        ]);
    }

    /**
     * Uploads scans made offline. Safe to retry: each scan carries an id
     * generated on the phone, and a scan already recorded returns its result.
     */
    public function sync(Request $request, SyncOfflineScans $sync): JsonResponse
    {
        $data = $request->validate([
            'scans' => ['required', 'array', 'min:1', 'max:'.self::MAX_SYNC_BATCH],
            'scans.*.client_scan_id' => ['required', 'uuid', 'distinct'],
            'scans.*.payload' => ['required', 'string', 'max:500'],
            'scans.*.scanned_at' => ['required', 'date'],
            'scans.*.offline_result' => ['required', Rule::in(['admitted', 'already_used', 'rejected'])],
        ]);

        return response()->json(['results' => $sync(
            $request->attributes->get('scanner_device'),
            $request->attributes->get('scanner_event'),
            $data['scans'],
        )]);
    }

    private static function shortName(string $name): string
    {
        $parts = preg_split('/\s+/', trim($name)) ?: [];
        if (count($parts) < 2) {
            return mb_substr($parts[0] ?? '', 0, 40);
        }

        return mb_substr($parts[0], 0, 40).' '.mb_strtoupper(mb_substr(end($parts), 0, 1)).'.';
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
