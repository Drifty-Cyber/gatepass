<?php

use App\Actions\Checkout\ReserveTickets;
use App\Actions\Payments\ConfirmPayment;
use App\Enums\OrderStatus;
use App\Enums\PaymentStatus;
use App\Models\Event;
use App\Models\Order;
use App\Models\Payment;
use App\Models\Scan;
use App\Models\ScannerDevice;
use App\Models\Ticket;
use App\Models\TicketType;
use App\Tickets\TicketSigner;
use Illuminate\Process\Pool;
use Illuminate\Support\Facades\Process;

/**
 * These tests use real parallel processes, each with its own Postgres
 * connection, so they exercise actual row locking. Feature tests cannot:
 * they share one connection inside one transaction.
 */
function runWorkers(int $count, Closure $args): array
{
    $php = PHP_BINARY;
    $worker = __DIR__.'/worker.php';
    $env = [
        'APP_ENV' => 'testing',
        'DB_CONNECTION' => 'pgsql',
        'DB_DATABASE' => config('database.connections.pgsql.database'),
        'CACHE_STORE' => 'array',
        'QUEUE_CONNECTION' => 'sync',
        'MAIL_MAILER' => 'array',
    ];

    // Give every process time to boot, then release them together.
    $startAt = microtime(true) + 6;

    $results = Process::pool(function (Pool $pool) use ($count, $args, $php, $worker, $env, $startAt) {
        for ($n = 1; $n <= $count; $n++) {
            $pool->path(base_path())->env($env)->timeout(120)
                ->command([$php, $worker, ...$args($n, $startAt)]);
        }
    })->start()->wait();

    return collect($results->collect())->map(function ($result) {
        expect($result->successful())->toBeTrue($result->errorOutput());

        return trim($result->output());
    })->countBy()->all();
}

it('never sells more than capacity when 60 buyers race for 20 tickets', function () {
    $event = Event::factory()->published()->create();
    $type = TicketType::factory()->for($event)->create(['capacity' => 20, 'per_order_limit' => 2]);

    $outcomes = runWorkers(60, fn ($n, $startAt) => [
        'reserve', $event->id, $type->id, $n % 2 === 0 ? 2 : 1, sprintf('%.6f', $startAt), $n,
    ]);

    $type->refresh();
    $heldByOrders = (int) Order::query()
        ->join('order_items', 'orders.id', '=', 'order_items.order_id')
        ->where('order_items.ticket_type_id', $type->id)
        ->sum('order_items.quantity');

    expect($type->reserved)->toBe($heldByOrders)
        ->and($type->reserved)->toBeLessThanOrEqual(20)
        // Mixed sizes of 1 and 2 mean the last ticket may stay unsold.
        ->and($type->reserved)->toBeGreaterThanOrEqual(19)
        ->and(($outcomes['reserved'] ?? 0) + ($outcomes['sold_out'] ?? 0))->toBe(60)
        ->and(array_keys($outcomes))->each->toBeIn(['reserved', 'sold_out']);
})->group('concurrency');

it('releases a hold exactly once when expiry and cancel race', function () {
    $event = Event::factory()->published()->create();
    $type = TicketType::factory()->for($event)->create(['capacity' => 10]);
    $order = app(ReserveTickets::class)($event, 'Racer', 'racer@example.com', [$type->id => 4], 'race-key-0000000000001')->order;

    expect($type->fresh()->reserved)->toBe(4);

    $outcomes = runWorkers(20, fn ($n, $startAt) => [
        'release', $order->id, $n % 2 === 0 ? 'expired' : 'cancelled', sprintf('%.6f', $startAt),
    ]);

    expect($outcomes['released'] ?? 0)->toBe(1)
        ->and($outcomes['lost'] ?? 0)->toBe(19)
        ->and($type->fresh()->reserved)->toBe(0)
        ->and($order->fresh()->status)->toBeIn([OrderStatus::Expired, OrderStatus::Cancelled]);
})->group('concurrency');

