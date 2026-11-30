<?php

use App\Actions\Checkout\ReleaseReservation;
use App\Actions\Checkout\ReserveTickets;
use App\Actions\Payments\ConfirmPayment;
use App\Enums\EventStatus;
use App\Enums\OrderStatus;
use App\Enums\PaymentStatus;
use App\Jobs\ProcessRefund;
use App\Mail\TicketsIssued;
use App\Models\Event;
use App\Models\Order;
use App\Models\Payment;
use App\Models\Refund;
use App\Models\Ticket;
use App\Models\TicketType;
use App\Models\WebhookEvent;
use App\Payments\Paystack\PaystackClient;
use App\Payments\Paystack\PaystackException;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Mail;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Str;
use Illuminate\Testing\TestResponse;

const TEST_SECRET = 'sk_test_gatepass_fake_key';

beforeEach(function () {
    config(['services.paystack.secret_key' => TEST_SECRET, 'services.paystack.webhook_ips' => []]);
    Mail::fake();
});

/**
 * @return array{0: Order, 1: TicketType}
 */
function heldOrder(int $quantity = 2, int $price = 1_000_000, int $capacity = 10): array
{
    $event = Event::factory()->published()->create();
    $type = TicketType::factory()->for($event)->create(['price_kobo' => $price, 'capacity' => $capacity]);
    $order = app(ReserveTickets::class)($event, 'Ada Buyer', 'ada@example.com', [$type->id => $quantity], Str::random(24))->order;

    return [$order, $type];
}

function fakeInitialize(): void
{
    Http::fake(['api.paystack.co/transaction/initialize' => Http::response([
        'status' => true,
        'data' => ['authorization_url' => 'https://checkout.paystack.com/abc123', 'access_code' => 'abc123', 'reference' => 'x'],
    ])]);
}

function fakeVerify(Order $order, array $overrides = []): void
{
    Http::fake(['api.paystack.co/transaction/verify/*' => Http::response([
        'status' => true,
        'message' => 'Verification successful',
        'data' => array_merge([
            'id' => 4099260516,
            'status' => 'success',
            'reference' => $order->reference,
            'amount' => $order->total_kobo,
            'currency' => 'NGN',
            'channel' => 'card',
            'paid_at' => now()->toIso8601String(),
        ], $overrides),
    ])]);
}

function startedPayment(Order $order): Payment
{
    fakeInitialize();
    test()->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/pay")->assertOk();

    return Payment::where('order_id', $order->id)->sole();
}

function signedWebhook(array $payload): TestResponse
{
    $body = json_encode($payload);

    return test()->call('POST', '/api/v1/webhooks/paystack', [], [], [], [
        'CONTENT_TYPE' => 'application/json',
        'HTTP_X_PAYSTACK_SIGNATURE' => hash_hmac('sha512', $body, TEST_SECRET),
    ], $body);
}

