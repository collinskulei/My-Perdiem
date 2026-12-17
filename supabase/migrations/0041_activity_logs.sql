-- Activity logs: who did what, when, across every account tier.
--
-- Sources:
--   1. Data changes - statement-level triggers on every main table. Up to
--      BULK_THRESHOLD rows in one statement are logged one entry per row
--      (with old -> new values for edits); bigger statements (imports) are
--      collapsed into ONE summary entry so the log stays readable.
--   2. Sign-ins - log_sign_in() RPC called by the login forms (success and,
--      on admin portals, failures) and by /auth/callback (Zoho).
--   3. Account actions done with the service-role key (invite, delete,
--      deactivate/reactivate) - inserted directly by those API routes, since
--      auth.uid() is null there and the trigger would only see "System".
--
-- actor_tier is a snapshot of the actor's tier at the time ('system' when
-- there's no signed-in user, 'unknown' for failed sign-ins with an email
-- that matches no account). Only master_admin can read; nobody can edit or
-- delete through the API. Entries older than 12 months are purged daily.

create table if not exists public.activity_logs (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  actor_id uuid,
  actor_name text,
  actor_email text,
  actor_tier text not null,
  client_id uuid,
  category text not null check (category in ('sign_in', 'create', 'update', 'delete', 'bulk', 'account')),
  action text not null,
  entity_type text,
  entity_id text,
  entity_label text,
  summary text not null,
  details jsonb
);

create index if not exists activity_logs_occurred_at_idx on public.activity_logs (occurred_at desc);
create index if not exists activity_logs_tier_idx on public.activity_logs (actor_tier, occurred_at desc);
create index if not exists activity_logs_client_idx on public.activity_logs (client_id, occurred_at desc);

alter table public.activity_logs enable row level security;

drop policy if exists "Master admin reads activity logs" on public.activity_logs;
create policy "Master admin reads activity logs" on public.activity_logs
  for select using (public.current_tier() = 'master_admin');
-- No insert/update/delete policies: writes only via the security-definer
-- functions below or the service-role key.

-- Human-readable singular name for each logged table.
create or replace function public.activity_entity_name(tbl text)
returns text language sql immutable as $$
  select case tbl
    when 'perdiem_requests' then 'per diem request'
    when 'participants' then 'account'
    when 'events' then 'event'
    when 'venues' then 'venue'
    when 'clients' then 'organization'
    when 'client_modules' then 'organization module'
    when 'work_types' then 'work type'
    when 'documents' then 'document'
    when 'perdiem_bank_topups' then 'bank top-up'
    when 'salary_employers' then 'salary employer'
    when 'salary_employees' then 'salary employee'
    when 'salary_runs' then 'salary run'
    when 'salary_lines' then 'salary line'
    when 'salary_templates' then 'salary template'
    when 'hotel_payments' then 'hotel payment'
    when 'hotel_import_batches' then 'hotel import'
    when 'travel_payments' then 'travel payment'
    when 'travel_import_batches' then 'travel import'
    when 'funding_receipts' then 'refund receipt'
    else replace(tbl, '_', ' ')
  end;
$$;

-- Best label for a row: its name/person/reference, whichever exists.
create or replace function public.activity_row_label(r jsonb)
returns text language sql immutable as $$
  select left(coalesce(
    r->>'name', r->>'participant_name', r->>'employee_name', r->>'hotel_name',
    r->>'event_name', r->>'onedrive_file_name', r->>'payer', r->>'supplier',
    r->>'period', r->>'module_key', r->>'email', r->>'invoice_no',
    r->>'reference', r->>'description'
  ), 120);
$$;

-- Large values (participant arrays, JSON blobs) are summarised, not stored.
create or replace function public.activity_trim(v jsonb)
returns jsonb language sql immutable as $$
  select case when v is not null and length(v::text) > 300
              then to_jsonb('[large value, ' || length(v::text) || ' chars]')
              else v end;
$$;

-- Fields that change on every save and say nothing useful.
create or replace function public.activity_is_noise(k text)
returns boolean language sql immutable as $$
  select k in ('updated_at', 'updated_by', 'created_at', 'created_by');
$$;

create or replace function public.activity_actor(out actor_id uuid, out actor_name text, out actor_email text,
                                                  out actor_tier text, out actor_client uuid)
language plpgsql stable security definer set search_path = public as $$
begin
  actor_id := auth.uid();
  if actor_id is null then
    actor_tier := 'system';
    actor_name := 'System';
    return;
  end if;
  select p.name, p.email, p.access_tier::text, p.client_id
    into actor_name, actor_email, actor_tier, actor_client
  from public.participants p where p.id = actor_id;
  if actor_tier is null then
    actor_tier := 'unknown';
  end if;
end;
$$;

