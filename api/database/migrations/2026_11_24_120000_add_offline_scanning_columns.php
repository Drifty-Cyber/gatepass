<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('scans', function (Blueprint $table) {
            // Generated on the phone, so a retried sync never records a scan twice.
            $table->uuid('client_scan_id')->nullable()->unique()->after('device_id');
            $table->timestampTz('device_scanned_at')->nullable()->after('scanned_at');
            $table->boolean('offline')->default(false)->after('device_scanned_at');
        });

        DB::statement('ALTER TABLE scans DROP CONSTRAINT scans_result_check');
        DB::statement("ALTER TABLE scans ADD CONSTRAINT scans_result_check CHECK (result IN ('admitted', 'already_used', 'invalid', 'wrong_event', 'void', 'event_cancelled', 'conflict'))");

        Schema::table('tickets', function (Blueprint $table) {
            $table->index(['event_id', 'updated_at']);
        });
    }

    public function down(): void
    {
        Schema::table('tickets', function (Blueprint $table) {
            $table->dropIndex(['event_id', 'updated_at']);
        });
        DB::statement("DELETE FROM scans WHERE result = 'conflict'");
        DB::statement('ALTER TABLE scans DROP CONSTRAINT scans_result_check');
        DB::statement("ALTER TABLE scans ADD CONSTRAINT scans_result_check CHECK (result IN ('admitted', 'already_used', 'invalid', 'wrong_event', 'void', 'event_cancelled'))");
        Schema::table('scans', function (Blueprint $table) {
            $table->dropColumn(['client_scan_id', 'device_scanned_at', 'offline']);
        });
    }
};
