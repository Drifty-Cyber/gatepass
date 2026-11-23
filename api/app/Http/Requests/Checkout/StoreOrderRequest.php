<?php

namespace App\Http\Requests\Checkout;

use App\Actions\Checkout\ReserveTickets;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Validation\Validator;

class StoreOrderRequest extends FormRequest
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
        $max = ReserveTickets::MAX_TICKETS_PER_ORDER;

        return [
            'buyer_name' => ['required', 'string', 'min:2', 'max:120'],
            'buyer_email' => ['required', 'string', 'email:rfc', 'max:254'],
            'items' => ['required', 'array', 'min:1', 'max:20'],
            'items.*.ticket_type_id' => ['required', 'integer', 'min:1', 'distinct'],
            'items.*.quantity' => ['required', 'integer', 'min:1', "max:{$max}"],
        ];
    }

    /**
     * @return array<int, callable>
     */
    public function after(): array
    {
        return [function (Validator $validator) {
            if (! preg_match('/^[A-Za-z0-9_-]{16,100}$/', (string) $this->header('Idempotency-Key'))) {
                $validator->errors()->add(
                    'idempotency_key',
                    'Send a unique Idempotency-Key header (16 to 100 letters, digits, - or _) with each checkout.',
                );
            }
        }];
    }

    protected function prepareForValidation(): void
    {
        $this->merge([
            'buyer_email' => is_string($this->input('buyer_email')) ? mb_strtolower(trim($this->input('buyer_email'))) : $this->input('buyer_email'),
            'buyer_name' => is_string($this->input('buyer_name')) ? trim($this->input('buyer_name')) : $this->input('buyer_name'),
        ]);
    }

    /**
     * @return array<int, int> ticket_type_id => quantity
     */
    public function quantities(): array
    {
        $quantities = [];
        foreach ($this->validated('items') as $item) {
            $quantities[(int) $item['ticket_type_id']] = (int) $item['quantity'];
        }

        return $quantities;
    }
}
