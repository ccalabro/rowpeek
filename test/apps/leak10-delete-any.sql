-- expect public.documents leaking delete,read
create table documents (id uuid primary key default gen_random_uuid(), owner_id uuid not null references auth.users(id), name text not null, secret text);
alter table documents enable row level security;
revoke select on documents from anon, authenticated;
grant select (id, name) on documents to anon, authenticated;
create policy "read" on documents for select using (true);
create policy "del" on documents for delete using (true);
create policy "ins" on documents for insert with check (owner_id = auth.uid());
