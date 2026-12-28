-- expect public.reports leaking read
-- expect public.subscriptions protected
create table subscriptions (id serial primary key, user_id uuid not null references auth.users(id), plan text not null default 'free');
alter table subscriptions enable row level security;
create policy s on subscriptions for select using (user_id = auth.uid());
create policy u on subscriptions for update using (user_id = auth.uid());
create table reports (id serial primary key, user_id uuid not null references auth.users(id), body text not null);
alter table reports enable row level security;
create policy s on reports for select using (user_id = auth.uid() or (select plan from subscriptions s where s.user_id = auth.uid()) = 'pro');
