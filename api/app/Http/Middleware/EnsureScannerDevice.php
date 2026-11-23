<?php

namespace App\Http\Middleware;

use App\Models\Event;
use App\Models\ScannerDevice;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Only a registered, unrevoked scanner device may scan, and only while its
 * user still has a role on the event. Checked on every request, so removing
 * someone from the staff list stops their phone at the next scan.
 */
class EnsureScannerDevice
{
    public function handle(Request $request, Closure $next): Response
    {
        $token = $request->user()?->currentAccessToken();
        $device = $token ? ScannerDevice::where('personal_access_token_id', $token->getKey())->first() : null;

        if (! $device || $device->revoked_at || ! $token->can('scan:'.$device->event_id)) {
            return response()->json(['message' => 'This device is not registered for scanning.', 'code' => 'device_not_registered'], 403);
        }

        $event = Event::findOrFail($device->event_id);
        if ($event->roleFor($request->user()) === null) {
            return response()->json(['message' => 'You are no longer on the staff for this event.', 'code' => 'not_staff'], 403);
        }

        $device->forceFill(['last_seen_at' => now()])->saveQuietly();
        $request->attributes->set('scanner_device', $device);
        $request->attributes->set('scanner_event', $event);

        return $next($request);
    }
}
