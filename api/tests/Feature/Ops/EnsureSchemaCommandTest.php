<?php

use Illuminate\Support\Facades\DB;

function schemaExists(string $name): bool
{
    return DB::table('information_schema.schemata')->where('schema_name', $name)->exists();
}

it('creates the schema named first in the search path, and is safe to run twice', function () {
    config(['database.connections.pgsql.search_path' => 'gatepass_ensure_test']);
    expect(schemaExists('gatepass_ensure_test'))->toBeFalse();

    $this->artisan('gatepass:ensure-schema')->assertSuccessful();
    $this->artisan('gatepass:ensure-schema')->assertSuccessful();

    // Created inside the test transaction, so it is rolled back afterwards.
    expect(schemaExists('gatepass_ensure_test'))->toBeTrue();
});

it('does nothing for the public schema', function () {
    config(['database.connections.pgsql.search_path' => 'public']);

    $this->artisan('gatepass:ensure-schema')->assertSuccessful();
});

it('refuses names that are not plain identifiers', function (string $path) {
    config(['database.connections.pgsql.search_path' => $path]);

    $this->artisan('gatepass:ensure-schema')->assertFailed();
    expect(schemaExists('x'))->toBeFalse();
})->with([
    'quote injection' => ['x"; DROP SCHEMA public CASCADE; --'],
    'upper case' => ['Gatepass'],
    'starts with a digit' => ['1gatepass'],
]);
