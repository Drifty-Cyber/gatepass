<?php

namespace App\Http\Controllers\Api\V1\Organiser;

use App\Actions\GenerateEventSlug;
use App\Enums\EventStatus;
use App\Http\Controllers\Controller;
use App\Http\Requests\Organiser\StoreEventRequest;
use App\Http\Requests\Organiser\UpdateEventRequest;
use App\Http\Resources\Organiser\EventResource;
use App\Models\Event;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\AnonymousResourceCollection;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;
use Illuminate\Validation\ValidationException;

class EventController extends Controller
{
    public function index(Request $request): AnonymousResourceCollection
    {
        $user = $request->user();

        $events = Event::accessibleBy($user)
            ->with(['staff' => fn ($q) => $q->where('user_id', $user->id)])
            ->orderByDesc('starts_at')
            ->paginate(20);

        return EventResource::collection($events);
    }

    public function store(StoreEventRequest $request, GenerateEventSlug $slugs): EventResource
    {
        $event = new Event($request->validated());
        $event->organiser_id = $request->user()->id;
        $event->slug = $slugs($event->title);
        $event->status = EventStatus::Draft;
        $event->currency = 'NGN';
        $event->save();

        return new EventResource($event->load('ticketTypes'));
    }

    public function show(Event $event): EventResource
    {
        Gate::authorize('view', $event);

        return new EventResource($event->load('ticketTypes'));
    }

    public function update(UpdateEventRequest $request, Event $event): EventResource
    {
        Gate::authorize('view', $event);
        Gate::authorize('update', $event);

        $event->update($request->validated());

        return new EventResource($event->load('ticketTypes'));
    }

    public function destroy(Event $event): Response
    {
        Gate::authorize('view', $event);
        Gate::authorize('delete', $event);

        $event->delete();

        return response()->noContent();
    }

    public function publish(Event $event): EventResource
    {
        Gate::authorize('view', $event);
        Gate::authorize('update', $event);

        DB::transaction(function () use ($event) {
            $event = Event::whereKey($event->id)->lockForUpdate()->firstOrFail();

            if (! $event->isDraft()) {
                throw ValidationException::withMessages(['status' => 'Only draft events can be published.']);
            }
            if ($event->starts_at->isPast()) {
                throw ValidationException::withMessages(['starts_at' => 'Events that have already started cannot be published.']);
            }
            if (! $event->ticketTypes()->exists()) {
                throw ValidationException::withMessages(['ticket_types' => 'Add at least one ticket type before publishing.']);
            }

            $event->status = EventStatus::Published;
            $event->published_at = now();
            $event->save();
        });

        return new EventResource($event->refresh()->load('ticketTypes'));
    }

    public function cancel(Event $event): EventResource
    {
        Gate::authorize('view', $event);
        Gate::authorize('cancel', $event);

        // Refunding paid orders on cancellation arrives with payments (M3).
        DB::transaction(function () use ($event) {
            $event = Event::whereKey($event->id)->lockForUpdate()->firstOrFail();
            $event->status = EventStatus::Cancelled;
            $event->cancelled_at = now();
            $event->save();
        });

        return new EventResource($event->refresh()->load('ticketTypes'));
    }
}
