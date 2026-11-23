<?php

/*
 * Helpers shared by the scanning test files. Loaded from tests/Pest.php.
 */

use App\Actions\Checkout\ReserveTickets;
use App\Actions\Payments\ConfirmPayment;
use App\Enums\EventRole;
use App\Models\Event;
use App\Models\EventStaff;
use App\Models\Order;
use App\Models\TicketType;
use App\Models\User;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use Laravel\Sanctum\Sanctum;

/**
 * A paid free order with $count tickets.
 */
function issuedOrder(Event $event, int $count = 1): Order
{
    $type = TicketType::factory()->for($event)->create(['price_kobo' => 0, 'name' => 'Regular']);
    $order = app(ReserveTickets::class)($event, 'Chidi Guest', 'chidi'.Str::random(4).'@example.com', [$type->id => $count], Str::random(24))->order;
    app(ConfirmPayment::class)->confirmFree($order);

    return $order->refresh();
}

function staffMember(Event $event, EventRole $role = EventRole::Scanner): User
{
    $user = User::factory()->create();
    $staff = new EventStaff;
    $staff->event_id = $event->id;
    $staff->user_id = $user->id;
    $staff->role = $role;
    $staff->save();

    return $user;
}

/**
 * Registers a device the way the scanner app does and returns its plain token.
 */
function deviceToken(Event $event, User $user, string $name = 'Gate A'): string
{
    Sanctum::actingAs($user, ['*']);
    $token = test()->postJson("/api/v1/scanner/events/{$event->id}/devices", ['name' => $name])->assertCreated()->json('token');
    app('auth')->forgetGuards();

    return $token;
}

function scanWith(string $token, string $payload): TestResponse
{
    app('auth')->forgetGuards();

    return test()->withToken($token)->postJson('/api/v1/scanner/scan', ['payload' => $payload]);
}
