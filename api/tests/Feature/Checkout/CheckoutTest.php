<?php

use App\Enums\OrderStatus;
use App\Models\Event;
use App\Models\Order;
use App\Models\TicketType;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;

function checkout(Event $event, array $items, array $overrides = [], ?string $key = null): TestResponse
{
    return test()->withHeader('Idempotency-Key', $key ?? Str::random(32))
        ->postJson("/api/v1/events/{$event->slug}/orders", array_merge([
            'buyer_name' => 'Tolu Buyer',
            'buyer_email' => 'Tolu@Example.com',
            'items' => $items,
        ], $overrides));
}

function onSaleEvent(): Event
{
    return Event::factory()->published()->create();
}

describe('reserving tickets', function () {
    it('holds tickets, prices them on the server and returns an access token', function () {
        $event = onSaleEvent();
        $regular = TicketType::factory()->for($event)->create(['price_kobo' => 1000000, 'capacity' => 10]);
        $vip = TicketType::factory()->for($event)->create(['price_kobo' => 5000000, 'capacity' => 5]);

        $response = checkout($event, [
            ['ticket_type_id' => $regular->id, 'quantity' => 2, 'unit_price_kobo' => 1],
            ['ticket_type_id' => $vip->id, 'quantity' => 1],
        ], ['total_kobo' => 1])->assertCreated();

        $response->assertJsonPath('data.status', 'pending')
            ->assertJsonPath('data.total_kobo', 7000000)
            ->assertJsonPath('data.buyer_email', 'tolu@example.com')
            ->assertHeader('Idempotent-Replayed', 'false');
        expect($response->json('data.access_token'))->toMatch('/^[a-f0-9]{64}$/')
            ->and($response->json('data.reference'))->toMatch('/^GP-[2-9A-HJ-NP-Z]{8}$/');

        expect($regular->fresh()->reserved)->toBe(2)
            ->and($vip->fresh()->reserved)->toBe(1)
            ->and(Order::sole()->expires_at->diffInMinutes(now()->addMinutes(15)))->toBeLessThan(1);
    });

    it('is all or nothing when one ticket type is short', function () {
        $event = onSaleEvent();
        $plenty = TicketType::factory()->for($event)->create(['capacity' => 100]);
        $scarce = TicketType::factory()->for($event)->create(['capacity' => 3, 'sold' => 2]);

        checkout($event, [
            ['ticket_type_id' => $plenty->id, 'quantity' => 4],
            ['ticket_type_id' => $scarce->id, 'quantity' => 2],
        ])->assertStatus(409)
            ->assertJsonPath('code', 'sold_out')
            ->assertJsonPath('details.ticket_type_id', $scarce->id)
            ->assertJsonPath('details.remaining', 1);

        expect($plenty->fresh()->reserved)->toBe(0)
            ->and($scarce->fresh()->reserved)->toBe(0)
            ->and(Order::count())->toBe(0);
    });

    it('enforces per-order limits and sales windows', function () {
        $event = onSaleEvent();
        $limited = TicketType::factory()->for($event)->create(['per_order_limit' => 2]);
        $later = TicketType::factory()->for($event)->create(['sales_starts_at' => now()->addDay()]);
        $over = TicketType::factory()->for($event)->create(['sales_starts_at' => now()->subDays(2), 'sales_ends_at' => now()->subDay()]);

        checkout($event, [['ticket_type_id' => $limited->id, 'quantity' => 3]])
            ->assertUnprocessable()->assertJsonPath('code', 'over_per_order_limit');
        checkout($event, [['ticket_type_id' => $later->id, 'quantity' => 1]])
            ->assertStatus(409)->assertJsonPath('code', 'not_on_sale');
        checkout($event, [['ticket_type_id' => $over->id, 'quantity' => 1]])
            ->assertStatus(409)->assertJsonPath('code', 'not_on_sale');
    });

    it('rejects ticket types from another event and duplicate lines', function () {
        $event = onSaleEvent();
        $mine = TicketType::factory()->for($event)->create();
        $foreign = TicketType::factory()->for(onSaleEvent())->create();

        checkout($event, [['ticket_type_id' => $foreign->id, 'quantity' => 1]])
            ->assertUnprocessable()->assertJsonPath('code', 'unknown_ticket_type');
        checkout($event, [
            ['ticket_type_id' => $mine->id, 'quantity' => 1],
            ['ticket_type_id' => $mine->id, 'quantity' => 1],
        ])->assertUnprocessable()->assertJsonValidationErrors(['items.0.ticket_type_id']);

        expect($foreign->fresh()->reserved)->toBe(0);
    });

    it('does not sell tickets for draft or cancelled events', function () {
        $draft = Event::factory()->create();
        TicketType::factory()->for($draft)->create();
        $cancelled = Event::factory()->cancelled()->create();
        $type = TicketType::factory()->for($cancelled)->create();

        checkout($draft, [['ticket_type_id' => $draft->ticketTypes->first()->id, 'quantity' => 1]])->assertNotFound();
        checkout($cancelled, [['ticket_type_id' => $type->id, 'quantity' => 1]])
            ->assertStatus(409)->assertJsonPath('code', 'event_not_on_sale');
    });

    it('limits how many open checkouts one buyer can hold', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create();

        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]])->assertCreated();
        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]])->assertCreated();
        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]])
            ->assertStatus(429)->assertJsonPath('code', 'too_many_open_orders');

        expect($type->fresh()->reserved)->toBe(2);
    });

    it('rate limits checkout attempts per email', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create(['capacity' => 1, 'sold' => 1]);

        foreach (range(1, 5) as $i) {
            $this->withServerVariables(['REMOTE_ADDR' => "10.0.0.{$i}"]);
            checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]])->assertStatus(409);
        }

        $this->withServerVariables(['REMOTE_ADDR' => '10.0.0.99']);
        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]])->assertTooManyRequests();
    });
});

