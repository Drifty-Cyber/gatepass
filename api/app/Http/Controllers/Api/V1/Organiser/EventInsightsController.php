<?php

namespace App\Http\Controllers\Api\V1\Organiser;

use App\Enums\OrderStatus;
use App\Http\Controllers\Controller;
use App\Models\Event;
use App\Models\Order;
use App\Models\Scan;
use App\Models\Ticket;
use Carbon\CarbonImmutable;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;
use Illuminate\Validation\Rule;

/**
 * Sales and gate numbers for owners and managers. Scanners cannot see
 * revenue or buyer details.
 */
class EventInsightsController extends Controller
{
    public function stats(Event $event): JsonResponse
    {
        Gate::authorize('view', $event);
        Gate::authorize('viewStaff', $event);

        $revenueByType = DB::table('order_items')
            ->join('orders', 'orders.id', '=', 'order_items.order_id')
            ->where('orders.event_id', $event->id)
            ->where('orders.status', OrderStatus::Paid->value)
            ->groupBy('order_items.ticket_type_id')
            ->selectRaw('order_items.ticket_type_id, SUM(order_items.quantity * order_items.unit_price_kobo) AS revenue')
            ->pluck('revenue', 'ticket_type_id');

        $admittedByType = Ticket::where('event_id', $event->id)->where('status', 'used')
            ->groupBy('ticket_type_id')->selectRaw('ticket_type_id, COUNT(*) AS n')->pluck('n', 'ticket_type_id');

        $types = $event->ticketTypes()->get()->map(fn ($type) => [
            'id' => $type->id,
            'name' => $type->name,
            'price_kobo' => $type->price_kobo,
            'capacity' => $type->capacity,
            'sold' => $type->sold,
            'reserved' => $type->reserved,
            'admitted' => (int) ($admittedByType[$type->id] ?? 0),
            'revenue_kobo' => (int) ($revenueByType[$type->id] ?? 0),
        ]);

        $ordersByStatus = Order::where('event_id', $event->id)
            ->groupBy('status')->selectRaw('status, COUNT(*) AS n')->pluck('n', 'status');

        // Admissions per minute over the last 30 minutes (online and synced offline scans).
        $since = now()->subMinutes(30);
        $perMinute = Scan::where('event_id', $event->id)
            ->where('result', 'admitted')
            ->where('scanned_at', '>=', $since)
            ->groupByRaw("date_trunc('minute', scanned_at)")
            ->orderByRaw("date_trunc('minute', scanned_at)")
            ->selectRaw("date_trunc('minute', scanned_at) AS minute, COUNT(*) AS n")
            ->get()
            ->map(fn ($row) => ['minute' => CarbonImmutable::parse($row->minute)->toIso8601String(), 'admitted' => (int) $row->n]);

        return response()->json([
            'event' => ['id' => $event->id, 'title' => $event->title, 'status' => $event->status->value, 'currency' => $event->currency],
            'totals' => [
                'capacity' => $types->sum('capacity'),
                'sold' => $types->sum('sold'),
                'reserved' => $types->sum('reserved'),
                'admitted' => $types->sum('admitted'),
                'revenue_kobo' => $types->sum('revenue_kobo'),
                'orders_paid' => (int) ($ordersByStatus[OrderStatus::Paid->value] ?? 0),
                'orders_pending' => (int) ($ordersByStatus[OrderStatus::Pending->value] ?? 0),
                'refunds' => (int) (($ordersByStatus[OrderStatus::RefundPending->value] ?? 0) + ($ordersByStatus[OrderStatus::Refunded->value] ?? 0)),
                'needs_review' => (int) ($ordersByStatus[OrderStatus::NeedsReview->value] ?? 0),
                'scan_conflicts' => Scan::where('event_id', $event->id)->where('result', 'conflict')->count(),
            ],
            'ticket_types' => $types,
            'admissions_per_minute' => $perMinute,
        ]);
    }

    public function orders(Request $request, Event $event): JsonResponse
    {
        Gate::authorize('view', $event);
        Gate::authorize('viewStaff', $event);

        $data = $request->validate([
            'q' => ['nullable', 'string', 'max:100'],
            'status' => ['nullable', Rule::enum(OrderStatus::class)],
        ]);

        $orders = Order::where('event_id', $event->id)
            ->when($data['status'] ?? null, fn ($q, $status) => $q->where('status', $status))
            ->when($data['q'] ?? null, function ($q, $term) {
                // Treat the search as plain text, not LIKE wildcards.
                $like = '%'.addcslashes(mb_strtolower($term), '\\%_').'%';
                $q->where(fn ($w) => $w->whereRaw('LOWER(reference) LIKE ?', [$like])
                    ->orWhereRaw('LOWER(buyer_email) LIKE ?', [$like])
                    ->orWhereRaw('LOWER(buyer_name) LIKE ?', [$like]));
            })
            ->withCount('tickets')
            ->orderByDesc('created_at')
            ->paginate(25);

        return response()->json([
            'data' => collect($orders->items())->map(fn (Order $order) => [
                'id' => $order->id,
                'reference' => $order->reference,
                'buyer_name' => $order->buyer_name,
                'buyer_email' => $order->buyer_email,
                'status' => $order->status->value,
                'total_kobo' => $order->total_kobo,
                'tickets' => $order->tickets_count,
                'created_at' => $order->created_at->toIso8601String(),
            ]),
            'meta' => ['current_page' => $orders->currentPage(), 'last_page' => $orders->lastPage(), 'total' => $orders->total()],
        ]);
    }
}
