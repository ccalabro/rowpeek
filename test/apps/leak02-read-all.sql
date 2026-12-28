-- expect public.notes leaking read
create table notes (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), body text not null);
alter table notes enable row level security;
create policy "read" on notes for select to authenticated using (true);
create policy "ins" on notes for insert with check (auth.uid() = user_id);
create policy "upd" on notes for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "del" on notes for delete using (auth.uid() = user_id);
