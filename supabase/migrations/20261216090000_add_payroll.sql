-- Payroll module: admins run payroll as a draft, approve it, and staff then see their own payslip.
-- Must be applied after 20261215090000_add_daily_sales_bonus.sql.
--
-- Net pay = basic (daily rate x days worked) + layout commissions + daily sales bonus
-- + adjustments (extra pay an admin adds, e.g. a shortfall from the last payout) - deductions.
-- Approving creates one expense per staff member and marks the commissions/bonus days it covers as
-- paid, so the Incentives page can't pay them again (and the other way around). While a payroll is
-- a draft its amounts are always computed live; approval freezes them on the payslip.
--
-- Everything that pays staff (here and on the Incentives page) takes the same advisory lock, so two
-- admins can't pay the same commission or bonus at the same moment.

-- --- Tables ----------------------------------------------------------------------------------
create table if not exists payrolls (
  id uuid primary key default gen_random_uuid(),
  period_start date not null,
  period_end date not null,
  -- When the money is handed out; also the date of the expenses.
  release_date date not null,
  status text not null default 'draft' check (status in ('draft', 'approved')),
  created_by uuid references users(id) on delete set null,
  approved_by uuid references users(id) on delete set null,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (period_end >= period_start)
);

create index if not exists payrolls_period_end_idx on payrolls (period_end desc);

