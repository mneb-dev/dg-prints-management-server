import { supabase } from '../config/supabaseClient.js';
import { appendOrderActivity } from './orderActivity.js';

export interface CommissionSummaryRow {
  layoutBy: string;
  layoutByName: string;
  paidCommission: number;
  paidOrderCount: number;
  unpaidCommission: number;
  unpaidOrderCount: number;
  totalCommission: number;
  totalOrderCount: number;
  releasedCommission: number;
  releasedOrderCount: number;
  pendingReleaseCommission: number;
  pendingReleaseOrderCount: number;
}

interface CommissionSummaryRawRow {
  layoutBy: string;
  layoutByName: string;
  paidCommission: number | string;
  paidOrderCount: number | string;
  unpaidCommission: number | string;
  unpaidOrderCount: number | string;
  totalCommission: number | string;
  totalOrderCount: number | string;
  releasedCommission: number | string;
  releasedOrderCount: number | string;
  pendingReleaseCommission: number | string;
  pendingReleaseOrderCount: number | string;
}

export async function getCommissionSummary(
  dateFrom: string,
  dateTo: string,
  layoutBy?: string
): Promise<CommissionSummaryRow[]> {
  const { data, error } = await supabase.rpc('commission_summary', {
    p_date_from: dateFrom,
    p_date_to: dateTo,
    p_layout_by: layoutBy ?? null,
  });
  if (error) throw new Error(error.message);
  const rows = (data as unknown as CommissionSummaryRawRow[]) ?? [];
  return rows.map((row) => ({
    layoutBy: row.layoutBy,
    layoutByName: row.layoutByName,
    paidCommission: Number(row.paidCommission ?? 0),
    paidOrderCount: Number(row.paidOrderCount ?? 0),
    unpaidCommission: Number(row.unpaidCommission ?? 0),
    unpaidOrderCount: Number(row.unpaidOrderCount ?? 0),
    totalCommission: Number(row.totalCommission ?? 0),
    totalOrderCount: Number(row.totalOrderCount ?? 0),
    releasedCommission: Number(row.releasedCommission ?? 0),
    releasedOrderCount: Number(row.releasedOrderCount ?? 0),
    pendingReleaseCommission: Number(row.pendingReleaseCommission ?? 0),
    pendingReleaseOrderCount: Number(row.pendingReleaseOrderCount ?? 0),
  }));
}

export interface CommissionOrderRow {
  id: string;
  orderNumber: string;
  customerName: string;
  layoutFee: number;
  commissionRate: number;
  commissionAmount: number;
  paymentStatus: string;
  layoutBy: string;
  layoutByName: string;
  createdAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
  /** Paid through an approved payroll: can't be undone on the Incentives page. */
  paidInPayroll: boolean;
}

interface CommissionOrderRawRow {
  id: string;
  orderNumber: string;
  customerName: string;
  layoutFee: number | string;
  commissionRate: number | string;
  commissionAmount: number | string;
  paymentStatus: string;
  layoutBy: string;
  layoutByName: string;
  createdAt: string;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
  paidInPayroll: boolean;
}

export async function listCommissionOrders(
  dateFrom: string,
  dateTo: string,
  layoutBy?: string
): Promise<CommissionOrderRow[]> {
  const { data, error } = await supabase.rpc('list_commission_orders', {
    p_date_from: dateFrom,
    p_date_to: dateTo,
    p_layout_by: layoutBy ?? null,
  });
  if (error) throw new Error(error.message);
  const rows = (data as unknown as CommissionOrderRawRow[]) ?? [];
  return rows.map((row) => ({
    id: row.id,
    orderNumber: row.orderNumber,
    customerName: row.customerName,
    layoutFee: Number(row.layoutFee ?? 0),
    commissionRate: Number(row.commissionRate ?? 0),
    commissionAmount: Number(row.commissionAmount ?? 0),
    paymentStatus: row.paymentStatus,
    layoutBy: row.layoutBy,
    layoutByName: row.layoutByName,
    createdAt: row.createdAt,
    releasedAt: row.releasedAt,
    releasedBy: row.releasedBy,
    releasedByName: row.releasedByName,
    paidInPayroll: Boolean(row.paidInPayroll),
  }));
}

