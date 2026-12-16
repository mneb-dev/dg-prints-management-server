-- Daily sales bonus: a payment deadline, and late bonuses paid by the next payroll.
-- Must be applied after 20261217090000_daily_bonus_absences.sql (and again after it, if that or
-- 20261216090000 is ever re-run: both would put previous versions of these functions back).
--
-- 1. An order only counts when it's fully paid within app_settings.daily_bonus_payment_days days of
--    the day it was created (0 = the same day).
-- 2. When an order is fully paid in time but after the payroll covering its day was approved, the
--    bonus it unlocks is added to the next payroll.

alter table app_settings
  add column if not exists daily_bonus_payment_days int not null default 7
    check (daily_bonus_payment_days between 0 and 365);

-- --- When an order became fully paid ---------------------------------------------------------
-- Null on a paid order = unknown (paid before this was tracked): counts as paid on time.
alter table orders add column if not exists fully_paid_at timestamptz;

-- A trigger, so every code path that changes a payment is covered.
create or replace function set_order_fully_paid_at()
returns trigger
language plpgsql
as $$
begin
  if new.payment_status is distinct from 'paid' then
    new.fully_paid_at := null;
  elsif tg_op = 'INSERT' or old.payment_status is distinct from 'paid' then
    new.fully_paid_at := now();
  end if;
  return new;
end;
$$;

-- Existing orders: the activity log knows when the status last changed to paid. Their updated_at
-- must not move, hence the disabled trigger.
alter table orders disable trigger orders_set_updated_at;
update orders o
set fully_paid_at = l.paid_at
from (
  select x.id, max((e ->> 'at')::timestamptz) as paid_at
  from orders x
  cross join lateral jsonb_array_elements(x.activity_log) e
  cross join lateral jsonb_array_elements(coalesce(e -> 'changes', '[]'::jsonb)) c
  where x.payment_status = 'paid' and c ->> 'field' = 'payment.status' and c ->> 'to' = 'paid'
  group by x.id
) l
where l.id = o.id and o.fully_paid_at is null;
alter table orders enable trigger orders_set_updated_at;

drop trigger if exists orders_set_fully_paid_at on orders;
create trigger orders_set_fully_paid_at
  before insert or update on orders
  for each row
  execute function set_order_fully_paid_at();

-- --- Eligible sales --------------------------------------------------------------------------
-- The orders that count toward the daily bonus, by Manila day of creation.
create or replace function daily_bonus_orders(p_date_from date, p_date_to date)
returns table(day date, created_by uuid, total numeric, fully_paid_at timestamptz)
language sql
stable
as $$
  select (o.created_at at time zone 'Asia/Manila')::date, o.created_by, o.total, o.fully_paid_at
  from orders o
  join users u on u.id = o.created_by
  where u.role = 'staff'
    and o.payment_status = 'paid'
    and o.status not in ('cancelled', 'refunded', 'returned')
    and o.created_at >= (p_date_from::timestamp at time zone 'Asia/Manila')
    and o.created_at < ((p_date_to + 1)::timestamp at time zone 'Asia/Manila')
    and (
      o.fully_paid_at is null
      or (o.fully_paid_at at time zone 'Asia/Manila')::date
        <= (o.created_at at time zone 'Asia/Manila')::date
          + coalesce((select s.daily_bonus_payment_days from app_settings s where s.id = 'default'), 7)
    );
$$;

-- Everything about the daily bonus reads this, so the deadline applies everywhere.
create or replace function daily_bonus_staff_sales(p_date_from date, p_date_to date)
returns table(day date, created_by uuid, own_sales numeric)
language sql
stable
as $$
  select o.day, o.created_by, sum(o.total)
  from daily_bonus_orders(p_date_from, p_date_to) o
  group by 1, 2;
$$;

