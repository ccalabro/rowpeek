-- expect public.tasks leaking read
-- expect public.profiles protected
create table teams (id uuid primary key default gen_random_uuid(), name text not null); alter table teams enable row level security;
create table profiles (id uuid primary key references auth.users(id) on delete cascade, team_id uuid references teams(id), name text);
alter table profiles enable row level security;
create policy "own read" on profiles for select using (id = auth.uid());
create policy "own add" on profiles for insert with check (id = auth.uid());
create policy "own change" on profiles for update using (id = auth.uid()) with check (id = auth.uid());
create policy "own delete" on profiles for delete using (id = auth.uid());
create table tasks (id uuid primary key default gen_random_uuid(), team_id uuid not null references teams(id), user_id uuid not null references auth.users(id) on delete cascade, title text not null);
alter table tasks enable row level security;
create policy "own read" on tasks for select using (user_id = auth.uid());
create policy "own add" on tasks for insert with check (user_id = auth.uid());
create policy "own change" on tasks for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own delete" on tasks for delete using (user_id = auth.uid());
create policy team on tasks for select using (team_id = (select team_id from profiles where id = auth.uid()));
