<?php

use App\Enums\EventRole;
use App\Events\EventStatsChanged;
use App\Mail\VerificationCodeMail;
use App\Models\EmailVerificationCode;
use App\Models\Event;
use App\Models\EventStaff;
use App\Models\User;
use App\Tickets\TicketSigner;
use Illuminate\Contracts\Broadcasting\Broadcaster;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event as EventBus;
use Illuminate\Support\Facades\Mail;
use Laravel\Sanctum\Sanctum;

beforeEach(fn () => Mail::fake());

/**
 * Pulls the code out of the queued email, the way a person would read it.
 */
function lastVerificationCode(): string
{
    $code = null;
    Mail::assertQueued(VerificationCodeMail::class, function (VerificationCodeMail $mail) use (&$code) {
        preg_match('/Your Gatepass code: (\d{6})/', $mail->envelope()->subject, $m);
        $code = $m[1] ?? null;

        return true;
    });

    return $code;
}

describe('email verification', function () {
    it('sends a code on sign-up and blocks organiser actions until it is confirmed', function () {
        $token = $this->postJson('/api/v1/auth/register', [
            'name' => 'New Organiser', 'email' => 'new@example.com', 'password' => 'correct-horse-42', 'device_name' => 'web',
        ])->assertCreated()->assertJsonPath('user.email_verified', false)->json('token');

        $code = lastVerificationCode();
        expect($code)->toMatch('/^\d{6}$/');

        $this->withToken($token)->postJson('/api/v1/organiser/events', [
            'title' => 'Blocked', 'venue_name' => 'X', 'starts_at' => now()->addMonth()->toIso8601String(),
            'ends_at' => now()->addMonth()->addHour()->toIso8601String(), 'timezone' => 'Africa/Lagos',
        ])->assertForbidden()->assertJsonPath('code', 'email_unverified');

        $this->withToken($token)->postJson('/api/v1/auth/email/verify', ['code' => $code])->assertOk()->assertJsonPath('status', 'verified');
        $this->withToken($token)->getJson('/api/v1/me')->assertJsonPath('data.email_verified', true);
    });

    it('stores only an HMAC of the code', function () {
        $user = User::factory()->unverified()->create();
        Sanctum::actingAs($user, ['*']);
        $this->postJson('/api/v1/auth/email/send-code')->assertOk();

        $row = DB::table('email_verification_codes')->first();
        expect($row->code_hash)->toMatch('/^[a-f0-9]{64}$/')->not->toBe(lastVerificationCode());
    });

    it('locks a code after five wrong guesses', function () {
        $user = User::factory()->unverified()->create();
        Sanctum::actingAs($user, ['*']);
        $this->postJson('/api/v1/auth/email/send-code');
        $code = lastVerificationCode();
        $wrong = $code === '000000' ? '111111' : '000000';

        foreach (range(1, 4) as $_) {
            $this->postJson('/api/v1/auth/email/verify', ['code' => $wrong])->assertUnprocessable()->assertJsonPath('code', 'code_invalid');
        }
        $this->postJson('/api/v1/auth/email/verify', ['code' => $wrong])->assertTooManyRequests()->assertJsonPath('code', 'code_locked');

        // Even the right code no longer works; a new one must be requested.
        $this->postJson('/api/v1/auth/email/verify', ['code' => $code])->assertTooManyRequests();
        expect($user->fresh()->email_verified_at)->toBeNull();
    });

    it('expires codes after 15 minutes', function () {
        $user = User::factory()->unverified()->create();
        Sanctum::actingAs($user, ['*']);
        $this->postJson('/api/v1/auth/email/send-code');
        $code = lastVerificationCode();

        $this->travel(16)->minutes();

        $this->postJson('/api/v1/auth/email/verify', ['code' => $code])->assertUnprocessable()->assertJsonPath('code', 'code_expired');
    });

    it('invalidates the old code when a new one is sent', function () {
        $user = User::factory()->unverified()->create();
        Sanctum::actingAs($user, ['*']);
        $this->postJson('/api/v1/auth/email/send-code');
        $old = lastVerificationCode();
        Mail::fake();
        $this->postJson('/api/v1/auth/email/send-code');
        $new = lastVerificationCode();

        if ($old !== $new) {
            $this->postJson('/api/v1/auth/email/verify', ['code' => $old])->assertUnprocessable();
        }
        $this->postJson('/api/v1/auth/email/verify', ['code' => $new])->assertOk();
        expect(EmailVerificationCode::whereNull('consumed_at')->count())->toBe(0);
    });

    it('rate limits sending codes', function () {
        Sanctum::actingAs(User::factory()->unverified()->create(), ['*']);

        foreach (range(1, 3) as $_) {
            $this->postJson('/api/v1/auth/email/send-code')->assertOk();
        }
        $this->postJson('/api/v1/auth/email/send-code')->assertTooManyRequests();
    });

    it('does not accept a code for another account', function () {
        $alice = User::factory()->unverified()->create();
        $bob = User::factory()->unverified()->create();
        Sanctum::actingAs($alice, ['*']);
        $this->postJson('/api/v1/auth/email/send-code');
        $aliceCode = lastVerificationCode();

        Sanctum::actingAs($bob, ['*']);
        $this->postJson('/api/v1/auth/email/verify', ['code' => $aliceCode])->assertUnprocessable();
        expect($bob->fresh()->email_verified_at)->toBeNull();
    });

    it('requires a verified email to accept invitations and register scanners', function () {
        $event = Event::factory()->published()->create();
        $unverified = User::factory()->unverified()->create();
        $staff = new EventStaff;
        $staff->event_id = $event->id;
        $staff->user_id = $unverified->id;
        $staff->role = EventRole::Scanner;
        $staff->save();
        Sanctum::actingAs($unverified, ['*']);

        $this->postJson('/api/v1/invitations/accept', ['token' => str_repeat('a', 64)])->assertForbidden()->assertJsonPath('code', 'email_unverified');
        $this->postJson("/api/v1/scanner/events/{$event->id}/devices", ['name' => 'X'])->assertForbidden();
    });
});