create table if not exists payslips (
  id uuid primary key default gen_random_uuid(),
  payroll_id uuid not null references payrolls(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  -- The period's working days for this person: [{ date, status: present | half | absent }].
  days jsonb not null default '[]'::jsonb,
  -- [{ amount, remarks }]
  deductions jsonb not null default '[]'::jsonb,
  include_commission boolean not null default true,
  include_bonus boolean not null default true,
  -- Frozen on approval, null while the payroll is a draft.
  daily_rate numeric(10, 2),
  basic_pay numeric(10, 2),
  commission numeric(10, 2),
  commission_orders int,
  bonus numeric(10, 2),
  bonus_days int,
  net_pay numeric(10, 2),
  expense_id uuid references expenses(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (payroll_id, user_id)
);

-- Extra pay, [{ amount, remarks }]. Its own statement so databases that ran an earlier copy of this
-- migration get the column too.
alter table payslips add column if not exists adjustments jsonb not null default '[]'::jsonb;

create index if not exists payslips_user_id_idx on payslips (user_id);

-- Daily bonuses paid through payroll. A day can appear on two payslips only as a top-up (e.g. a
-- late payment moved that day to a higher tier after the first payroll).
create table if not exists payslip_bonus_days (
  payslip_id uuid not null references payslips(id) on delete cascade,
  user_id uuid references users(id) on delete set null,
  day date not null,
  amount numeric(10, 2) not null check (amount > 0),
  primary key (payslip_id, day)
);

create index if not exists payslip_bonus_days_user_day_idx on payslip_bonus_days (user_id, day);

alter table payrolls enable row level security;
alter table payslips enable row level security;
alter table payslip_bonus_days enable row level security;
-- No policies: default-deny for anon/authenticated via the Data API.
-- The Express server uses the service_role key, which bypasses RLS.

drop trigger if exists payrolls_set_updated_at on payrolls;
create trigger payrolls_set_updated_at
  before update on payrolls
  for each row
  execute function set_updated_at();

-- Markers: which payroll created an expense / paid an order's commission.
alter table expenses add column if not exists payroll_id uuid references payrolls(id) on delete set null;
alter table orders add column if not exists commission_payslip_id uuid references payslips(id) on delete set null;
create index if not exists orders_commission_payslip_id_idx
  on orders (commission_payslip_id) where commission_payslip_id is not null;

-- Part of a released month's share that payroll had already paid (the release expense covers the rest).
alter table daily_bonus_release_shares add column if not exists paid_in_payroll numeric(10, 2) not null default 0;

-- --- What staff are owed ---------------------------------------------------------------------
-- Daily bonus each person earned per Manila day: every seller on a day that reached a tier earns
-- that tier's full amount (same rule as daily_bonus_summary).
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
  ) t;
$$;

-- The same, minus what payroll already paid. Months released on the Incentives page owe nothing.
create or replace function daily_bonus_owed(p_date_from date, p_date_to date)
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

-- Paid, unreleased layout commissions on orders created up to p_date_to (Manila). Same eligibility
-- as list_commission_orders.
create or replace function commission_owed(p_date_to date)
returns table(user_id uuid, order_id uuid, amount numeric)
language sql
stable
as $$
  select o.layout_by, o.id, round(o.layout_fee * (u.commission_rate / 100.0), 2)
  from orders o
  join users u on u.id = o.layout_by
  where o.commission_released_at is null
    and o.payment_status = 'paid'
    and o.status not in ('cancelled', 'refunded', 'returned')
    and o.created_at < ((p_date_to + 1)::timestamp at time zone 'Asia/Manila')
    and round(o.layout_fee * (u.commission_rate / 100.0), 2) > 0;
$$;

-- Commission (all unpaid up to the period's end) and daily bonus (the period's days) per person.
create or replace function payroll_earnings(p_date_from date, p_date_to date)
returns table(user_id uuid, commission numeric, commission_orders int, bonus numeric, bonus_days int)
language sql
stable
as $$
  select
    u.user_id,
    coalesce(sum(u.amount) filter (where u.kind = 'commission'), 0),
    (count(*) filter (where u.kind = 'commission'))::int,
    coalesce(sum(u.amount) filter (where u.kind = 'bonus'), 0),
    (count(*) filter (where u.kind = 'bonus'))::int
  from (
    select c.user_id, c.amount, 'commission' as kind from commission_owed(p_date_to) c
    union all
    select b.user_id, b.amount, 'bonus' from daily_bonus_owed(p_date_from, p_date_to) b
  ) u
  group by u.user_id;
$$;

-- --- Reading payrolls ------------------------------------------------------------------------
-- A payroll's payslips with every amount: live while it's a draft, frozen once approved.
-- Dropped first because an earlier copy of this migration returned different columns.
drop function if exists payroll_lines(uuid);
create function payroll_lines(p_payroll_id uuid)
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
    select e.* from pr, payroll_earnings(pr.period_start, pr.period_end) e where pr.status = 'draft'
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

-- The API's payslip shape. p_user_id limits it to one person's payslip.
create or replace function payroll_lines_json(p_payroll_id uuid, p_user_id uuid default null)
returns jsonb
language sql
stable
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', l.id,
    'userId', l.user_id,
    'name', l.name,
    'days', l.days,
    'adjustments', l.adjustments,
    'deductions', l.deductions,
    'includeCommission', l.include_commission,
    'includeBonus', l.include_bonus,
    'dailyRate', l.daily_rate,
    'daysWorked', l.days_worked,
    'halfDays', l.half_days,
    'absentDays', l.absent_days,
    'basicPay', l.basic_pay,
    'commission', l.commission,
    'commissionOrders', l.commission_orders,
    'bonus', l.bonus,
    'bonusDays', l.bonus_days,
    'adjustmentTotal', l.adjustment_total,
    'gross', l.gross,
    'deductionTotal', l.deduction_total,
    'netPay', l.net_pay
  ) order by l.name, l.id), '[]'::jsonb)
  from payroll_lines(p_payroll_id) l
  where p_user_id is null or l.user_id = p_user_id;
$$;

-- One payroll with all its payslips; null when it doesn't exist.
create or replace function get_payroll(p_id uuid)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'id', p.id,
    'periodStart', p.period_start,
    'periodEnd', p.period_end,
    'releaseDate', p.release_date,
    'status', p.status,
    'createdByName', coalesce(trim(c.first_name || ' ' || c.last_name), ''),
    'createdAt', p.created_at,
    'approvedByName', coalesce(trim(a.first_name || ' ' || a.last_name), ''),
    'approvedAt', p.approved_at,
    'payslips', payroll_lines_json(p.id)
  )
  from payrolls p
  left join users c on c.id = p.created_by
  left join users a on a.id = p.approved_by
  where p.id = p_id;
