<?php

namespace App\Actions;

use App\Models\Event;
use Illuminate\Support\Str;
use RuntimeException;

class GenerateEventSlug
{
    /**
     * "lagos-tech-fest-2026-k3x9qa". The random suffix (CSPRNG) keeps slugs
     * unique and stops people guessing draft URLs from a title.
     */
    public function __invoke(string $title): string
    {
        $base = Str::limit(Str::slug($title), 60, '') ?: 'event';

        for ($attempt = 0; $attempt < 5; $attempt++) {
            $slug = $base.'-'.Str::lower(Str::random(6));

            if (! Event::where('slug', $slug)->exists()) {
                return $slug;
            }
        }

        throw new RuntimeException('Could not generate a unique event slug.');
    }
}
