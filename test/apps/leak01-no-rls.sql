-- expect public.todos leaking read,change,delete,create,take,plant
create table todos (id bigint generated always as identity primary key, user_id uuid not null references auth.users(id) default auth.uid(), title text not null, done boolean default false);
