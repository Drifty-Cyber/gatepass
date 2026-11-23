<?php

use App\Models\User;
use Laravel\Sanctum\PersonalAccessToken;

function registerPayload(array $overrides = []): array
{
    return array_merge([
        'name' => 'Ada Organiser',
        'email' => 'Ada@Example.com',
        'password' => 'correct-horse-42',
        'device_name' => 'web',
    ], $overrides);
}

it('registers an organiser and returns an expiring token', function () {
    $response = $this->postJson('/api/v1/auth/register', registerPayload());

    $response->assertCreated()
        ->assertJsonStructure(['token', 'token_type', 'expires_at', 'user' => ['id', 'name', 'email']])
        ->assertJsonMissingPath('user.password');

    expect(User::first()->email)->toBe('ada@example.com');
    expect(PersonalAccessToken::first()->expires_at)->not->toBeNull();
});

it('rejects weak passwords and duplicate emails', function () {
    User::factory()->create(['email' => 'ada@example.com']);

    $this->postJson('/api/v1/auth/register', registerPayload(['password' => 'short']))
        ->assertUnprocessable()->assertJsonValidationErrors(['password', 'email']);
});

it('logs in with valid credentials', function () {
    User::factory()->create(['email' => 'ada@example.com', 'password' => 'correct-horse-42']);

    $this->postJson('/api/v1/auth/login', [
        'email' => 'ADA@example.com',
        'password' => 'correct-horse-42',
        'device_name' => 'web',
    ])->assertOk()->assertJsonStructure(['token', 'expires_at']);
});

it('returns the same error for a wrong password and an unknown email', function () {
    User::factory()->create(['email' => 'ada@example.com', 'password' => 'correct-horse-42']);

    $wrongPassword = $this->postJson('/api/v1/auth/login', [
        'email' => 'ada@example.com', 'password' => 'nope-nope-1', 'device_name' => 'web',
    ]);
    $unknownEmail = $this->postJson('/api/v1/auth/login', [
        'email' => 'ghost@example.com', 'password' => 'nope-nope-1', 'device_name' => 'web',
    ]);

    $wrongPassword->assertUnprocessable();
    $unknownEmail->assertUnprocessable();
    expect($wrongPassword->json('errors'))->toBe($unknownEmail->json('errors'));
});

it('locks out repeated login attempts against one account', function () {
    User::factory()->create(['email' => 'ada@example.com', 'password' => 'correct-horse-42']);

    foreach (range(1, 5) as $_) {
        $this->postJson('/api/v1/auth/login', [
            'email' => 'ada@example.com', 'password' => 'wrong-guess-1', 'device_name' => 'web',
        ])->assertUnprocessable();
    }

    // Even the correct password is refused once the limit is hit.
    $this->postJson('/api/v1/auth/login', [
        'email' => 'ada@example.com', 'password' => 'correct-horse-42', 'device_name' => 'web',
    ])->assertTooManyRequests();
});

it('caps guesses against one account across many IPs', function () {
    User::factory()->create(['email' => 'ada@example.com', 'password' => 'correct-horse-42']);

    foreach (range(1, 30) as $i) {
        $this->withServerVariables(['REMOTE_ADDR' => "10.0.0.{$i}"])
            ->postJson('/api/v1/auth/login', [
                'email' => 'ada@example.com', 'password' => 'wrong-guess-1', 'device_name' => 'web',
            ])->assertUnprocessable();
    }

    $this->withServerVariables(['REMOTE_ADDR' => '10.0.1.1'])
        ->postJson('/api/v1/auth/login', [
            'email' => 'ada@example.com', 'password' => 'wrong-guess-1', 'device_name' => 'web',
        ])->assertTooManyRequests();
});

it('requires a token for protected routes', function () {
    $this->getJson('/api/v1/me')->assertUnauthorized();
});

it('returns the current user and revokes the token on logout', function () {
    $token = $this->postJson('/api/v1/auth/register', registerPayload())->json('token');

    $this->withToken($token)->getJson('/api/v1/me')
        ->assertOk()->assertJsonPath('data.email', 'ada@example.com');

    $this->withToken($token)->postJson('/api/v1/auth/logout')->assertNoContent();

    expect(PersonalAccessToken::count())->toBe(0);
    $this->app['auth']->forgetGuards();
    $this->withToken($token)->getJson('/api/v1/me')->assertUnauthorized();
});

it('rejects expired tokens', function () {
    $token = $this->postJson('/api/v1/auth/register', registerPayload())->json('token');

    $this->travel(8)->days();
    $this->app['auth']->forgetGuards();

    $this->withToken($token)->getJson('/api/v1/me')->assertUnauthorized();
});
