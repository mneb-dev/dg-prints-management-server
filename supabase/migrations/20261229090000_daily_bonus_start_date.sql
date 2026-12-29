-- The daily bonus is now called "Daily Team Bonus" and officially starts on January 1, 2027: earlier
-- days earn nothing. Bonuses already paid by an approved payroll, and released months, stay as they are.
-- Must be applied after 20261223090000_payroll_expense_notes.sql. Safe to re-run. Re-running
-- 20261215090000, 20261216090000, 20261217090000 or 20261223090000 means re-running this one too.

-- First day that earns the bonus. The portal mirrors it as DAILY_BONUS_START_DATE.
create or replace function daily_bonus_start_date()
returns date
language sql
immutable
as $$
  select date '2027-01-01';
$$;

-- Same body as 20261216090000, minus the days before the start. Everything payroll pays reads this.
create or replace function daily_bonus_staff_days(p_date_from date, p_date_to date)
returns table(user_id uuid, day date, amount numeric)
language sql
stable
as $$
  with sales as materialized (
    select * from daily_bonus_staff_sales(p_date_from, p_date_to)
  ),
  totals as (
    select s.day, sum(s.own_sales) as total from sales s group by s.day
  )
  select s.created_by, s.day, t.amount
  from sales s
  join totals d on d.day = s.day
  cross join lateral (
    select dt.amount
    from daily_bonus_tiers dt
    where d.total >= dt.threshold
    order by dt.threshold desc
    limit 1
  ) t
  where s.day >= daily_bonus_start_date();
$$;

-- Same body as 20261217090000, but days before the start have no pool. Their sales and today's tier
-- progress are still returned, for the Incentives page's preview.
create or replace function daily_bonus_summary(
  p_date_from date,
  p_date_to date,
  p_caller_id uuid default null
)
returns jsonb
language sql
stable
as $$
  with period_month as (
    select date_trunc('month', p_date_from)::date as month
  ),
  release_row as (
    select r.*
    from daily_bonus_releases r, period_month pm
    where r.period_month = pm.month
  ),
  is_released as (
    select exists (select 1 from release_row) as v
  ),
  tiers as (
    select threshold, amount from daily_bonus_tiers
  ),
  live_rows as materialized (
    select s.day, s.created_by, s.own_sales, a.user_id is not null as is_absent
    from daily_bonus_staff_sales(p_date_from, p_date_to) s
    left join daily_bonus_absences(p_date_from, p_date_to) a on a.user_id = s.created_by and a.day = s.day
  ),
  live_days as (
    select
      d.day,
      d.total_staff_sales,
      coalesce(
        (
          select t.amount
          from tiers t
          where d.total_staff_sales >= t.threshold
            and d.day >= daily_bonus_start_date()
          order by t.threshold desc
          limit 1
        ),
        0
      ) as pool,
      d.sellers,
      d.absent_sellers
    from (
      -- An absent person's sales still count toward the team's target; they just don't earn.
      select
        day,
        sum(own_sales) as total_staff_sales,
        (count(*) filter (where not is_absent))::int as sellers,
        (count(*) filter (where is_absent))::int as absent_sellers
      from live_rows
      group by day
    ) d
  ),
  -- No split: every seller who wasn't absent on a tier-reaching day earns that day's full tier amount.
  live_staff as (
    select
      lr.created_by,
      sum(lr.own_sales) as own_sales,
      (count(*) filter (where ld.pool > 0 and not lr.is_absent))::int as days_earned,
      coalesce(sum(ld.pool) filter (where not lr.is_absent), 0) as commission_share
    from live_rows lr
    join live_days ld on ld.day = lr.day
    group by lr.created_by
  ),
  eff_days as (
    select day, total_staff_sales, pool, sellers, absent_sellers, pool * sellers as payout
    from live_days
    where not (select v from is_released)
    union all
    select
      (d ->> 'date')::date,
      (d ->> 'totalStaffSales')::numeric,
      (d ->> 'pool')::numeric,
      (d ->> 'sellers')::int,
      -- Not in months released before this migration.
      coalesce((d ->> 'absentSellers')::int, 0),
      (d ->> 'payout')::numeric
    from release_row rr, jsonb_array_elements(rr.days) d
  ),
  month_totals as (
    select
      coalesce(sum(total_staff_sales), 0) as total_staff_sales,
      coalesce(sum(payout), 0) as pool
    from eff_days
  ),
  eff_staff as (
    select
      ls.created_by,
      ls.own_sales,
      ls.days_earned,
      case when mt.pool > 0 then ls.commission_share / mt.pool * 100 else 0 end as percentage_share,
      ls.commission_share
    from live_staff ls, month_totals mt
    where not (select v from is_released)
    union all
    select s.user_id, s.own_sales, s.days_earned, s.percentage_share, s.commission_share
    from daily_bonus_release_shares s
    join release_row rr on rr.id = s.release_id
  ),
  today_row as (
    select
      t.day,
      coalesce(ed.total_staff_sales, 0) as total_staff_sales,
      coalesce(ed.pool, 0) as pool,
      coalesce(ed.sellers, 0) as sellers,
      coalesce(ed.absent_sellers, 0) as absent_sellers,
      coalesce(ed.payout, 0) as payout
    from (select (now() at time zone 'Asia/Manila')::date as day) t
    left join eff_days ed on ed.day = t.day
  )
  select jsonb_build_object(
    'totalStaffSales', mt.total_staff_sales,
    'pool', mt.pool,
    'today', (
      select jsonb_build_object(
        'date', tr.day,
        'totalStaffSales', tr.total_staff_sales,
        'pool', tr.pool,
        'sellers', tr.sellers,
        'absentSellers', tr.absent_sellers,
        'payout', tr.payout
      )
      from today_row tr
    ),
    'tiers', (
      select coalesce(jsonb_agg(
        jsonb_build_object(
          'threshold', t.threshold,
          'amount', t.amount,
          'progressPercent', least(tr.total_staff_sales / t.threshold, 1) * 100,
          'isMet', tr.total_staff_sales >= t.threshold
        ) order by t.threshold asc
      ), '[]'::jsonb)
      from tiers t, today_row tr
    ),
    'days', (
      select coalesce(jsonb_agg(
        jsonb_build_object(
          'date', ed.day,
          'totalStaffSales', ed.total_staff_sales,
          'pool', ed.pool,
          'sellers', ed.sellers,
          'absentSellers', ed.absent_sellers,
          'payout', ed.payout
        ) order by ed.day asc
      ), '[]'::jsonb)
      from eff_days ed
    ),
    'perStaff', (
      select coalesce(jsonb_agg(
        jsonb_build_object(
          'userId', es.created_by,
          'name', coalesce(nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), ''), ''),
          'ownSales', es.own_sales,
          'daysEarned', es.days_earned,
          'percentageShare', es.percentage_share,
          'commissionShare', es.commission_share
        ) order by es.commission_share desc, es.own_sales desc
      ), '[]'::jsonb)
      from eff_staff es
      left join users u on u.id = es.created_by
    ),
    'ownShare', (
      select jsonb_build_object(
        'ownSales', es.own_sales,
        'daysEarned', es.days_earned,
        'percentageShare', es.percentage_share,
        'commissionShare', es.commission_share
      )
      from eff_staff es
      where es.created_by = p_caller_id
    ),
    'releasedAt', (select rr.released_at from release_row rr),
    'releasedBy', (select rr.released_by from release_row rr),
    'releasedByName', (
      select coalesce(nullif(trim(coalesce(u2.first_name, '') || ' ' || coalesce(u2.last_name, '')), ''), '')
      from release_row rr
      join users u2 on u2.id = rr.released_by
    )
  )
  from month_totals mt;
