<?php

namespace App\Mail;

use App\Models\StaffInvitation;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldBeEncrypted;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Mail\Mailable;
use Illuminate\Mail\Mailables\Content;
use Illuminate\Mail\Mailables\Envelope;

/**
 * Encrypted on the queue because it carries the invitation token.
 */
class StaffInvited extends Mailable implements ShouldBeEncrypted, ShouldQueue
{
    use Queueable;

    public function __construct(public int $invitationId, private string $token)
    {
        $this->afterCommit();
    }

    public function envelope(): Envelope
    {
        return new Envelope(subject: 'You have been invited to work an event on Gatepass');
    }

    public function content(): Content
    {
        $invitation = StaffInvitation::with('event')->findOrFail($this->invitationId);

        return new Content(
            markdown: 'mail.staff-invited',
            with: [
                'invitation' => $invitation,
                // Token in the fragment: never sent to a server or logged.
                'acceptUrl' => config('gatepass.web_url').'/invitations/accept#t='.$this->token,
            ],
        );
    }
}