-- --- Late bonuses ----------------------------------------------------------------------------
-- Bonus days before p_before that an approved payroll covered but couldn't pay in full, because an
-- order from that day was only fully paid afterwards. Only a late payment qualifies: changing the
-- tiers never tops up days that were already settled, and someone whose payslip left the bonus out
-- isn't given it here. Looks back one year (also the longest deadline Settings allows).
create or replace function payroll_late_bonus(p_before date, p_except_payroll_id uuid)
returns table(user_id uuid, day date, amount numeric)
language sql
stable
as $$
  with covered as materialized (
    select s.user_id, q.period_start, q.period_end, q.approved_at
    from payrolls q
    join payslips s on s.payroll_id = q.id
    where q.status = 'approved'
      and s.include_bonus
      and q.id is distinct from p_except_payroll_id
      and q.period_start < p_before
      and q.period_end >= p_before - 366
  ),
  bounds as (
    select greatest(min(c.period_start), p_before - 366) as from_day from covered c
  ),
  late_paid as materialized (
    select o.day, max(o.fully_paid_at) as last_paid_at
    from bounds x
    cross join lateral daily_bonus_orders(x.from_day, p_before - 1) o
    where o.fully_paid_at is not null
    group by o.day
  )
  select b.user_id, b.day, b.amount
  from bounds x
  cross join lateral daily_bonus_unpaid(x.from_day, p_before - 1) b
  join late_paid lp on lp.day = b.day
  where lp.last_paid_at > (
      -- The last time payroll settled this day for this person: the payroll that covered it, or a
      -- later one that already paid a late bonus for it. Null (never covered) = not late.
      select greatest(
        max(c.approved_at),
        (
          select max(p.approved_at)
          from payslip_bonus_days d
          join payslips s on s.id = d.payslip_id
          join payrolls p on p.id = s.payroll_id
          where d.user_id = b.user_id and d.day = b.day
        )
      )
      from covered c
      where c.user_id = b.user_id and b.day between c.period_start and c.period_end
    )
    and exists (
      select 1 from covered c
      where c.user_id = b.user_id and b.day between c.period_start and c.period_end
    )
    and not exists (
      select 1
      from daily_bonus_absences(x.from_day, p_before - 1, p_except_payroll_id) a
      where a.user_id = b.user_id and a.day = b.day
    );
$$;

-- The bonus days one payroll pays: its own period (minus its own absences, even if another payroll
-- has that person working that day), plus late bonuses from before it.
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
    )
  union all
  select l.user_id, l.day, l.amount
  from payrolls p
  cross join lateral payroll_late_bonus(p.period_start, p.id) l
  where p.id = p_payroll_id;
$$;

-- The run form's preview: as in 20261217090000, plus late bonuses (`late`, always paid).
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
  bonus_days as (
    select b.user_id, b.day, b.amount, a.user_id is not null as absent_elsewhere, false as late
    from daily_bonus_unpaid(p_date_from, p_date_to) b
    left join daily_bonus_absences(p_date_from, p_date_to, p_payroll_id) a on a.user_id = b.user_id and a.day = b.day
    union all
    select l.user_id, l.day, l.amount, false, true from payroll_late_bonus(p_date_from, p_payroll_id) l
  ),
  bonuses as (
    select
      b.user_id,
      jsonb_agg(jsonb_build_object(
        'date', b.day, 'amount', b.amount, 'absentElsewhere', b.absent_elsewhere, 'late', b.late
      ) order by b.day) as items
    from bonus_days b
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

-- Payslip shape: as in 20261216090000, plus lateBonus and lateBonusDays (both already part of
-- bonus and bonusDays).
create or replace function payroll_lines_json(p_payroll_id uuid, p_user_id uuid default null)
returns jsonb
language sql
stable
as $$
  with pr as (
    select * from payrolls where payrolls.id = p_payroll_id
  ),
  late as materialized (
    select b.user_id, b.day, b.amount
    from pr
    cross join lateral payroll_bonus_owed(pr.id) b
    where pr.status = 'draft' and b.day < pr.period_start
    union all
    select s.user_id, d.day, d.amount
    from pr
    join payslips s on s.payroll_id = pr.id
    join payslip_bonus_days d on d.payslip_id = s.id
    where pr.status = 'approved' and d.day < pr.period_start
  )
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
    'lateBonus', coalesce((select sum(t.amount) from late t where l.include_bonus and t.user_id = l.user_id), 0),
    'lateBonusDays', coalesce((
      select jsonb_agg(t.day order by t.day) from late t where l.include_bonus and t.user_id = l.user_id
    ), '[]'::jsonb),
    'adjustmentTotal', l.adjustment_total,
    'gross', l.gross,
    'deductionTotal', l.deduction_total,
    'netPay', l.net_pay
  ) order by l.name, l.id), '[]'::jsonb)
  from payroll_lines(p_payroll_id) l
  where p_user_id is null or l.user_id = p_user_id;
$$;
