<?php

use App\Http\Controllers\Api\V1\Auth\AuthController;
use App\Http\Controllers\Api\V1\Checkout\OrderController;
use App\Http\Controllers\Api\V1\Checkout\PaymentController;
use App\Http\Controllers\Api\V1\Organiser\EventController as OrganiserEventController;
use App\Http\Controllers\Api\V1\Organiser\EventInsightsController;
use App\Http\Controllers\Api\V1\Organiser\EventStaffController;
use App\Http\Controllers\Api\V1\Organiser\ScanReportController;
use App\Http\Controllers\Api\V1\Organiser\StaffInvitationController;
use App\Http\Controllers\Api\V1\Organiser\TicketTypeController;
use App\Http\Controllers\Api\V1\Public\EventController as PublicEventController;
use App\Http\Controllers\Api\V1\Scanner\ScannerController;
use App\Http\Controllers\Api\V1\Webhooks\PaystackWebhookController;
use Illuminate\Support\Facades\Route;

Route::prefix('v1')->name('v1.')->group(function () {
    Route::post('auth/register', [AuthController::class, 'register'])
        ->middleware('throttle:register')->name('auth.register');
    Route::post('auth/login', [AuthController::class, 'login'])
        ->middleware('throttle:login')->name('auth.login');

    Route::middleware('throttle:public')->group(function () {
        Route::get('events', [PublicEventController::class, 'index'])->name('events.index');
        Route::get('events/{slug}', [PublicEventController::class, 'show'])
            ->where('slug', '[a-z0-9-]{1,80}')->name('events.show');
    });

    Route::post('events/{slug}/orders', [OrderController::class, 'store'])
        ->where('slug', '[a-z0-9-]{1,80}')
        ->middleware('throttle:checkout')->name('orders.store');

    Route::middleware('throttle:order-access')->group(function () {
        Route::get('orders/{order}', [OrderController::class, 'show'])->whereUuid('order')->name('orders.show');
        Route::post('orders/{order}/cancel', [OrderController::class, 'cancel'])->whereUuid('order')->name('orders.cancel');
        Route::post('orders/{order}/pay', [PaymentController::class, 'start'])->whereUuid('order')->name('orders.pay');
        Route::post('orders/{order}/verify', [PaymentController::class, 'verify'])->whereUuid('order')->name('orders.verify');
    });

    // Signed by Paystack; no session or token auth.
    Route::post('webhooks/paystack', PaystackWebhookController::class)
        ->middleware('throttle:webhooks')->name('webhooks.paystack');

    Route::middleware(['auth:sanctum', 'throttle:api'])->group(function () {
        Route::post('auth/logout', [AuthController::class, 'logout'])->name('auth.logout');
        Route::get('me', [AuthController::class, 'me'])->name('me');

        Route::middleware('abilities:*')->group(function () {
            Route::post('auth/email/send-code', [AuthController::class, 'sendVerificationCode'])
                ->middleware('throttle:email-code-send')->name('auth.email.send-code');
            Route::post('auth/email/verify', [AuthController::class, 'verifyEmail'])
                ->middleware('throttle:email-code-verify')->name('auth.email.verify');
        });

        // Scanner device tokens cannot reach anything below this line, and
        // granting access needs a confirmed email.
        Route::middleware(['abilities:*', 'verified.email'])->group(function () {
            Route::post('invitations/accept', [StaffInvitationController::class, 'accept'])
                ->middleware('throttle:invite-accept')->name('invitations.accept');
            Route::post('scanner/events/{event}/devices', [ScannerController::class, 'registerDevice'])
                ->middleware('throttle:device-register')->name('scanner.devices.store');
        });

        Route::middleware(['scanner.device', 'throttle:scans'])->prefix('scanner')->name('scanner.')->group(function () {
            Route::get('me', [ScannerController::class, 'me'])->name('me');
            Route::post('scan', [ScannerController::class, 'scan'])->name('scan');
            Route::get('manifest', [ScannerController::class, 'manifest'])->name('manifest');
            Route::post('sync', [ScannerController::class, 'sync'])->name('sync');
            Route::post('sign-out', [ScannerController::class, 'signOut'])->name('sign-out');
        });

        Route::middleware('abilities:*')->prefix('organiser')->name('organiser.')->group(function () {
            Route::post('events', [OrganiserEventController::class, 'store'])
                ->middleware(['verified.email', 'throttle:event-create'])->name('events.store');
            Route::apiResource('events', OrganiserEventController::class)->except(['store']);
            Route::get('events/{event}/stats', [EventInsightsController::class, 'stats'])->name('events.stats');
            Route::get('events/{event}/orders', [EventInsightsController::class, 'orders'])->name('events.orders');
            Route::post('events/{event}/publish', [OrganiserEventController::class, 'publish'])->name('events.publish');
            Route::post('events/{event}/cancel', [OrganiserEventController::class, 'cancel'])->name('events.cancel');

            Route::scopeBindings()->group(function () {
                Route::apiResource('events.ticket-types', TicketTypeController::class)
                    ->only(['store', 'update', 'destroy'])
                    ->parameters(['ticket-types' => 'ticketType']);
            });

            Route::get('events/{event}/staff', [EventStaffController::class, 'index'])->name('events.staff.index');
            Route::delete('events/{event}/staff/{user}', [EventStaffController::class, 'destroy'])->name('events.staff.destroy');

            Route::get('events/{event}/scan-conflicts', [ScanReportController::class, 'conflicts'])->name('events.scan-conflicts');

            Route::get('events/{event}/invitations', [StaffInvitationController::class, 'index'])->name('events.invitations.index');
            Route::post('events/{event}/invitations', [StaffInvitationController::class, 'store'])
                ->middleware(['verified.email', 'throttle:invites'])->name('events.invitations.store');
            Route::delete('events/{event}/invitations/{invitation}', [StaffInvitationController::class, 'destroy'])
                ->scopeBindings()->name('events.invitations.destroy');
        });
    });
});
