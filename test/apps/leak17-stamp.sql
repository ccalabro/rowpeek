-- expect public.pages leaking read,change,plant
create table pages (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, updated_by uuid references auth.users(id), body text not null);
alter table pages enable row level security;
create policy r on pages for select using (true);
create policy u on pages for update using (true) with check (updated_by = auth.uid() and user_id <> auth.uid());
create policy i on pages for insert with check (user_id = auth.uid());
