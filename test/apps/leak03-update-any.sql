-- expect public.articles leaking change,take
create table articles (id serial primary key, author_id uuid not null references auth.users(id), title text not null, published boolean not null default false);
alter table articles enable row level security;
create policy "read" on articles for select using (published or author_id = auth.uid());
create policy "ins" on articles for insert with check (author_id = auth.uid());
create policy "upd" on articles for update to authenticated using (true);
create policy "del" on articles for delete using (author_id = auth.uid());