create or replace function public.log_table_changes()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  bulk_threshold constant int := 25;
  a record;
  n int;
  ent text := public.activity_entity_name(TG_TABLE_NAME);
  bulk_client uuid;
  r record;
  diff jsonb;
  k text;
  lbl text;
begin
  select * into a from public.activity_actor();

  -- Service-role changes to accounts (invite, delete, deactivate) are logged
  -- explicitly by the API routes, with the real admin as actor.
  if TG_TABLE_NAME = 'participants' and a.actor_id is null then
    return null;
  end if;

  if TG_OP = 'INSERT' then
    select count(*) into n from new_rows;
  elsif TG_OP = 'DELETE' then
    select count(*) into n from old_rows;
  else
    select count(*) into n from new_rows;
  end if;
  if n = 0 then
    return null;
  end if;

  if n > bulk_threshold then
    -- The organization, if every row belongs to the same one. Only the
    -- transition table(s) that exist for this operation may be referenced.
    if TG_OP = 'DELETE' then
      select case when count(distinct (to_jsonb(t)->>'client_id')) = 1 then min(to_jsonb(t)->>'client_id')::uuid end
        into bulk_client from old_rows t;
    else
      select case when count(distinct (to_jsonb(t)->>'client_id')) = 1 then min(to_jsonb(t)->>'client_id')::uuid end
        into bulk_client from new_rows t;
    end if;
    insert into public.activity_logs (actor_id, actor_name, actor_email, actor_tier, client_id, category, action,
                                      entity_type, summary, details)
    values (a.actor_id, a.actor_name, a.actor_email, a.actor_tier, coalesce(bulk_client, a.actor_client),
            'bulk', lower(TG_OP), TG_TABLE_NAME,
            case TG_OP when 'INSERT' then 'Imported/created ' when 'UPDATE' then 'Updated ' else 'Deleted ' end
              || n || ' ' || ent || ' records',
            jsonb_build_object('rows', n));
    return null;
  end if;

  if TG_OP = 'INSERT' then
    for r in select to_jsonb(t) as j from new_rows t loop
      lbl := public.activity_row_label(r.j);
      insert into public.activity_logs (actor_id, actor_name, actor_email, actor_tier, client_id, category, action,
                                        entity_type, entity_id, entity_label, summary)
      values (a.actor_id, a.actor_name, a.actor_email, a.actor_tier,
              coalesce((r.j->>'client_id')::uuid, case when TG_TABLE_NAME = 'clients' then (r.j->>'id')::uuid end, a.actor_client),
              'create', 'insert', TG_TABLE_NAME, r.j->>'id', lbl,
              'Created ' || ent || coalesce(' "' || lbl || '"', ''));
    end loop;
  elsif TG_OP = 'DELETE' then
    for r in select to_jsonb(t) as j from old_rows t loop
      lbl := public.activity_row_label(r.j);
      insert into public.activity_logs (actor_id, actor_name, actor_email, actor_tier, client_id, category, action,
                                        entity_type, entity_id, entity_label, summary)
      values (a.actor_id, a.actor_name, a.actor_email, a.actor_tier,
              coalesce((r.j->>'client_id')::uuid, case when TG_TABLE_NAME = 'clients' then (r.j->>'id')::uuid end, a.actor_client),
              'delete', 'delete', TG_TABLE_NAME, r.j->>'id', lbl,
              'Deleted ' || ent || coalesce(' "' || lbl || '"', ''));
    end loop;
  else
    -- Pair old/new rows by primary key (client_modules has a composite key).
    for r in
      select to_jsonb(o) as oj, to_jsonb(nw) as nj
      from old_rows o
      join new_rows nw on coalesce(to_jsonb(o)->>'id', (to_jsonb(o)->>'client_id') || ':' || (to_jsonb(o)->>'module_key'))
                        = coalesce(to_jsonb(nw)->>'id', (to_jsonb(nw)->>'client_id') || ':' || (to_jsonb(nw)->>'module_key'))
    loop
      diff := '{}'::jsonb;
      for k in select jsonb_object_keys(r.nj) loop
        if not public.activity_is_noise(k) and (r.oj->k) is distinct from (r.nj->k) then
          diff := diff || jsonb_build_object(k, jsonb_build_object('from', public.activity_trim(r.oj->k),
                                                                   'to', public.activity_trim(r.nj->k)));
        end if;
      end loop;
      continue when diff = '{}'::jsonb;
      lbl := public.activity_row_label(r.nj);
      insert into public.activity_logs (actor_id, actor_name, actor_email, actor_tier, client_id, category, action,
                                        entity_type, entity_id, entity_label, summary, details)
      values (a.actor_id, a.actor_name, a.actor_email, a.actor_tier,
              coalesce((r.nj->>'client_id')::uuid, case when TG_TABLE_NAME = 'clients' then (r.nj->>'id')::uuid end, a.actor_client),
              'update', 'update', TG_TABLE_NAME, r.nj->>'id', lbl,
              'Edited ' || ent || coalesce(' "' || lbl || '"', '')
                || ' (' || (select string_agg(replace(x, '_', ' '), ', ') from jsonb_object_keys(diff) x) || ')',
              jsonb_build_object('changes', diff));
    end loop;
  end if;
  return null;