describe('starting a payment', function () {
    it('initialises one Paystack transaction and reuses it on repeat clicks', function () {
        [$order] = heldOrder();
        fakeInitialize();
        $this->withHeader('X-Order-Token', $order->access_token);

        $first = $this->postJson("/api/v1/orders/{$order->id}/pay")->assertOk();
        $second = $this->postJson("/api/v1/orders/{$order->id}/pay")->assertOk();

        expect($first->json('authorization_url'))->toBe('https://checkout.paystack.com/abc123')
            ->and($second->json('authorization_url'))->toBe($first->json('authorization_url'));
        Http::assertSentCount(1);
        Http::assertSent(fn ($request) => $request['reference'] === $order->reference
            && $request['amount'] === 2_000_000
            && $request['callback_url'] === config('gatepass.web_url')."/orders/{$order->id}/return"
            && $request->hasHeader('Authorization', 'Bearer '.TEST_SECRET));
    });

    it('gives the buyer time on Paystack by extending a nearly lapsed hold', function () {
        [$order] = heldOrder();
        $this->travel(13)->minutes();

        startedPayment($order);

        expect($order->fresh()->expires_at->gt(now()->addMinutes(9)))->toBeTrue();
    });

    it('lets the buyer retry when Paystack is down', function () {
        [$order] = heldOrder();
        Http::fake(['api.paystack.co/*' => Http::response(['status' => false, 'message' => 'Down'], 500)]);

        $this->withHeader('X-Order-Token', $order->access_token)
            ->postJson("/api/v1/orders/{$order->id}/pay")
            ->assertStatus(502)->assertJsonPath('code', 'payment_provider_unavailable');

        expect(Payment::count())->toBe(0);
    });

    it('refuses to redirect buyers anywhere but Paystack', function () {
        [$order] = heldOrder();
        Http::fake(['api.paystack.co/transaction/initialize' => Http::response([
            'status' => true, 'data' => ['authorization_url' => 'https://evil.example.com/pay'],
        ])]);

        $this->withHeader('X-Order-Token', $order->access_token)
            ->postJson("/api/v1/orders/{$order->id}/pay")->assertStatus(502);
    });

    it('refuses expired holds and cancelled events', function () {
        [$expired] = heldOrder();
        [$cancelledEventOrder] = heldOrder();
        Event::whereKey($cancelledEventOrder->event_id)->update(['status' => EventStatus::Cancelled]);
        $this->travel(16)->minutes();

        $this->withHeader('X-Order-Token', $expired->access_token)
            ->postJson("/api/v1/orders/{$expired->id}/pay")->assertStatus(409)->assertJsonPath('code', 'order_not_payable');
    });

    it('needs the order token', function () {
        [$order] = heldOrder();

        $this->postJson("/api/v1/orders/{$order->id}/pay")->assertNotFound();
        $this->withHeader('X-Order-Token', str_repeat('a', 64))->postJson("/api/v1/orders/{$order->id}/verify")->assertNotFound();
    });

    it('confirms free orders without Paystack', function () {
        [$order, $type] = heldOrder(quantity: 3, price: 0);
        Http::fake();

        $this->withHeader('X-Order-Token', $order->access_token)
            ->postJson("/api/v1/orders/{$order->id}/pay")
            ->assertOk()->assertJsonPath('authorization_url', null)->assertJsonPath('order.status', 'paid');

        Http::assertNothingSent();
        expect(Ticket::where('order_id', $order->id)->count())->toBe(3)
            ->and($type->fresh()->sold)->toBe(3)->and($type->fresh()->reserved)->toBe(0);
        Mail::assertQueued(TicketsIssued::class);
    });

    it('will not run with a live key outside production', function () {
        config(['services.paystack.secret_key' => 'sk_live_real_money']);
        app()->forgetInstance(PaystackClient::class);
        [$order] = heldOrder();
        Http::fake();

        $this->withHeader('X-Order-Token', $order->access_token)
            ->postJson("/api/v1/orders/{$order->id}/pay")
            ->assertStatus(503)->assertJsonPath('code', 'payments_unavailable');
        Http::assertNothingSent();
    });

    it('says checkout is unavailable without a key, and holds no seats for paid tickets', function () {
        config(['services.paystack.secret_key' => null]);
        app()->forgetInstance(PaystackClient::class);
        Http::fake();
        $event = Event::factory()->published()->create();
        $paid = TicketType::factory()->for($event)->create(['price_kobo' => 500000, 'capacity' => 5]);
        $free = TicketType::factory()->for($event)->create(['price_kobo' => 0, 'capacity' => 5]);

        $this->getJson("/api/v1/events/{$event->slug}")->assertOk()->assertJsonPath('data.payments_available', false);

        $order = fn (int $typeId) => $this->withHeader('Idempotency-Key', Str::random(32))
            ->postJson("/api/v1/events/{$event->slug}/orders", [
                'buyer_name' => 'Ada', 'buyer_email' => 'ada@example.com',
                'items' => [['ticket_type_id' => $typeId, 'quantity' => 1]],
            ]);

        $order($paid->id)->assertStatus(503)->assertJsonPath('code', 'payments_unavailable');
        expect($paid->fresh()->reserved)->toBe(0);

        // Free tickets do not need Paystack.
        $order($free->id)->assertCreated();
        Http::assertNothingSent();
    });

    it('skips reconciliation without a key', function () {
        config(['services.paystack.secret_key' => null]);
        app()->forgetInstance(PaystackClient::class);
        Http::fake();

        $this->artisan('gatepass:reconcile-payments')->assertSuccessful();
        Http::assertNothingSent();
    });
});

