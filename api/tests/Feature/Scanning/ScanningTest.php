<?php

use App\Actions\Checkout\ReserveTickets;
use App\Actions\Payments\ConfirmPayment;
use App\Enums\EventRole;
use App\Enums\EventStatus;
use App\Mail\StaffInvited;
use App\Models\Event;
use App\Models\EventSigningKey;
use App\Models\EventStaff;
use App\Models\Order;
use App\Models\Scan;
use App\Models\ScannerDevice;
use App\Models\StaffInvitation;
use App\Models\Ticket;
use App\Models\TicketType;
use App\Models\User;
use App\Tickets\TicketSigner;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;
use Laravel\Sanctum\PersonalAccessToken;
use Laravel\Sanctum\Sanctum;

beforeEach(fn () => Mail::fake());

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

describe('ticket signatures', function () {
    it('accepts genuine payloads and rejects any change', function () {
        $event = Event::factory()->published()->create();
        $ticket = issuedOrder($event)->tickets()->first();
        $signer = app(TicketSigner::class);
        $payload = $signer->payloadFor($ticket);

        expect($payload)->toMatch('/^GP1\.[A-Za-z0-9_-]{22}\.\d+\.[a-z0-9]{10}\.[A-Za-z0-9_-]{86}$/')
            ->and($signer->verify($payload))->toBe(['ticket_id' => $ticket->id, 'event_id' => $event->id]);

        $parts = explode('.', $payload);
        $otherTicket = $parts;
        $otherTicket[1] = strrev($parts[1]);
        $otherEvent = $parts;
        $otherEvent[2] = (string) ($event->id + 1);
        $badSig = $parts;
        $badSig[4] = str_repeat('A', 86);

        expect($signer->verify(implode('.', $otherTicket)))->toBeNull()
            ->and($signer->verify(implode('.', $otherEvent)))->toBeNull()
            ->and($signer->verify(implode('.', $badSig)))->toBeNull()
            ->and($signer->verify('not a ticket'))->toBeNull()
            ->and($signer->verify(str_repeat('x', 5000)))->toBeNull();
    });

    it('uses a separate key for each event', function () {
        $eventA = Event::factory()->published()->create();
        $eventB = Event::factory()->published()->create();
        $signer = app(TicketSigner::class);
        $ticketA = issuedOrder($eventA)->tickets()->first();
        $signer->keyFor($eventB->id);

        // Re-label a genuine event A payload as event B, keeping A's signature.
        $parts = explode('.', $signer->payloadFor($ticketA));
        $parts[2] = (string) $eventB->id;
        $parts[3] = EventSigningKey::where('event_id', $eventB->id)->value('key_id');

        expect($signer->verify(implode('.', $parts)))->toBeNull();
    });

    it('stores the private key encrypted', function () {
        $event = Event::factory()->published()->create();
        $key = app(TicketSigner::class)->keyFor($event->id);
        $raw = DB::table('event_signing_keys')->where('id', $key->id)->value('secret_key');

        expect($raw)->not->toBe($key->secret_key)
            ->and(strlen(base64_decode($key->secret_key)))->toBe(SODIUM_CRYPTO_SIGN_SECRETKEYBYTES)
            ->and($key->toArray())->not->toHaveKey('secret_key');
    });

    it('gives the buyer a QR payload for each ticket', function () {
        $event = Event::factory()->published()->create();
        $order = issuedOrder($event, 2);

        $tickets = $this->withHeader('X-Order-Token', $order->access_token)
            ->getJson("/api/v1/orders/{$order->id}")->json('data.tickets');

        expect($tickets)->toHaveCount(2);
        foreach ($tickets as $ticket) {
            expect(app(TicketSigner::class)->verify($ticket['qr_payload'])['ticket_id'])->toBe($ticket['id']);
        }
    });
});

