<?php

/*
 * Browsers never call the API directly: the Next.js server does, with the
 * bearer token from its own httpOnly cookie. So cross-origin access is
 * limited to the web app's origin(s) instead of Laravel's default of "*".
 */
$origins = array_values(array_filter(array_map(
    fn (string $origin) => rtrim(trim($origin), '/'),
    explode(',', (string) env('CORS_ALLOWED_ORIGINS', env('WEB_URL', 'http://localhost:3000'))),
)));

return [

    'paths' => ['api/*'],

    'allowed_methods' => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],

    'allowed_origins' => $origins,

    'allowed_origins_patterns' => [],

    'allowed_headers' => ['Accept', 'Authorization', 'Content-Type', 'Idempotency-Key', 'X-Order-Token', 'X-Requested-With'],

    'exposed_headers' => ['Idempotent-Replayed'],

    'max_age' => 600,

    'supports_credentials' => false,

];
