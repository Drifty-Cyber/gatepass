<?php

namespace App\Http\Controllers\Api\V1\Checkout;

use App\Actions\Payments\StartPayment;
use App\Actions\Payments\VerifyPayment;
use App\Exceptions\CheckoutException;
use App\Http\Controllers\Controller;
use App\Http\Resources\Checkout\OrderResource;
use App\Models\Order;
use App\Payments\Paystack\PaystackException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;

class PaymentController extends Controller
{
    public function start(Request $request, Order $order, StartPayment $start): JsonResponse
    {
        $this->assertOwner($request, $order);

        $url = $start($order);

        return response()->json([
            'authorization_url' => $url,
            'order' => new OrderResource($order->fresh()->load(OrderResource::RELATIONS)),
        ]);
    }

    /**
     * Called when the buyer comes back from Paystack. The redirect itself
     * proves nothing (anyone can visit the return URL), so this asks Paystack.
     */
    public function verify(Request $request, Order $order, VerifyPayment $verify): OrderResource
    {
        $this->assertOwner($request, $order);

        if ($order->payment) {
            try {
                $verify($order->payment);
            } catch (PaystackException $e) {
                Log::warning('Verify on return failed; webhook or reconciliation will catch up.', ['order_id' => $order->id]);

                throw new CheckoutException('We could not confirm your payment yet. Refresh in a minute.', 'verification_pending', 503);
            }
        }

        return new OrderResource($order->fresh()->load(OrderResource::RELATIONS));
    }

    private function assertOwner(Request $request, Order $order): void
    {
        abort_unless($order->tokenMatches($request->header('X-Order-Token')), 404);
    }
}
