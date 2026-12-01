-- list_orders equivalence check — run in the DEV SQL editor AFTER applying
-- 20261202092000_list_orders_dynamic.sql. Read-only: the old function is recreated as a temporary
-- function (pg_temp, gone when the session ends) and both are called with the same arguments.
--
-- Result: one row per case where the old and new versions disagree on the page's order ids or the
-- total. No rows = identical. Orders with exactly the same created_at may legitimately swap places
-- (neither version breaks such ties), so a mismatch there is worth a look, not automatically a bug.

-- 1) The previous list_orders, copied verbatim from 20261127100000_drop_order_tracking_number.sql.
create or replace function pg_temp.list_orders_legacy(
  p_search text default null,
  p_category text default null,
  p_status text[] default null,
  p_payment_status text default null,
  p_created_by uuid default null,
  p_date_from timestamptz default null,
  p_date_to timestamptz default null,
  p_limit int default 10,
  p_offset int default 0,
  p_sort_by text default 'created_at',
  p_sort_dir text default 'desc',
  p_has_or boolean default null,
  p_channel text default null,
  p_arranged boolean default null
)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id,
        'order_number', p.order_number,
        'customer_name', p.customer_name,
        'customer_phone', p.customer_phone,
        'status', p.status,
        'subtotal', p.subtotal,
        'discount', p.discount,
        'total', p.total,
        'notes', p.notes,
        'channel', p.channel,
        'additional_fees', p.additional_fees,
        'layout_fee', p.layout_fee,
        'layout_by', p.layout_by,
        'layout_by_name', coalesce(nullif(trim(coalesce(lu.first_name, '') || ' ' || coalesce(lu.last_name, '')), ''), ''),
        'created_at', p.created_at,
        'updated_at', p.updated_at,
        'created_by', p.created_by,
        'created_by_name', coalesce(nullif(trim(coalesce(cu.first_name, '') || ' ' || coalesce(cu.last_name, '')), ''), ''),
        'status_updated_by', p.status_updated_by,
        'status_updated_by_name', coalesce(nullif(trim(coalesce(su.first_name, '') || ' ' || coalesce(su.last_name, '')), ''), ''),
        'status_updated_at', p.status_updated_at,
        'shipping_address', p.shipping_address,
        'payment_status', p.payment_status,
        'payment_method', p.payment_method,
        'payment_down_payment', p.payment_down_payment,
        'payment_balance', p.payment_balance,
        'arranged_at', p.arranged_at,
        'or_request', (
          select jsonb_build_object(
            'id', r.id, 'name', r.name, 'address', r.address,
            'tin', r.tin, 'invoice_number', r.invoice_number,
            'created_at', r.created_at, 'updated_at', r.updated_at
          )
          from order_or_requests r where r.order_id = p.id
        ),
        'items', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', oi.id,
            'product_id', oi.product_id,
            'product_name', oi.product_name,
            'product_category', oi.product_category,
            'selected_options', oi.selected_options,
            'quantity', oi.quantity,
            'notes', oi.notes,
            'pricing', oi.pricing,
            'line_total', oi.line_total,
            'sticker_quotation', oi.sticker_quotation,
            'sort_order', oi.sort_order
          ) order by oi.sort_order)
          from order_items oi where oi.order_id = p.id
        ), '[]'::jsonb)
      ) order by
        case when p_sort_dir = 'asc' then p.sort_text end asc,
        case when p_sort_dir = 'desc' then p.sort_text end desc,
        case when p_sort_dir = 'asc' then p.sort_num end asc,
        case when p_sort_dir = 'desc' then p.sort_num end desc,
        case when p_sort_dir = 'asc' then p.sort_ts end asc,
        case when p_sort_dir = 'desc' then p.sort_ts end desc,
        case when p_sort_by = 'created_at' and p_sort_dir = 'asc' then p.created_at end asc,
        case when p_sort_by = 'created_at' and p_sort_dir = 'desc' then p.created_at end desc,
        p.created_at desc)
      from (
        select * from (
          select
            o.*,
            case p_sort_by
              when 'customer_name' then o.customer_name
            end as sort_text,
            case p_sort_by
              when 'order_number' then (substring(o.order_number from '(\d+)$'))::numeric
              when 'total' then o.total
            end as sort_num,
            case p_sort_by
              when 'status_updated_at' then coalesce(o.status_updated_at, o.created_at)
            end as sort_ts
          from orders o
          where
            (p_search is null or p_search = '' or
              o.order_number ilike '%' || p_search || '%' or
              o.customer_name ilike '%' || p_search || '%' or
              o.notes ilike '%' || p_search || '%' or
              o.shipping_address->>'name' ilike '%' || p_search || '%' or
              (length(regexp_replace(regexp_replace(p_search, '\D', '', 'g'), '^(63|0)', '')) >= 4 and
                regexp_replace(coalesce(o.shipping_address->>'phone', ''), '\D', '', 'g')
                  like '%' || regexp_replace(regexp_replace(p_search, '\D', '', 'g'), '^(63|0)', '') || '%') or
              exists (
                select 1 from order_items oi
                where oi.order_id = o.id and oi.notes ilike '%' || p_search || '%'
              ))
            and (p_status is null or array_length(p_status, 1) is null or o.status = any(p_status))
            and (p_payment_status is null or p_payment_status = '' or o.payment_status = p_payment_status)
            and (p_created_by is null or o.created_by = p_created_by)
            and (p_date_from is null or o.created_at >= p_date_from)
            and (p_date_to is null or o.created_at <= p_date_to)
            and (
              p_category is null or p_category = '' or exists (
                select 1 from order_items oi
                where oi.order_id = o.id and oi.product_category = p_category
              )
            )
            and (p_channel is null or p_channel = '' or o.channel = p_channel)
            and (
              p_has_or is null or
              exists (select 1 from order_or_requests r where r.order_id = o.id) = p_has_or
            )
            and (p_arranged is null or (o.arranged_at is not null) = p_arranged)
        ) f
        order by
          case when p_sort_dir = 'asc' then f.sort_text end asc,
          case when p_sort_dir = 'desc' then f.sort_text end desc,
          case when p_sort_dir = 'asc' then f.sort_num end asc,
          case when p_sort_dir = 'desc' then f.sort_num end desc,
          case when p_sort_dir = 'asc' then f.sort_ts end asc,
          case when p_sort_dir = 'desc' then f.sort_ts end desc,
          case when p_sort_by = 'created_at' and p_sort_dir = 'asc' then f.created_at end asc,
          case when p_sort_by = 'created_at' and p_sort_dir = 'desc' then f.created_at end desc,
          f.created_at desc
        limit p_limit offset p_offset
      ) p
      left join users cu on cu.id = p.created_by
      left join users su on su.id = p.status_updated_by
      left join users lu on lu.id = p.layout_by
    ), '[]'::jsonb),
    'total', (
      select count(*)
      from orders o
      where
        (p_search is null or p_search = '' or
          o.order_number ilike '%' || p_search || '%' or
          o.customer_name ilike '%' || p_search || '%' or
          o.notes ilike '%' || p_search || '%' or
          o.shipping_address->>'name' ilike '%' || p_search || '%' or
          (length(regexp_replace(regexp_replace(p_search, '\D', '', 'g'), '^(63|0)', '')) >= 4 and
            regexp_replace(coalesce(o.shipping_address->>'phone', ''), '\D', '', 'g')
              like '%' || regexp_replace(regexp_replace(p_search, '\D', '', 'g'), '^(63|0)', '') || '%') or
          exists (
            select 1 from order_items oi
            where oi.order_id = o.id and oi.notes ilike '%' || p_search || '%'
          ))
        and (p_status is null or array_length(p_status, 1) is null or o.status = any(p_status))
        and (p_payment_status is null or p_payment_status = '' or o.payment_status = p_payment_status)
        and (p_created_by is null or o.created_by = p_created_by)
        and (p_date_from is null or o.created_at >= p_date_from)
        and (p_date_to is null or o.created_at <= p_date_to)
        and (
          p_category is null or p_category = '' or exists (
            select 1 from order_items oi
            where oi.order_id = o.id and oi.product_category = p_category
          )
        )
        and (p_channel is null or p_channel = '' or o.channel = p_channel)
        and (
          p_has_or is null or
          exists (select 1 from order_or_requests r where r.order_id = o.id) = p_has_or
        )
        and (p_arranged is null or (o.arranged_at is not null) = p_arranged)
    )
  );
