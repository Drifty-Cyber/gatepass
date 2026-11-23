<?php

namespace Database\Factories;

use App\Enums\EventStatus;
use App\Models\Event;
use App\Models\User;
use Illuminate\Database\Eloquent\Factories\Factory;
use Illuminate\Support\Str;

/**
 * @extends Factory<Event>
 */
class EventFactory extends Factory
{
    /**
     * @return array<string, mixed>
     */
    public function definition(): array
    {
        $title = fake()->sentence(3);
        $startsAt = now()->addDays(fake()->numberBetween(7, 60))->setTime(18, 0);

        return [
            'organiser_id' => User::factory(),
            'slug' => Str::slug($title).'-'.Str::lower(Str::random(6)),
            'title' => $title,
            'description' => fake()->paragraph(),
            'venue_name' => fake()->company().' Hall',
            'venue_address' => fake()->address(),
            'starts_at' => $startsAt,
            'ends_at' => $startsAt->copy()->addHours(5),
            'timezone' => 'Africa/Lagos',
            'currency' => 'NGN',
            'status' => EventStatus::Draft,
        ];
    }

    public function published(): static
    {
        return $this->state(fn () => [
            'status' => EventStatus::Published,
            'published_at' => now(),
        ]);
    }

    public function cancelled(): static
    {
        return $this->state(fn () => [
            'status' => EventStatus::Cancelled,
            'published_at' => now()->subDay(),
            'cancelled_at' => now(),
        ]);
    }
}
