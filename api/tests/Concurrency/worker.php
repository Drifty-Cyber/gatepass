<?php

/**
 * One competitor in a concurrency test. Each runs in its own PHP process
 * with its own database connection, boots the app, waits for a shared start
 * time so all processes fire together, then prints one result line.
 *
 * Usage:
 *   php worker.php reserve <event_id> <ticket_type_id> <quantity> <start_at> <n>
 *   php worker.php release <order_id> <status> <start_at>
 *   php worker.php confirm <payment_id> <start_at>
 *   php worker.php scan <device_id> <payload> <start_at>
 *   php worker.php sync <device_id> <payload> <start_at>
 */

use App\Actions\Checkout\ReleaseReservation;
use App\Actions\Checkout\ReserveTickets;
use App\Actions\Payments\ConfirmPayment;
use App\Actions\Scanning\ScanTicket;
use App\Actions\Scanning\SyncOfflineScans;
use App\Enums\OrderStatus;
use App\Exceptions\CheckoutException;
use App\Models\Event;
use App\Models\Order;
use App\Models\Payment;
use App\Models\ScannerDevice;
use App\Payments\Paystack\VerifiedTransaction;
use Illuminate\Contracts\Console\Kernel;
use Illuminate\Support\Str;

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

if ($mode === 'confirm') {
    [, , $paymentId, $startAt] = $argv;
    $payment = Payment::findOrFail((int) $paymentId);
    $order = $payment->order;
    $tx = new VerifiedTransaction($payment->reference, 'success', $order->total_kobo, $order->currency, '999', 'card', now()->toImmutable());
    $confirm = $app->make(ConfirmPayment::class);

    $waitUntil((float) $startAt);

    echo $confirm($payment, $tx)->value."\n";
    exit(0);
}

if ($mode === 'scan') {
    [, , $deviceId, $payload, $startAt] = $argv;
    $device = ScannerDevice::findOrFail((int) $deviceId);
    $event = Event::findOrFail($device->event_id);
    $scan = $app->make(ScanTicket::class);

    $waitUntil((float) $startAt);

    echo $scan($device, $event, $payload)['result']."\n";
    exit(0);
}

if ($mode === 'sync') {
    [, , $deviceId, $payload, $startAt] = $argv;
    $device = ScannerDevice::findOrFail((int) $deviceId);
    $event = Event::findOrFail($device->event_id);
    $sync = $app->make(SyncOfflineScans::class);
    $scan = [
        'client_scan_id' => (string) Str::uuid(),
        'payload' => $payload,
        'scanned_at' => now()->subMinutes(2)->toIso8601String(),
        'offline_result' => 'admitted',
    ];

    $waitUntil((float) $startAt);

    echo $sync($device, $event, [$scan])[0]['result']."\n";
    exit(0);
}

fwrite(STDERR, "Unknown mode\n");
exit(1);
