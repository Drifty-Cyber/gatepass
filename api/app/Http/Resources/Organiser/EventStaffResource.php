<?php

namespace App\Http\Resources\Organiser;

use App\Models\EventStaff;
use Illuminate\Http\Request;
use Illuminate\Http\Resources\Json\JsonResource;

/** @mixin EventStaff */
class EventStaffResource extends JsonResource
{
    /**
     * @return array<string, mixed>
     */
    public function toArray(Request $request): array
    {
        return [
            'user_id' => $this->user_id,
            'name' => $this->user->name,
            'email' => $this->user->email,
            'role' => $this->role->value,
            'added_at' => $this->created_at?->toIso8601String(),
        ];
    }
}
