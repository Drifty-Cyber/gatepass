<?php

namespace Database\Seeders;

use App\Enums\EventStatus;
use App\Models\Event;
use App\Models\TicketType;
use App\Models\User;
use Illuminate\Database\Seeder;
use Illuminate\Support\Str;
use RuntimeException;

/**
 * Local demo data only. The organiser gets a random password, printed once.
 */
class DatabaseSeeder extends Seeder
{
    public function run(): void
    {
        if (app()->isProduction()) {
            throw new RuntimeException('Refusing to seed demo data in production.');
        }

        $password = Str::password(16);
        $organiser = User::factory()->create([
            'name' => 'Demo Organiser',
            'email' => 'organiser@gatepass.test',
            'password' => $password,
        ]);

        $startsAt = now()->addWeeks(3)->setTimezone('Africa/Lagos')->setTime(16, 0);

        $event = Event::factory()->for($organiser, 'organiser')->create([
            'slug' => 'lagos-tech-fest-demo',
            'title' => 'Lagos Tech Fest',
            'description' => "A day of talks, demos and networking for builders across Lagos.\n\nDoors open at 3pm.",
            'venue_name' => 'Landmark Centre',
            'venue_address' => 'Water Corporation Drive, Victoria Island, Lagos',
            'starts_at' => $startsAt,
            'ends_at' => $startsAt->copy()->addHours(7),
            'status' => EventStatus::Published,
            'published_at' => now(),
        ]);

        TicketType::factory()->for($event)->create([
            'name' => 'Early Bird', 'price_kobo' => 500000, 'capacity' => 100, 'sold' => 100, 'sort_order' => 1,
        ]);
        TicketType::factory()->for($event)->create([
            'name' => 'Regular', 'price_kobo' => 1000000, 'capacity' => 400, 'sold' => 120, 'sort_order' => 2,
        ]);
        TicketType::factory()->for($event)->create([
            'name' => 'VIP', 'description' => 'Front rows and the speakers dinner.',
            'price_kobo' => 5000000, 'capacity' => 30, 'sold' => 24, 'sort_order' => 3,
        ]);

        $this->command?->info("Demo organiser: organiser@gatepass.test / {$password}");
        $this->command?->info('Demo event: /e/lagos-tech-fest-demo');
    }
}
