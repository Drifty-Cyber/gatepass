<?php

use App\Actions\Checkout\ReserveTickets;
use App\Models\Event;
use App\Models\TicketType;
use Illuminate\Support\Facades\Artisan;
use Illuminate\Support\Str;

it('refuses to run unless explicitly enabled', function () {
    putenv('LOAD_TEST_ENABLED=false');

    $this->artisan('gatepass:load-test prepare')->assertFailed();
    expect(Event::count())->toBe(0);
});

it('prepares an event and checks inventory adds up', function () {
    putenv('LOAD_TEST_ENABLED=true');

    Artisan::call('gatepass:load-test', ['action' => 'prepare', '--capacity' => 3]);
    preg_match('/LOAD_TEST_SLUG=(\S+)/', Artisan::output(), $m);
    $event = Event::where('slug', $m[1])->sole();
    $type = TicketType::where('event_id', $event->id)->sole();
    expect($type->capacity)->toBe(3)->and($type->per_order_limit)->toBe(1);

    app(ReserveTickets::class)($event, 'A', 'a@example.com', [$type->id => 1], Str::random(24));

    $this->artisan('gatepass:load-test check --slug='.$event->slug)->assertSuccessful();

    // Simulate an oversell the database would normally block: the check must catch drift.
    TicketType::whereKey($type->id)->update(['reserved' => 2]);
    $this->artisan('gatepass:load-test check --slug='.$event->slug)->assertFailed();

    putenv('LOAD_TEST_ENABLED');
});
