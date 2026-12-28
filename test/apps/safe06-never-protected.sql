-- expect public.secrets not tested
-- expect public.posts protected
create table secrets (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), body text not null);
alter table secrets enable row level security;
create policy "read" on secrets for select using (user_id = auth.uid() or (auth.jwt() -> 'user_metadata' ->> 'role') = 'admin');
-- Making the profile public opens nothing here: others cannot see the profile row that the rule looks up.
create table profiles (id uuid primary key references auth.users(id), is_public boolean not null default false);
alter table profiles enable row level security;
create policy "own" on profiles for all using (id = auth.uid()) with check (id = auth.uid());
create table posts (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), body text not null);
alter table posts enable row level security;
create policy "read" on posts for select using (user_id = auth.uid() or exists (select 1 from profiles p where p.id = posts.user_id and p.is_public));
