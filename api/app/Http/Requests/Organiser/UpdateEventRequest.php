<?php

namespace App\Http\Requests\Organiser;

use App\Models\Event;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Validator;

class UpdateEventRequest extends FormRequest
{
    public function authorize(): bool
    {
        return true;
    }

    /**
     * @return array<string, mixed>
     */
    public function rules(): array
    {
        return [
            'title' => ['sometimes', 'required', 'string', 'min:3', 'max:150'],
            'description' => ['sometimes', 'nullable', 'string', 'max:5000'],
            'venue_name' => ['sometimes', 'required', 'string', 'max:150'],
            'venue_address' => ['sometimes', 'nullable', 'string', 'max:255'],
            'starts_at' => ['sometimes', 'required', 'date', 'after:now'],
            'ends_at' => ['sometimes', 'required', 'date'],
            'timezone' => ['sometimes', 'required', 'timezone:all'],
        ];
    }

    /**
     * Check the end date against whichever start date will apply after the update.
     *
     * @return array<int, callable>
     */
    public function after(): array
    {
        return [function (Validator $validator) {
            if ($validator->errors()->hasAny(['starts_at', 'ends_at'])) {
                return;
            }

            /** @var Event $event */
            $event = $this->route('event');
            $startsAt = $this->has('starts_at') ? CarbonImmutable::parse($this->input('starts_at')) : $event->starts_at;
            $endsAt = $this->has('ends_at') ? CarbonImmutable::parse($this->input('ends_at')) : $event->ends_at;

            if ($endsAt->lte($startsAt)) {
                $validator->errors()->add('ends_at', 'The end time must be after the start time.');
            }
        }];
    }
}
