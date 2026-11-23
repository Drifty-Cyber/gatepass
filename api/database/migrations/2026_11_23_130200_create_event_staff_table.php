<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('event_staff', function (Blueprint $table) {
            $table->id();
            $table->foreignId('event_id')->constrained()->cascadeOnDelete();
            $table->foreignId('user_id')->constrained()->cascadeOnDelete();
            $table->string('role', 20);
            $table->timestampsTz();

            $table->unique(['event_id', 'user_id']);
            $table->index('user_id');
        });

        DB::statement("ALTER TABLE event_staff ADD CONSTRAINT event_staff_role_check CHECK (role IN ('manager', 'scanner'))");
    }

    public function down(): void
    {
        Schema::dropIfExists('event_staff');
    }
};
