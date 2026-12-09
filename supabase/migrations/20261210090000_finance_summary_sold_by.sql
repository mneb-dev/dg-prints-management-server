-- Finance page: optional "Sold by" filter (orders.created_by, several users at once).
--
-- Adds p_created_by uuid[] (default null = everyone). When set, only the order-based figures follow
-- it: revenue (totals, counts, channel, payment method, daily series) and outstandingBalance.
-- Expenses aren't tied to a seller, so they stay shop-wide here; the portal hides them while filtering.
--
-- The old 2-arg function is dropped first so there's a single signature (no ambiguous overload);
-- the default keeps 2-arg callers (the currently deployed server) working.
-- Body otherwise identical to 20261109090000_finance_summary_count_partial_payments.sql.

drop function if exists finance_summary(date, date);

create function finance_summary(p_date_from date, p_date_to date, p_created_by uuid[] default null)
returns jsonb
language sql
stable
as $$
  with range_bounds as (
    select
      p_date_from::timestamptz as orders_from,
      (p_date_to + 1)::timestamptz as orders_to_exclusive
  ),
  revenue_orders as (
    select
      o.id,
      o.payment_status,
      case o.payment_status
        when 'paid' then o.total
        else least(greatest(coalesce(o.payment_down_payment, 0), 0), o.total)
      end as collected,
      o.created_at,
      o.channel,
      o.payment_method
    from orders o, range_bounds rb
    where o.payment_status in ('paid', 'partially_paid')
      and o.status not in ('cancelled', 'refunded', 'returned')
      and o.created_at >= rb.orders_from
      and o.created_at < rb.orders_to_exclusive
      and (p_created_by is null or o.created_by = any(p_created_by))
  ),
  range_expenses as (
    select e.id, e.amount, e.date, e.category, e.payment_method
    from expenses e
    where e.date >= p_date_from and e.date <= p_date_to
  ),
  revenue_total as (
    select
      coalesce(sum(collected), 0) as total,
      count(*) as cnt,
      count(*) filter (where payment_status = 'partially_paid') as partial_cnt
    from revenue_orders
  ),
  expense_total as (
    select coalesce(sum(amount), 0) as total, count(*) as cnt from range_expenses
  ),
  outstanding as (
    -- Same predicate as order_stats()'s outstandingBalance, scoped to this date range so it
    -- lines up with the KPI row's range selector.
    select coalesce(sum(o.payment_balance), 0) as total
    from orders o, range_bounds rb
    where o.payment_status not in ('paid', 'refunded')
      and o.created_at >= rb.orders_from
      and o.created_at < rb.orders_to_exclusive
      and (p_created_by is null or o.created_by = any(p_created_by))
  ),
  expenses_by_category as (
    select coalesce(jsonb_object_agg(category, total), '{}'::jsonb) as obj
    from (
      select category, sum(amount) as total
      from range_expenses
      group by category
    ) s
  ),
  revenue_by_channel as (
    select coalesce(jsonb_object_agg(channel, total), '{}'::jsonb) as obj
    from (
      select channel, sum(collected) as total
      from revenue_orders
      group by channel
    ) s
  ),
  revenue_by_payment_method as (
    select coalesce(jsonb_object_agg(coalesce(payment_method, 'unspecified'), total), '{}'::jsonb) as obj
    from (
      select payment_method, sum(collected) as total
      from revenue_orders
      group by payment_method
    ) s
  ),
  days as (
    select generate_series(p_date_from, p_date_to, interval '1 day')::date as d
  ),
  revenue_by_day as (
    select d.d as day, coalesce(sum(ro.collected), 0) as total
    from days d
    left join revenue_orders ro on ro.created_at::date = d.d
    group by d.d
  ),
  expenses_by_day as (
    select d.d as day, coalesce(sum(re.amount), 0) as total
    from days d
    left join range_expenses re on re.date = d.d
    group by d.d
  )
  select jsonb_build_object(
    'range', jsonb_build_object('from', p_date_from, 'to', p_date_to),
    'totalRevenue', (select total from revenue_total),
    'revenueOrderCount', (select cnt from revenue_total),
    'partialOrderCount', (select partial_cnt from revenue_total),
    'totalExpenses', (select total from expense_total),
    'expenseCount', (select cnt from expense_total),
    'netProfit', (select total from revenue_total) - (select total from expense_total),
    'outstandingBalance', (select total from outstanding),
    'expensesByCategory', (select obj from expenses_by_category),
    'revenueByChannel', (select obj from revenue_by_channel),
    'revenueByPaymentMethod', (select obj from revenue_by_payment_method),
    'series', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'date', rd.day,
        'revenue', rd.total,
        'expenses', ed.total
      ) order by rd.day), '[]'::jsonb)
      from revenue_by_day rd
      join expenses_by_day ed on ed.day = rd.day
    )
  );
$$;