export interface MonthlyIncentiveTier {
  threshold: number;
  amount: number;
  progressPercent: number;
  isMet: boolean;
}

export interface MonthlyIncentiveStaffShare {
  userId: string;
  name: string;
  ownSales: number;
  percentageShare: number;
  commissionShare: number;
}

export interface MonthlyIncentiveOwnShare {
  ownSales: number;
  percentageShare: number;
  commissionShare: number;
}

export interface MonthlyIncentiveSummary {
  totalStaffSales: number;
  pool: number;
  tiers: MonthlyIncentiveTier[];
  perStaff: MonthlyIncentiveStaffShare[];
  // The calling user's own row, resolved server-side regardless of role -- lets a staff caller
  // see their own contribution/share even though perStaff (everyone's) is stripped for them.
  // Null when the caller has no eligible sales in the period (e.g. an admin, or a staff member
  // with no paid orders yet).
  ownShare: MonthlyIncentiveOwnShare | null;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
}

interface MonthlyIncentiveSummaryRawRow {
  totalStaffSales: number | string;
  pool: number | string;
  tiers: { threshold: number | string; amount: number | string; progressPercent: number | string; isMet: boolean }[];
  perStaff: {
    userId: string;
    name: string;
    ownSales: number | string;
    percentageShare: number | string;
    commissionShare: number | string;
  }[];
  ownShare: { ownSales: number | string; percentageShare: number | string; commissionShare: number | string } | null;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
}

/**
 * Team-wide monthly incentive tier summary (see the monthly_incentive_summary migration for the
 * full eligibility/math contract). Unlike getCommissionSummary, this returns one object, not one
 * row per staff member -- the tier ladder and pool are inherently team-wide.
 */
export async function getMonthlyIncentiveSummary(
  dateFrom: string,
  dateTo: string,
  callerId: string
): Promise<MonthlyIncentiveSummary> {
  const { data, error } = await supabase.rpc('monthly_incentive_summary', {
    p_date_from: dateFrom,
    p_date_to: dateTo,
    p_caller_id: callerId,
  });
  if (error) throw new Error(error.message);
  const row = (data as unknown as MonthlyIncentiveSummaryRawRow) ?? {
    totalStaffSales: 0,
    pool: 0,
    tiers: [],
    perStaff: [],
    ownShare: null,
    releasedAt: null,
    releasedBy: null,
    releasedByName: null,
  };
  return {
    totalStaffSales: Number(row.totalStaffSales ?? 0),
    pool: Number(row.pool ?? 0),
    tiers: (row.tiers ?? []).map((t) => ({
      threshold: Number(t.threshold ?? 0),
      amount: Number(t.amount ?? 0),
      progressPercent: Number(t.progressPercent ?? 0),
      isMet: Boolean(t.isMet),
    })),
    perStaff: (row.perStaff ?? []).map((s) => ({
      userId: s.userId,
      name: s.name,
      ownSales: Number(s.ownSales ?? 0),
      percentageShare: Number(s.percentageShare ?? 0),
      commissionShare: Number(s.commissionShare ?? 0),
    })),
    ownShare: row.ownShare
      ? {
          ownSales: Number(row.ownShare.ownSales ?? 0),
          percentageShare: Number(row.ownShare.percentageShare ?? 0),
          commissionShare: Number(row.ownShare.commissionShare ?? 0),
        }
      : null,
    releasedAt: row.releasedAt ?? null,
    releasedBy: row.releasedBy ?? null,
    releasedByName: row.releasedByName ?? null,
  };
}