describe('confirming a payment', function () {
    it('issues tickets once when the buyer returns from Paystack', function () {
        [$order, $type] = heldOrder(quantity: 2);
        startedPayment($order);
        fakeVerify($order);
        $this->withHeader('X-Order-Token', $order->access_token);

        $this->postJson("/api/v1/orders/{$order->id}/verify")
            ->assertOk()
            ->assertJsonPath('data.status', 'paid')
            ->assertJsonPath('data.payment_status', 'success')
            ->assertJsonCount(2, 'data.tickets');
        $this->postJson("/api/v1/orders/{$order->id}/verify")->assertOk();

        expect(Ticket::where('order_id', $order->id)->count())->toBe(2)
            ->and($type->fresh()->sold)->toBe(2)
            ->and($type->fresh()->reserved)->toBe(0);
        Mail::assertQueuedCount(1);
    });

    it('issues nothing when the amount paid does not match', function () {
        [$order, $type] = heldOrder(quantity: 2);
        startedPayment($order);
        fakeVerify($order, ['amount' => 100]);

        $this->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/verify")
            ->assertJsonPath('data.status', 'needs_review');

        expect(Ticket::count())->toBe(0)
            ->and($type->fresh()->reserved)->toBe(0)
            ->and($type->fresh()->sold)->toBe(0);
        Mail::assertNothingQueued();
    });

    it('leaves the hold alone when Paystack says the charge failed', function () {
        [$order, $type] = heldOrder();
        $payment = startedPayment($order);
        fakeVerify($order, ['status' => 'failed']);

        $this->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/verify")
            ->assertJsonPath('data.status', 'pending');

        expect($payment->fresh()->status)->toBe(PaymentStatus::Failed)
            ->and($type->fresh()->reserved)->toBe(2);
    });

    it('still issues tickets for a late payment when stock is left', function () {
        [$order, $type] = heldOrder(quantity: 2, capacity: 10);
        startedPayment($order);
        app(ReleaseReservation::class)($order, OrderStatus::Expired);
        expect($type->fresh()->reserved)->toBe(0);

        fakeVerify($order);
        $this->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/verify")
            ->assertJsonPath('data.status', 'paid');

        expect($type->fresh()->sold)->toBe(2)->and(Ticket::count())->toBe(2);
    });

    it('refunds a late payment when the tickets have gone', function () {
        Queue::fake([ProcessRefund::class]);
        [$order, $type] = heldOrder(quantity: 2, capacity: 2);
        startedPayment($order);
        app(ReleaseReservation::class)($order, OrderStatus::Expired);
        TicketType::whereKey($type->id)->update(['sold' => 2]); // someone else bought them

        fakeVerify($order);
        $this->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/verify")
            ->assertJsonPath('data.status', 'refund_pending');

        expect(Ticket::count())->toBe(0)
            ->and($type->fresh()->sold)->toBe(2)
            ->and(Refund::sole()->reason)->toBe('sold_out_after_hold_expired');
        Queue::assertPushed(ProcessRefund::class);
    });

    it('refunds payments for an event that was cancelled meanwhile', function () {
        Queue::fake([ProcessRefund::class]);
        [$order, $type] = heldOrder();
        startedPayment($order);
        Event::whereKey($order->event_id)->update(['status' => EventStatus::Cancelled]);

        fakeVerify($order);
        $this->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/verify")
            ->assertJsonPath('data.status', 'refund_pending');

        expect($type->fresh()->reserved)->toBe(0)->and(Refund::sole()->reason)->toBe('event_cancelled');
    });

    it('submits refunds to Paystack and retries failures', function () {
        Queue::fake([ProcessRefund::class]);
        [$order] = heldOrder();
        $payment = startedPayment($order);
        Event::whereKey($order->event_id)->update(['status' => EventStatus::Cancelled]);
        fakeVerify($order);
        $this->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/verify");
        $refund = Refund::sole();

        Http::fake(['api.paystack.co/refund' => Http::sequence()
            ->push(['status' => false, 'message' => 'Try later'], 500)
            ->push(['status' => true, 'data' => ['id' => 777]])]);

        expect(fn () => (new ProcessRefund($refund->id))->handle(app(PaystackClient::class)))
            ->toThrow(PaystackException::class);
        expect($refund->fresh()->status)->toBe('failed');

        (new ProcessRefund($refund->id))->handle(app(PaystackClient::class));
        expect($refund->fresh()->status)->toBe('submitted')
            ->and($refund->fresh()->provider_refund_id)->toBe('777')
            ->and($refund->fresh()->attempts)->toBe(2);
        Http::assertSent(fn ($r) => str_ends_with($r->url(), '/refund') && $r['transaction'] === $payment->reference);
    });
});

