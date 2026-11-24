<?php

namespace App\Actions\Scanning;

use App\Enums\EventStatus;
use App\Models\Event;
use App\Models\Scan;
use App\Models\ScannerDevice;
use App\Models\Ticket;
use App\Support\LiveStats;
use App\Tickets\TicketSigner;
use Carbon\CarbonImmutable;
use Illuminate\Database\UniqueConstraintViolationException;
use Illuminate\Support\Facades\DB;

/**
 * Applies scans a phone made while it had no connection.
 *
 * The phone already let people in (or turned them away) using its local
 * copy of the ticket list. The server now replays each scan with the same
 * compare-and-set as online scanning. If the ticket was still valid, the
 * offline admit becomes official. If another device had already admitted it,
 * two people got in on one ticket: that is recorded as a conflict for the
 * organiser, because it cannot be undone at the gate.
 */
class SyncOfflineScans
{
    public function __construct(private readonly TicketSigner $signer) {}

    /**
     * @param  list<array{client_scan_id: string, payload: string, scanned_at: string, offline_result: string}>  $scans
     * @return list<array{client_scan_id: string, result: string, ticket_id: string|null}>
     */
    public function __invoke(ScannerDevice $device, Event $event, array $scans): array
    {
        $results = array_map(fn (array $scan) => $this->apply($device, $event, $scan), $scans);

        if (in_array('admitted', array_column($results, 'result'), true)) {
            LiveStats::changed($device->event_id);
        }

        return $results;
    }

    /**
     * @param  array{client_scan_id: string, payload: string, scanned_at: string, offline_result: string}  $scan
     * @return array{client_scan_id: string, result: string, ticket_id: string|null}
     */
    private function apply(ScannerDevice $device, Event $event, array $scan): array
    {
        $id = strtolower($scan['client_scan_id']);

        if ($existing = $this->alreadySynced($device, $id)) {
            return $existing;
        }

        $deviceTime = $this->clampDeviceTime($event, $scan['scanned_at']);
        $parsed = $this->signer->verify(trim($scan['payload']));

        if (! $parsed) {
            return $this->record($device, $id, null, 'invalid', $deviceTime);
        }
        if ($parsed['event_id'] !== $device->event_id) {
            return $this->record($device, $id, null, 'wrong_event', $deviceTime);
        }
        if ($event->status === EventStatus::Cancelled) {
            return $this->record($device, $id, $parsed['ticket_id'], 'event_cancelled', $deviceTime);
        }

        $admitted = DB::update(
            "UPDATE tickets SET status = 'used', used_at = ?, used_by_device_id = ?, updated_at = ?
              WHERE id = ? AND event_id = ? AND status = 'valid'",
            [$deviceTime, $device->id, now(), $parsed['ticket_id'], $device->event_id],
        ) === 1;

        if ($admitted) {
            return $this->record($device, $id, $parsed['ticket_id'], 'admitted', $deviceTime);
        }

        $ticket = Ticket::find($parsed['ticket_id']);
        if (! $ticket) {
            return $this->record($device, $id, null, 'invalid', $deviceTime);
        }
        if ($ticket->status === 'void') {
            return $this->record($device, $id, $ticket->id, 'void', $deviceTime);
        }

        // The phone let someone in, but another device had already used this ticket.
        $doubleEntry = $scan['offline_result'] === 'admitted' && $ticket->used_by_device_id !== $device->id;

        return $this->record($device, $id, $ticket->id, $doubleEntry ? 'conflict' : 'already_used', $deviceTime);
    }

    /**
     * @return array{client_scan_id: string, result: string, ticket_id: string|null}|null
     */
    private function alreadySynced(ScannerDevice $device, string $clientScanId): ?array
    {
        $scan = Scan::where('client_scan_id', $clientScanId)->first();
        if (! $scan) {
            return null;
        }

        // Another device cannot claim this id (UUIDs do not collide by accident).
        return [
            'client_scan_id' => $clientScanId,
            'result' => $scan->device_id === $device->id ? $scan->result : 'invalid',
            'ticket_id' => $scan->device_id === $device->id ? $scan->ticket_id : null,
        ];
    }

    /**
     * Phone clocks drift. Never accept a time in the future, or long before the event.
     */
    private function clampDeviceTime(Event $event, string $scannedAt): CarbonImmutable
    {
        $time = CarbonImmutable::parse($scannedAt);
        $earliest = $event->starts_at->subDay();
        $now = CarbonImmutable::now();

        // Raise to the earliest allowed time first, then cap at now, so the
        // result is never in the future (even for doors opening early).
        $time = $time->lt($earliest) ? $earliest : $time;

        return $time->gt($now) ? $now : $time;
    }

    /**
     * @return array{client_scan_id: string, result: string, ticket_id: string|null}
     */
    private function record(ScannerDevice $device, string $clientScanId, ?string $ticketId, string $result, CarbonImmutable $deviceTime): array
    {
        $scan = new Scan;
        $scan->event_id = $device->event_id;
        $scan->ticket_id = $ticketId;
        $scan->device_id = $device->id;
        $scan->client_scan_id = $clientScanId;
        $scan->result = $result;
        $scan->scanned_at = now();
        $scan->device_scanned_at = $deviceTime;
        $scan->offline = true;

        try {
            $scan->save();
        } catch (UniqueConstraintViolationException) {
            // The same batch was retried in parallel; the first copy won.
            return $this->alreadySynced($device, $clientScanId) ?? ['client_scan_id' => $clientScanId, 'result' => $result, 'ticket_id' => $ticketId];
        }

        return ['client_scan_id' => $clientScanId, 'result' => $result, 'ticket_id' => $ticketId];
    }
}
