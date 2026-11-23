<?php

namespace App\Enums;

enum OrderStatus: string
{
    case Pending = 'pending';
    case Paid = 'paid';
    case Expired = 'expired';
    case Cancelled = 'cancelled';
    case Failed = 'failed';
    /** Money was taken but tickets could not be issued; a refund is in progress. */
    case RefundPending = 'refund_pending';
    case Refunded = 'refunded';
    /** Paid amount or currency did not match. Nothing issued; a person must look. */
    case NeedsReview = 'needs_review';
}