it('issues tickets once when webhook, return and reconciliation confirm together', function () {
    $event = Event::factory()->published()->create();
    $type = TicketType::factory()->for($event)->create(['capacity' => 10, 'price_kobo' => 500000]);
    $order = app(ReserveTickets::class)($event, 'Racer', 'racer@example.com', [$type->id => 3], 'confirm-race-key-000001')->order;
    $payment = new Payment;
    $payment->order_id = $order->id;
    $payment->provider = 'paystack';
    $payment->reference = $order->reference;
    $payment->amount_kobo = $order->total_kobo;
    $payment->currency = $order->currency;
    $payment->status = PaymentStatus::Initialized;
    $payment->save();

    $outcomes = runWorkers(15, fn ($n, $startAt) => ['confirm', $payment->id, sprintf('%.6f', $startAt)]);

    expect($outcomes['issued'] ?? 0)->toBe(1)
        ->and($outcomes['already_handled'] ?? 0)->toBe(14)
        ->and(Ticket::where('order_id', $order->id)->count())->toBe(3)
        ->and($type->fresh()->sold)->toBe(3)
        ->and($type->fresh()->reserved)->toBe(0)
        ->and($order->fresh()->status)->toBe(OrderStatus::Paid);
})->group('concurrency');

it('admits a ticket once when many gates scan it at the same instant', function () {
    $event = Event::factory()->published()->create();
    $type = TicketType::factory()->for($event)->create(['price_kobo' => 0]);
    $order = app(ReserveTickets::class)($event, 'Racer', 'racer@example.com', [$type->id => 1], 'scan-race-key-0000000001')->order;
    app(ConfirmPayment::class)->confirmFree($order);
    $ticket = Ticket::where('order_id', $order->id)->sole();
    $payload = app(TicketSigner::class)->payloadFor($ticket);

    $devices = collect(range(1, 4))->map(function ($n) use ($event) {
        $device = new ScannerDevice;
        $device->event_id = $event->id;
        $device->user_id = $event->organiser_id;
        $device->name = "Gate {$n}";
        $device->save();

        return $device->id;
    });

    $outcomes = runWorkers(16, fn ($n, $startAt) => ['scan', $devices[$n % 4], $payload, sprintf('%.6f', $startAt)]);

    expect($outcomes['admitted'] ?? 0)->toBe(1)
        ->and($outcomes['already_used'] ?? 0)->toBe(15)
        ->and(Scan::where('ticket_id', $ticket->id)->where('result', 'admitted')->count())->toBe(1);
})->group('concurrency');

it('turns simultaneous offline syncs of one ticket into one admit and conflicts', function () {
    $event = Event::factory()->published()->create(['starts_at' => now()->subHour(), 'ends_at' => now()->addHours(4)]);
    $type = TicketType::factory()->for($event)->create(['price_kobo' => 0]);
    $order = app(ReserveTickets::class)($event, 'Racer', 'racer@example.com', [$type->id => 1], 'sync-race-key-0000000001')->order;
    app(ConfirmPayment::class)->confirmFree($order);
    $ticket = Ticket::where('order_id', $order->id)->sole();
    $payload = app(TicketSigner::class)->payloadFor($ticket);

    $devices = collect(range(1, 8))->map(function ($n) use ($event) {
        $device = new ScannerDevice;
        $device->event_id = $event->id;
        $device->user_id = $event->organiser_id;
        $device->name = "Offline gate {$n}";
        $device->save();

        return $device->id;
    });

    $outcomes = runWorkers(8, fn ($n, $startAt) => ['sync', $devices[$n - 1], $payload, sprintf('%.6f', $startAt)]);

    expect($outcomes['admitted'] ?? 0)->toBe(1)
        ->and($outcomes['conflict'] ?? 0)->toBe(7)
        ->and(Scan::where('ticket_id', $ticket->id)->where('result', 'conflict')->count())->toBe(7);
})->group('concurrency');
