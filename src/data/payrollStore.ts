import { supabase } from '../config/supabaseClient.js';
import type {
  MyPayslip,
  MyPayslipSummary,
  Payroll,
  PayrollEarnings,
  PayrollEarningsBonusItem,
  PayrollInput,
  PayrollListItem,
  PayrollStaff,
} from '../types/payroll.js';
import { appendOrderActivity } from './orderActivity.js';

/** A business rule the payroll SQL refused on (`raise exception`), worded for the admin. */
export class PayrollRuleError extends Error {}

async function callRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(name, args);
  if (error) {
    // P0001 = raise exception in plpgsql.
    throw error.code === 'P0001' ? new PayrollRuleError(error.message) : new Error(error.message);
  }
  return data as unknown as T;
}

// All amounts come back as JSON numbers: the RPCs build jsonb, so no string-numeric mapping needed.

export async function listPayrolls(
  page: number,
  pageSize: number
): Promise<{ items: PayrollListItem[]; total: number; lastPeriodEnd: string | null }> {
  const { rows, total, lastPeriodEnd } = await callRpc<{
    rows: PayrollListItem[];
    total: number;
    lastPeriodEnd: string | null;
  }>('list_payrolls', { p_limit: pageSize, p_offset: (page - 1) * pageSize });
  return { items: rows, total, lastPeriodEnd };
}

export async function getPayroll(id: string): Promise<Payroll | null> {
  return callRpc<Payroll | null>('get_payroll', { p_id: id });
}

/** One staff member's approved payslips, without amounts. Callers must pass the signed-in user's own id. */
export async function listMyPayslips(
  userId: string,
  page: number,
  pageSize: number
): Promise<{ items: MyPayslipSummary[]; total: number }> {
  const { rows, total } = await callRpc<{ rows: MyPayslip[]; total: number }>('my_payslips', {
    p_user_id: userId,
    p_limit: pageSize,
    p_offset: (page - 1) * pageSize,
  });
  // The list never carries pay: anyone at an unlocked computer could read it.
  const items = (rows ?? []).map(
    ({ id, periodStart, periodEnd, releaseDate, approvedAt, daysWorked, halfDays, absentDays }) => ({
      id,
      periodStart,
      periodEnd,
      releaseDate,
      approvedAt,
      daysWorked,
      halfDays,
      absentDays,
    })
  );
  return { items, total };
}

/** One of the user's own payslips with its amounts, or null if it isn't theirs or not approved yet. */
export async function getMyPayslip(userId: string, payslipId: string): Promise<MyPayslip | null> {
  const { data, error } = await supabase
    .from('payslips')
    .select('payroll_id')
    .eq('id', payslipId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const payroll = await getPayroll(data.payroll_id as string);
  if (!payroll || payroll.status !== 'approved' || !payroll.approvedAt) return null;
  const payslip = payroll.payslips.find((slip) => slip.id === payslipId && slip.userId === userId);
  if (!payslip) return null;
  return {
    ...payslip,
    periodStart: payroll.periodStart,
    periodEnd: payroll.periodEnd,
    releaseDate: payroll.releaseDate,
    approvedAt: payroll.approvedAt,
  };
}

/** Active staff with a daily rate. Its own query (not /users) because that route needs manage_users,
 * which an admin running payroll may not have. */
export async function listPayrollStaff(): Promise<PayrollStaff[]> {
  const { data, error } = await supabase
    .from('users')
    .select('id, first_name, last_name, daily_rate')
    .eq('role', 'staff')
    .eq('status', 'active')
    .gt('daily_rate', 0)
    .order('first_name', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    firstName: row.first_name as string,
    lastName: row.last_name as string,
    dailyRate: Number(row.daily_rate),
  }));
}

/** Commission and daily bonus still owed per person for a pay period (the run form's preview).
 * `payrollId` = the draft being edited, so its saved absences don't count against its own form. */
export async function getPayrollEarnings(dateFrom: string, dateTo: string, payrollId?: string): Promise<PayrollEarnings[]> {
  const rows = await callRpc<
    {
      user_id: string;
      commission: number | string;
      commission_orders: number;
      bonus_items: PayrollEarningsBonusItem[];
    }[]
  >('payroll_earnings', { p_date_from: dateFrom, p_date_to: dateTo, p_payroll_id: payrollId ?? null });
  return (rows ?? []).map((row) => ({
    userId: row.user_id,
    commission: Number(row.commission),
    commissionOrders: row.commission_orders,
    bonusItems: row.bonus_items,
  }));
}

/** Creates a draft, or replaces the draft `id`. */
export async function savePayroll(input: PayrollInput, actorId: string, id?: string): Promise<string> {
  return callRpc<string>('save_payroll', { p_payload: { ...input, id: id ?? null }, p_actor_id: actorId });
}

/** Deletes a draft. False when it doesn't exist or is already approved. */
export async function deleteDraftPayroll(id: string): Promise<boolean> {
  const { data, error } = await supabase.from('payrolls').delete().eq('id', id).eq('status', 'draft').select('id');
  if (error) throw new Error(error.message);
  return (data?.length ?? 0) > 0;
}

export async function approvePayroll(id: string, expectedTotal: number, actorId: string): Promise<void> {
  const orderIds = await callRpc<string[]>('approve_payroll', {
    p_id: id,
    p_actor_id: actorId,
    p_expected_total: expectedTotal,
  });
  await appendOrderActivity(orderIds, { by: actorId, action: 'commission_released' });
}

export async function reopenPayroll(id: string, actorId: string): Promise<void> {
  const orderIds = await callRpc<string[]>('reopen_payroll', { p_id: id });
  await appendOrderActivity(orderIds, { by: actorId, action: 'commission_unreleased' });
}
