<?php

namespace App\Http\Controllers\Api\V1\Auth;

use App\Auth\EmailVerification;
use App\Http\Controllers\Controller;
use App\Http\Requests\Auth\LoginRequest;
use App\Http\Requests\Auth\RegisterRequest;
use App\Http\Resources\UserResource;
use App\Models\User;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\Hash;
use Illuminate\Validation\ValidationException;

class AuthController extends Controller
{
    public function register(RegisterRequest $request, EmailVerification $verification): JsonResponse
    {
        $user = User::create($request->safe()->only(['name', 'email', 'password']));
        $verification->send($user);

        return $this->tokenResponse($user, $request->validated('device_name'), Response::HTTP_CREATED);
    }

    public function login(LoginRequest $request): JsonResponse
    {
        $user = User::where('email', $request->validated('email'))->first();

        // Always run a hash check so response time does not reveal whether the email exists.
        $passwordOk = Hash::check(
            $request->validated('password'),
            $user?->password ?? self::dummyHash(),
        );

        if (! $user || ! $passwordOk) {
            throw ValidationException::withMessages([
                'email' => __('auth.failed'),
            ]);
        }

        return $this->tokenResponse($user, $request->validated('device_name'));
    }

    public function logout(Request $request): Response
    {
        $request->user()->currentAccessToken()->delete();

        return response()->noContent();
    }

    public function me(Request $request): UserResource
    {
        return new UserResource($request->user());
    }

    public function sendVerificationCode(Request $request, EmailVerification $verification): JsonResponse
    {
        if ($request->user()->email_verified_at) {
            return response()->json(['status' => 'already_verified']);
        }

        $verification->send($request->user());

        return response()->json(['status' => 'sent']);
    }

    public function verifyEmail(Request $request, EmailVerification $verification): JsonResponse
    {
        $data = $request->validate(['code' => ['required', 'string', 'regex:/^\d{6}$/']]);

        if ($request->user()->email_verified_at) {
            return response()->json(['status' => 'verified']);
        }

        $result = $verification->verify($request->user(), $data['code']);

        return match ($result) {
            'verified' => response()->json(['status' => 'verified']),
            'invalid' => response()->json(['message' => 'That code is not right.', 'code' => 'code_invalid'], 422),
            'too_many_attempts' => response()->json(['message' => 'Too many wrong codes. Request a new one.', 'code' => 'code_locked'], 429),
            default => response()->json(['message' => 'That code has expired. Request a new one.', 'code' => 'code_expired'], 422),
        };
    }

    private function tokenResponse(User $user, string $deviceName, int $status = Response::HTTP_OK): JsonResponse
    {
        $expiresAt = now()->addMinutes((int) config('sanctum.expiration'));
        $token = $user->createToken($deviceName, ['*'], $expiresAt);

        return response()->json([
            'token' => $token->plainTextToken,
            'token_type' => 'Bearer',
            'expires_at' => $expiresAt->toIso8601String(),
            'user' => new UserResource($user),
        ], $status);
    }

    private static function dummyHash(): string
    {
        static $hash = null;

        return $hash ??= Hash::make('gatepass-timing-equaliser');
    }
}