$$;

-- Admin list, newest period first. lastPeriodEnd = where the next payroll's period picks up.
create or replace function list_payrolls(p_limit int default 10, p_offset int default 0)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id,
        'periodStart', p.period_start,
        'periodEnd', p.period_end,
        'releaseDate', p.release_date,
        'status', p.status,
        'staffCount', t.staff_count,
        'totalNet', t.total_net
      ) order by p.period_end desc, p.created_at desc)
      from (
        select * from payrolls order by period_end desc, created_at desc limit p_limit offset p_offset
      ) p
      cross join lateral (
        select count(*)::int as staff_count, coalesce(sum(l.net_pay), 0) as total_net from payroll_lines(p.id) l
      ) t
    ), '[]'::jsonb),
    'total', (select count(*) from payrolls),
    'lastPeriodEnd', (select max(period_end) from payrolls)
  );
$$;

-- A staff member's own approved payslips, newest first. Drafts are never returned.
create or replace function my_payslips(p_user_id uuid, p_limit int default 10, p_offset int default 0)
returns jsonb
language sql
stable
as $$
  with mine as (
    select p.id, p.period_start, p.period_end, p.release_date, p.approved_at
    from payrolls p
    join payslips s on s.payroll_id = p.id
    where s.user_id = p_user_id and p.status = 'approved'
  )
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(
        (payroll_lines_json(m.id, p_user_id) -> 0) || jsonb_build_object(
          'periodStart', m.period_start,
          'periodEnd', m.period_end,
          'releaseDate', m.release_date,
          'approvedAt', m.approved_at
        ) order by m.release_date desc, m.approved_at desc
      )
      from (select * from mine order by release_date desc, approved_at desc limit p_limit offset p_offset) m
    ), '[]'::jsonb),
    'total', (select count(*) from mine)
  );
$$;

-- --- Draft -> approved -> (reopen) -----------------------------------------------------------
-- Creates a draft, or replaces the draft in payload.id. Payload:
--   { id?, periodStart, periodEnd, releaseDate,
--     payslips: [{ userId, days: [{date,status}], adjustments: [{amount,remarks}], deductions: [{amount,remarks}], includeCommission, includeBonus }] }
create or replace function save_payroll(p_payload jsonb, p_actor_id uuid)
returns uuid
language plpgsql
as $$
declare
  v_id uuid := (p_payload ->> 'id')::uuid;
  v_start date := (p_payload ->> 'periodStart')::date;
  v_end date := (p_payload ->> 'periodEnd')::date;
  v_release date := (p_payload ->> 'releaseDate')::date;
  v_status text;
  v_slip jsonb;
  v_user record;
  v_conflict date;
  v_line record;
