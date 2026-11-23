<?php

namespace App\Http\Requests\Organiser;

use App\Models\Event;
use App\Models\TicketType;
use Carbon\CarbonImmutable;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Validator;

/**
 * Shared by create (POST) and update (PATCH). On update every field is optional.
 */
class TicketTypeRequest extends FormRequest
{
    public const MAX_PRICE_KOBO = 10_000_000_000; // NGN 100 million

    public const MAX_CAPACITY = 100_000;

    public function authorize(): bool
    {
        return true;
    }

    /**
     * @return array<string, mixed>
     */
    public function rules(): array
    {
        $required = $this->isMethod('POST') ? 'required' : 'sometimes';

        return [
            'name' => [$required, 'string', 'max:100'],
            'description' => ['sometimes', 'nullable', 'string', 'max:500'],
            'price_kobo' => [$required, 'integer', 'min:0', 'max:'.self::MAX_PRICE_KOBO],
            'capacity' => [$required, 'integer', 'min:1', 'max:'.self::MAX_CAPACITY],
            'per_order_limit' => ['sometimes', 'integer', 'min:1', 'max:50'],
            'sales_starts_at' => ['sometimes', 'nullable', 'date'],
            'sales_ends_at' => ['sometimes', 'nullable', 'date'],
            'sort_order' => ['sometimes', 'integer', 'min:0', 'max:1000'],
        ];
    }

    /**
     * @return array<int, callable>
     */
    public function after(): array
    {
        return [function (Validator $validator) {
            if ($validator->errors()->hasAny(['sales_starts_at', 'sales_ends_at'])) {
                return;
            }

            /** @var Event $event */
            $event = $this->route('event');
            /** @var TicketType|null $ticketType */
            $ticketType = $this->route('ticketType');

            $startsAt = $this->dateInput('sales_starts_at', $ticketType?->sales_starts_at);
            $endsAt = $this->dateInput('sales_ends_at', $ticketType?->sales_ends_at);

            if ($startsAt && $endsAt && $endsAt->lte($startsAt)) {
                $validator->errors()->add('sales_ends_at', 'Sales must end after they start.');
            }

            if ($endsAt && $endsAt->gt($event->ends_at)) {
                $validator->errors()->add('sales_ends_at', 'Sales cannot end after the event ends.');
            }
        }];
    }

    private function dateInput(string $key, ?CarbonImmutable $current): ?CarbonImmutable
    {
        if (! $this->has($key)) {
            return $current;
        }

        $value = $this->input($key);

        return $value === null ? null : CarbonImmutable::parse($value);
    }
}
