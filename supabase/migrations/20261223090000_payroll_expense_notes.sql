-- Payroll expenses carry the full pay breakdown in their notes (they only had the name and period).
-- Must be applied after 20261217120000_daily_bonus_payment_limit.sql. Safe to re-run.

-- The note for one payslip. p_slip = one element of payroll_lines_json(). The first line is the one
-- payroll expenses always had. Mirrors the payslip: "Daily bonus" leaves out the late bonus.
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

  v_lines := v_lines || ('Daily bonus: ' || case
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

-- approve_payroll(): same body as 20261217090000, plus the full note once the amounts are frozen.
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

  -- Needs the approved status and payslip_bonus_days: the breakdown reads the frozen amounts.
  update expenses e
  set notes = payroll_expense_note(l.slip, v_payroll.period_start, v_payroll.period_end)
  from jsonb_array_elements(payroll_lines_json(p_id)) as l(slip)
  join payslips s on s.id = (l.slip ->> 'id')::uuid
  where e.id = s.expense_id;

  return to_jsonb(v_order_ids);
end;
$$;

-- Payrolls approved before this: add the breakdown under the original line. Notes an admin has
-- edited are left alone, and the original name is kept (the person may have left since).
update expenses e
set notes = e.notes || substr(n.note, strpos(n.note, E'\n'))
from payrolls p
cross join lateral jsonb_array_elements(payroll_lines_json(p.id)) as l(slip)
join payslips s on s.id = (l.slip ->> 'id')::uuid
cross join lateral (select payroll_expense_note(l.slip, p.period_start, p.period_end) as note) n
where p.status = 'approved'
  and e.id = s.expense_id
  and strpos(e.notes, E'\n') = 0
  and e.notes like 'Payroll — %'
  and e.notes like '% (' || to_char(p.period_start, 'FMMon FMDD') || ' – ' || to_char(p.period_end, 'FMMon FMDD, YYYY') || ')';
