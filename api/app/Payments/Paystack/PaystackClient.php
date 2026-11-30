<?php

namespace App\Payments\Paystack;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;

class PaystackClient
{
    public function __construct(
        private readonly ?string $secretKey,
        private readonly string $baseUrl,
        private readonly bool $production,
    ) {}

    public static function fromConfig(): self
    {
        return new self(
            config('services.paystack.secret_key'),
            (string) config('services.paystack.base_url'),
            app()->isProduction(),
        );
    }

    /**
     * False when no usable key is set (for example a demo deploy without
     * Paystack keys). Paid checkout is then refused up front instead of
     * holding seats for an order that can never be paid.
     */
    public function isConfigured(): bool
    {
        if (! $this->secretKey) {
            return false;
        }

        return $this->production || str_starts_with($this->secretKey, 'sk_test_');
    }

    /**
     * Starts a hosted checkout and returns the URL to send the buyer to.
     *
     * @param  array<string, scalar>  $metadata
     */
    public function initialize(string $reference, string $email, int $amountKobo, string $currency, string $callbackUrl, array $metadata = []): string
    {
        $response = $this->send(fn (PendingRequest $http) => $http->post('/transaction/initialize', [
            'reference' => $reference,
            'email' => $email,
            'amount' => $amountKobo,
            'currency' => $currency,
            'callback_url' => $callbackUrl,
            'metadata' => $metadata,
        ]));

        $url = $response->json('data.authorization_url');
        if (! $response->successful() || ! $response->json('status') || ! is_string($url)) {
            throw new PaystackException('Paystack initialize failed: '.$this->describe($response));
        }

        // The buyer is redirected here, so refuse anything that is not Paystack's own checkout.
        $host = parse_url($url, PHP_URL_HOST);
        if (parse_url($url, PHP_URL_SCHEME) !== 'https' || ! in_array($host, ['checkout.paystack.com', 'paystack.com'], true)) {
            throw new PaystackException('Paystack returned an unexpected checkout URL host.');
        }

        return $url;
    }

    /**
     * Returns null when Paystack has no transaction with this reference yet.
     */
    public function verify(string $reference): ?VerifiedTransaction
    {
        $response = $this->send(
            fn (PendingRequest $http) => $http->retry(2, 300, throw: false)->get('/transaction/verify/'.rawurlencode($reference)),
        );

        if ($response->status() === 404 || ($response->successful() && $response->json('data') === null)) {
            return null;
        }

        if (! $response->successful() || ! $response->json('status') || ! is_array($response->json('data'))) {
            throw new PaystackException('Paystack verify failed: '.$this->describe($response));
        }

        return VerifiedTransaction::fromApi($response->json('data'));
    }

    /**
     * Asks Paystack to refund a transaction in full. Returns Paystack's refund id.
     */
    public function refund(string $reference, int $amountKobo): ?string
    {
        $response = $this->send(fn (PendingRequest $http) => $http->post('/refund', [
            'transaction' => $reference,
            'amount' => $amountKobo,
        ]));

        if (! $response->successful() || ! $response->json('status')) {
            throw new PaystackException('Paystack refund failed: '.$this->describe($response));
        }

        $id = $response->json('data.id');

        return $id === null ? null : (string) $id;
    }

    /**
     * Paystack signs the raw body with HMAC-SHA512 using the secret key.
     */
    public function validSignature(string $rawBody, ?string $signature): bool
    {
        if (! $this->secretKey || ! is_string($signature) || $signature === '') {
            return false;
        }

        return hash_equals(hash_hmac('sha512', $rawBody, $this->secretKey), strtolower($signature));
    }

    /**
     * @param  callable(PendingRequest): Response  $call
     */
    private function send(callable $call): Response
    {
        $this->assertUsableKey();

        try {
            return $call(
                Http::baseUrl($this->baseUrl)
                    ->withToken((string) $this->secretKey)
                    ->acceptJson()
                    ->asJson()
                    ->connectTimeout(5)
                    ->timeout(15),
            );
        } catch (ConnectionException $e) {
            throw new PaystackException('Could not reach Paystack: '.$e->getMessage(), previous: $e);
        }
    }

    private function assertUsableKey(): void
    {
        if (! $this->secretKey) {
            throw new PaystackException('PAYSTACK_SECRET_KEY is not set.');
        }

        // A live key on a laptop or staging server can move real money.
        if (! $this->production && ! str_starts_with($this->secretKey, 'sk_test_')) {
            throw new PaystackException('Only Paystack test keys (sk_test_...) are allowed outside production.');
        }
    }

    private function describe(Response $response): string
    {
        // Paystack messages are safe to log; never log the request (it holds the key).
        return $response->status().' '.mb_substr((string) $response->json('message', $response->body()), 0, 200);
    }
}
