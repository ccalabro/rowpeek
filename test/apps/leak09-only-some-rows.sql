-- expect public.bookings leaking read
create table bookings (id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id), status text not null default 'pending' check (status in ('pending','confirmed','cancelled')), note text);
alter table bookings enable row level security;
create policy "read" on bookings for select to authenticated using (user_id = auth.uid() or status = 'confirmed');
create policy "ins" on bookings for insert with check (user_id = auth.uid());
