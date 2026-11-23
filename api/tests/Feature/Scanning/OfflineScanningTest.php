<?php

use App\Enums\EventRole;
use App\Enums\EventStatus;
use App\Models\Event;
use App\Models\Scan;
use App\Models\Ticket;
use App\Tickets\TicketSigner;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use Laravel\Sanctum\Sanctum;

beforeEach(fn () => Mail::fake());

function syncScans(string $token, array $scans): TestResponse
{
    app('auth')->forgetGuards();

    return test()->withToken($token)->postJson('/api/v1/scanner/sync', ['scans' => $scans]);
}

function offlineScan(string $payload, string $result = 'admitted', ?string $at = null, ?string $id = null): array
{
    return [
        'client_scan_id' => $id ?? (string) Str::uuid(),
        'payload' => $payload,
        'scanned_at' => $at ?? now()->subMinutes(5)->toIso8601String(),
        'offline_result' => $result,
    ];
}

describe('ticket manifest', function () {
    it('gives a device the full ticket list for its own event only', function () {
        $event = Event::factory()->published()->create();
        $other = Event::factory()->published()->create();
        $order = issuedOrder($event, 3);
        issuedOrder($other, 2);
        $token = deviceToken($event, $event->organiser);

        app('auth')->forgetGuards();
        $response = $this->withToken($token)->getJson('/api/v1/scanner/manifest')->assertOk();

        expect($response->json('tickets'))->toHaveCount(3)
            ->and($response->json('full'))->toBeTrue()
            ->and($response->json('tickets.0.holder'))->toBe('Chidi G.')
            ->and($response->json('tickets.0.status'))->toBe('valid')
            ->and($response->json('signing_key.public_key'))->not->toBeEmpty()
            ->and(collect($response->json('tickets'))->pluck('id')->sort()->values()->all())
            ->toBe($order->tickets()->pluck('id')->sort()->values()->all());
        expect(json_encode($response->json()))->not->toContain('Chidi Guest')
            ->not->toContain('@example.com');
    });

    it('sends only changes after a cursor', function () {
        $event = Event::factory()->published()->create();
        $tickets = issuedOrder($event, 3)->tickets()->get();
        $token = deviceToken($event, $event->organiser);
        app('auth')->forgetGuards();
        $cursor = $this->withToken($token)->getJson('/api/v1/scanner/manifest')->json('cursor');

        $this->travel(1)->minutes();
        scanWith($token, app(TicketSigner::class)->payloadFor($tickets[1]))->assertJsonPath('result', 'admitted');

        app('auth')->forgetGuards();
        $delta = $this->withToken($token)->getJson('/api/v1/scanner/manifest?since='.urlencode($cursor))->assertOk();

        expect($delta->json('full'))->toBeFalse()
            ->and($delta->json('tickets'))->toHaveCount(1)
            ->and($delta->json('tickets.0.id'))->toBe($tickets[1]->id)
            ->and($delta->json('tickets.0.status'))->toBe('used')
            ->and($delta->json('tickets.0.used_by'))->toBe('Gate A');
    });

    it('needs a device token', function () {
        $event = Event::factory()->published()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->getJson('/api/v1/scanner/manifest')->assertForbidden();
    });
});