describe('scanner devices', function () {
    it('gives staff a narrow device token that expires after the event', function () {
        $event = Event::factory()->published()->create();
        $scanner = staffMember($event);
        Sanctum::actingAs($scanner, ['*']);

        $response = $this->postJson("/api/v1/scanner/events/{$event->id}/devices", ['name' => 'Gate A'])->assertCreated();

        $token = PersonalAccessToken::findToken($response->json('token'));
        expect($token->abilities)->toBe(["scan:{$event->id}"])
            ->and($token->expires_at->equalTo($event->ends_at->addHours(12)))->toBeTrue()
            ->and($response->json('signing_key.public_key'))->toBe(EventSigningKey::where('event_id', $event->id)->value('public_key'))
            ->and($response->json())->not->toHaveKey('signing_key.secret_key');
    });

    it('refuses people without a role, drafts and finished events', function () {
        $published = Event::factory()->published()->create();
        $draft = Event::factory()->create();
        $finished = Event::factory()->published()->create(['starts_at' => now()->subDays(3), 'ends_at' => now()->subDays(2)]);
        Sanctum::actingAs(User::factory()->create(), ['*']);
        $this->postJson("/api/v1/scanner/events/{$published->id}/devices", ['name' => 'X'])->assertNotFound();

        Sanctum::actingAs($draft->organiser, ['*']);
        $this->postJson("/api/v1/scanner/events/{$draft->id}/devices", ['name' => 'X'])->assertUnprocessable();

        Sanctum::actingAs($finished->organiser, ['*']);
        $this->postJson("/api/v1/scanner/events/{$finished->id}/devices", ['name' => 'X'])->assertUnprocessable();
    });

    it('keeps device tokens out of organiser endpoints', function () {
        $event = Event::factory()->published()->create();
        $token = deviceToken($event, $event->organiser);

        $this->withToken($token)->getJson('/api/v1/organiser/events')->assertForbidden();
        $this->withToken($token)->patchJson("/api/v1/organiser/events/{$event->id}", ['title' => 'Hacked'])->assertForbidden();
        $this->withToken($token)->postJson("/api/v1/scanner/events/{$event->id}/devices", ['name' => 'Another'])->assertForbidden();

        expect($event->fresh()->title)->not->toBe('Hacked');
    });

    it('does not let a login token scan', function () {
        $event = Event::factory()->published()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson('/api/v1/scanner/scan', ['payload' => 'x'])->assertForbidden()->assertJsonPath('code', 'device_not_registered');
    });
});

describe('scanning at the gate', function () {
    it('admits a ticket once and reports who scanned it first', function () {
        $event = Event::factory()->published()->create();
        $ticket = issuedOrder($event)->tickets()->first();
        $payload = app(TicketSigner::class)->payloadFor($ticket);
        $gateA = deviceToken($event, staffMember($event), 'Gate A');
        $gateB = deviceToken($event, staffMember($event), 'Gate B');

        scanWith($gateA, $payload)->assertOk()
            ->assertJsonPath('result', 'admitted')
            ->assertJsonPath('ticket.type', 'Regular')
            ->assertJsonPath('ticket.holder', 'Chidi Guest');

        scanWith($gateB, $payload)->assertOk()
            ->assertJsonPath('result', 'already_used')
            ->assertJsonPath('used_by', 'Gate A');

        expect($ticket->fresh()->status)->toBe('used')
            ->and(Scan::pluck('result')->all())->toBe(['admitted', 'already_used']);
    });

    it('rejects forged tickets and tickets for other events', function () {
        $event = Event::factory()->published()->create();
        $other = Event::factory()->published()->create();
        $otherPayload = app(TicketSigner::class)->payloadFor(issuedOrder($other)->tickets()->first());
        $token = deviceToken($event, $event->organiser);

        scanWith($token, 'GP1.'.str_repeat('A', 22).'.'.$event->id.'.abcdefghij.'.str_repeat('B', 86))->assertJsonPath('result', 'invalid');
        scanWith($token, $otherPayload)->assertJsonPath('result', 'wrong_event');

        expect(Ticket::where('status', 'used')->count())->toBe(0);
    });

    it('refuses void tickets and cancelled events', function () {
        $event = Event::factory()->published()->create();
        [$voided, $live] = issuedOrder($event, 2)->tickets()->get()->all();
        Ticket::whereKey($voided->id)->update(['status' => 'void']);
        $signer = app(TicketSigner::class);
        $token = deviceToken($event, $event->organiser);

        scanWith($token, $signer->payloadFor($voided))->assertJsonPath('result', 'void');

        Event::whereKey($event->id)->update(['status' => EventStatus::Cancelled]);
        scanWith($token, $signer->payloadFor($live))->assertJsonPath('result', 'event_cancelled');
        expect($live->fresh()->status)->toBe('valid');
    });

    it('stops a removed staff member at their next scan', function () {
        $event = Event::factory()->published()->create();
        $payload = app(TicketSigner::class)->payloadFor(issuedOrder($event)->tickets()->first());
        $scanner = staffMember($event);
        $token = deviceToken($event, $scanner);

        Sanctum::actingAs($event->organiser, ['*']);
        $this->deleteJson("/api/v1/organiser/events/{$event->id}/staff/{$scanner->id}")->assertNoContent();

        scanWith($token, $payload)->assertUnauthorized();
        expect(ScannerDevice::sole()->revoked_at)->not->toBeNull();
    });

    it('re-checks the role on every scan', function () {
        $event = Event::factory()->published()->create();
        $payload = app(TicketSigner::class)->payloadFor(issuedOrder($event)->tickets()->first());
        $scanner = staffMember($event);
        $token = deviceToken($event, $scanner);

        EventStaff::where('user_id', $scanner->id)->delete(); // role gone, token untouched

        scanWith($token, $payload)->assertForbidden()->assertJsonPath('code', 'not_staff');
    });

    it('lets a device sign itself out', function () {
        $event = Event::factory()->published()->create();
        $token = deviceToken($event, $event->organiser);

        $this->withToken($token)->postJson('/api/v1/scanner/sign-out')->assertOk();

        scanWith($token, 'x')->assertUnauthorized();
    });

    it('reports live counts to the scanner', function () {
        $event = Event::factory()->published()->create();
        $order = issuedOrder($event, 3);
        $token = deviceToken($event, $event->organiser);
        scanWith($token, app(TicketSigner::class)->payloadFor($order->tickets()->first()));

        app('auth')->forgetGuards();
        $this->withToken($token)->getJson('/api/v1/scanner/me')
            ->assertOk()
            ->assertJsonPath('stats.admitted', 1)
            ->assertJsonPath('stats.issued', 3)
            ->assertJsonPath('stats.scanned_by_this_device', 1);
    });
});