describe('webhooks', function () {
    it('rejects unsigned or wrongly signed webhooks without storing them', function () {
        $body = json_encode(['event' => 'charge.success', 'data' => ['reference' => 'GP-X']]);

        $this->call('POST', '/api/v1/webhooks/paystack', [], [], [], ['CONTENT_TYPE' => 'application/json'], $body)->assertUnauthorized();
        $this->call('POST', '/api/v1/webhooks/paystack', [], [], [], [
            'CONTENT_TYPE' => 'application/json',
            'HTTP_X_PAYSTACK_SIGNATURE' => hash_hmac('sha512', $body, 'sk_test_wrong'),
        ], $body)->assertUnauthorized();

        expect(WebhookEvent::count())->toBe(0);
    });

    it('issues tickets from charge.success after checking with Paystack', function () {
        [$order] = heldOrder();
        startedPayment($order);
        fakeVerify($order);

        signedWebhook(['event' => 'charge.success', 'data' => ['reference' => $order->reference, 'amount' => $order->total_kobo]])
            ->assertOk();

        expect($order->fresh()->status)->toBe(OrderStatus::Paid)
            ->and(WebhookEvent::sole()->processed_at)->not->toBeNull();
        Http::assertSent(fn ($r) => str_contains($r->url(), '/transaction/verify/'.$order->reference));
    });

    it('stores a retried webhook once', function () {
        [$order] = heldOrder();
        startedPayment($order);
        fakeVerify($order);
        $payload = ['event' => 'charge.success', 'data' => ['reference' => $order->reference]];

        signedWebhook($payload)->assertOk();
        signedWebhook($payload)->assertOk();

        expect(WebhookEvent::count())->toBe(1)->and(Ticket::count())->toBe(2);
    });

    it('does not trust the webhook body over Paystack verify', function () {
        [$order] = heldOrder();
        startedPayment($order);
        fakeVerify($order, ['status' => 'abandoned']);

        signedWebhook(['event' => 'charge.success', 'data' => ['reference' => $order->reference, 'status' => 'success']])->assertOk();

        expect($order->fresh()->status)->toBe(OrderStatus::Pending)->and(Ticket::count())->toBe(0);
    });

    it('can be limited to Paystack IP addresses', function () {
        config(['services.paystack.webhook_ips' => ['52.31.139.75']]);

        signedWebhook(['event' => 'charge.success', 'data' => ['reference' => 'GP-X']])->assertForbidden();
    });

    it('marks the order refunded when Paystack confirms the refund', function () {
        Queue::fake([ProcessRefund::class]);
        [$order] = heldOrder();
        startedPayment($order);
        Event::whereKey($order->event_id)->update(['status' => EventStatus::Cancelled]);
        fakeVerify($order);
        $this->withHeader('X-Order-Token', $order->access_token)->postJson("/api/v1/orders/{$order->id}/verify");

        signedWebhook(['event' => 'refund.processed', 'data' => ['transaction_reference' => $order->reference, 'status' => 'processed']])->assertOk();

        expect($order->fresh()->status)->toBe(OrderStatus::Refunded)
            ->and(Refund::sole()->status)->toBe('processed');
    });
});

describe('reconciliation', function () {
    it('finds payments whose webhook never arrived', function () {
        [$old] = heldOrder();
        [$recent] = heldOrder();
        startedPayment($old);
        $this->travel(5)->minutes();
        startedPayment($recent);
        fakeVerify($old);

        $this->artisan('gatepass:reconcile-payments')->assertSuccessful();

        expect($old->fresh()->status)->toBe(OrderStatus::Paid)
            ->and($recent->fresh()->status)->toBe(OrderStatus::Pending);
    });
});

describe('tickets email', function () {
    it('lists the tickets and links back with the token in the URL fragment', function () {
        [$order] = heldOrder(quantity: 2, price: 0);
        app(ConfirmPayment::class)->confirmFree($order);

        $html = (new TicketsIssued($order->id))->render();

        expect($html)->toContain($order->reference)
            ->toContain('/orders/'.$order->id.'/claim#t='.$order->access_token)
            ->not->toContain('claim?')
            ->not->toContain('?t=');
    });
});