describe('client IP for rate limits', function () {
    it('ignores X-Forwarded-For from untrusted hosts', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create(['capacity' => 1, 'sold' => 1]);
        $this->withServerVariables(['REMOTE_ADDR' => '10.9.9.9']);

        foreach (range(1, 10) as $i) {
            $this->withHeader('X-Forwarded-For', "203.0.113.{$i}");
            checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]], ['buyer_email' => "b{$i}@example.com"])->assertStatus(409);
        }

        $this->withHeader('X-Forwarded-For', '203.0.113.200');
        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]], ['buyer_email' => 'b99@example.com'])->assertTooManyRequests();
    });

    it('gives each buyer their own budget behind the trusted web server', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create(['capacity' => 1, 'sold' => 1]);
        $this->withServerVariables(['REMOTE_ADDR' => '127.0.0.1']);

        foreach (range(1, 12) as $i) {
            $this->withHeader('X-Forwarded-For', "203.0.113.{$i}");
            checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]], ['buyer_email' => "c{$i}@example.com"])->assertStatus(409);
        }
    });
});

describe('idempotency', function () {
    it('requires an Idempotency-Key header', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create();

        $this->postJson("/api/v1/events/{$event->slug}/orders", [
            'buyer_name' => 'Tolu', 'buyer_email' => 'tolu@example.com',
            'items' => [['ticket_type_id' => $type->id, 'quantity' => 1]],
        ])->assertUnprocessable()->assertJsonValidationErrors(['idempotency_key']);
    });

    it('returns the same order when a checkout is retried', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create();
        $items = [['ticket_type_id' => $type->id, 'quantity' => 2]];

        $first = checkout($event, $items, key: 'retry-key-0000000001')->assertCreated();
        $second = checkout($event, $items, key: 'retry-key-0000000001')->assertOk()
            ->assertHeader('Idempotent-Replayed', 'true');

        expect($second->json('data.id'))->toBe($first->json('data.id'))
            ->and($second->json('data.access_token'))->toBe($first->json('data.access_token'))
            ->and($type->fresh()->reserved)->toBe(2)
            ->and(Order::count())->toBe(1);
    });

    it('refuses to reuse a key for a different request', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create();

        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]], key: 'reused-key-000000001')->assertCreated();
        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]], ['buyer_email' => 'someone-else@example.com'], 'reused-key-000000001')
            ->assertStatus(409)->assertJsonPath('code', 'idempotency_key_reused')
            ->assertJsonMissingPath('data');
    });
});

describe('buyer access to orders', function () {
    it('needs the order token to view an order', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create();
        $created = checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]])->json('data');

        $this->getJson("/api/v1/orders/{$created['id']}")->assertNotFound();
        $this->withHeader('X-Order-Token', str_repeat('0', 64))->getJson("/api/v1/orders/{$created['id']}")->assertNotFound();

        $this->withHeader('X-Order-Token', $created['access_token'])->getJson("/api/v1/orders/{$created['id']}")
            ->assertOk()
            ->assertJsonPath('data.reference', $created['reference'])
            ->assertJsonPath('data.items.0.name', $type->name)
            ->assertJsonMissingPath('data.access_token');
    });

    it('lets the buyer cancel and gives the tickets back once', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create();
        $created = checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 3]])->json('data');
        $this->withHeader('X-Order-Token', $created['access_token']);

        $this->postJson("/api/v1/orders/{$created['id']}/cancel")->assertOk()->assertJsonPath('data.status', 'cancelled');
        $this->postJson("/api/v1/orders/{$created['id']}/cancel")->assertOk();

        expect($type->fresh()->reserved)->toBe(0);
    });

    it('shows a lapsed hold as expired before the job runs', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create();
        $created = checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]])->json('data');

        $this->travel(16)->minutes();

        $this->withHeader('X-Order-Token', $created['access_token'])->getJson("/api/v1/orders/{$created['id']}")
            ->assertJsonPath('data.status', 'expired');
    });
});

describe('expiring holds', function () {
    it('releases only holds that have lapsed', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create(['capacity' => 10]);
        $old = checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 3]], ['buyer_email' => 'old@example.com'])->json('data.id');

        $this->travel(10)->minutes();
        $fresh = checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 2]], ['buyer_email' => 'new@example.com'])->json('data.id');

        $this->travel(6)->minutes();
        $this->artisan('gatepass:expire-reservations')->assertSuccessful();

        expect(Order::find($old)->status)->toBe(OrderStatus::Expired)
            ->and(Order::find($fresh)->status)->toBe(OrderStatus::Pending)
            ->and($type->fresh()->reserved)->toBe(2);

        $this->artisan('gatepass:expire-reservations')->assertSuccessful();
        expect($type->fresh()->reserved)->toBe(2);
    });

    it('puts released stock back on sale', function () {
        $event = onSaleEvent();
        $type = TicketType::factory()->for($event)->create(['capacity' => 2]);
        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 2]], ['buyer_email' => 'first@example.com'])->assertCreated();
        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 1]], ['buyer_email' => 'second@example.com'])->assertStatus(409);

        $this->travel(16)->minutes();
        $this->artisan('gatepass:expire-reservations');

        checkout($event, [['ticket_type_id' => $type->id, 'quantity' => 2]], ['buyer_email' => 'second@example.com'])->assertCreated();
    });
});