/**
 * Releases the monthly incentive pool for the calendar month containing dateFrom, via the
 * release_monthly_incentive RPC: snapshots the current total staff sales and per-staff split and
 * creates one expense per staff member (same "one expense per staff group" convention as
 * releaseCommissionOrders). Throws if that month was already released or if no tier has been
 * unlocked yet -- unlike per-order release, this isn't a batch that silently skips ineligible
 * entries, since there's only ever one release per month.
 */
export async function releaseMonthlyIncentive(
  dateFrom: string,
  dateTo: string,
  actorId: string
): Promise<{ releaseId: string; periodMonth: string }> {
  const { data, error } = await supabase.rpc('release_monthly_incentive', {
    p_date_from: dateFrom,
    p_date_to: dateTo,
    p_actor_id: actorId,
  });
  if (error) throw new Error(error.message);
  const row = data as unknown as { releaseId: string; periodMonth: string };
  return { releaseId: row.releaseId, periodMonth: row.periodMonth };
}

/**
 * Reverses releaseMonthlyIncentive for the calendar month containing dateFrom: deletes the
 * expenses it created and the release/share rows, via the unrelease_monthly_incentive RPC.
 */
export async function unreleaseMonthlyIncentive(
  dateFrom: string,
  dateTo: string
): Promise<{ unreleased: boolean; periodMonth: string | null }> {
  const { data, error } = await supabase.rpc('unrelease_monthly_incentive', {
    p_date_from: dateFrom,
    p_date_to: dateTo,
  });
  if (error) throw new Error(error.message);
  const row = data as unknown as { unreleased: boolean; periodMonth: string | null };
  return { unreleased: row.unreleased, periodMonth: row.periodMonth ?? null };
}

export interface MonthlyIncentiveHistoryEntry {
  periodMonth: string;
  totalStaffSales: number;
  pool: number;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
  isCurrentMonth: boolean;
}

interface MonthlyIncentiveHistoryRawEntry {
  periodMonth: string;
  totalStaffSales: number | string;
  pool: number | string;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
  isCurrentMonth: boolean;
}

/**
 * One row per calendar month of `year` (Jan through the current month if `year` is this year,
 * otherwise all 12), via the monthly_incentive_history RPC -- for the admin/superadmin release
 * history table. Each entry's isCurrentMonth flags the one month release_monthly_incentive will
 * always refuse, so the route/frontend can grey out its action instead of surprising the admin
 * with an error on click.
 */
export async function getMonthlyIncentiveHistory(year: number): Promise<MonthlyIncentiveHistoryEntry[]> {
  const { data, error } = await supabase.rpc('monthly_incentive_history', { p_year: year });
  if (error) throw new Error(error.message);
  const rows = (data as unknown as MonthlyIncentiveHistoryRawEntry[]) ?? [];
  return rows.map((row) => ({
    periodMonth: row.periodMonth,
    totalStaffSales: Number(row.totalStaffSales ?? 0),
    pool: Number(row.pool ?? 0),
    releasedAt: row.releasedAt ?? null,
    releasedBy: row.releasedBy ?? null,
    releasedByName: row.releasedByName ?? null,
    isCurrentMonth: Boolean(row.isCurrentMonth),
  }));
}

// --- Daily sales bonus (from 2027-01-01; see 20261215090000_add_daily_sales_bonus.sql) ---------

export interface DailyBonusDay {
  date: string;
  totalStaffSales: number;
  /** The tier amount each seller earns that day (0 = no tier reached). */
  pool: number;
  /** Staff with an eligible sale that day who weren't absent -- each earns the full `pool` (no split). */
  sellers: number;
  /** Staff with an eligible sale but marked absent in payroll: the sale counts, they earn nothing. */
  absentSellers: number;
  /** pool × sellers. */
  payout: number;
}

export interface DailyBonusStaffShare extends MonthlyIncentiveStaffShare {
  daysEarned: number;
  /** What releasing the month would still pay: 0 once released, less anything payroll already paid. */
  owed: number;
}

export interface DailyBonusOwnShare extends MonthlyIncentiveOwnShare {
  daysEarned: number;
}

