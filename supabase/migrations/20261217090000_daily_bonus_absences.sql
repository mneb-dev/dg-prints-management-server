-- Absent staff don't earn the daily sales bonus for that day.
-- Must be applied after 20261216090000_add_payroll.sql. If that file is ever run again, run this one
-- again after it (it would put the previous versions of these functions back).
--
-- Absences come from the attendance marked when running payroll, drafts included. A half day still
-- earns the full bonus, and an absent person's sales still count toward the team's daily target.
-- Months already released keep their snapshot.

-- --- Who was absent --------------------------------------------------------------------------
-- Days a payroll marks someone absent. Not absent after all when another payroll has them working
-- that day (that's how an approved mistake is corrected), or when payroll already paid that day's
-- bonus. p_except_payroll_id leaves one payroll's marks out: the run form replaces them with its own.
create or replace function daily_bonus_absences(p_date_from date, p_date_to date, p_except_payroll_id uuid default null)
returns table(user_id uuid, day date)
language sql
stable
as $$
  with marks as materialized (
    select s.user_id, (d ->> 'date')::date as day, d ->> 'status' as status
    from payrolls p
    join payslips s on s.payroll_id = p.id
    cross join lateral jsonb_array_elements(s.days) d
    where p.period_start <= p_date_to
      and p.period_end >= p_date_from
      and p.id is distinct from p_except_payroll_id
      and s.user_id is not null
  )
  select m.user_id, m.day
  from marks m
  where m.day between p_date_from and p_date_to
  group by m.user_id, m.day
  having bool_and(m.status = 'absent')
    and not exists (
      select 1 from payslip_bonus_days b where b.user_id = m.user_id and b.day = m.day
    );
$$;

-- --- What staff are owed ---------------------------------------------------------------------
-- The previous daily_bonus_owed() under a new name: earned minus already paid, ignoring absences.
create or replace function daily_bonus_unpaid(p_date_from date, p_date_to date)
returns table(user_id uuid, day date, amount numeric)
language sql
stable
as $$
  select e.user_id, e.day, e.amount - coalesce(p.paid, 0)
  from daily_bonus_staff_days(p_date_from, p_date_to) e
  left join (
    select b.user_id, b.day, sum(b.amount) as paid
    from payslip_bonus_days b
    where b.day between p_date_from and p_date_to
    group by b.user_id, b.day
  ) p on p.user_id = e.user_id and p.day = e.day
  where e.amount > coalesce(p.paid, 0)
    and not exists (
      select 1 from daily_bonus_releases r
      where r.period_month = date_trunc('month', e.day)::date
    );
$$;

-- What can actually be paid: the above without absent days. Every payout goes through this.
create or replace function daily_bonus_owed(p_date_from date, p_date_to date)
returns table(user_id uuid, day date, amount numeric)
language sql
stable
as $$
  select b.user_id, b.day, b.amount
  from daily_bonus_unpaid(p_date_from, p_date_to) b
  where not exists (
    select 1 from daily_bonus_absences(p_date_from, p_date_to) a where a.user_id = b.user_id and a.day = b.day
  );
$$;

-- The bonus days one payroll pays. Its own absences always apply, even if another payroll has that
-- person working that day.
create or replace function payroll_bonus_owed(p_payroll_id uuid)
returns table(user_id uuid, day date, amount numeric)
language sql
stable
as $$
  select b.user_id, b.day, b.amount
  from payrolls p
  cross join lateral daily_bonus_owed(p.period_start, p.period_end) b
  where p.id = p_payroll_id
    and not exists (
      select 1
      from payslips s
      cross join lateral jsonb_array_elements(s.days) d
      where s.payroll_id = p.id
        and s.user_id = b.user_id
        and (d ->> 'date')::date = b.day
        and d ->> 'status' = 'absent'
    );
$$;

-- The run form's preview. The bonus comes per day because the form decides from its own attendance:
-- a day it marks absent is dropped, a day it marks worked is kept, and a day it doesn't cover
-- follows absentElsewhere. p_payroll_id = the draft being edited, null for a new payroll.
drop function if exists payroll_earnings(date, date);
create or replace function payroll_earnings(p_date_from date, p_date_to date, p_payroll_id uuid)
returns table(user_id uuid, commission numeric, commission_orders int, bonus_items jsonb)
language sql
stable
as $$
  with commissions as (
    select c.user_id, sum(c.amount) as amount, count(*)::int as orders
    from commission_owed(p_date_to) c
    group by c.user_id
  ),
  bonuses as (
    select
      b.user_id,
      jsonb_agg(jsonb_build_object(
        'date', b.day, 'amount', b.amount, 'absentElsewhere', a.user_id is not null
      ) order by b.day) as items
    from daily_bonus_unpaid(p_date_from, p_date_to) b
    left join daily_bonus_absences(p_date_from, p_date_to, p_payroll_id) a on a.user_id = b.user_id and a.day = b.day
    group by b.user_id
  )
  select
    coalesce(c.user_id, b.user_id),
    coalesce(c.amount, 0),
    coalesce(c.orders, 0),
    coalesce(b.items, '[]'::jsonb)
  from commissions c
  full join bonuses b on b.user_id = c.user_id;
$$;

-- --- Payroll: same bodies as 20261216090000, with the bonus from payroll_bonus_owed() --------
create or replace function payroll_lines(p_payroll_id uuid)
returns table(
  id uuid, user_id uuid, name text, days jsonb, adjustments jsonb, deductions jsonb,
  include_commission boolean, include_bonus boolean,
  daily_rate numeric, days_worked numeric, half_days int, absent_days int,
  basic_pay numeric, commission numeric, commission_orders int, bonus numeric, bonus_days int,
  adjustment_total numeric, gross numeric, deduction_total numeric, net_pay numeric
)
language sql
stable
as $$
  with pr as (
    select * from payrolls where payrolls.id = p_payroll_id
  ),
  earnings as materialized (
    select
      u.user_id,
      coalesce(sum(u.amount) filter (where u.kind = 'commission'), 0) as commission,
      (count(*) filter (where u.kind = 'commission'))::int as commission_orders,
      coalesce(sum(u.amount) filter (where u.kind = 'bonus'), 0) as bonus,
      (count(*) filter (where u.kind = 'bonus'))::int as bonus_days
    from pr
    cross join lateral (
      select c.user_id, c.amount, 'commission' as kind from commission_owed(pr.period_end) c
      union all
      select b.user_id, b.amount, 'bonus' from payroll_bonus_owed(pr.id) b
    ) u
    where pr.status = 'draft'
    group by u.user_id
  ),
  base as (
    select
      s.*,
      pr.status = 'approved' as is_approved,
      coalesce(nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), ''), 'Former staff') as staff_name,
      coalesce(u.daily_rate, 0) as live_rate,
      d.worked, d.halves, d.absents, x.total as ded_total, j.total as adj_total,
      e.commission as live_commission, e.commission_orders as live_orders,
      e.bonus as live_bonus, e.bonus_days as live_bonus_days
    from pr
    join payslips s on s.payroll_id = pr.id
    left join users u on u.id = s.user_id
    left join earnings e on e.user_id = s.user_id
    cross join lateral (
      select
        coalesce(sum(case v ->> 'status' when 'present' then 1 when 'half' then 0.5 else 0 end), 0) as worked,
        (count(*) filter (where v ->> 'status' = 'half'))::int as halves,
        (count(*) filter (where v ->> 'status' = 'absent'))::int as absents
      from jsonb_array_elements(s.days) v
    ) d
    cross join lateral (
      select coalesce(sum((v ->> 'amount')::numeric), 0) as total from jsonb_array_elements(s.deductions) v
    ) x
    cross join lateral (
      select coalesce(sum((v ->> 'amount')::numeric), 0) as total from jsonb_array_elements(s.adjustments) v
    ) j
  ),
  amounts as (
    select
      b.*,
      case when b.is_approved then b.daily_rate else b.live_rate end as a_rate,
      case when b.is_approved then b.basic_pay else round(b.live_rate * b.worked, 2) end as a_basic,
      case when b.is_approved then b.commission when b.include_commission then coalesce(b.live_commission, 0) else 0 end as a_commission,
      case when b.is_approved then b.commission_orders when b.include_commission then coalesce(b.live_orders, 0) else 0 end as a_orders,
      case when b.is_approved then b.bonus when b.include_bonus then coalesce(b.live_bonus, 0) else 0 end as a_bonus,
      case when b.is_approved then b.bonus_days when b.include_bonus then coalesce(b.live_bonus_days, 0) else 0 end as a_bonus_days
    from base b
  )
  select
    a.id, a.user_id, a.staff_name, a.days, a.adjustments, a.deductions, a.include_commission, a.include_bonus,
    a.a_rate, a.worked, a.halves, a.absents,
    a.a_basic, a.a_commission, a.a_orders, a.a_bonus, a.a_bonus_days,
    a.adj_total,
    a.a_basic + a.a_commission + a.a_bonus + a.adj_total,
    a.ded_total,
    a.a_basic + a.a_commission + a.a_bonus + a.adj_total - a.ded_total
  from amounts a
  order by a.staff_name, a.id;
