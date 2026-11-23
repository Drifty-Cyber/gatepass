<?php

use App\Enums\EventRole;
use App\Enums\EventStatus;
use App\Models\Event;
use App\Models\EventStaff;
use App\Models\TicketType;
use App\Models\User;
use Illuminate\Database\QueryException;
use Laravel\Sanctum\Sanctum;

function eventPayload(array $overrides = []): array
{
    return array_merge([
        'title' => 'Lagos Tech Fest 2026',
        'description' => 'A day of talks.',
        'venue_name' => 'Landmark Centre',
        'venue_address' => 'Victoria Island, Lagos',
        'starts_at' => now()->addMonth()->toIso8601String(),
        'ends_at' => now()->addMonth()->addHours(8)->toIso8601String(),
        'timezone' => 'Africa/Lagos',
    ], $overrides);
}

function addStaff(Event $event, EventRole $role): User
{
    $user = User::factory()->create();
    $staff = new EventStaff(['user_id' => $user->id, 'role' => $role]);
    $event->staff()->save($staff);

    return $user;
}

describe('creating events', function () {
    it('creates a draft owned by the caller with a random slug', function () {
        $user = User::factory()->create();
        Sanctum::actingAs($user, ['*']);

        $response = $this->postJson('/api/v1/organiser/events', eventPayload())->assertCreated();

        $event = Event::sole();
        expect($event->organiser_id)->toBe($user->id)
            ->and($event->status)->toBe(EventStatus::Draft)
            ->and($event->currency)->toBe('NGN')
            ->and($event->slug)->toMatch('/^lagos-tech-fest-2026-[a-z0-9]{6}$/');
        $response->assertJsonPath('data.my_role', 'owner');
    });

    it('ignores attempts to set protected fields', function () {
        $user = User::factory()->create();
        $other = User::factory()->create();
        Sanctum::actingAs($user, ['*']);

        $this->postJson('/api/v1/organiser/events', eventPayload([
            'organiser_id' => $other->id,
            'status' => 'published',
            'slug' => 'chosen-slug',
            'currency' => 'USD',
        ]))->assertCreated();

        $event = Event::sole();
        expect($event->organiser_id)->toBe($user->id)
            ->and($event->status)->toBe(EventStatus::Draft)
            ->and($event->slug)->not->toBe('chosen-slug')
            ->and($event->currency)->toBe('NGN');
    });

    it('validates dates and timezone', function () {
        Sanctum::actingAs(User::factory()->create(), ['*']);

        $this->postJson('/api/v1/organiser/events', eventPayload([
            'starts_at' => now()->subDay()->toIso8601String(),
            'timezone' => 'Mars/Olympus',
        ]))->assertUnprocessable()->assertJsonValidationErrors(['starts_at', 'timezone']);

        $this->postJson('/api/v1/organiser/events', eventPayload([
            'ends_at' => now()->addMonth()->subHour()->toIso8601String(),
        ]))->assertUnprocessable()->assertJsonValidationErrors(['ends_at']);
    });

    it('requires authentication', function () {
        $this->postJson('/api/v1/organiser/events', eventPayload())->assertUnauthorized();
    });
});