begin
  perform pg_advisory_xact_lock(hashtext('staff_payouts'));

  if v_end > (now() at time zone 'Asia/Manila')::date then
    raise exception 'The pay period cannot end in the future.';
  end if;

  if v_id is null then
    insert into payrolls (period_start, period_end, release_date, created_by)
    values (v_start, v_end, v_release, p_actor_id)
    returning id into v_id;
  else
    select status into v_status from payrolls where id = v_id for update;
    if v_status is null then
      raise exception 'This payroll no longer exists.';
    end if;
    if v_status <> 'draft' then
      raise exception 'This payroll is already approved. Reopen it to make changes.';
    end if;
    update payrolls set period_start = v_start, period_end = v_end, release_date = v_release where id = v_id;
    delete from payslips where payroll_id = v_id;
  end if;

  for v_slip in select * from jsonb_array_elements(p_payload -> 'payslips')
  loop
    select id, first_name, role, status, daily_rate into v_user from users where id = (v_slip ->> 'userId')::uuid;
    if v_user.id is null or v_user.role <> 'staff' or v_user.status <> 'active' or coalesce(v_user.daily_rate, 0) <= 0 then
      raise exception '% is not an active staff member with a daily rate.', coalesce(v_user.first_name, 'Someone in this payroll');
    end if;

    if exists (
      select 1 from jsonb_array_elements(v_slip -> 'days') d
      where (d ->> 'date')::date not between v_start and v_end
    ) then
      raise exception '%''s days must be inside the pay period.', v_user.first_name;
    end if;

    -- Nobody is paid twice for the same day.
    select min((d ->> 'date')::date) into v_conflict
    from jsonb_array_elements(v_slip -> 'days') d
    where d ->> 'status' <> 'absent'
      and exists (
        select 1
        from payslips s, jsonb_array_elements(s.days) o
        where s.user_id = v_user.id
          and s.payroll_id <> v_id
          and o ->> 'status' <> 'absent'
          and (o ->> 'date')::date = (d ->> 'date')::date
      );
    if v_conflict is not null then
      raise exception '% is already paid for % in another payroll.', v_user.first_name, to_char(v_conflict, 'FMMon FMDD');
    end if;

    insert into payslips (payroll_id, user_id, days, adjustments, deductions, include_commission, include_bonus)
    values (
      v_id,
      v_user.id,
      v_slip -> 'days',
      coalesce(v_slip -> 'adjustments', '[]'::jsonb),
      v_slip -> 'deductions',
      (v_slip ->> 'includeCommission')::boolean,
      (v_slip ->> 'includeBonus')::boolean
    );
  end loop;

  for v_line in select * from payroll_lines(v_id) loop
    if v_line.net_pay <= 0 then
      raise exception '%''s net pay must be more than zero.', v_line.name;
    end if;
  end loop;

  return v_id;
end;
$$;

-- p_expected_total is the total net pay the admin saw. Commissions, bonuses and daily rates are live
-- while a payroll is a draft, so if anything moved since, nothing is approved and they review again.
-- Returns the ids of the orders whose commission was paid (for the order activity log).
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
  select * from daily_bonus_owed(v_payroll.period_start, v_payroll.period_end);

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

-- Back to draft: removes the expenses, puts the commissions and bonuses back as unpaid, and hides
-- the payslips from staff. Returns the affected order ids.
create or replace function reopen_payroll(p_id uuid)
returns jsonb
language plpgsql
as $$
declare
  v_status text;
  v_month date;
  v_order_ids uuid[];
begin
  perform pg_advisory_xact_lock(hashtext('staff_payouts'));

  select status into v_status from payrolls where id = p_id for update;
  if v_status is null then
    raise exception 'This payroll no longer exists.';
  end if;
  if v_status <> 'approved' then
    raise exception 'This payroll is already a draft.';
  end if;

  -- That release left out what this payroll paid; reopening now would leave those days unpaid.
  select min(r.period_month) into v_month
  from daily_bonus_releases r
  join payslip_bonus_days b on date_trunc('month', b.day)::date = r.period_month
  join payslips s on s.id = b.payslip_id
  where s.payroll_id = p_id;
  if v_month is not null then
    raise exception 'The % daily bonus has been released since. Undo that release on the Incentives page first.',
      to_char(v_month, 'FMMonth YYYY');
  end if;

  with undone as (
    update orders o
    set commission_released_at = null,
        commission_released_by = null,
        commission_released_amount = null,
        commission_expense_id = null,
        commission_payslip_id = null
    from payslips s
    where s.payroll_id = p_id and o.commission_payslip_id = s.id
    returning o.id
  )
  select coalesce(array_agg(id), '{}') into v_order_ids from undone;

  delete from payslip_bonus_days where payslip_id in (select id from payslips where payroll_id = p_id);
  delete from expenses where payroll_id = p_id;

  update payslips
  set daily_rate = null, basic_pay = null, commission = null, commission_orders = null,
      bonus = null, bonus_days = null, net_pay = null, expense_id = null
  where payroll_id = p_id;
  update payrolls set status = 'draft', approved_by = null, approved_at = null where id = p_id;

  return to_jsonb(v_order_ids);
