<?php

namespace App\Actions\Payments;

enum ConfirmOutcome: string
{
    case Issued = 'issued';
    case AlreadyHandled = 'already_handled';
    case RefundStarted = 'refund_started';
    case NeedsReview = 'needs_review';
    case NotPaid = 'not_paid';
}
