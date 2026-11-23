<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('event_signing_keys', function (Blueprint $table) {
            $table->id();
            $table->foreignId('event_id')->unique()->constrained()->cascadeOnDelete();
            $table->string('key_id', 16)->unique();
            $table->string('public_key', 64); // base64 Ed25519, safe to publish
            $table->text('secret_key');        // encrypted with APP_KEY
            $table->timestampsTz();
        });

        Schema::create('staff_invitations', function (Blueprint $table) {
            $table->id();
            $table->foreignId('event_id')->constrained()->cascadeOnDelete();
            $table->string('email', 254);
            $table->string('role', 20);
            $table->char('token_hash', 64)->unique();
            $table->foreignId('invited_by')->constrained('users')->restrictOnDelete();
            $table->timestampTz('expires_at');
            $table->timestampTz('accepted_at')->nullable();
            $table->foreignId('accepted_by')->nullable()->constrained('users')->nullOnDelete();
            $table->timestampTz('revoked_at')->nullable();
            $table->timestampsTz();

            $table->index(['event_id', 'email']);
        });

        DB::statement("ALTER TABLE staff_invitations ADD CONSTRAINT staff_invitations_role_check CHECK (role IN ('manager', 'scanner'))");

        Schema::create('scanner_devices', function (Blueprint $table) {
            $table->id();
            $table->foreignId('event_id')->constrained()->cascadeOnDelete();
            $table->foreignId('user_id')->constrained()->cascadeOnDelete();
            $table->string('name', 60);
            $table->unsignedBigInteger('personal_access_token_id')->unique()->nullable();
            $table->timestampTz('last_seen_at')->nullable();
            $table->timestampTz('revoked_at')->nullable();
            $table->timestampsTz();

            $table->index(['event_id', 'user_id']);
        });

        Schema::table('tickets', function (Blueprint $table) {
            $table->foreignId('used_by_device_id')->nullable()->after('used_at')->constrained('scanner_devices')->nullOnDelete();
        });

        Schema::create('scans', function (Blueprint $table) {
            $table->id();
            $table->foreignId('event_id')->constrained()->cascadeOnDelete();
            $table->foreignUuid('ticket_id')->nullable()->constrained()->nullOnDelete();
            $table->foreignId('device_id')->constrained('scanner_devices')->cascadeOnDelete();
            $table->string('result', 20);
            $table->timestampTz('scanned_at');
            $table->timestampsTz();

            $table->index(['event_id', 'scanned_at']);
            $table->index('ticket_id');
        });

        DB::statement("ALTER TABLE scans ADD CONSTRAINT scans_result_check CHECK (result IN ('admitted', 'already_used', 'invalid', 'wrong_event', 'void', 'event_cancelled'))");
    }

    public function down(): void
    {
        Schema::dropIfExists('scans');
        Schema::table('tickets', function (Blueprint $table) {
            $table->dropConstrainedForeignId('used_by_device_id');
        });
        Schema::dropIfExists('scanner_devices');
        Schema::dropIfExists('staff_invitations');
        Schema::dropIfExists('event_signing_keys');
    }
};
