<?php

namespace App\Http\Controllers\Api\V1\Organiser;

use App\Http\Controllers\Controller;
use App\Models\Event;
use App\Models\Scan;
use App\Models\ScannerDevice;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\Gate;

/**
 * Tickets that let two people in: an offline phone admitted a ticket that
 * another device had already used. Owners and managers review these after
 * the event (or during it, to brief the gate team).
 */
class ScanReportController extends Controller
{
    public function conflicts(Event $event): JsonResponse
    {
        Gate::authorize('view', $event);
        Gate::authorize('viewStaff', $event);

        $conflicts = Scan::where('event_id', $event->id)
            ->where('result', 'conflict')
            ->with(['device:id,name', 'ticket:id,ticket_type_id,order_id,used_at,used_by_device_id', 'ticket.ticketType:id,name', 'ticket.order:id,reference,buyer_name'])
            ->orderByDesc('device_scanned_at')
            ->limit(500)
            ->get();

        $firstDevices = ScannerDevice::whereIn('id', $conflicts->pluck('ticket.used_by_device_id')->filter()->unique())->pluck('name', 'id');

        return response()->json(['data' => $conflicts->map(fn (Scan $scan) => [
            'ticket_id' => $scan->ticket_id,
            'ticket_type' => $scan->ticket?->ticketType->name,
            'order_reference' => $scan->ticket?->order->reference,
            'holder' => $scan->ticket?->order->buyer_name,
            'first_admitted_at' => $scan->ticket?->used_at?->toIso8601String(),
            'first_admitted_by' => $firstDevices[$scan->ticket?->used_by_device_id] ?? null,
            'second_admitted_at' => $scan->device_scanned_at?->toIso8601String(),
            'second_admitted_by' => $scan->device->name,
        ])]);
    }
}
