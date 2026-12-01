-- order_stats(): also returns `partialPayments` ({ count, balance, oldestAt, over7d } over every
-- partially_paid order) for the Orders page follow-up banner and the dashboard Payments card.
-- The server used to compute it with a second query that pulled every partially paid row into
-- Node; here it comes from the same single GROUPING SETS scan as the other aggregates.
--
-- Same unfiltered row set as before (any order status), so `count` still equals
-- byPaymentStatus.partially_paid. Age is from created_at (orders have no payment timestamp), as in
-- the server's getPartialPaymentsSummary. Every existing key is unchanged.
--
-- Safe to apply before or after the server deploy: the server uses `partialPayments` when present
-- and falls back to its own query when not.

create or replace function order_stats()
returns jsonb
language sql
stable
parallel safe
as $$
  with grouped as (
    select
      status,
      payment_status,
      channel,
      count(*) as cnt,
      sum(payment_balance) filter (where payment_status not in ('paid', 'refunded')) as outstanding_sum,
      min(coalesce(status_updated_at, created_at)) as oldest_at,
      count(*) filter (where coalesce(status_updated_at, created_at) < now() - interval '7 days') as over_7d,
      count(*) filter (where coalesce(status_updated_at, created_at) < now() - interval '3 days') as over_3d,
      -- For the partialPayments summary (read from the payment_status grouping below).
      sum(payment_balance) as balance_sum,
      min(created_at) as oldest_created_at,
      count(*) filter (where created_at < now() - interval '7 days') as created_over_7d
    from orders
    group by grouping sets ((status), (payment_status), (channel), ())
  )
  select jsonb_build_object(
    'byStatus', (
      select coalesce(jsonb_object_agg(status, cnt), '{}'::jsonb)
      from grouped
      where status is not null
    ),
    'agingByStatus', (
      select coalesce(
        jsonb_object_agg(
          status,
          jsonb_build_object('oldestAt', oldest_at, 'over3d', over_3d, 'over7d', over_7d)
        ),
        '{}'::jsonb
      )
      from grouped
      where status is not null
    ),
    'byPaymentStatus', (
      select coalesce(jsonb_object_agg(payment_status, cnt), '{}'::jsonb)
      from grouped
      where payment_status is not null
    ),
    'byChannel', (
      select coalesce(jsonb_object_agg(channel, cnt), '{}'::jsonb)
      from grouped
      where channel is not null
    ),
    'outstandingBalance', (
      select coalesce(outstanding_sum, 0)
      from grouped
      where status is null and payment_status is null and channel is null
    ),
    'totalOrders', (
      select cnt
      from grouped
      where status is null and payment_status is null and channel is null
    ),
    'partialPayments', coalesce(
      (
        select jsonb_build_object(
          'count', cnt,
          'balance', round(coalesce(balance_sum, 0), 2),
          'oldestAt', oldest_created_at,
          'over7d', created_over_7d
        )
        from grouped
        where payment_status = 'partially_paid'
      ),
      jsonb_build_object('count', 0, 'balance', 0, 'oldestAt', null, 'over7d', 0)
    )
  );
$$;