end;
$$;

-- --- Incentives page: never pay what payroll already paid ------------------------------------
-- release_commission_orders(): same body as 20260910190000, plus the payout lock.
create or replace function release_commission_orders(p_order_ids uuid[], p_actor_id uuid)
returns jsonb
language plpgsql
as $$
declare
  v_group record;
  v_expense_id uuid;
  v_released_ids uuid[] := '{}';
begin
  perform pg_advisory_xact_lock(hashtext('staff_payouts'));

  create temporary table tmp_released_orders on commit drop as
  select o.id, o.layout_by, o.layout_fee * (u.commission_rate / 100.0) as amount
  from orders o
  join users u on u.id = o.layout_by
  where o.id = any(p_order_ids)
    and o.payment_status = 'paid'
    and o.commission_released_at is null;

  if not exists (select 1 from tmp_released_orders) then
    return '[]'::jsonb;
  end if;

  for v_group in
    select layout_by, sum(amount) as total_amount, array_agg(id) as order_ids, count(*) as order_count
    from tmp_released_orders
    group by layout_by
  loop
    insert into expenses (id, date, amount, category, payment_method, notes, created_by, commission_order_ids)
    values (
      gen_random_uuid(),
      current_date,
      v_group.total_amount,
      'Payroll and Employee Costs',
      'Cash',
      'Commission release — '
        || (select trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')) from users where id = v_group.layout_by)
        || ' (' || v_group.order_count || ' order' || case when v_group.order_count = 1 then '' else 's' end || ')',
      p_actor_id,
      v_group.order_ids
    )
    returning id into v_expense_id;

    update orders o
    set commission_released_at = now(),
        commission_released_by = p_actor_id,
        commission_released_amount = tro.amount,
        commission_expense_id = v_expense_id
    from tmp_released_orders tro
    where o.id = tro.id and tro.layout_by = v_group.layout_by;

    v_released_ids := v_released_ids || v_group.order_ids;
  end loop;

  return to_jsonb(v_released_ids);
end;
$$;


-- unrelease_commission_orders(): same body as 20260910190000, plus the lock and a refusal for orders
-- paid through payroll (it would otherwise delete that person's whole payroll expense).
create or replace function unrelease_commission_orders(p_order_ids uuid[])
returns jsonb
language plpgsql
as $$
declare
  v_expense_id uuid;
  v_unreleased_ids uuid[];
begin
  perform pg_advisory_xact_lock(hashtext('staff_payouts'));

  if exists (select 1 from orders where id = any(p_order_ids) and commission_payslip_id is not null) then
    raise exception 'This commission was paid through payroll. Reopen that payroll to undo it.';
  end if;

  create temporary table tmp_unreleased_orders on commit drop as
  select o.id, o.commission_expense_id, o.commission_released_amount
  from orders o
  where o.id = any(p_order_ids) and o.commission_released_at is not null;

  if not exists (select 1 from tmp_unreleased_orders) then
    return '[]'::jsonb;
  end if;

  update orders o
  set commission_released_at = null,
      commission_released_by = null,
      commission_released_amount = null,
      commission_expense_id = null
  from tmp_unreleased_orders t
  where o.id = t.id;

  for v_expense_id in
    select distinct commission_expense_id from tmp_unreleased_orders where commission_expense_id is not null
  loop
    -- Check whether this expense would end up covering zero orders BEFORE writing anything --
    -- updating amount down to 0 first (then deleting) would trip expenses' `amount > 0` check
    -- constraint, since the update and the delete are separate statements.
    if coalesce((
      select array_length(
        array(select unnest(e.commission_order_ids) except select id from tmp_unreleased_orders), 1
      )
      from expenses e
      where e.id = v_expense_id
    ), 0) = 0 then
      delete from expenses where id = v_expense_id;
    else
      update expenses e
      set commission_order_ids = array(
            select unnest(e.commission_order_ids) except select id from tmp_unreleased_orders
          ),
          amount = e.amount - coalesce(
            (select sum(commission_released_amount) from tmp_unreleased_orders where commission_expense_id = v_expense_id), 0
          )
      where e.id = v_expense_id;
    end if;
  end loop;

  select array_agg(id) into v_unreleased_ids from tmp_unreleased_orders;
  return to_jsonb(v_unreleased_ids);
end;
$$;


-- list_commission_orders(): same body as 20261030090000, plus paidInPayroll.
create or replace function list_commission_orders(
  p_date_from date,
  p_date_to date,
  p_layout_by uuid default null
)
returns jsonb
language sql
stable
as $$
  with range_bounds as (
    select
      p_date_from::timestamptz as orders_from,
      (p_date_to + 1)::timestamptz as orders_to_exclusive
  ),
  eligible_orders as (
    select o.*
    from orders o, range_bounds rb
    where o.layout_by is not null
      and o.status not in ('cancelled', 'refunded', 'returned')
      and o.payment_status <> 'refunded'
      and o.created_at >= rb.orders_from
      and o.created_at < rb.orders_to_exclusive
      and (p_layout_by is null or o.layout_by = p_layout_by)
  ),
  commissioned as (
    select eo.*, u.commission_rate, u.first_name, u.last_name,
      case
        when eo.commission_released_at is not null then eo.commission_released_amount
        else eo.layout_fee * (u.commission_rate / 100.0)
      end as commission_amount
    from eligible_orders eo
    join users u on u.id = eo.layout_by
  )
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', co.id,
      'orderNumber', co.order_number,
      'customerName', co.customer_name,
      'layoutFee', co.layout_fee,
      'commissionRate', co.commission_rate,
      'commissionAmount', co.commission_amount,
      'paymentStatus', co.payment_status,
      'layoutBy', co.layout_by,
      'layoutByName', coalesce(nullif(trim(coalesce(co.first_name, '') || ' ' || coalesce(co.last_name, '')), ''), ''),
      'createdAt', co.created_at,
      'releasedAt', co.commission_released_at,
      'paidInPayroll', co.commission_payslip_id is not null,
      'releasedBy', co.commission_released_by,
      'releasedByName', case when co.commission_released_by is null then null
        else coalesce(nullif(trim(coalesce(ru.first_name, '') || ' ' || coalesce(ru.last_name, '')), ''), '') end
    ) order by co.created_at desc
  ), '[]'::jsonb)
  from commissioned co
  left join users ru on ru.id = co.commission_released_by
  where co.commission_amount > 0;
