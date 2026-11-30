<?php

namespace App\Console\Commands;

use Illuminate\Console\Attributes\Description;
use Illuminate\Console\Attributes\Signature;
use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;

/**
 * Creates the Postgres schema named first in the connection's search_path
 * (DB_SEARCH_PATH) if it does not exist yet, so Gatepass can share a
 * database with other apps without touching their tables. It only ever
 * creates; it never drops or alters anything.
 */
#[Signature('gatepass:ensure-schema')]
#[Description('Create the configured Postgres schema if it is missing')]
class EnsureSchema extends Command
{
    /** Plain lower-case identifiers only, so the name is safe to quote into SQL. */
    private const VALID_NAME = '/^[a-z_][a-z0-9_]{0,62}$/';

    public function handle(): int
    {
        $connection = DB::connection();

        if ($connection->getDriverName() !== 'pgsql') {
            $this->info('Not a Postgres connection; nothing to do.');

            return self::SUCCESS;
        }

        $searchPath = config('database.connections.'.$connection->getName().'.search_path');
        $first = trim((string) (is_array($searchPath) ? ($searchPath[0] ?? '') : explode(',', (string) $searchPath)[0]), " \t\"");

        if ($first === '' || $first === 'public') {
            $this->info('Using the public schema; nothing to create.');

            return self::SUCCESS;
        }

        if (! preg_match(self::VALID_NAME, $first)) {
            $this->error('DB_SEARCH_PATH must start with a lower-case schema name (letters, digits, underscores).');

            return self::FAILURE;
        }

        $connection->statement('CREATE SCHEMA IF NOT EXISTS "'.$first.'"');
        $this->info("Schema {$first} is ready.");

        return self::SUCCESS;
    }
}
