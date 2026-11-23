<?php

use Illuminate\Support\Facades\Schedule;

Schedule::command('gatepass:expire-reservations')
    ->everyMinute()
    ->withoutOverlapping()
    ->onOneServer();
