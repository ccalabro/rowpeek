-- expect public.posts protected
-- expect public.comments protected
create table posts (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), title text not null, published boolean not null default false);
create table comments (id uuid primary key default gen_random_uuid(), post_id uuid not null references posts(id), user_id uuid not null references auth.users(id), body text not null);
alter table posts enable row level security;
alter table comments enable row level security;
create policy "read" on posts for select using (published or user_id = auth.uid());
create policy "ins" on posts for insert with check (user_id = auth.uid());
create policy "upd" on posts for update using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "del" on posts for delete using (user_id = auth.uid());
create policy "read" on comments for select using (user_id = auth.uid());
create policy "ins" on comments for insert with check (user_id = auth.uid() and exists (select 1 from posts p where p.id = post_id));
