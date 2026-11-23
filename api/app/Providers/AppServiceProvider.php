<?php

namespace App\Providers;

use Illuminate\Cache\RateLimiting\Limit;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\RateLimiter;
use Illuminate\Support\ServiceProvider;
use Illuminate\Validation\Rules\Password;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        //
    }

    public function boot(): void
    {
        Model::shouldBeStrict(! $this->app->isProduction());

        Password::defaults(function () {
            $rule = Password::min(10)->letters()->numbers();

            return $this->app->isProduction() ? $rule->uncompromised() : $rule;
        });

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

        RateLimiter::for('register', fn (Request $request) => Limit::perHour(10)
            ->by('register:ip:'.$request->ip()));
    }
}
