<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

class EventSigningKey extends Model
{
    /** @var list<string> */
    protected $hidden = ['secret_key'];

    /**
     * @return array<string, string>
     */
    protected function casts(): array
    {
        return ['secret_key' => 'encrypted'];
    }
}
