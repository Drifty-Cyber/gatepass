<?php

use App\Http\Controllers\Api\V1\Auth\AuthController;
use App\Http\Controllers\Api\V1\Organiser\EventController as OrganiserEventController;
use App\Http\Controllers\Api\V1\Organiser\EventStaffController;
use App\Http\Controllers\Api\V1\Organiser\TicketTypeController;
use App\Http\Controllers\Api\V1\Public\EventController as PublicEventController;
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

    Route::middleware(['auth:sanctum', 'throttle:api'])->group(function () {
        Route::post('auth/logout', [AuthController::class, 'logout'])->name('auth.logout');
        Route::get('me', [AuthController::class, 'me'])->name('me');

        Route::prefix('organiser')->name('organiser.')->group(function () {
            Route::apiResource('events', OrganiserEventController::class);
            Route::post('events/{event}/publish', [OrganiserEventController::class, 'publish'])->name('events.publish');
            Route::post('events/{event}/cancel', [OrganiserEventController::class, 'cancel'])->name('events.cancel');

            Route::scopeBindings()->group(function () {
                Route::apiResource('events.ticket-types', TicketTypeController::class)
                    ->only(['store', 'update', 'destroy'])
                    ->parameters(['ticket-types' => 'ticketType']);
            });

            Route::get('events/{event}/staff', [EventStaffController::class, 'index'])->name('events.staff.index');
            Route::delete('events/{event}/staff/{user}', [EventStaffController::class, 'destroy'])->name('events.staff.destroy');
        });
    });
});