describe('syncing offline scans', function () {
    it('makes offline admits official and keeps the phone time', function () {
        $event = Event::factory()->published()->create(['starts_at' => now()->subHour(), 'ends_at' => now()->addHours(4)]);
        $ticket = issuedOrder($event)->tickets()->first();
        $token = deviceToken($event, $event->organiser);
        $at = now()->subMinutes(7)->startOfSecond();

        syncScans($token, [offlineScan(app(TicketSigner::class)->payloadFor($ticket), at: $at->toIso8601String())])
            ->assertOk()
            ->assertJsonPath('results.0.result', 'admitted')
            ->assertJsonPath('results.0.ticket_id', $ticket->id);

        expect($ticket->fresh()->status)->toBe('used')
            ->and($ticket->fresh()->used_at->equalTo($at))->toBeTrue()
            ->and(Scan::sole()->offline)->toBeTrue();
    });

    it('records the same scan once when a sync is retried', function () {
        $event = Event::factory()->published()->create();
        $ticket = issuedOrder($event)->tickets()->first();
        $token = deviceToken($event, $event->organiser);
        $scan = offlineScan(app(TicketSigner::class)->payloadFor($ticket));

        syncScans($token, [$scan])->assertJsonPath('results.0.result', 'admitted');
        syncScans($token, [$scan])->assertJsonPath('results.0.result', 'admitted');

        expect(Scan::count())->toBe(1);
    });

    it('reports a conflict when two offline phones admitted the same ticket', function () {
        $event = Event::factory()->published()->create();
        $ticket = issuedOrder($event)->tickets()->first();
        $payload = app(TicketSigner::class)->payloadFor($ticket);
        $gateA = deviceToken($event, staffMember($event), 'Gate A');
        $gateB = deviceToken($event, staffMember($event), 'Gate B');

        syncScans($gateA, [offlineScan($payload, at: now()->subMinutes(10)->toIso8601String())])->assertJsonPath('results.0.result', 'admitted');
        syncScans($gateB, [offlineScan($payload, at: now()->subMinutes(8)->toIso8601String())])->assertJsonPath('results.0.result', 'conflict');

        Sanctum::actingAs($event->organiser, ['*']);
        $this->getJson("/api/v1/organiser/events/{$event->id}/scan-conflicts")
            ->assertOk()
            ->assertJsonCount(1, 'data')
            ->assertJsonPath('data.0.first_admitted_by', 'Gate A')
            ->assertJsonPath('data.0.second_admitted_by', 'Gate B')
            ->assertJsonPath('data.0.holder', 'Chidi Guest');
    });

    it('is not a conflict when the phone itself turned the person away', function () {
        $event = Event::factory()->published()->create();
        $ticket = issuedOrder($event)->tickets()->first();
        $payload = app(TicketSigner::class)->payloadFor($ticket);
        $gateA = deviceToken($event, staffMember($event), 'Gate A');
        $gateB = deviceToken($event, staffMember($event), 'Gate B');
        scanWith($gateA, $payload)->assertJsonPath('result', 'admitted');

        syncScans($gateB, [offlineScan($payload, 'already_used')])->assertJsonPath('results.0.result', 'already_used');
    });

    it('is not a conflict when the same phone scanned twice', function () {
        $event = Event::factory()->published()->create();
        $ticket = issuedOrder($event)->tickets()->first();
        $payload = app(TicketSigner::class)->payloadFor($ticket);
        $token = deviceToken($event, $event->organiser);

        syncScans($token, [offlineScan($payload), offlineScan($payload)])
            ->assertJsonPath('results.0.result', 'admitted')
            ->assertJsonPath('results.1.result', 'already_used');
    });

    it('rejects forged, foreign and cancelled-event scans', function () {
        $event = Event::factory()->published()->create();
        $other = Event::factory()->published()->create();
        $foreign = app(TicketSigner::class)->payloadFor(issuedOrder($other)->tickets()->first());
        $own = app(TicketSigner::class)->payloadFor(issuedOrder($event)->tickets()->first());
        $token = deviceToken($event, $event->organiser);

        syncScans($token, [offlineScan('GP1.forged'), offlineScan($foreign)])
            ->assertJsonPath('results.0.result', 'invalid')
            ->assertJsonPath('results.1.result', 'wrong_event');

        Event::whereKey($event->id)->update(['status' => EventStatus::Cancelled]);
        syncScans($token, [offlineScan($own)])->assertJsonPath('results.0.result', 'event_cancelled');
        expect(Ticket::where('status', 'used')->count())->toBe(0);
    });

    it('does not trust phone clocks set in the future or far in the past', function () {
        $event = Event::factory()->published()->create(['starts_at' => now()->subHour(), 'ends_at' => now()->addHours(4)]);
        [$future, $past] = issuedOrder($event, 2)->tickets()->get()->all();
        $signer = app(TicketSigner::class);
        $token = deviceToken($event, $event->organiser);

        syncScans($token, [
            offlineScan($signer->payloadFor($future), at: now()->addYear()->toIso8601String()),
            offlineScan($signer->payloadFor($past), at: now()->subYears(3)->toIso8601String()),
        ])->assertOk();

        expect($future->fresh()->used_at->lte(now()))->toBeTrue()
            ->and($past->fresh()->used_at->gte($event->starts_at->subDay()))->toBeTrue();
    });

    it('never records a future time, even before the event starts', function () {
        $event = Event::factory()->published()->create(['starts_at' => now()->addDays(3), 'ends_at' => now()->addDays(3)->addHours(5)]);
        $ticket = issuedOrder($event)->tickets()->first();
        $token = deviceToken($event, $event->organiser);

        syncScans($token, [offlineScan(app(TicketSigner::class)->payloadFor($ticket))])->assertOk();

        expect($ticket->fresh()->used_at->lte(now()))->toBeTrue();
    });

    it('validates the batch', function () {
        $event = Event::factory()->published()->create();
        $token = deviceToken($event, $event->organiser);
        $id = (string) Str::uuid();

        syncScans($token, [])->assertUnprocessable();
        syncScans($token, [offlineScan('x', id: 'not-a-uuid')])->assertUnprocessable();
        syncScans($token, [offlineScan('x', id: $id), offlineScan('y', id: $id)])->assertUnprocessable();
        syncScans($token, [offlineScan('x', 'made_up_result')])->assertUnprocessable();
        syncScans($token, array_fill(0, 201, offlineScan('x')))->assertUnprocessable();
    });

    it('refuses a client scan id that belongs to another device', function () {
        $event = Event::factory()->published()->create();
        $ticket = issuedOrder($event)->tickets()->first();
        $payload = app(TicketSigner::class)->payloadFor($ticket);
        $gateA = deviceToken($event, staffMember($event), 'Gate A');
        $gateB = deviceToken($event, staffMember($event), 'Gate B');
        $scan = offlineScan($payload);

        syncScans($gateA, [$scan])->assertJsonPath('results.0.result', 'admitted');
        syncScans($gateB, [$scan])->assertJsonPath('results.0.result', 'invalid')->assertJsonPath('results.0.ticket_id', null);
    });

    it('only shows conflicts to owners and managers', function () {
        $event = Event::factory()->published()->create();
        Sanctum::actingAs(staffMember($event, EventRole::Scanner), ['*']);

        $this->getJson("/api/v1/organiser/events/{$event->id}/scan-conflicts")->assertForbidden();
    });
});
