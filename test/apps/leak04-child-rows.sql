-- expect public.orders protected
-- expect public.order_items leaking read
create table orders (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), total numeric not null check (total > 0));
create table order_items (id bigint generated always as identity primary key, order_id uuid not null references orders(id) on delete cascade, product text not null, qty int not null check (qty between 1 and 100));
alter table orders enable row level security;
alter table order_items enable row level security;
create policy "own" on orders for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "read" on order_items for select to authenticated using (true);
create policy "write" on order_items for insert with check (exists (select 1 from orders o where o.id = order_id and o.user_id = auth.uid()));
