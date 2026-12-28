-- expect public.reports protected
-- expect public.subscriptions protected
create table subscriptions (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), active boolean not null default false);
alter table subscriptions enable row level security;
create policy s on subscriptions for select using (user_id = auth.uid());
create table reports (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), body text not null);
alter table reports enable row level security;
create policy s on reports for select using (user_id = auth.uid() or exists (select 1 from subscriptions s where s.user_id = auth.uid() and s.active));
create policy i on reports for insert with check (user_id = auth.uid());
create policy d on reports for delete using (user_id = auth.uid());
