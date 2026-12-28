-- expect public.docs leaking read,change,take
-- expect public.files leaking read
create function is_open(v text) returns boolean language sql immutable as $$ select v = 'open' $$;
create table docs (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, state text);
alter table docs enable row level security;
create policy "own read" on docs for select using (user_id = auth.uid());
create policy "own add" on docs for insert with check (user_id = auth.uid());
create policy "own change" on docs for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on docs for delete using (user_id = auth.uid());
create policy a on docs for select using (is_open(state)); create policy b on docs for update using (is_open(state));
create table files (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade, audience text);
alter table files enable row level security;
create policy "own read" on files for select using (user_id = auth.uid());
create policy "own add" on files for insert with check (user_id = auth.uid());
create policy "own change" on files for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on files for delete using (user_id = auth.uid());
create policy a on files for select using (coalesce(audience, '') = 'all');
