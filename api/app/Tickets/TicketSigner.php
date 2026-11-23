<?php

namespace App\Tickets;

use App\Models\EventSigningKey;
use App\Models\Ticket;
use Illuminate\Support\Str;

/**
 * Signs and checks the text inside ticket QR codes.
 *
 * Format: GP1.<ticket id>.<event id>.<key id>.<signature>
 *   - ticket id: the UUID's 16 bytes, base64url (22 chars)
 *   - signature: Ed25519 over everything before it (86 chars)
 *
 * Each event has its own key pair. The public key is handed to scanners so
 * they can reject forged tickets with no network (M5); only the server can
 * create valid ones. A signature proves a ticket is genuine, not that it is
 * unused: that is what the atomic status change at the gate is for.
 */
class TicketSigner
{
    private const VERSION = 'GP1';

    public function keyFor(int $eventId): EventSigningKey
    {
        $existing = EventSigningKey::where('event_id', $eventId)->first();
        if ($existing) {
            return $existing;
        }

        $pair = sodium_crypto_sign_keypair();
        $secret = sodium_crypto_sign_secretkey($pair);
        $public = sodium_crypto_sign_publickey($pair);

        // Two first scans can race to create the key; the unique index keeps one.
        $key = new EventSigningKey;
        $key->event_id = $eventId;
        $key->key_id = Str::lower(Str::random(10));
        $key->public_key = base64_encode($public);
        $key->secret_key = base64_encode($secret);
        EventSigningKey::insertOrIgnore([
            'event_id' => $key->event_id,
            'key_id' => $key->key_id,
            'public_key' => $key->public_key,
            'secret_key' => $key->getAttributes()['secret_key'],
            'created_at' => now(),
            'updated_at' => now(),
        ]);
        sodium_memzero($secret);
        sodium_memzero($pair);

        return EventSigningKey::where('event_id', $eventId)->firstOrFail();
    }

    public function payloadFor(Ticket $ticket): string
    {
        $key = $this->keyFor($ticket->event_id);
        $message = implode('.', [self::VERSION, self::encodeUuid($ticket->id), $ticket->event_id, $key->key_id]);

        $secret = base64_decode($key->secret_key, true);
        $signature = sodium_crypto_sign_detached($message, $secret);
        sodium_memzero($secret);

        return $message.'.'.self::base64url($signature);
    }

    /**
     * Returns the ticket id and event id if the payload is genuine, null otherwise.
     *
     * @return array{ticket_id: string, event_id: int}|null
     */
    public function verify(string $payload): ?array
    {
        if (strlen($payload) > 200 || ! preg_match('/^GP1\.([A-Za-z0-9_-]{22})\.(\d{1,12})\.([a-z0-9]{10})\.([A-Za-z0-9_-]{86})$/', $payload, $m)) {
            return null;
        }

        [, $ticketPart, $eventPart, $keyId, $signaturePart] = $m;

        $key = EventSigningKey::where('key_id', $keyId)->first();
        if (! $key || (string) $key->event_id !== $eventPart) {
            return null;
        }

        $signature = self::base64urlDecode($signaturePart);
        $publicKey = base64_decode($key->public_key, true);
        $message = implode('.', [self::VERSION, $ticketPart, $eventPart, $keyId]);

        if ($signature === null || $publicKey === false || ! sodium_crypto_sign_verify_detached($signature, $message, $publicKey)) {
            return null;
        }

        $ticketId = self::decodeUuid($ticketPart);

        return $ticketId ? ['ticket_id' => $ticketId, 'event_id' => (int) $eventPart] : null;
    }

    private static function encodeUuid(string $uuid): string
    {
        return self::base64url(hex2bin(str_replace('-', '', $uuid)));
    }

    private static function decodeUuid(string $encoded): ?string
    {
        $bytes = self::base64urlDecode($encoded);
        if ($bytes === null || strlen($bytes) !== 16) {
            return null;
        }

        $hex = bin2hex($bytes);

        return substr($hex, 0, 8).'-'.substr($hex, 8, 4).'-'.substr($hex, 12, 4).'-'.substr($hex, 16, 4).'-'.substr($hex, 20);
    }

    private static function base64url(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    private static function base64urlDecode(string $value): ?string
    {
        $decoded = base64_decode(strtr($value, '-_', '+/'), true);

        return $decoded === false ? null : $decoded;
    }
}
