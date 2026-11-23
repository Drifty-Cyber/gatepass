<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        // Paid orders whose tickets could not be issued are refunded.
        DB::statement('ALTER TABLE orders DROP CONSTRAINT orders_status_check');
        DB::statement("ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('pending', 'paid', 'expired', 'cancelled', 'failed', 'refund_pending', 'refunded', 'needs_review'))");

        Schema::create('payments', function (Blueprint $table) {
            $table->id();
            $table->foreignUuid('order_id')->unique()->constrained()->restrictOnDelete();
            $table->string('provider', 20);
            $table->string('reference', 40)->unique();
            $table->unsignedBigInteger('amount_kobo');
            $table->char('currency', 3);
            $table->string('status', 20);
            $table->string('authorization_url', 255)->nullable();
            $table->string('provider_transaction_id', 40)->nullable();
            $table->string('channel', 30)->nullable();
            $table->unsignedBigInteger('paid_amount_kobo')->nullable();
            $table->timestampTz('paid_at')->nullable();
            $table->timestampTz('last_checked_at')->nullable();
            $table->timestampsTz();

            $table->index(['status', 'created_at']);
        });

        DB::statement("ALTER TABLE payments ADD CONSTRAINT payments_status_check CHECK (status IN ('initializing', 'initialized', 'success', 'failed', 'abandoned'))");

        Schema::create('tickets', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->foreignUuid('order_id')->constrained()->restrictOnDelete();
            $table->foreignId('ticket_type_id')->constrained()->restrictOnDelete();
            $table->foreignId('event_id')->constrained()->restrictOnDelete();
            $table->string('status', 20)->default('valid');
            $table->timestampTz('used_at')->nullable();
            $table->timestampsTz();

            $table->index(['event_id', 'status']);
            $table->index('order_id');
        });

        DB::statement("ALTER TABLE tickets ADD CONSTRAINT tickets_status_check CHECK (status IN ('valid', 'used', 'void'))");

        Schema::create('refunds', function (Blueprint $table) {
            $table->id();
            $table->foreignId('payment_id')->unique()->constrained()->restrictOnDelete();
            $table->unsignedBigInteger('amount_kobo');
            $table->string('reason', 50);
            $table->string('status', 20)->default('pending');
            $table->string('provider_refund_id', 40)->nullable();
            $table->unsignedSmallInteger('attempts')->default(0);
            $table->text('last_error')->nullable();
            $table->timestampTz('processed_at')->nullable();
            $table->timestampsTz();
        });

        DB::statement("ALTER TABLE refunds ADD CONSTRAINT refunds_status_check CHECK (status IN ('pending', 'submitted', 'processed', 'failed'))");

        Schema::create('webhook_events', function (Blueprint $table) {
            $table->id();
            $table->string('provider', 20);
            $table->string('event_type', 60);
            // sha256 of the raw body: Paystack resends identical bodies on retry.
            $table->char('body_hash', 64)->unique();
            $table->jsonb('payload');
            $table->timestampTz('processed_at')->nullable();
            $table->text('processing_error')->nullable();
            $table->timestampsTz();

            $table->index(['provider', 'event_type']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('webhook_events');
        Schema::dropIfExists('refunds');
        Schema::dropIfExists('tickets');
        Schema::dropIfExists('payments');
        DB::statement('ALTER TABLE orders DROP CONSTRAINT orders_status_check');
        DB::statement("ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('pending', 'paid', 'expired', 'cancelled', 'failed', 'refunded'))");
    }
};
