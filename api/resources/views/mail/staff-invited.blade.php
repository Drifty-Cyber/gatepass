<x-mail::message>
# Join the team for {{ $invitation->event->title }}

You have been invited as a **{{ $invitation->role->value }}** for {{ $invitation->event->title }} at {{ $invitation->event->venue_name }}.

Sign in (or create an account) with **{{ $invitation->email }}**, then accept below. The link expires on {{ $invitation->expires_at->format('j F Y') }} and works once.

<x-mail::button :url="$acceptUrl">
Accept invitation
</x-mail::button>

If you were not expecting this, you can ignore this email.

Gatepass
</x-mail::message>
