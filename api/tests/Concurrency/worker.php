<?php

/**
 * One competitor in a concurrency test. Each runs in its own PHP process
 * with its own database connection, boots the app, waits for a shared start
 * time so all processes fire together, then prints one result line.
 *
 * Usage:
 *   php worker.php reserve <event_id> <ticket_type_id> <quantity> <start_at> <n>
 *   php worker.php release <order_id> <status> <start_at>
 */

use App\Actions\Checkout\ReleaseReservation;
use App\Actions\Checkout\ReserveTickets;
use App\Enums\OrderStatus;
use App\Exceptions\CheckoutException;
use App\Models\Event;
use App\Models\Order;
use Illuminate\Contracts\Console\Kernel;

require __DIR__.'/../../vendor/autoload.php';

$app = require __DIR__.'/../../bootstrap/app.php';
$app->make(Kernel::class)->bootstrap();

$mode = $argv[1] ?? '';

$waitUntil = function (float $startAt): void {
    while (microtime(true) < $startAt) {
        usleep(200);
    }
};

if ($mode === 'reserve') {
    [, , $eventId, $typeId, $quantity, $startAt, $n] = $argv;
    $event = Event::findOrFail((int) $eventId);
    $reserve = $app->make(ReserveTickets::class);

    $waitUntil((float) $startAt);

    try {
        $reserve($event, "Buyer {$n}", "buyer{$n}@example.com", [(int) $typeId => (int) $quantity], "concurrency-{$n}-".bin2hex(random_bytes(8)));
        echo "reserved\n";
    } catch (CheckoutException $e) {
        echo $e->errorCode."\n";
    }

    exit(0);
}

if ($mode === 'release') {
    [, , $orderId, $status, $startAt] = $argv;
    $order = Order::findOrFail($orderId);
    $release = $app->make(ReleaseReservation::class);

    $waitUntil((float) $startAt);

    echo $release($order, OrderStatus::from($status)) ? "released\n" : "lost\n";
    exit(0);
}

fwrite(STDERR, "Unknown mode\n");
exit(1);