$$;


-- release_daily_bonus(): same body as 20261215090000, but each expense covers only what payroll
-- hasn't paid yet.
create or replace function release_daily_bonus(p_date_from date, p_date_to date, p_actor_id uuid)
returns jsonb
language plpgsql
as $$
declare
  v_period_month date := date_trunc('month', p_date_from)::date;
  v_month_end date := (date_trunc('month', p_date_from) + interval '1 month - 1 day')::date;
  v_summary jsonb;
  v_pool numeric;
  v_release_id uuid;
  v_expense_id uuid;
  v_staff record;
  v_owed numeric;
begin
  perform pg_advisory_xact_lock(hashtext('staff_payouts'));

  if v_period_month >= date_trunc('month', (now() at time zone 'Asia/Manila'))::date then
    raise exception 'The current month cannot be released until it has ended.';
  end if;

  if exists (select 1 from daily_bonus_releases where period_month = v_period_month) then
    raise exception 'The daily sales bonus for this period has already been released.';
  end if;

  v_summary := daily_bonus_summary(v_period_month, v_month_end);
  v_pool := coalesce((v_summary ->> 'pool')::numeric, 0);

  if v_pool <= 0 then
    raise exception 'No daily sales bonus was earned in this period.';
  end if;

  if not exists (select 1 from daily_bonus_owed(v_period_month, v_month_end) where amount > 0) then
    raise exception 'This month''s daily sales bonus was already paid through payroll.';
  end if;

  create temporary table tmp_bonus_owed on commit drop as
  select user_id, sum(amount) as amount from daily_bonus_owed(v_period_month, v_month_end) group by user_id;

  insert into daily_bonus_releases (period_month, total_staff_sales, pool, days, released_by)
  values (v_period_month, (v_summary ->> 'totalStaffSales')::numeric, v_pool, v_summary -> 'days', p_actor_id)
  returning id into v_release_id;

  for v_staff in
    select *
    from jsonb_to_recordset(v_summary -> 'perStaff') as x(
      "userId" uuid,
      name text,
      "ownSales" numeric,
      "daysEarned" int,
      "percentageShare" numeric,
      "commissionShare" numeric
    )
  loop
    v_expense_id := null;
    v_owed := coalesce((select round(o.amount, 2) from tmp_bonus_owed o where o.user_id = v_staff."userId"), 0);

    -- expenses.amount must be > 0 after rounding to centavos.
    if v_owed > 0 then
      insert into expenses (id, date, amount, category, payment_method, notes, created_by, daily_bonus_release_id)
      values (
        gen_random_uuid(),
        current_date,
        v_owed,
        'Payroll and Employee Costs',
        'Cash',
        'Daily sales bonus — ' || v_staff.name || ' (' || to_char(v_period_month, 'FMMonth YYYY') || ')',
        p_actor_id,
        v_release_id
      )
      returning id into v_expense_id;
    end if;

    insert into daily_bonus_release_shares (
      release_id, user_id, own_sales, days_earned, percentage_share, commission_share, paid_in_payroll, expense_id
    ) values (
      v_release_id,
      v_staff."userId",
      v_staff."ownSales",
      v_staff."daysEarned",
      v_staff."percentageShare",
      v_staff."commissionShare",
      greatest(v_staff."commissionShare" - v_owed, 0),
      v_expense_id
    );
  end loop;

  return jsonb_build_object('releaseId', v_release_id, 'periodMonth', v_period_month);
