<?php

return [

    /*
    | Proxies allowed to tell the API the real client IP through
    | X-Forwarded-For. The Next.js server calls the API on behalf of buyers,
    | so without this every buyer would share one rate-limit bucket. Only
    | list hosts you control: a trusted proxy can claim any client IP.
    */
    'trusted_proxies' => array_values(array_filter(array_map(
        'trim',
        explode(',', (string) env('TRUSTED_PROXIES', '127.0.0.1,::1')),
    ))),

    // Public URL of the web app, used for Paystack return links and emails.
    'web_url' => rtrim((string) env('WEB_URL', 'http://localhost:3000'), '/'),

];