end;
$$;

-- Attach to every main table: one trigger per operation (Postgres allows
-- transition tables only on single-event triggers).
do $$
declare
  t text;
  tables text[] := array[
    'perdiem_requests', 'participants', 'events', 'venues', 'clients', 'client_modules', 'work_types',
    'documents', 'perdiem_bank_topups', 'salary_employers', 'salary_employees', 'salary_runs',
    'salary_lines', 'salary_templates', 'hotel_payments', 'hotel_import_batches', 'travel_payments',
    'travel_import_batches', 'funding_receipts'
  ];
begin
  foreach t in array tables loop
    if to_regclass('public.' || t) is null then
      continue;
    end if;
    execute format('drop trigger if exists activity_log_ins on public.%I', t);
    execute format('drop trigger if exists activity_log_upd on public.%I', t);
    execute format('drop trigger if exists activity_log_del on public.%I', t);
    execute format('create trigger activity_log_ins after insert on public.%I referencing new table as new_rows '
                   'for each statement execute function public.log_table_changes()', t);
    execute format('create trigger activity_log_upd after update on public.%I referencing old table as old_rows new table as new_rows '
                   'for each statement execute function public.log_table_changes()', t);
    execute format('create trigger activity_log_del after delete on public.%I referencing old table as old_rows '
                   'for each statement execute function public.log_table_changes()', t);
  end loop;
end;
$$;

-- Sign-in logging, callable from the browser.
--   success: requires a session; the actor comes from auth.uid(), never
--            from the caller's arguments.
--   failure: no session; the email is matched to an account (if any) only
--            to categorise the attempt by tier.
create or replace function public.log_sign_in(p_success boolean, p_email text, p_portal text, p_method text default 'password')
returns void
language plpgsql security definer set search_path = public as $$
declare
  a record;
  acct record;
  portal text := left(coalesce(p_portal, 'unknown'), 40);
  method text := case when p_method = 'zoho' then 'zoho' else 'password' end;
begin
  if p_success then
    select * into a from public.activity_actor();
    if a.actor_id is null then
      return;
    end if;
    insert into public.activity_logs (actor_id, actor_name, actor_email, actor_tier, client_id, category, action, summary, details)
    values (a.actor_id, a.actor_name, a.actor_email, a.actor_tier, a.actor_client, 'sign_in', 'sign_in',
            'Signed in' || case when method = 'zoho' then ' with Zoho' else '' end || ' (' || portal || ')',
            jsonb_build_object('portal', portal, 'method', method));
  else
    select p.id, p.name, p.email, p.access_tier::text as tier, p.client_id into acct
    from public.participants p where lower(p.email) = lower(left(coalesce(p_email, ''), 254)) limit 1;
    insert into public.activity_logs (actor_id, actor_name, actor_email, actor_tier, client_id, category, action, summary, details)
    values (acct.id, acct.name, left(coalesce(acct.email, p_email), 254), coalesce(acct.tier, 'unknown'), acct.client_id,
            'sign_in', 'sign_in_failed',
            'Failed sign-in' || case when method = 'zoho' then ' with Zoho' else '' end || ' (' || portal || ')',
            jsonb_build_object('portal', portal, 'method', method));
  end if;
end;
$$;

revoke all on function public.log_sign_in(boolean, text, text, text) from public;
grant execute on function public.log_sign_in(boolean, text, text, text) to anon, authenticated;

-- Internal helpers are not part of the API.
revoke all on function public.log_table_changes() from public, anon, authenticated;
revoke all on function public.activity_actor() from public, anon, authenticated;

-- 12-month retention: purge daily at 02:00 UTC via pg_cron, if available.
create or replace function public.purge_old_activity_logs()
returns void language sql security definer set search_path = public as $$
  delete from public.activity_logs where occurred_at < now() - interval '12 months';
$$;
revoke all on function public.purge_old_activity_logs() from public, anon, authenticated;

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'purge-old-activity-logs') then
    perform cron.unschedule('purge-old-activity-logs');
  end if;
  perform cron.schedule('purge-old-activity-logs', '0 2 * * *', 'select public.purge_old_activity_logs()');
exception when others then
  raise notice 'pg_cron not available (%). Enable it in Database -> Extensions and re-run this block.', sqlerrm;
end;
$$;