end;
$$;


-- unrelease_daily_bonus(): same body as 20261215090000, plus the payout lock.
create or replace function unrelease_daily_bonus(p_date_from date, p_date_to date)
returns jsonb
language plpgsql
as $$
declare
  v_period_month date := date_trunc('month', p_date_from)::date;
  v_release_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('staff_payouts'));

  select id into v_release_id from daily_bonus_releases where period_month = v_period_month;

  if v_release_id is null then
    return jsonb_build_object('unreleased', false);
  end if;

  delete from expenses
  where id in (
    select expense_id from daily_bonus_release_shares
    where release_id = v_release_id and expense_id is not null
  );

  delete from daily_bonus_releases where id = v_release_id;

  return jsonb_build_object('unreleased', true, 'periodMonth', v_period_month);
end;
$$;


-- daily_bonus_history(): same body as 20261215090000, plus `owed` (what a release would pay now).
create or replace function daily_bonus_history(p_year int)
returns jsonb
language plpgsql
stable
as $$
declare
  v_month int;
  v_month_start date;
  v_date_to date;
  v_current_month_start date := date_trunc('month', (now() at time zone 'Asia/Manila'))::date;
  v_summary jsonb;
  v_result jsonb := '[]'::jsonb;
begin
  for v_month in 1..12 loop
    v_month_start := make_date(p_year, v_month, 1);
    exit when v_month_start > v_current_month_start;

    v_date_to := (v_month_start + interval '1 month - 1 day')::date;
    v_summary := daily_bonus_summary(v_month_start, v_date_to)
      - 'tiers' - 'perStaff' - 'ownShare' - 'days' - 'today';

    v_result := v_result || jsonb_build_array(
      v_summary || jsonb_build_object(
        'periodMonth', v_month_start,
        'owed', coalesce((select sum(o.amount) from daily_bonus_owed(v_month_start, v_date_to) o), 0),
        'isCurrentMonth', v_month_start = v_current_month_start
      )
    );
  end loop;

  return v_result;
