<?php

namespace App\Http\Controllers\Api\V1\Organiser;

use App\Http\Controllers\Controller;
use App\Http\Requests\Organiser\TicketTypeRequest;
use App\Http\Resources\Organiser\TicketTypeResource;
use App\Models\Event;
use App\Models\TicketType;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Gate;
use Illuminate\Validation\ValidationException;

class TicketTypeController extends Controller
{
    private const MAX_TYPES_PER_EVENT = 20;

    public function store(TicketTypeRequest $request, Event $event): JsonResponse
    {
        Gate::authorize('view', $event);
        Gate::authorize('update', $event);

        if ($event->ticketTypes()->count() >= self::MAX_TYPES_PER_EVENT) {
            throw ValidationException::withMessages(['name' => 'An event can have at most '.self::MAX_TYPES_PER_EVENT.' ticket types.']);
        }

        $ticketType = $event->ticketTypes()->create($request->validated());

        return (new TicketTypeResource($ticketType->refresh()))->response()->setStatusCode(201);
    }

    public function update(TicketTypeRequest $request, Event $event, TicketType $ticketType): TicketTypeResource
    {
        Gate::authorize('view', $event);
        Gate::authorize('update', $event);

        $data = $request->validated();

        DB::transaction(function () use ($ticketType, $data) {
            $locked = TicketType::whereKey($ticketType->id)->lockForUpdate()->firstOrFail();

            // Checked under the row lock so a purchase cannot slip in between
            // the check and the write. The DB CHECK constraint backs this up.
            if (isset($data['capacity']) && $data['capacity'] < $locked->committed()) {
                throw ValidationException::withMessages([
                    'capacity' => "Capacity cannot go below the {$locked->committed()} tickets already sold or reserved.",
                ]);
            }

            $locked->update($data);
        });

        return new TicketTypeResource($ticketType->refresh());
    }

    public function destroy(Event $event, TicketType $ticketType): Response
    {
        Gate::authorize('view', $event);
        Gate::authorize('update', $event);

        DB::transaction(function () use ($ticketType) {
            $locked = TicketType::whereKey($ticketType->id)->lockForUpdate()->firstOrFail();

            if ($locked->committed() > 0) {
                throw ValidationException::withMessages([
                    'ticket_type' => 'Ticket types with sales or reservations cannot be deleted. Set the sales end date instead.',
                ]);
            }

            $locked->delete();
        });

        return response()->noContent();
    }
}