$$;

create or replace function approve_payroll(p_id uuid, p_actor_id uuid, p_expected_total numeric)
returns jsonb
language plpgsql
as $$
declare
  v_payroll payrolls%rowtype;
  v_line record;
  v_expense_id uuid;
  v_total numeric;
  v_paid numeric;
  v_order_ids uuid[] := '{}';
  v_slip_orders uuid[];
begin
  perform pg_advisory_xact_lock(hashtext('staff_payouts'));

  select * into v_payroll from payrolls where id = p_id for update;
  if v_payroll.id is null then
    raise exception 'This payroll no longer exists.';
  end if;
  if v_payroll.status <> 'draft' then
    raise exception 'This payroll is already approved.';
  end if;

  create temporary table tmp_payroll_lines on commit drop as
  select * from payroll_lines(p_id);
  create temporary table tmp_payroll_commissions on commit drop as
  select * from commission_owed(v_payroll.period_end);
  create temporary table tmp_payroll_bonuses on commit drop as
  select * from payroll_bonus_owed(p_id);

  select sum(net_pay) into v_total from tmp_payroll_lines;
  if v_total is null then
    raise exception 'This payroll has no staff in it.';
  end if;
  if v_total <> round(p_expected_total, 2) then
    raise exception 'The amounts changed since you opened this payroll. Review the new total, then approve again.';
  end if;

  for v_line in select * from tmp_payroll_lines loop
    if v_line.user_id is null or v_line.net_pay <= 0 then
      raise exception '%''s net pay must be more than zero. Edit the payroll first.', v_line.name;
    end if;

    insert into expenses (id, date, amount, category, payment_method, notes, created_by, payroll_id)
    values (
      gen_random_uuid(),
      v_payroll.release_date,
      v_line.net_pay,
      'Payroll and Employee Costs',
      'Cash',
      'Payroll — ' || v_line.name || ' (' || to_char(v_payroll.period_start, 'FMMon FMDD') || ' – '
        || to_char(v_payroll.period_end, 'FMMon FMDD, YYYY') || ')',
      p_actor_id,
      p_id
    )
    returning id into v_expense_id;

    update payslips s
    set daily_rate = v_line.daily_rate,
        basic_pay = v_line.basic_pay,
        commission = v_line.commission,
        commission_orders = v_line.commission_orders,
        bonus = v_line.bonus,
        bonus_days = v_line.bonus_days,
        net_pay = v_line.net_pay,
        expense_id = v_expense_id
    where s.id = v_line.id;

    if v_line.include_commission then
      with paid as (
        update orders o
        set commission_released_at = now(),
            commission_released_by = p_actor_id,
            commission_released_amount = c.amount,
            commission_expense_id = v_expense_id,
            commission_payslip_id = v_line.id
        from tmp_payroll_commissions c
        where c.order_id = o.id and c.user_id = v_line.user_id
        returning o.id, o.commission_released_amount as amount
      )
      select coalesce(sum(amount), 0), coalesce(array_agg(id), '{}') into v_paid, v_slip_orders from paid;
      if v_paid <> v_line.commission then
        raise exception 'The amounts changed since you opened this payroll. Review the new total, then approve again.';
      end if;
      v_order_ids := v_order_ids || v_slip_orders;
    end if;

    if v_line.include_bonus then
      insert into payslip_bonus_days (payslip_id, user_id, day, amount)
      select v_line.id, b.user_id, b.day, b.amount from tmp_payroll_bonuses b where b.user_id = v_line.user_id;
    end if;
  end loop;

  update payrolls set status = 'approved', approved_by = p_actor_id, approved_at = now() where id = p_id;

  return to_jsonb(v_order_ids);
end;
$$;

-- --- Incentives page -------------------------------------------------------------------------
-- daily_bonus_summary(): same body as 20261215090000, minus absent days, plus absentSellers per day.
-- Releases and the history table read it, so they follow.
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
