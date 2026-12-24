-- Only for the Supabase alternative (docs/deploy-vercel-supabase.md). The
-- standard setup on Neon does not use this file.
-- Run once in the Supabase SQL editor, after `npm run db:migrate`.
-- Replace the two <...> values first. Do not commit your edited copy.
-- If Vault already has these names, use vault.update_secret instead.

-- 1. Live counter: a browser may listen to one channel, the one named in the
--    token Gatepass signed for it. There is no INSERT policy, so browsers can
--    never send on these channels. The token has the role "anon", so it opens
--    nothing else in this project. If another app here also uses Realtime, make
--    sure its own policies name its own topics: a policy that allows every
--    topic would let its users listen to these counts.
create policy "gatepass live counter" on realtime.messages
  for select to anon
  using (
    extension = 'broadcast'
    and (select realtime.topic()) like 'gatepass:event:%'
    and (select realtime.topic()) = (current_setting('request.jwt.claims', true)::jsonb ->> 'gp_topic')
  );

-- 2. Every minute: free lapsed holds, retry emails and refunds, reconcile payments.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select vault.create_secret('<the CRON_SECRET value from Vercel>', 'gatepass_cron_secret');
select vault.create_secret('<https://your-app.vercel.app>/api/cron/tick', 'gatepass_cron_url');

select cron.schedule('gatepass-tick', '* * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'gatepass_cron_url'),
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'gatepass_cron_secret')
    ),
    timeout_milliseconds := 55000
  );
$$);

-- Check it: after two minutes both should show recent successes (status_code 200).
--   select status, start_time from cron.job_run_details order by start_time desc limit 5;
--   select status_code, created from net._http_response order by created desc limit 5;
