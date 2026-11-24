<?php

namespace App\Actions\Scanning;

use App\Enums\EventStatus;
use App\Models\Event;
use App\Models\Scan;
use App\Models\ScannerDevice;
use App\Models\Ticket;
use App\Support\LiveStats;
use App\Tickets\TicketSigner;
use Illuminate\Support\Facades\DB;

/**
 * Checks one QR code at the gate.
 *
 * "Admit once" is a single compare-and-set:
 *     UPDATE tickets SET status = 'used' ... WHERE id = ? AND status = 'valid'
 * Two phones scanning the same ticket at the same instant both run it;
 * Postgres lets exactly one change the row, and the other sees "already used".
 */
class ScanTicket
{
    public function __construct(private readonly TicketSigner $signer) {}

    /**
     * @return array{result: string, message: string, ticket: array{type: string, holder: string}|null, used_at: string|null, used_by: string|null}
     */
    public function __invoke(ScannerDevice $device, Event $event, string $payload): array
    {
        $parsed = $this->signer->verify(trim($payload));

        if (! $parsed) {
            return $this->record($device, null, 'invalid', 'Not a Gatepass ticket, or it has been tampered with.');
        }

        if ($parsed['event_id'] !== $device->event_id) {
            return $this->record($device, null, 'wrong_event', 'This ticket is for a different event.');
        }

        if ($event->status === EventStatus::Cancelled) {
            return $this->record($device, $parsed['ticket_id'], 'event_cancelled', 'This event has been cancelled.');
        }

        $admitted = DB::update(
            "UPDATE tickets SET status = 'used', used_at = ?, used_by_device_id = ?, updated_at = ?
              WHERE id = ? AND event_id = ? AND status = 'valid'",
            [now(), $device->id, now(), $parsed['ticket_id'], $device->event_id],
        ) === 1;

        $ticket = Ticket::with(['ticketType:id,name', 'order:id,buyer_name'])->find($parsed['ticket_id']);

        if ($admitted) {
            LiveStats::changed($device->event_id);

            return $this->record($device, $ticket->id, 'admitted', 'Admit one.', $ticket);
        }

        if (! $ticket) {
            return $this->record($device, null, 'invalid', 'Ticket not found.');
        }

        if ($ticket->status === 'void') {
            return $this->record($device, $ticket->id, 'void', 'This ticket has been cancelled.', $ticket);
        }

        $usedBy = $ticket->used_by_device_id ? ScannerDevice::whereKey($ticket->used_by_device_id)->value('name') : null;

        return $this->record($device, $ticket->id, 'already_used', 'Already used.', $ticket, $ticket->used_at?->toIso8601String(), $usedBy);
    }

    /**
     * @return array{result: string, message: string, ticket: array{type: string, holder: string}|null, used_at: string|null, used_by: string|null}
     */
    private function record(ScannerDevice $device, ?string $ticketId, string $result, string $message, ?Ticket $ticket = null, ?string $usedAt = null, ?string $usedBy = null): array
    {
        $scan = new Scan;
        $scan->event_id = $device->event_id;
        $scan->ticket_id = $ticketId;
        $scan->device_id = $device->id;
        $scan->result = $result;
        $scan->scanned_at = now();
        $scan->save();

        return [
            'result' => $result,
            'message' => $message,
            'ticket' => $ticket ? ['type' => $ticket->ticketType->name, 'holder' => $ticket->order->buyer_name] : null,
            'used_at' => $usedAt,
            'used_by' => $usedBy,
        ];
    }
}
