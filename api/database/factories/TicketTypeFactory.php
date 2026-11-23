<?php

namespace Database\Factories;

use App\Models\Event;
use App\Models\TicketType;
use Illuminate\Database\Eloquent\Factories\Factory;

/**
 * @extends Factory<TicketType>
 */
class TicketTypeFactory extends Factory
{
    /**
     * @return array<string, mixed>
     */
    public function definition(): array
    {
        return [
            'event_id' => Event::factory(),
            'name' => fake()->randomElement(['Regular', 'VIP', 'Early Bird', 'Table for 4']),
            'description' => null,
            'price_kobo' => fake()->randomElement([500000, 1000000, 2500000]),
            'capacity' => 100,
            'per_order_limit' => 10,
        ];
    }
}
