<?php

namespace App\Enums;

enum PaymentStatus: string
{
    /** Row claimed, Paystack call in flight. Stops double-initialising. */
    case Initializing = 'initializing';
    case Initialized = 'initialized';
    case Success = 'success';
    case Failed = 'failed';
    case Abandoned = 'abandoned';
}
