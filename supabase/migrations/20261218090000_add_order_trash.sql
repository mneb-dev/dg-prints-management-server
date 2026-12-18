-- Order Trash: deleting an order moves it here instead of destroying it; admins then restore it
-- or delete it for good.
--
-- The order is copied whole into trashed_orders and removed from orders in one transaction, so
-- nothing that reads orders (list_orders, order_stats, finance_summary, bonuses, payroll, …) has
-- to learn about trash: a trashed order drops out of every list and total exactly like a deleted
-- one did, and comes back unchanged on restore.
--
-- The snapshot is to_jsonb(orders.*) plus the child rows (order_items, order_or_requests) and the
-- shop_checkouts that pointed at it (their FK nulls order_id on delete). A new column on orders is
-- carried automatically; a new child table of orders must be added to trash_order and
-- restore_trashed_order.
--
-- Apply BEFORE deploying the server: DELETE /orders/:id calls trash_order.

create table if not exists trashed_orders (
  id uuid primary key,
  order_number text not null,
  customer_name text not null default '',
  total numeric(10, 2) not null default 0,
  order_row jsonb not null,
  items jsonb not null default '[]'::jsonb,
  or_request jsonb,
  shop_checkout_ids uuid[] not null default '{}',
  reason text not null,
  deleted_by uuid references users (id) on delete set null,
  deleted_at timestamptz not null default now()
);

create index if not exists trashed_orders_deleted_at_idx on trashed_orders (deleted_at desc);

alter table trashed_orders enable row level security;

-- Moves the order to trash. Returns the trashed order's id, or null when there's no such order.
create or replace function trash_order(p_id uuid, p_actor uuid, p_reason text)
returns uuid
language plpgsql
as $$
declare
  v_order orders%rowtype;
  v_row jsonb;
begin
  select * into v_order from orders where id = p_id for update;
  if not found then
    return null;
  end if;

  v_row := to_jsonb(v_order);
  v_row := jsonb_set(
    v_row,
    '{activity_log}',
    coalesce(v_row -> 'activity_log', '[]'::jsonb)
      || jsonb_build_array(jsonb_build_object(
        'at', now(), 'by', p_actor, 'action', 'deleted', 'note', p_reason
      ))
  );

  insert into trashed_orders (
    id, order_number, customer_name, total, order_row, items, or_request, shop_checkout_ids,
    reason, deleted_by
  )
  values (
    v_order.id,
    v_order.order_number,
    v_order.customer_name,
    v_order.total,
    v_row,
    coalesce((select jsonb_agg(to_jsonb(i) order by i.sort_order) from order_items i where i.order_id = p_id), '[]'::jsonb),
    (select to_jsonb(r) from order_or_requests r where r.order_id = p_id),
    coalesce((select array_agg(c.id) from shop_checkouts c where c.order_id = p_id), '{}'),
    p_reason,
    p_actor
  );

  delete from orders where id = p_id;
  return p_id;
end;
$$;

-- Puts a trashed order back exactly as it was (same id, order number, items, payment, payroll and
-- commission markers, activity log + a "restored" entry). Returns false when it isn't in trash.
-- References to rows deleted since (users, expenses, payslips) are cleared rather than failing.
create or replace function restore_trashed_order(p_id uuid, p_actor uuid)
returns boolean
language plpgsql
as $$
declare
  v_trash trashed_orders%rowtype;
  v_row jsonb;
  v_key text;
begin
  select * into v_trash from trashed_orders where id = p_id for update;
  if not found then
    return false;
  end if;

  if exists (select 1 from orders where id = p_id) then
    raise exception 'An order with this id already exists' using errcode = 'P0409';
  end if;
  if exists (select 1 from orders where order_number = v_trash.order_number) then
    raise exception 'Order number % is already used by another order', v_trash.order_number
      using errcode = 'P0409';
  end if;

  v_row := v_trash.order_row;
  foreach v_key in array array['created_by', 'status_updated_by', 'layout_by', 'commission_released_by'] loop
    if v_row ->> v_key is not null
       and not exists (select 1 from users where id = (v_row ->> v_key)::uuid) then
      v_row := jsonb_set(v_row, array[v_key], 'null'::jsonb);
    end if;
  end loop;
  if v_row ->> 'commission_expense_id' is not null
     and not exists (select 1 from expenses where id = (v_row ->> 'commission_expense_id')::uuid) then
    v_row := jsonb_set(v_row, '{commission_expense_id}', 'null'::jsonb);
  end if;
  if v_row ->> 'commission_payslip_id' is not null
     and not exists (select 1 from payslips where id = (v_row ->> 'commission_payslip_id')::uuid) then
    v_row := jsonb_set(v_row, '{commission_payslip_id}', 'null'::jsonb);
  end if;

  insert into orders select * from jsonb_populate_record(null::orders, v_row);

  -- The insert trigger stamps fully_paid_at with now() for a paid order; put the original back.
  -- (The update trigger keeps fully_paid_at when the order was and stays paid.)
  update orders
  set fully_paid_at = (v_row ->> 'fully_paid_at')::timestamptz
  where id = p_id and fully_paid_at is distinct from (v_row ->> 'fully_paid_at')::timestamptz;

  insert into order_items select * from jsonb_populate_recordset(null::order_items, v_trash.items);

  if v_trash.or_request is not null then
    insert into order_or_requests select * from jsonb_populate_record(null::order_or_requests, v_trash.or_request);
  end if;

  update shop_checkouts set order_id = p_id
  where id = any(v_trash.shop_checkout_ids) and order_id is null;

  perform append_order_activity(
    array[p_id],
    jsonb_build_object('at', now(), 'by', p_actor, 'action', 'restored')
  );

  delete from trashed_orders where id = p_id;
  return true;
end;
$$;

revoke execute on function trash_order(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function restore_trashed_order(uuid, uuid) from public, anon, authenticated;
grant execute on function trash_order(uuid, uuid, text) to service_role;
grant execute on function restore_trashed_order(uuid, uuid) to service_role;
