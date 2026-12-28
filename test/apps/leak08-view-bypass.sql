-- expect public.invoices protected
-- expect public.invoice_summary leaking read
create table invoices (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), amount int not null);
alter table invoices enable row level security;
create policy "own" on invoices for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create view invoice_summary as select id, user_id, amount from invoices;
revoke insert, update, delete on invoice_summary from anon, authenticated;
