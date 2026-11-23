<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

class Scan extends Model
{
    /**
     * @return array<string, string>
     */
    protected function casts(): array
    {
        return ['scanned_at' => 'immutable_datetime'];
    }
}
