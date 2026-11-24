<?php

namespace App\Auth;

use App\Mail\VerificationCodeMail;
use App\Models\EmailVerificationCode;
use App\Models\User;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Mail;

/**
 * Six-digit email codes.
 *
 * - Generated with random_int (CSPRNG), stored only as an HMAC.
 * - Valid for 15 minutes, five wrong guesses per code, one live code per user.
 * - Sending and checking are rate-limited per account and per IP in routes.
 */
class EmailVerification
{
    public const TTL_MINUTES = 15;

    public const MAX_ATTEMPTS = 5;

    public function send(User $user): void
    {
        if ($user->email_verified_at) {
            return;
        }

        $code = str_pad((string) random_int(0, 999_999), 6, '0', STR_PAD_LEFT);

        DB::transaction(function () use ($user, $code) {
            // A new code replaces any earlier one.
            EmailVerificationCode::where('user_id', $user->id)->whereNull('consumed_at')->update(['consumed_at' => now()]);

            $row = new EmailVerificationCode;
            $row->user_id = $user->id;
            $row->code_hash = self::hash($user, $code);
            $row->expires_at = now()->addMinutes(self::TTL_MINUTES);
            $row->save();
        });

        Mail::to($user->email)->queue(new VerificationCodeMail($code));
    }

    /**
     * @return 'verified'|'invalid'|'expired'|'too_many_attempts'
     */
    public function verify(User $user, string $code): string
    {
        return DB::transaction(function () use ($user, $code) {
            $row = EmailVerificationCode::where('user_id', $user->id)
                ->whereNull('consumed_at')
                ->latest('id')
                ->lockForUpdate()
                ->first();

            if (! $row || $row->expires_at->isPast()) {
                return 'expired';
            }
            if ($row->attempts >= self::MAX_ATTEMPTS) {
                return 'too_many_attempts';
            }

            if (! hash_equals($row->code_hash, self::hash($user, $code))) {
                $row->increment('attempts');

                return $row->attempts >= self::MAX_ATTEMPTS ? 'too_many_attempts' : 'invalid';
            }

            $row->forceFill(['consumed_at' => now()])->save();
            $user->forceFill(['email_verified_at' => now()])->save();

            return 'verified';
        });
    }

    private static function hash(User $user, string $code): string
    {
        // Bound to the user, so a code for one account is useless on another.
        return hash_hmac('sha256', $user->id.'|'.$code, (string) config('app.key'));
    }
}
