-- expect public.teams protected
-- expect public.team_members protected
-- expect public.projects leaking read,change,delete,create,take,plant
create table teams (id uuid primary key default gen_random_uuid(), name text not null);
create table team_members (team_id uuid not null references teams(id), user_id uuid not null references auth.users(id), primary key (team_id, user_id));
create table projects (id uuid primary key default gen_random_uuid(), team_id uuid not null references teams(id), name text not null);
alter table teams enable row level security;
alter table team_members enable row level security;
alter table projects enable row level security;
create policy "me" on team_members for select using (user_id = auth.uid());
create policy "mine" on teams for select using (exists (select 1 from team_members m where m.team_id = teams.id and m.user_id = auth.uid()));
create policy "any" on projects for all to authenticated using (auth.uid() is not null) with check (auth.uid() is not null);