export interface DailyBonusSummary {
  /** Month totals: summed team sales and total paid out (sum of daily payouts). */
  totalStaffSales: number;
  pool: number;
  /** Today (Manila); zeros when today isn't in the requested month. */
  today: DailyBonusDay;
  /** The ladder, with progress against today's team sales. */
  tiers: MonthlyIncentiveTier[];
  days: DailyBonusDay[];
  perStaff: DailyBonusStaffShare[];
  ownShare: DailyBonusOwnShare | null;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
}

type Num = number | string;

interface RawDay {
  date: string;
  totalStaffSales: Num;
  pool: Num;
  sellers: Num;
  absentSellers?: Num;
  payout: Num;
}

interface DailyBonusSummaryRaw {
  totalStaffSales: Num;
  pool: Num;
  today: RawDay | null;
  tiers: { threshold: Num; amount: Num; progressPercent: Num; isMet: boolean }[] | null;
  days: RawDay[] | null;
  perStaff:
    | {
        userId: string;
        name: string;
        ownSales: Num;
        daysEarned: Num;
        percentageShare: Num;
        commissionShare: Num;
      }[]
    | null;
  ownShare: { ownSales: Num; daysEarned: Num; percentageShare: Num; commissionShare: Num } | null;
  releasedAt: string | null;
  releasedBy: string | null;
  releasedByName: string | null;
}

function mapDay(day: RawDay): DailyBonusDay {
  return {
    date: day.date,
    totalStaffSales: Number(day.totalStaffSales ?? 0),
    pool: Number(day.pool ?? 0),
    sellers: Number(day.sellers ?? 0),
    absentSellers: Number(day.absentSellers ?? 0),
    payout: Number(day.payout ?? 0),
  };
}

export async function getDailyBonusSummary(
  dateFrom: string,
  dateTo: string,
  callerId: string
): Promise<DailyBonusSummary> {
  const [{ data, error }, owedResult] = await Promise.all([
    supabase.rpc('daily_bonus_summary', { p_date_from: dateFrom, p_date_to: dateTo, p_caller_id: callerId }),
    supabase.rpc('daily_bonus_owed', { p_date_from: dateFrom, p_date_to: dateTo }),
  ]);
  if (error) throw new Error(error.message);
  if (owedResult.error) throw new Error(owedResult.error.message);
  const row = data as unknown as DailyBonusSummaryRaw;
  // One row per person per day.
  const owedByUser = new Map<string, number>();
  for (const entry of (owedResult.data ?? []) as { user_id: string; amount: Num }[]) {
    owedByUser.set(entry.user_id, (owedByUser.get(entry.user_id) ?? 0) + Number(entry.amount));
  }
  return {
    totalStaffSales: Number(row.totalStaffSales ?? 0),
    pool: Number(row.pool ?? 0),
    today: row.today ? mapDay(row.today) : { date: dateFrom, totalStaffSales: 0, pool: 0, sellers: 0, absentSellers: 0, payout: 0 },
    tiers: (row.tiers ?? []).map((t) => ({
      threshold: Number(t.threshold ?? 0),
      amount: Number(t.amount ?? 0),
      progressPercent: Number(t.progressPercent ?? 0),
      isMet: Boolean(t.isMet),
    })),
    days: (row.days ?? []).map(mapDay),
    perStaff: (row.perStaff ?? []).map((s) => ({
      userId: s.userId,
      name: s.name,
      ownSales: Number(s.ownSales ?? 0),
      daysEarned: Number(s.daysEarned ?? 0),
      owed: owedByUser.get(s.userId) ?? 0,
      percentageShare: Number(s.percentageShare ?? 0),
      commissionShare: Number(s.commissionShare ?? 0),
    })),
    ownShare: row.ownShare
      ? {
          ownSales: Number(row.ownShare.ownSales ?? 0),
          daysEarned: Number(row.ownShare.daysEarned ?? 0),
          percentageShare: Number(row.ownShare.percentageShare ?? 0),
          commissionShare: Number(row.ownShare.commissionShare ?? 0),
        }
      : null,
    releasedAt: row.releasedAt ?? null,
    releasedBy: row.releasedBy ?? null,
    releasedByName: row.releasedByName ?? null,
  };
}

