<?php

namespace App\Mail;

use App\Auth\EmailVerification;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldBeEncrypted;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Mail\Mailable;
use Illuminate\Mail\Mailables\Content;
use Illuminate\Mail\Mailables\Envelope;

/**
 * Encrypted on the queue because it carries the code.
 */
class VerificationCodeMail extends Mailable implements ShouldBeEncrypted, ShouldQueue
{
    use Queueable;

    public function __construct(private string $code)
    {
        $this->afterCommit();
    }

    public function envelope(): Envelope
    {
        return new Envelope(subject: "Your Gatepass code: {$this->code}");
    }

    public function content(): Content
    {
        return new Content(markdown: 'mail.verification-code', with: [
            'code' => $this->code,
            'minutes' => EmailVerification::TTL_MINUTES,
        ]);
    }
}
