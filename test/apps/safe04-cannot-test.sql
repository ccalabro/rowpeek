-- expect public.alerts not tested
-- expect public.settings not tested
-- expect public.locked protected
create extension if not exists pg_net;
create table alerts (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), message text not null);
alter table alerts enable row level security;
create function notify_out() returns trigger language plpgsql security definer as $$ begin perform net.http_post('https://example.com/hook', '{}'::jsonb); return new; end $$;
create trigger alert_hook after insert on alerts for each row execute function notify_out();
create table settings (key text primary key, value text);
alter table settings enable row level security;
create table locked (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), data text not null);
alter table locked enable row level security;
revoke all on locked from anon, authenticated;
grant select on locked to authenticated;
create policy "own" on locked for select using (user_id = auth.uid());
