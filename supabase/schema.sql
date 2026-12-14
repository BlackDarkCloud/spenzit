-- Spenzit Stock. Paste this whole file into Supabase > SQL Editor and press Run (once).
-- The website can READ the tables. Every change goes through the functions below,
-- so stock can never go negative and history cannot be silently deleted.

create table if not exists products(
  id bigint generated always as identity primary key,
  name text not null check (length(name) between 1 and 150),
  sku text not null default '' check (length(sku) <= 40),
  cost numeric(12,2) not null default 0 check (cost >= 0),
  price numeric(12,2) not null default 0 check (price >= 0),
  low_at int not null default 5 check (low_at >= 0),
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
  unit_price numeric(12,2) not null default 0,
  unit_cost numeric(12,2) not null default 0,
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

create table if not exists partners(
  id bigint generated always as identity primary key,
  name text not null check (length(name) between 1 and 120),
  phone text not null default ''
);
create table if not exists ledger(
  id bigint generated always as identity primary key,
  partner_id bigint not null references partners(id),
  type text not null check (type in ('owed','paid')),
  amount numeric(12,2) not null check (amount > 0),
  note text not null default '',
  created_at timestamptz not null default now()
);

alter table products enable row level security;
alter table moves enable row level security;
alter table partners enable row level security;
alter table ledger enable row level security;

do $$ declare t text; begin
  foreach t in array array['products','moves','partners','ledger'] loop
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
-- p_lines: [{"pid":1,"qty":2,"price":210,"damaged":false}]. For 'adjust', qty = number counted.
create or replace function record_stock(
  p_type text, p_lines jsonb, p_date date default null, p_ref text default '',
  p_customer text default '', p_note text default '', p_batch uuid default null
) returns json
language plpgsql security definer set search_path = public as $$
declare
  l jsonb; p products; n int; have int; d int; dmg boolean; price numeric; out_now int;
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

    price := coalesce(nullif(l->>'price','')::numeric, case when p_type = 'in' then p.cost else p.price end);
    if price < 0 then raise exception 'Price cannot be negative.'; end if;

    insert into moves(product_id,type,qty,delta,unit_price,unit_cost,ref,customer,note,moved_on,damaged,batch)
    values (p.id, p_type, n, d, price, case when p_type = 'in' then price else p.cost end,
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
  p_id bigint, p_name text, p_sku text, p_cost numeric, p_price numeric, p_low int, p_qty int default 0
) returns bigint
language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  p_name := btrim(coalesce(p_name,''));
  if p_name = '' then raise exception 'Give the product a name.'; end if;
  if exists(select 1 from products where lower(name) = lower(p_name) and id is distinct from p_id) then
    raise exception '"%" is already in your product list.', p_name; end if;
  if p_id is null then
    insert into products(name,sku,cost,price,low_at)
    values (p_name, coalesce(p_sku,''), coalesce(p_cost,0), coalesce(p_price,0), coalesce(p_low,5))
    returning id into v_id;
    if coalesce(p_qty,0) > 0 then
      perform record_stock('in', jsonb_build_array(jsonb_build_object('pid',v_id,'qty',p_qty)), null, '', '', 'Opening stock');
    end if;
  else
    update products set name = p_name, sku = coalesce(p_sku,''), cost = coalesce(p_cost,0),
      price = coalesce(p_price,0), low_at = coalesce(p_low,5) where id = p_id returning id into v_id;
  end if;
  return v_id;
end $$;

create or replace function set_product_active(p_id bigint, p_on boolean) returns void
language sql security definer set search_path = public as
$$ update products set active = p_on where id = p_id $$;

create or replace function add_partner(p_name text, p_phone text) returns void
language sql security definer set search_path = public as
$$ insert into partners(name,phone) values (btrim(p_name), coalesce(p_phone,'')) $$;

create or replace function add_ledger(p_partner bigint, p_type text, p_amount numeric, p_note text) returns void
language sql security definer set search_path = public as
$$ insert into ledger(partner_id,type,amount,note) values (p_partner, p_type, p_amount, left(coalesce(p_note,''),255)) $$;

revoke execute on function record_stock, void_move, save_product, set_product_active, add_partner, add_ledger from public;
grant execute on function record_stock, void_move, save_product, set_product_active, add_partner, add_ledger to anon, authenticated;
