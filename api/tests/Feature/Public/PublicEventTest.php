<?php

use App\Models\Event;
use App\Models\TicketType;

it('hides draft events from the public', function () {
    $event = Event::factory()->create();

    $this->getJson("/api/v1/events/{$event->slug}")->assertNotFound();
    $this->getJson('/api/v1/events')->assertOk()->assertJsonCount(0, 'data');
});

it('shows a published event without internal numbers', function () {
    $event = Event::factory()->published()->create();
    TicketType::factory()->for($event)->create(['name' => 'Regular', 'capacity' => 500, 'sold' => 100]);

    $response = $this->getJson("/api/v1/events/{$event->slug}")->assertOk();

    $response->assertJsonPath('data.title', $event->title)
        ->assertJsonPath('data.organiser_name', $event->organiser->name)
        ->assertJsonPath('data.ticket_types.0.sales_state', 'on_sale')
        ->assertJsonPath('data.ticket_types.0.remaining', null)
        ->assertJsonMissingPath('data.id')
        ->assertJsonMissingPath('data.ticket_types.0.sold')
        ->assertJsonMissingPath('data.ticket_types.0.capacity')
        ->assertJsonMissingPath('data.ticket_types.0.reserved');
});

it('shows the remaining count only when stock is low', function () {
    $event = Event::factory()->published()->create();
    TicketType::factory()->for($event)->create(['capacity' => 100, 'sold' => 90, 'reserved' => 3, 'per_order_limit' => 10]);

    $this->getJson("/api/v1/events/{$event->slug}")
        ->assertJsonPath('data.ticket_types.0.remaining', 7)
        ->assertJsonPath('data.ticket_types.0.max_per_order', 7);
});

it('reports sold out, not started and ended states', function () {
    $event = Event::factory()->published()->create();
    TicketType::factory()->for($event)->create(['capacity' => 10, 'sold' => 10, 'sort_order' => 1]);
    TicketType::factory()->for($event)->create(['sales_starts_at' => now()->addDay(), 'sort_order' => 2]);
    TicketType::factory()->for($event)->create([
        'sales_starts_at' => now()->subDays(3), 'sales_ends_at' => now()->subDay(), 'sort_order' => 3,
    ]);

    $states = collect($this->getJson("/api/v1/events/{$event->slug}")->json('data.ticket_types'))->pluck('sales_state');

    expect($states->all())->toBe(['sold_out', 'not_started', 'ended']);
});

it('shows cancelled events as cancelled', function () {
    $event = Event::factory()->cancelled()->create();
    TicketType::factory()->for($event)->create();

    $this->getJson("/api/v1/events/{$event->slug}")
        ->assertOk()
        ->assertJsonPath('data.status', 'cancelled')
        ->assertJsonPath('data.ticket_types.0.sales_state', 'cancelled');
});

it('lists only published upcoming events', function () {
    $upcoming = Event::factory()->published()->create();
    Event::factory()->published()->create(['starts_at' => now()->subDays(2), 'ends_at' => now()->subDay()]);
    Event::factory()->cancelled()->create();
    Event::factory()->create();

    $this->getJson('/api/v1/events')
        ->assertOk()
        ->assertJsonCount(1, 'data')
        ->assertJsonPath('data.0.slug', $upcoming->slug);
});

it('rejects malformed slugs before touching the database', function () {
    $this->getJson('/api/v1/events/'.str_repeat('a', 81))->assertNotFound();
    $this->getJson('/api/v1/events/DROP%20TABLE')->assertNotFound();
});
