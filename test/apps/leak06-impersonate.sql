-- expect public.messages leaking create
create table messages (id uuid primary key default gen_random_uuid(), sender_id uuid not null references auth.users(id), content text not null);
alter table messages enable row level security;
create policy "read" on messages for select using (sender_id = auth.uid());
create policy "send" on messages for insert to authenticated with check (true);