$$;

-- 2) Compare old vs new for a set of argument combinations. Search terms come from your own data
--    so every filter actually matches something.
with sample as (
  select
    (select order_number from orders order by created_at desc limit 1) as num,
    (select left(customer_name, 4) from orders where length(customer_name) >= 4 order by created_at desc limit 1) as name,
    (select right(regexp_replace(shipping_address->>'phone', '\D', '', 'g'), 4) from orders
       where length(regexp_replace(coalesce(shipping_address->>'phone', ''), '\D', '', 'g')) >= 4 limit 1) as phone4,
    (select left(shipping_address->>'name', 4) from orders where length(shipping_address->>'name') >= 4 limit 1) as recipient,
    (select product_category from order_items limit 1) as category,
    (select status from orders group by status order by count(*) desc limit 1) as status,
    (select created_by from orders where created_by is not null limit 1) as creator,
    (select channel from orders where channel <> '' limit 1) as channel
),
cases(label, a) as (
  select * from (values
    ('default', jsonb_build_object()),
    ('page 3', jsonb_build_object('limit', 10, 'offset', 20)),
    ('limit 100', jsonb_build_object('limit', 100))
  ) v
  union all select 'search number', jsonb_build_object('search', num) from sample
  union all select 'search name', jsonb_build_object('search', name) from sample
  union all select 'search phone', jsonb_build_object('search', phone4) from sample
  union all select 'search recipient', jsonb_build_object('search', recipient) from sample
  union all select 'category', jsonb_build_object('category', category) from sample
  union all select 'status', jsonb_build_object('status', jsonb_build_array(status)) from sample
  union all select 'payment unpaid', jsonb_build_object('payment', 'unpaid')
  union all select 'payment partial', jsonb_build_object('payment', 'partially_paid')
  union all select 'creator', jsonb_build_object('creator', creator) from sample
  union all select 'channel', jsonb_build_object('channel', channel) from sample
  union all select 'last 30 days', jsonb_build_object('from', now() - interval '30 days', 'to', now())
  union all select 'has OR', jsonb_build_object('has_or', true)
  union all select 'no OR', jsonb_build_object('has_or', false)
  union all select 'arranged', jsonb_build_object('arranged', true)
  union all select 'not arranged', jsonb_build_object('arranged', false)
  union all select 'sort ' || k || ' ' || d, jsonb_build_object('sort_by', k, 'sort_dir', d, 'offset', o)
    from unnest(array['created_at', 'order_number', 'customer_name', 'total', 'status_updated_at']) k,
         unnest(array['asc', 'desc']) d,
         unnest(array[0, 10]) o
),
args as (
  select label,
    nullif(a->>'search', '') as search,
    nullif(a->>'category', '') as category,
    case when a ? 'status' then array(select jsonb_array_elements_text(a->'status')) end as status,
    a->>'payment' as payment,
    (a->>'creator')::uuid as creator,
    (a->>'from')::timestamptz as dfrom,
    (a->>'to')::timestamptz as dto,
    coalesce((a->>'limit')::int, 10) as lim,
    coalesce((a->>'offset')::int, 0) as off,
    coalesce(a->>'sort_by', 'created_at') as sort_by,
    coalesce(a->>'sort_dir', 'desc') as sort_dir,
    (a->>'has_or')::boolean as has_or,
    a->>'channel' as channel,
    (a->>'arranged')::boolean as arranged
  from cases
),
results as (
  select label,
    pg_temp.list_orders_legacy(search, category, status, payment, creator, dfrom, dto, lim, off, sort_by, sort_dir, has_or, channel, arranged) as old,
    list_orders(search, category, status, payment, creator, dfrom, dto, lim, off, sort_by, sort_dir, has_or, channel, arranged) as new
  from args
)
select
  label,
  old->'total' as old_total,
  new->'total' as new_total,
  (select jsonb_agg(r->'order_number') from jsonb_array_elements(old->'rows') r) as old_page,
  (select jsonb_agg(r->'order_number') from jsonb_array_elements(new->'rows') r) as new_page,
  old->'rows' = new->'rows' as same_row_json
from results
where old->'total' <> new->'total'
   or (select jsonb_agg(r->'id') from jsonb_array_elements(old->'rows') r)
      is distinct from (select jsonb_agg(r->'id') from jsonb_array_elements(new->'rows') r)
   or old->'rows' <> new->'rows';