/** Releases the finished month containing dateFrom: one expense per staff member with a bonus. */
export async function releaseDailyBonus(
  dateFrom: string,
  dateTo: string,
  actorId: string
): Promise<{ releaseId: string; periodMonth: string }> {
  const { data, error } = await supabase.rpc('release_daily_bonus', {
    p_date_from: dateFrom,
    p_date_to: dateTo,
    p_actor_id: actorId,
  });
  if (error) throw new Error(error.message);
  const row = data as unknown as { releaseId: string; periodMonth: string };
  return { releaseId: row.releaseId, periodMonth: row.periodMonth };
}

export async function unreleaseDailyBonus(
  dateFrom: string,
  dateTo: string
): Promise<{ unreleased: boolean; periodMonth: string | null }> {
  const { data, error } = await supabase.rpc('unrelease_daily_bonus', {
    p_date_from: dateFrom,
    p_date_to: dateTo,
  });
  if (error) throw new Error(error.message);
  const row = data as unknown as { unreleased: boolean; periodMonth: string | null };
  return { unreleased: row.unreleased, periodMonth: row.periodMonth ?? null };
}

/** Same shape as getMonthlyIncentiveHistory, plus what releasing each month would still pay. */
export async function getDailyBonusHistory(
  year: number
): Promise<(MonthlyIncentiveHistoryEntry & { owed: number })[]> {
  const { data, error } = await supabase.rpc('daily_bonus_history', { p_year: year });
  if (error) throw new Error(error.message);
  const rows = (data as unknown as (MonthlyIncentiveHistoryRawEntry & { owed: Num })[]) ?? [];
  return rows.map((row) => ({
    periodMonth: row.periodMonth,
    totalStaffSales: Number(row.totalStaffSales ?? 0),
    pool: Number(row.pool ?? 0),
    owed: Number(row.owed ?? 0),
    releasedAt: row.releasedAt ?? null,
    releasedBy: row.releasedBy ?? null,
    releasedByName: row.releasedByName ?? null,
    isCurrentMonth: Boolean(row.isCurrentMonth),
  }));
}

/**
 * Releases a batch of paid, not-yet-released orders' commission via the release_commission_orders
 * RPC (not a direct update -- computing each order's locked-in amount needs a cross-table read of
 * the layout_by user's current commission_rate, done atomically in one statement to avoid a
 * read-then-write race with a concurrent rate edit). Returns only the ids actually released --
 * orders that aren't payment_status = 'paid' or are already released are silently skipped.
 */
export async function releaseCommissionOrders(orderIds: string[], actorId: string): Promise<string[]> {
  const { data, error } = await supabase.rpc('release_commission_orders', {
    p_order_ids: orderIds,
    p_actor_id: actorId,
  });
  if (error) throw new Error(error.message);
  const releasedIds = (data as unknown as string[]) ?? [];
  await appendOrderActivity(releasedIds, { by: actorId, action: 'commission_released' });
  return releasedIds;
}

/**
 * Clears release tracking on a batch of orders via the unrelease_commission_orders RPC. Unlike
 * releaseCommissionOrders' sibling, this can't be a plain direct update anymore -- it also has to
 * shrink or delete the expense(s) those orders' commission was folded into at release time, so
 * the order and expense sides never drift apart.
 */
export async function unreleaseCommissionOrders(orderIds: string[], actorId: string): Promise<string[]> {
  const { data, error } = await supabase.rpc('unrelease_commission_orders', {
    p_order_ids: orderIds,
  });
  if (error) throw new Error(error.message);
  const unreleasedIds = (data as unknown as string[]) ?? [];
  await appendOrderActivity(unreleasedIds, { by: actorId, action: 'commission_unreleased' });
  return unreleasedIds;
}