describe('staff invitations', function () {
    it('emails an invitation and stores only a hash of the token', function () {
        $event = Event::factory()->published()->create();
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/invitations", ['email' => 'Gate@Example.com', 'role' => 'scanner'])
            ->assertCreated()->assertJsonPath('data.email', 'gate@example.com');

        $invitation = StaffInvitation::sole();
        expect($invitation->token_hash)->toMatch('/^[a-f0-9]{64}$/');
        Mail::assertQueued(StaffInvited::class, function (StaffInvited $mail) use ($invitation) {
            $html = $mail->render();
            preg_match('/invitations\/accept#t=([a-f0-9]{64})/', $html, $m);

            return isset($m[1]) && hash('sha256', $m[1]) === $invitation->token_hash && ! str_contains($html, 'accept?');
        });
    });

    it('only lets the owner invite', function () {
        $event = Event::factory()->published()->create();
        Sanctum::actingAs(staffMember($event, EventRole::Manager), ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/invitations", ['email' => 'x@example.com', 'role' => 'scanner'])->assertForbidden();
    });

    it('adds the invited person as staff, once, and only for the invited email', function () {
        $event = Event::factory()->published()->create();
        $invitee = User::factory()->create(['email' => 'gate@example.com']);
        $stranger = User::factory()->create();
        Sanctum::actingAs($event->organiser, ['*']);
        $this->postJson("/api/v1/organiser/events/{$event->id}/invitations", ['email' => 'gate@example.com', 'role' => 'scanner']);
        $token = null;
        Mail::assertQueued(StaffInvited::class, function (StaffInvited $mail) use (&$token) {
            preg_match('/#t=([a-f0-9]{64})/', $mail->render(), $m);
            $token = $m[1];

            return true;
        });

        Sanctum::actingAs($stranger, ['*']);
        $this->postJson('/api/v1/invitations/accept', ['token' => $token])->assertForbidden()->assertJsonPath('code', 'invitation_wrong_account');

        Sanctum::actingAs($invitee, ['*']);
        $this->postJson('/api/v1/invitations/accept', ['token' => $token])->assertOk()->assertJsonPath('data.role', 'scanner');
        $this->postJson('/api/v1/invitations/accept', ['token' => $token])->assertNotFound();

        expect($event->roleFor($invitee))->toBe(EventRole::Scanner)
            ->and($event->roleFor($stranger))->toBeNull();
    });

    it('rejects expired and replaced invitations', function () {
        $event = Event::factory()->published()->create();
        User::factory()->create(['email' => 'gate@example.com']);
        Sanctum::actingAs($event->organiser, ['*']);
        $this->postJson("/api/v1/organiser/events/{$event->id}/invitations", ['email' => 'gate@example.com', 'role' => 'scanner']);
        $this->postJson("/api/v1/organiser/events/{$event->id}/invitations", ['email' => 'gate@example.com', 'role' => 'manager']);

        expect(StaffInvitation::whereNull('revoked_at')->count())->toBe(1);

        $this->travel(8)->days();
        $this->getJson("/api/v1/organiser/events/{$event->id}/invitations")->assertJsonCount(0, 'data');
    });

    it('does not invite someone who already has a role', function () {
        $event = Event::factory()->published()->create();
        $existing = staffMember($event);
        Sanctum::actingAs($event->organiser, ['*']);

        $this->postJson("/api/v1/organiser/events/{$event->id}/invitations", ['email' => $existing->email, 'role' => 'manager'])
            ->assertUnprocessable()->assertJsonValidationErrors(['email']);
    });
});
