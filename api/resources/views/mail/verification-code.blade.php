<x-mail::message>
# Confirm your email

Enter this code in Gatepass to confirm your email address:

<x-mail::panel>
<span style="font-size: 28px; letter-spacing: 6px; font-weight: 700;">{{ $code }}</span>
</x-mail::panel>

It expires in {{ $minutes }} minutes. If you did not create a Gatepass account, ignore this email; nobody can use it without the code.

Gatepass
</x-mail::message>
