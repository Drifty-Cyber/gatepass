<x-mail::message>
# You're going to {{ $order->event->title }}

Hi {{ $order->buyer_name }}, thanks for your order **{{ $order->reference }}**.

**When:** {{ $order->event->starts_at->setTimezone($order->event->timezone)->format('l j F Y, g:ia') }}<br>
**Where:** {{ $order->event->venue_name }}

<x-mail::table>
| Ticket | Quantity |
|:-------|---------:|
@foreach ($ticketCounts as $name => $count)
| {{ $name }} | {{ $count }} |
@endforeach
</x-mail::table>

<x-mail::button :url="$claimUrl">
View your tickets
</x-mail::button>

Each ticket admits one person once. Do not share your QR codes.

Gatepass
</x-mail::message>
