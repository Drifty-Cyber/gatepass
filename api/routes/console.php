<?php

use Illuminate\Support\Facades\Schedule;

Schedule::command('gatepass:expire-reservations')
    ->everyMinute()
    ->withoutOverlapping()
    ->onOneServer();

Schedule::command('gatepass:reconcile-payments')
    ->everyFiveMinutes()
    ->withoutOverlapping()
    ->onOneServer();