describe('event stats and orders', function () {
    it('reports sales, revenue and admissions to owners', function () {
        $event = Event::factory()->published()->create();
        $order = issuedOrder($event, 3);
        $token = deviceToken($event, $event->organiser);
        scanWith($token, app(TicketSigner::class)->payloadFor($order->tickets()->first()));

        Sanctum::actingAs($event->organiser, ['*']);
        $response = $this->getJson("/api/v1/organiser/events/{$event->id}/stats")->assertOk();

        $response->assertJsonPath('totals.sold', 3)
            ->assertJsonPath('totals.admitted', 1)
            ->assertJsonPath('totals.orders_paid', 1)
            ->assertJsonPath('ticket_types.0.admitted', 1)
            ->assertJsonPath('admissions_per_minute.0.admitted', 1);
    });

    it('lists and searches orders, treating search text literally', function () {
        $event = Event::factory()->published()->create();
        $order = issuedOrder($event, 1);
        issuedOrder($event, 1);
        Sanctum::actingAs($event->organiser, ['*']);

        $this->getJson("/api/v1/organiser/events/{$event->id}/orders")->assertOk()->assertJsonCount(2, 'data');
        $this->getJson("/api/v1/organiser/events/{$event->id}/orders?q={$order->reference}")->assertJsonCount(1, 'data')
            ->assertJsonPath('data.0.reference', $order->reference);
        $this->getJson("/api/v1/organiser/events/{$event->id}/orders?q=%25")->assertJsonCount(0, 'data');
        $this->getJson("/api/v1/organiser/events/{$event->id}/orders?status=made_up")->assertUnprocessable();
    });

    it('keeps revenue and buyer details from scanners and strangers', function () {
        $event = Event::factory()->published()->create();
        Sanctum::actingAs(staffMember($event, EventRole::Scanner), ['*']);
        $this->getJson("/api/v1/organiser/events/{$event->id}/stats")->assertForbidden();
        $this->getJson("/api/v1/organiser/events/{$event->id}/orders")->assertForbidden();

        Sanctum::actingAs(User::factory()->create(), ['*']);
        $this->getJson("/api/v1/organiser/events/{$event->id}/stats")->assertNotFound();
    });
});

describe('live updates', function () {
    it('broadcasts new counts when a ticket is admitted or sold', function () {
        EventBus::fake([EventStatsChanged::class]);
        $event = Event::factory()->published()->create();
        $order = issuedOrder($event, 1);
        EventBus::assertDispatched(EventStatsChanged::class, fn ($e) => $e->eventId === $event->id);

        $token = deviceToken($event, $event->organiser);
        scanWith($token, app(TicketSigner::class)->payloadFor($order->tickets()->first()));
        EventBus::assertDispatchedTimes(EventStatsChanged::class, 2);
    });

    it('sends counts only, on a private per-event channel', function () {
        $event = Event::factory()->published()->create();
        issuedOrder($event, 2);

        $broadcast = new EventStatsChanged($event->id);

        expect($broadcast->broadcastOn()->name)->toBe("private-events.{$event->id}.live")
            ->and(array_keys($broadcast->broadcastWith()))->toBe(['event_id', 'admitted', 'issued', 'sold', 'at'])
            ->and($broadcast->broadcastWith()['issued'])->toBe(2);
    });

    it('authorises the live channel for owners and managers only', function () {
        $event = Event::factory()->published()->create();
        $check = fn (User $user) => app(Broadcaster::class)
            ->getChannels()->get('events.{eventId}.live')($user, (string) $event->id);

        expect($check($event->organiser))->toBeTrue()
            ->and($check(staffMember($event, EventRole::Manager)))->toBeTrue()
            ->and($check(staffMember($event, EventRole::Scanner)))->toBeFalse()
            ->and($check(User::factory()->create()))->toBeFalse();
    });
});

describe('security headers', function () {
    it('locks down API responses', function () {
        $this->getJson('/api/v1/events')
            ->assertHeader('X-Content-Type-Options', 'nosniff')
            ->assertHeader('X-Frame-Options', 'DENY')
            ->assertHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
            ->assertHeader('Referrer-Policy', 'no-referrer');
    });
});
