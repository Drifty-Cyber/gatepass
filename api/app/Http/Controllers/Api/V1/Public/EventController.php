<?php

namespace App\Http\Controllers\Api\V1\Public;

use App\Enums\EventStatus;
use App\Http\Controllers\Controller;
use App\Http\Resources\Public\EventResource;
use App\Models\Event;
use Illuminate\Http\Resources\Json\AnonymousResourceCollection;

class EventController extends Controller
{
    public function index(): AnonymousResourceCollection
    {
        $events = Event::where('status', EventStatus::Published)
            ->where('ends_at', '>', now())
            ->with('organiser:id,name')
            ->orderBy('starts_at')
            ->paginate(20);

        return EventResource::collection($events);
    }

    public function show(string $slug): EventResource
    {
        $event = Event::publiclyVisible()
            ->where('slug', $slug)
            ->with(['organiser:id,name', 'ticketTypes'])
            ->firstOrFail();

        return new EventResource($event);
    }
}
