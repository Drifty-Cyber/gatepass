<?php

namespace App\Http\Controllers\Api\V1\Checkout;

use App\Actions\Checkout\ReleaseReservation;
use App\Actions\Checkout\ReserveTickets;
use App\Enums\OrderStatus;
use App\Exceptions\CheckoutException;
use App\Http\Controllers\Controller;
use App\Http\Requests\Checkout\StoreOrderRequest;
use App\Http\Resources\Checkout\OrderResource;
use App\Models\Event;
use App\Models\Order;
use App\Models\TicketType;
use App\Payments\Paystack\PaystackClient;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * Guest checkout. Buyers have no account: the order's access token, sent in
 * the X-Order-Token header, is what proves they own it.
 */
class OrderController extends Controller
{
    public function store(StoreOrderRequest $request, string $slug, ReserveTickets $reserve, PaystackClient $paystack): JsonResponse
    {
        $event = Event::publiclyVisible()->where('slug', $slug)->firstOrFail();

        // Without Paystack keys a paid order could never be paid, so do not
        // hold seats for it. Free tickets still work.
        if (! $paystack->isConfigured() && TicketType::where('event_id', $event->id)
            ->whereIn('id', array_keys($request->quantities()))
            ->where('price_kobo', '>', 0)
            ->exists()) {
            throw new CheckoutException('Checkout is unavailable right now: online payments are not set up for this site.', 'payments_unavailable', 503);
        }

        $result = $reserve(
            $event,
            $request->validated('buyer_name'),
            $request->validated('buyer_email'),
            $request->quantities(),
            (string) $request->header('Idempotency-Key'),
        );

        return (new OrderResource($this->loadForDisplay($result->order)))
            ->withAccessToken()
            ->response()
            ->setStatusCode($result->replayed ? 200 : 201)
            ->header('Idempotent-Replayed', $result->replayed ? 'true' : 'false');
    }

    public function show(Request $request, Order $order): OrderResource
    {
        $this->assertOwner($request, $order);

        return new OrderResource($this->loadForDisplay($order));
    }

    public function cancel(Request $request, Order $order, ReleaseReservation $release): OrderResource
    {
        $this->assertOwner($request, $order);

        if (! $release($order, OrderStatus::Cancelled) && $order->status !== OrderStatus::Cancelled) {
            throw new CheckoutException('This order can no longer be cancelled.', 'order_not_pending', 409);
        }

        return new OrderResource($this->loadForDisplay($order));
    }

    /**
     * A wrong or missing token gets the same 404 as an unknown order.
     */
    private function assertOwner(Request $request, Order $order): void
    {
        abort_unless($order->tokenMatches($request->header('X-Order-Token')), 404);
    }

    private function loadForDisplay(Order $order): Order
    {
        return $order->load(OrderResource::RELATIONS);
    }
}
