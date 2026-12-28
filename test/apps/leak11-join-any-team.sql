-- expect public.teams leaking read
-- expect public.team_members leaking attach
-- expect public.projects leaking read,change,delete,create,take
create table teams (id uuid primary key default gen_random_uuid(), name text not null);
create table team_members (team_id uuid not null references teams(id), user_id uuid not null references auth.users(id), primary key (team_id, user_id));
create table projects (id uuid primary key default gen_random_uuid(), team_id uuid not null references teams(id), name text not null);
create function is_member(t uuid) returns boolean language sql security definer set search_path = public as $$ select exists (select 1 from team_members where team_id = t and user_id = auth.uid()) $$;
alter table teams enable row level security;
alter table team_members enable row level security;
alter table projects enable row level security;
create policy "me" on team_members for select using (user_id = auth.uid());
create policy "join" on team_members for insert with check (user_id = auth.uid());
create policy "mine" on teams for select using (is_member(id));
create policy "members" on projects for all using (is_member(team_id)) with check (is_member(team_id));