end;
$$;


-- list_expenses(): same body as 20261215090000, plus payroll_id.
create or replace function list_expenses(
  p_search text default null,
  p_category text default null,
  p_payment_method text default null,
  p_date_from date default null,
  p_date_to date default null,
  p_created_by uuid default null,
  p_limit int default 10,
  p_offset int default 0,
  p_sort_by text default 'date',
  p_sort_dir text default 'desc'
)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id,
        'date', p.date,
        'amount', p.amount,
        'category', p.category,
        'payment_method', p.payment_method,
        'notes', p.notes,
        'created_by', p.created_by,
        'created_by_name', coalesce(nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), ''), ''),
        'recurring_expense_id', p.recurring_expense_id,
        'commission_order_ids', p.commission_order_ids,
        'monthly_incentive_release_id', p.monthly_incentive_release_id,
        'daily_bonus_release_id', p.daily_bonus_release_id,
        'payroll_id', p.payroll_id,
        'created_at', p.created_at,
        'updated_at', p.updated_at
      ) order by
        case when p_sort_dir = 'asc' then p.sort_text end asc,
        case when p_sort_dir = 'desc' then p.sort_text end desc,
        case when p_sort_dir = 'asc' then p.sort_num end asc,
        case when p_sort_dir = 'desc' then p.sort_num end desc,
        case when p_sort_by = 'date' and p_sort_dir = 'asc' then p.date end asc,
        case when p_sort_by = 'date' and p_sort_dir = 'desc' then p.date end desc,
        case when p_sort_by = 'created_at' and p_sort_dir = 'asc' then p.created_at end asc,
        case when p_sort_by = 'created_at' and p_sort_dir = 'desc' then p.created_at end desc,
        p.date desc,
        p.created_at desc)
      from (
        select * from (
          select
            e.*,
            case p_sort_by when 'category' then e.category end as sort_text,
            case p_sort_by when 'amount' then e.amount end as sort_num
          from expenses e
          where
            (p_search is null or p_search = '' or
              e.notes ilike '%' || p_search || '%' or
              e.category ilike '%' || p_search || '%')
            and (p_category is null or p_category = '' or e.category = p_category)
            and (p_payment_method is null or p_payment_method = '' or e.payment_method = p_payment_method)
            and (p_date_from is null or e.date >= p_date_from)
            and (p_date_to is null or e.date <= p_date_to)
            and (p_created_by is null or e.created_by = p_created_by)
        ) f
        order by
          case when p_sort_dir = 'asc' then f.sort_text end asc,
          case when p_sort_dir = 'desc' then f.sort_text end desc,
          case when p_sort_dir = 'asc' then f.sort_num end asc,
          case when p_sort_dir = 'desc' then f.sort_num end desc,
          case when p_sort_by = 'date' and p_sort_dir = 'asc' then f.date end asc,
          case when p_sort_by = 'date' and p_sort_dir = 'desc' then f.date end desc,
          case when p_sort_by = 'created_at' and p_sort_dir = 'asc' then f.created_at end asc,
          case when p_sort_by = 'created_at' and p_sort_dir = 'desc' then f.created_at end desc,
          f.date desc,
          f.created_at desc
        limit p_limit offset p_offset
      ) p
      left join users u on u.id = p.created_by
    ), '[]'::jsonb),
    'total', (
      select count(*)
      from expenses e
      where
        (p_search is null or p_search = '' or
          e.notes ilike '%' || p_search || '%' or
          e.category ilike '%' || p_search || '%')
        and (p_category is null or p_category = '' or e.category = p_category)
        and (p_payment_method is null or p_payment_method = '' or e.payment_method = p_payment_method)
        and (p_date_from is null or e.date >= p_date_from)
        and (p_date_to is null or e.date <= p_date_to)
        and (p_created_by is null or e.created_by = p_created_by)
    )
  );
$$;