describe('access control', function () {
    it('lists only events the user owns or staffs, with their role', function () {
        $user = User::factory()->create();
        $owned = Event::factory()->for($user, 'organiser')->create();
        $staffed = Event::factory()->create();
        $staffed->staff()->save(new EventStaff(['user_id' => $user->id, 'role' => EventRole::Scanner]));
        Event::factory()->create(); // someone else's

        Sanctum::actingAs($user, ['*']);
        $response = $this->getJson('/api/v1/organiser/events')->assertOk();

        $roles = collect($response->json('data'))->pluck('my_role', 'id');
        expect($roles->all())->toEqualCanonicalizing([$owned->id => 'owner', $staffed->id => 'scanner']);
    });

    it('returns 404, not 403, for events the user has no role on', function () {
        $event = Event::factory()->create();
        Sanctum::actingAs(User::factory()->create(), ['*']);

        $this->getJson("/api/v1/organiser/events/{$event->id}")->assertNotFound();
        $this->patchJson("/api/v1/organiser/events/{$event->id}", ['title' => 'Hijacked'])->assertNotFound();
        $this->deleteJson("/api/v1/organiser/events/{$event->id}")->assertNotFound();
        $this->postJson("/api/v1/organiser/events/{$event->id}/publish")->assertNotFound();
        $this->postJson("/api/v1/organiser/events/{$event->id}/ticket-types", ['name' => 'X', 'price_kobo' => 0, 'capacity' => 1])->assertNotFound();

        expect($event->fresh()->title)->not->toBe('Hijacked');
    });

    it('lets scanners view an event but not change it', function () {
        $event = Event::factory()->create();
        Sanctum::actingAs(addStaff($event, EventRole::Scanner), ['*']);

        $this->getJson("/api/v1/organiser/events/{$event->id}")->assertOk()->assertJsonPath('data.my_role', 'scanner');
        $this->patchJson("/api/v1/organiser/events/{$event->id}", ['title' => 'Changed'])->assertForbidden();
        $this->postJson("/api/v1/organiser/events/{$event->id}/ticket-types", ['name' => 'X', 'price_kobo' => 0, 'capacity' => 1])->assertForbidden();
        $this->getJson("/api/v1/organiser/events/{$event->id}/staff")->assertForbidden();
    });

    it('lets managers edit but not cancel, delete or remove staff', function () {
        $event = Event::factory()->create();
        $scanner = addStaff($event, EventRole::Scanner);
        Sanctum::actingAs(addStaff($event, EventRole::Manager), ['*']);

        $this->patchJson("/api/v1/organiser/events/{$event->id}", ['title' => 'New title'])->assertOk();
        $this->getJson("/api/v1/organiser/events/{$event->id}/staff")->assertOk()->assertJsonCount(2, 'data');
        $this->postJson("/api/v1/organiser/events/{$event->id}/cancel")->assertForbidden();
        $this->deleteJson("/api/v1/organiser/events/{$event->id}")->assertForbidden();
        $this->deleteJson("/api/v1/organiser/events/{$event->id}/staff/{$scanner->id}")->assertForbidden();
    });

    it('lets the owner remove staff', function () {
        $event = Event::factory()->create();
        $scanner = addStaff($event, EventRole::Scanner);
        Sanctum::actingAs($event->organiser, ['*']);

        $this->deleteJson("/api/v1/organiser/events/{$event->id}/staff/{$scanner->id}")->assertNoContent();
        expect($event->roleFor($scanner))->toBeNull();
    });
});

describe('event lifecycle', function () {
    it('needs a ticket type before publishing', function () {
        $event = Event::factory()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/publish")
            ->assertUnprocessable()->assertJsonValidationErrors(['ticket_types']);

        TicketType::factory()->for($event)->create();

        $this->postJson("/api/v1/organiser/events/{$event->id}/publish")
            ->assertOk()->assertJsonPath('data.status', 'published');

        $this->postJson("/api/v1/organiser/events/{$event->id}/publish")->assertUnprocessable();
    });

    it('keeps the end date after the start date on partial updates', function () {
        $event = Event::factory()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->patchJson("/api/v1/organiser/events/{$event->id}", [
            'ends_at' => $event->starts_at->subHour()->toIso8601String(),
        ])->assertUnprocessable()->assertJsonValidationErrors(['ends_at']);
    });

    it('freezes cancelled events', function () {
        $event = Event::factory()->published()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/cancel")->assertOk()->assertJsonPath('data.status', 'cancelled');
        $this->patchJson("/api/v1/organiser/events/{$event->id}", ['title' => 'Back on'])->assertForbidden();
        $this->postJson("/api/v1/organiser/events/{$event->id}/cancel")->assertForbidden();
    });

    it('deletes only drafts without sales', function () {
        $draft = Event::factory()->create();
        $published = Event::factory()->published()->for($draft->organiser, 'organiser')->create();
        $withSales = Event::factory()->for($draft->organiser, 'organiser')->create();
        TicketType::factory()->for($withSales)->create(['sold' => 1]);
        Sanctum::actingAs($draft->organiser, ['*']);

        $this->deleteJson("/api/v1/organiser/events/{$published->id}")->assertForbidden();
        $this->deleteJson("/api/v1/organiser/events/{$withSales->id}")->assertForbidden();
        $this->deleteJson("/api/v1/organiser/events/{$draft->id}")->assertNoContent();

        expect(Event::count())->toBe(2);
    });
});

