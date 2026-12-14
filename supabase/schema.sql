-- Spenzit Stock. Paste this whole file into Supabase > SQL Editor and press Run (once).
-- The website can READ the tables. Every change goes through the functions below,
-- so stock can never go negative and history cannot be silently deleted.

create table if not exists products(
  id bigint generated always as identity primary key,
  name text not null check (length(name) between 1 and 150),
  sku text not null default '' check (length(sku) <= 40),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists products_name on products (lower(name));

create table if not exists moves(
  id bigint generated always as identity primary key,
  product_id bigint not null references products(id),
  type text not null check (type in ('in','jumia_out','jumia_return','sale','return','damaged','adjust')),
  qty int not null check (qty > 0),
  delta int not null,                       -- effect on the warehouse
  ref text not null default '',
  customer text not null default '',
  note text not null default '',
  moved_on date not null,
  damaged boolean not null default false,
  batch uuid,
  voided boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists moves_product on moves (product_id);
create index if not exists moves_batch on moves (batch);

-- If you ran the earlier version of this file, this removes the money parts.
alter table products drop column if exists cost, drop column if exists price, drop column if exists low_at;
alter table moves drop column if exists unit_price, drop column if exists unit_cost;
drop function if exists save_product(bigint,text,text,numeric,numeric,int,int);
drop function if exists add_partner(text,text);
drop function if exists add_ledger(bigint,text,numeric,text);
drop table if exists ledger;
drop table if exists partners;

alter table products enable row level security;
alter table moves enable row level security;

do $$ declare t text; begin
  foreach t in array array['products','moves'] loop
    execute format('drop policy if exists read_all on %I', t);
    execute format('create policy read_all on %I for select to anon, authenticated using (true)', t);
    execute format('revoke all on %I from anon, authenticated', t);
    execute format('grant select on %I to anon, authenticated', t);
  end loop;
end $$;

create or replace function stock_of(p_id bigint) returns int
language sql stable set search_path = public as
$$ select coalesce(sum(delta),0)::int from moves where product_id = p_id and not voided $$;

-- Saves several products in one go: all lines save, or none do.
-- p_lines: [{"pid":1,"qty":2,"damaged":false}]. For 'adjust', qty = number counted.
create or replace function record_stock(
  p_type text, p_lines jsonb, p_date date default null, p_ref text default '',
  p_customer text default '', p_note text default '', p_batch uuid default null
) returns json
language plpgsql security definer set search_path = public as $$
declare
  l jsonb; p products; n int; have int; d int; dmg boolean; out_now int;
  saved int := 0; warns text[] := '{}';
  today date := (now() at time zone 'Africa/Accra')::date;
begin
  if p_type is null or p_type not in ('in','jumia_out','jumia_return','sale','return','damaged','adjust') then
    raise exception 'Choose what happened to the stock.'; end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Add at least one product.'; end if;

  -- lock the products so two people saving at once cannot oversell
  perform 1 from products where id in (select (x->>'pid')::bigint from jsonb_array_elements(p_lines) x)
    order by id for update;

  if p_batch is not null and exists(select 1 from moves where batch = p_batch) then
    return json_build_object('saved', 0, 'warnings', array['That entry was already saved, so it was not added twice.']);
  end if;

  for l in select * from jsonb_array_elements(p_lines) loop
    select * into p from products where id = (l->>'pid')::bigint;
    if not found then raise exception 'One of the products no longer exists.'; end if;
    if coalesce(l->>'qty','') !~ '^[0-9]{1,7}$' or (p_type <> 'adjust' and (l->>'qty')::int < 1) then
      raise exception 'Enter a whole number for %.', p.name; end if;
    n := (l->>'qty')::int;
    have := stock_of(p.id);
    dmg := p_type in ('jumia_return','return') and coalesce((l->>'damaged')::boolean, false);

    if p_type = 'adjust' then
      d := n - have;
      continue when d = 0;
      n := abs(d);
    else
      d := case when dmg then 0 when p_type in ('in','jumia_return','return') then n else -n end;
    end if;
    if have + d < 0 then raise exception 'Only % of % in the warehouse.', have, p.name; end if;

    if p_type = 'jumia_return' then
      select coalesce(sum(case when type = 'jumia_out' then qty else -qty end),0) into out_now
        from moves where product_id = p.id and not voided and type in ('jumia_out','jumia_return');
      if n > out_now then warns := warns || (p.name || ': more returned from Jumia than recorded as sent. Please check.'); end if;
    end if;

    insert into moves(product_id,type,qty,delta,ref,customer,note,moved_on,damaged,batch)
    values (p.id, p_type, n, d,
      left(coalesce(p_ref,''),60), left(coalesce(p_customer,''),120), left(coalesce(p_note,''),255),
      least(coalesce(p_date, today), today), dmg, p_batch);
    saved := saved + 1;
  end loop;
  return json_build_object('saved', saved, 'warnings', warns);
end $$;

-- Undo: the entry stays in history, crossed out.
create or replace function void_move(p_id bigint) returns void
language plpgsql security definer set search_path = public as $$
declare m moves;
begin
  select * into m from moves where id = p_id;
  if not found then return; end if;
  perform 1 from products where id = m.product_id for update;
  select * into m from moves where id = p_id;
  if m.voided then return; end if;
  if stock_of(m.product_id) - m.delta < 0 then
    raise exception 'Cannot undo this: some of that stock has already left the warehouse. Undo the later entry first.'; end if;
  update moves set voided = true where id = p_id;
end $$;

-- p_id null = new product (p_qty becomes its opening stock)
create or replace function save_product(
  p_id bigint, p_name text, p_sku text, p_qty int default 0
) returns bigint
language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  p_name := btrim(coalesce(p_name,''));
  if p_name = '' then raise exception 'Give the product a name.'; end if;
  if exists(select 1 from products where lower(name) = lower(p_name) and id is distinct from p_id) then
    raise exception '"%" is already in your product list.', p_name; end if;
  if p_id is null then
    insert into products(name,sku) values (p_name, coalesce(p_sku,''))
    returning id into v_id;
    if coalesce(p_qty,0) > 0 then
      perform record_stock('in', jsonb_build_array(jsonb_build_object('pid',v_id,'qty',p_qty)), null, '', '', 'Opening stock');
    end if;
  else
    update products set name = p_name, sku = coalesce(p_sku,'') where id = p_id returning id into v_id;
  end if;
  return v_id;
end $$;

create or replace function set_product_active(p_id bigint, p_on boolean) returns void
language sql security definer set search_path = public as
$$ update products set active = p_on where id = p_id $$;

revoke execute on function record_stock, void_move, save_product, set_product_active from public;
grant execute on function record_stock, void_move, save_product, set_product_active to anon, authenticated;
