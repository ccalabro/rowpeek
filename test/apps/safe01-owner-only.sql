-- expect public.todos protected
-- expect public.profiles protected
create type priority as enum ('low','high');
create table profiles (id uuid primary key references auth.users(id) on delete cascade, display_name text not null, email text);
alter table profiles enable row level security;
create policy "own" on profiles for all using ((select auth.uid()) = id) with check ((select auth.uid()) = id);
create function make_profile() returns trigger language plpgsql security definer set search_path = public as $$ begin insert into profiles (id, display_name, email) values (new.id, coalesce(new.raw_user_meta_data->>'name','x'), new.email); return new; end $$;
create trigger on_signup after insert on auth.users for each row execute function make_profile();
create table todos (id uuid primary key default gen_random_uuid(), user_id uuid not null references profiles(id), title text not null check (char_length(title) > 3), level priority not null);
alter table todos enable row level security;
create policy "own" on todos for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
