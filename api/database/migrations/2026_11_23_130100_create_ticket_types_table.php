<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('ticket_types', function (Blueprint $table) {
            $table->id();
            $table->foreignId('event_id')->constrained()->cascadeOnDelete();
            $table->string('name', 100);
            $table->string('description', 500)->nullable();
            $table->unsignedBigInteger('price_kobo');
            $table->unsignedInteger('capacity');
            $table->unsignedInteger('reserved')->default(0);
            $table->unsignedInteger('sold')->default(0);
            $table->unsignedSmallInteger('per_order_limit')->default(10);
            $table->timestampTz('sales_starts_at')->nullable();
            $table->timestampTz('sales_ends_at')->nullable();
            $table->unsignedSmallInteger('sort_order')->default(0);
            $table->timestampsTz();

            $table->index(['event_id', 'sort_order']);
        });

        // Last line of defence against overselling: even a buggy code path
        // cannot commit more reservations and sales than the capacity.
        DB::statement('ALTER TABLE ticket_types ADD CONSTRAINT ticket_types_inventory_check CHECK (reserved >= 0 AND sold >= 0 AND sold + reserved <= capacity)');
        DB::statement('ALTER TABLE ticket_types ADD CONSTRAINT ticket_types_price_check CHECK (price_kobo >= 0)');
        DB::statement('ALTER TABLE ticket_types ADD CONSTRAINT ticket_types_limit_check CHECK (per_order_limit >= 1)');
        DB::statement('ALTER TABLE ticket_types ADD CONSTRAINT ticket_types_sales_window_check CHECK (sales_starts_at IS NULL OR sales_ends_at IS NULL OR sales_ends_at > sales_starts_at)');
    }

    public function down(): void
    {
        Schema::dropIfExists('ticket_types');
    }
};
