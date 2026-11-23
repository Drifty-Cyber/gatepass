<?php

namespace App\Providers;

use App\Payments\Paystack\PaystackClient;
use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Http\Middleware\TrustProxies;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;
use Illuminate\Validation\Rules\Password;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->singleton(PaystackClient::class, fn () => PaystackClient::fromConfig());
    }

    public function boot(): void
    {
        Model::shouldBeStrict(! $this->app->isProduction());

        Password::defaults(function () {
            $rule = Password::min(10)->letters()->numbers();

            return $this->app->isProduction() ? $rule->uncompromised() : $rule;
        });

        TrustProxies::at(config('gatepass.trusted_proxies'));

        $this->configureRateLimiting();
    }

    private function configureRateLimiting(): void
    {
        RateLimiter::for('api', fn (Request $request) => Limit::perMinute(120)
            ->by('api:'.($request->user()?->id ?: $request->ip())));

        RateLimiter::for('login', function (Request $request) {
            $email = mb_strtolower(trim((string) $request->input('email')));

            return [
                // Account + IP: stops fast guessing from one place.
                Limit::perMinute(5)->by('login:pair:'.sha1($email.'|'.$request->ip())),
                // Account from anywhere: caps distributed guessing against one account.
                Limit::perHour(30)->by('login:account:'.sha1($email)),
                // IP across accounts: caps credential stuffing from one source.
                Limit::perMinute(30)->by('login:ip:'.$request->ip()),
            ];
        });

        RateLimiter::for('public', fn (Request $request) => Limit::perMinute(60)
            ->by('public:'.$request->ip()));

        RateLimiter::for('checkout', function (Request $request) {
            $email = mb_strtolower(trim((string) $request->input('buyer_email')));

            return [
                Limit::perMinute(10)->by('checkout:ip:'.$request->ip()),
                Limit::perMinute(5)->by('checkout:email:'.sha1($email)),
            ];
        });

        RateLimiter::for('order-access', fn (Request $request) => Limit::perMinute(30)
            ->by('order-access:'.$request->ip()));

        // Generous: Paystack can burst, and the signature check is cheap.
        RateLimiter::for('webhooks', fn (Request $request) => Limit::perMinute(600)
            ->by('webhooks:'.$request->ip()));

        RateLimiter::for('invites', fn (Request $request) => Limit::perHour(30)
            ->by('invites:'.$request->user()?->id));

        RateLimiter::for('invite-accept', fn (Request $request) => Limit::perMinute(10)
            ->by('invite-accept:'.$request->user()?->id));

        RateLimiter::for('device-register', fn (Request $request) => Limit::perHour(20)
            ->by('device-register:'.$request->user()?->id));

        // A busy gate scans a ticket every second or two per phone.
        RateLimiter::for('scans', fn (Request $request) => Limit::perMinute(240)
            ->by('scans:'.$request->user()?->currentAccessToken()?->getKey()));

        RateLimiter::for('register', fn (Request $request) => Limit::perHour(10)
            ->by('register:ip:'.$request->ip()));
    }
}
