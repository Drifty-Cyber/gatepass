<?php

namespace App\Console\Commands;

use App\Enums\EventStatus;
use App\Models\Event;
use App\Models\Order;
use App\Models\TicketType;
use App\Models\User;
use Illuminate\Console\Attributes\Description;
use Illuminate\Console\Attributes\Signature;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Str;

/**
 * Sets up and checks the k6 oversell test (infra/load/oversell.js).
 *
 *   prepare: creates a published event with one ticket type of --capacity seats
 *   check:   proves that sold + reserved never went above capacity
 *
 * Refuses to run unless LOAD_TEST_ENABLED=true, so it cannot be used by
 * accident on a live system.
 */
#[Signature('gatepass:load-test {action : prepare|check} {--capacity=100} {--slug=}')]
#[Description('Prepare or check the k6 oversell load test')]
class LoadTest extends Command
{
    public function handle(): int
    {
        if (! filter_var(env('LOAD_TEST_ENABLED', false), FILTER_VALIDATE_BOOL)) {
            $this->error('Set LOAD_TEST_ENABLED=true to use this command. Never on a live system.');

            return self::FAILURE;
        }

        return match ($this->argument('action')) {
            'prepare' => $this->prepare(),
            'check' => $this->check(),
            default => tap(self::INVALID, fn () => $this->error('Action must be prepare or check.')),
        };
    }

    private function prepare(): int
    {
        $capacity = max(1, (int) $this->option('capacity'));

        $organiser = new User;
        $organiser->name = 'Load Test Organiser';
        $organiser->email = 'load-test-'.Str::lower(Str::random(8)).'@gatepass.invalid';
        $organiser->password = Str::password(32); // never printed, never used
        $organiser->email_verified_at = now();
        $organiser->save();

        $startsAt = now()->addDay();
        $event = new Event([
            'title' => 'Load test '.now()->format('Y-m-d H:i'),
            'venue_name' => 'k6',
            'starts_at' => $startsAt,
            'ends_at' => $startsAt->copy()->addHours(4),
            'timezone' => 'Africa/Lagos',
        ]);
        $event->organiser_id = $organiser->id;
        $event->slug = 'load-test-'.Str::lower(Str::random(8));
        $event->status = EventStatus::Published;
        $event->published_at = now();
        $event->currency = 'NGN';
        $event->save();

        $type = $event->ticketTypes()->create([
            'name' => 'Load test seat',
            'price_kobo' => 100000,
            'capacity' => $capacity,
            'per_order_limit' => 1,
        ]);

        $this->line("LOAD_TEST_SLUG={$event->slug}");
        $this->line("LOAD_TEST_TICKET_TYPE_ID={$type->id}");

        return self::SUCCESS;
    }

    private function check(): int
    {
        $event = Event::where('slug', (string) $this->option('slug'))->firstOrFail();
        $type = TicketType::where('event_id', $event->id)->firstOrFail();

        $heldByOrders = (int) DB::table('order_items')
            ->join('orders', 'orders.id', '=', 'order_items.order_id')
            ->where('order_items.ticket_type_id', $type->id)
            ->whereIn('orders.status', ['pending', 'paid'])
            ->sum('order_items.quantity');

        $this->table(['capacity', 'sold', 'reserved', 'held by orders', 'orders'], [[
            $type->capacity, $type->sold, $type->reserved, $heldByOrders, Order::where('event_id', $event->id)->count(),
        ]]);

        $ok = $type->sold + $type->reserved <= $type->capacity && $heldByOrders === $type->sold + $type->reserved;
        $ok ? $this->info('PASS: never sold more than capacity, and every held seat belongs to an order.')
            : $this->error('FAIL: inventory does not add up.');

        return $ok ? self::SUCCESS : self::FAILURE;
    }
}
