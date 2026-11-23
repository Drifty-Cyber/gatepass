<?php

namespace App\Http\Controllers\Api\V1\Webhooks;

use App\Http\Controllers\Controller;
use App\Jobs\ProcessPaystackWebhook;
use App\Models\WebhookEvent;
use App\Payments\Paystack\PaystackClient;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Log;

/**
 * Accepts Paystack webhooks. Checks the signature, stores the event once
 * (Paystack retries until it gets a 200) and hands it to a queued job so
 * Paystack is answered quickly.
 */
class PaystackWebhookController extends Controller
{
    private const MAX_BODY_BYTES = 100_000;

    public function __invoke(Request $request, PaystackClient $paystack): JsonResponse
    {
        $raw = $request->getContent();

        if (strlen($raw) > self::MAX_BODY_BYTES) {
            return response()->json(['message' => 'Payload too large.'], 413);
        }

        $allowedIps = config('services.paystack.webhook_ips');
        if ($allowedIps !== [] && ! in_array($request->ip(), $allowedIps, true)) {
            Log::warning('Paystack webhook from unexpected IP', ['ip' => $request->ip()]);

            return response()->json(['message' => 'Forbidden.'], 403);
        }

        if (! $paystack->validSignature($raw, $request->header('X-Paystack-Signature'))) {
            Log::warning('Paystack webhook with invalid signature', ['ip' => $request->ip()]);

            return response()->json(['message' => 'Invalid signature.'], 401);
        }

        $payload = json_decode($raw, true);
        if (! is_array($payload) || ! is_string($payload['event'] ?? null) || ! is_array($payload['data'] ?? null)) {
            return response()->json(['message' => 'Malformed payload.'], 400);
        }

        $inserted = WebhookEvent::insertOrIgnore([
            'provider' => 'paystack',
            'event_type' => mb_substr($payload['event'], 0, 60),
            'body_hash' => hash('sha256', $raw),
            'payload' => json_encode($payload),
            'created_at' => now(),
            'updated_at' => now(),
        ]);

        if ($inserted === 1) {
            $event = WebhookEvent::where('body_hash', hash('sha256', $raw))->firstOrFail();
            ProcessPaystackWebhook::dispatch($event->id);
        }

        return response()->json(['status' => 'ok']);
    }
}