$$;

-- Same body as 20261223090000, with the bonus's new name. Notes already written don't change.
create or replace function payroll_expense_note(p_slip jsonb, p_start date, p_end date)
returns text
language plpgsql
stable
as $$
declare
  c_money constant text := 'FM999,999,999,990.00';
  v_worked numeric := (p_slip ->> 'daysWorked')::numeric;
  v_half int := (p_slip ->> 'halfDays')::int;
  v_absent int := (p_slip ->> 'absentDays')::int;
  v_orders int := (p_slip ->> 'commissionOrders')::int;
  v_late numeric := (p_slip ->> 'lateBonus')::numeric;
  v_bonus_days int := (p_slip ->> 'bonusDays')::int - jsonb_array_length(p_slip -> 'lateBonusDays');
  v_lines text[];
  v_item jsonb;
begin
  v_lines := array[
    'Payroll — ' || (p_slip ->> 'name') || ' (' || to_char(p_start, 'FMMon FMDD') || ' – '
      || to_char(p_end, 'FMMon FMDD, YYYY') || ')',
    'Basic pay: ₱' || to_char((p_slip ->> 'basicPay')::numeric, c_money)
      || ' (₱' || to_char((p_slip ->> 'dailyRate')::numeric, c_money) || ' × ' || trim_scale(v_worked)
      || case when v_worked = 1 then ' day)' else ' days)' end
  ];

  if v_half > 0 or v_absent > 0 then
    v_lines := v_lines || concat_ws(' · ',
      case when v_half > 0 then 'Half days: ' || v_half end,
      case when v_absent > 0 then 'Absences: ' || v_absent end
    );
  end if;

  v_lines := v_lines || ('Layout commissions: ' || case
    when not (p_slip ->> 'includeCommission')::boolean then 'not included'
    else '₱' || to_char((p_slip ->> 'commission')::numeric, c_money)
      || case when v_orders > 0 then ' (' || v_orders || case when v_orders = 1 then ' order)' else ' orders)' end else '' end
  end);

  v_lines := v_lines || ('Daily Team Bonus: ' || case
    when not (p_slip ->> 'includeBonus')::boolean then 'not included'
    else '₱' || to_char((p_slip ->> 'bonus')::numeric - v_late, c_money)
      || case when v_bonus_days > 0 then ' (' || v_bonus_days || case when v_bonus_days = 1 then ' day)' else ' days)' end else '' end
  end);

  if v_late > 0 then
    v_lines := v_lines || ('Late bonus: ₱' || to_char(v_late, c_money) || ' (' || (
      select string_agg(to_char(d::date, 'FMMon FMDD'), ', ' order by d)
      from jsonb_array_elements_text(p_slip -> 'lateBonusDays') d
    ) || ')');
  end if;

  for v_item in select * from jsonb_array_elements(p_slip -> 'adjustments') loop
    v_lines := v_lines || ('Adjustment: ₱' || to_char((v_item ->> 'amount')::numeric, c_money)
      || ' (' || (v_item ->> 'remarks') || ')');
  end loop;

  v_lines := v_lines || ('Gross: ₱' || to_char((p_slip ->> 'gross')::numeric, c_money));

  for v_item in select * from jsonb_array_elements(p_slip -> 'deductions') loop
    v_lines := v_lines || ('Deduction: −₱' || to_char((v_item ->> 'amount')::numeric, c_money)
      || ' (' || (v_item ->> 'remarks') || ')');
  end loop;

  v_lines := v_lines || ('Net pay: ₱' || to_char((p_slip ->> 'netPay')::numeric, c_money));

  return array_to_string(v_lines, E'\n');
end;
$$;