describe('ticket types', function () {
    it('creates a ticket type', function () {
        $event = Event::factory()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/ticket-types", [
            'name' => 'Early Bird', 'price_kobo' => 500000, 'capacity' => 50, 'per_order_limit' => 4,
        ])->assertCreated()
            ->assertJsonPath('data.remaining', 50)
            ->assertJsonPath('data.sold', 0);
    });

    it('does not let callers set sold or reserved counts', function () {
        $event = Event::factory()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/ticket-types", [
            'name' => 'Regular', 'price_kobo' => 0, 'capacity' => 10, 'sold' => 10, 'reserved' => 5,
        ])->assertCreated();

        $type = TicketType::sole();
        expect($type->sold)->toBe(0)->and($type->reserved)->toBe(0);
    });

    it('will not lower capacity below tickets already sold or reserved', function () {
        $type = TicketType::factory()->create(['capacity' => 100, 'sold' => 30, 'reserved' => 10]);
        Sanctum::actingAs($type->event->organiser, ['*']);

        $this->patchJson("/api/v1/organiser/events/{$type->event_id}/ticket-types/{$type->id}", ['capacity' => 39])
            ->assertUnprocessable()->assertJsonValidationErrors(['capacity']);

        $this->patchJson("/api/v1/organiser/events/{$type->event_id}/ticket-types/{$type->id}", ['capacity' => 40])
            ->assertOk()->assertJsonPath('data.remaining', 0);
    });

    it('is protected against overselling by a database constraint', function () {
        $type = TicketType::factory()->create(['capacity' => 10, 'sold' => 8]);

        expect(fn () => TicketType::whereKey($type->id)->increment('reserved', 3))
            ->toThrow(QueryException::class);
    });

    it('rejects a sales window that ends after the event', function () {
        $event = Event::factory()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/ticket-types", [
            'name' => 'Late', 'price_kobo' => 0, 'capacity' => 10,
            'sales_ends_at' => $event->ends_at->addDay()->toIso8601String(),
        ])->assertUnprocessable()->assertJsonValidationErrors(['sales_ends_at']);
    });

    it('scopes ticket types to their event', function () {
        $mine = Event::factory()->create();
        $foreignType = TicketType::factory()->create(); // belongs to another organiser's event
        Sanctum::actingAs($mine->organiser, ['*']);

        $this->patchJson("/api/v1/organiser/events/{$mine->id}/ticket-types/{$foreignType->id}", ['capacity' => 1])
            ->assertNotFound();
        $this->deleteJson("/api/v1/organiser/events/{$mine->id}/ticket-types/{$foreignType->id}")
            ->assertNotFound();

        expect($foreignType->fresh()->capacity)->toBe(100);
    });

    it('will not delete a ticket type with sales', function () {
        $type = TicketType::factory()->create(['reserved' => 1]);
        Sanctum::actingAs($type->event->organiser, ['*']);

        $this->deleteJson("/api/v1/organiser/events/{$type->event_id}/ticket-types/{$type->id}")
            ->assertUnprocessable();
        expect($type->fresh())->not->toBeNull();
    });
});
