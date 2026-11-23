<?php

namespace App\Mail;

use App\Models\Order;
use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Mail\Mailable;
use Illuminate\Mail\Mailables\Content;
use Illuminate\Mail\Mailables\Envelope;

/**
 * Takes only the order id, so the queued job loads fresh data when it runs.
 */
class TicketsIssued extends Mailable implements ShouldQueue
{
    use Queueable;

    public int $tries = 5;

    public function __construct(public string $orderId)
    {
        $this->afterCommit();
    }

    public function envelope(): Envelope
    {
        $order = $this->order();

        return new Envelope(subject: "Your tickets for {$order->event->title}");
    }

    public function content(): Content
    {
        $order = $this->order();

        // The token goes in the URL fragment (#...), which browsers never send
        // to a server, so it does not end up in access logs or Referer headers.
        $claimUrl = config('gatepass.web_url')."/orders/{$order->id}/claim#t={$order->access_token}";

        return new Content(
            markdown: 'mail.tickets-issued',
            with: [
                'order' => $order,
                'claimUrl' => $claimUrl,
                'ticketCounts' => $order->tickets->groupBy(fn ($t) => $t->ticketType->name)->map->count(),
            ],
        );
    }

    private function order(): Order
    {
        return Order::with(['event', 'tickets.ticketType'])->findOrFail($this->orderId);
    }
}
