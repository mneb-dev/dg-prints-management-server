export const PAYROLL_DAY_STATUSES = ['present', 'half', 'absent'] as const;
export type PayrollDayStatus = (typeof PAYROLL_DAY_STATUSES)[number];

export interface PayrollDay {
  /** YYYY-MM-DD */
  date: string;
  status: PayrollDayStatus;
}

/** One adjustment (added to pay) or deduction (taken off). `amount` is always positive. */
export interface PayrollItem {
  amount: number;
  remarks: string;
}

/** One person's pay. Amounts are live while the payroll is a draft, frozen once approved. */
export interface Payslip {
  id: string;
  userId: string | null;
  name: string;
  days: PayrollDay[];
  /** Extra pay, e.g. a shortfall from the last payout. */
  adjustments: PayrollItem[];
  deductions: PayrollItem[];
  includeCommission: boolean;
  includeBonus: boolean;
  dailyRate: number;
  /** Present = 1, half day = 0.5. */
  daysWorked: number;
  halfDays: number;
  absentDays: number;
  basicPay: number;
  commission: number;
  commissionOrders: number;
  bonus: number;
  bonusDays: number;
  /** Part of `bonus` from before the period: orders fully paid after that day's payroll was approved. */
  lateBonus: number;
  /** YYYY-MM-DD, already counted in bonusDays. */
  lateBonusDays: string[];
  adjustmentTotal: number;
  /** basicPay + commission + bonus + adjustmentTotal */
  gross: number;
  deductionTotal: number;
  netPay: number;
}

export type PayrollStatus = 'draft' | 'approved';

export interface Payroll {
  id: string;
  periodStart: string;
  periodEnd: string;
  releaseDate: string;
  status: PayrollStatus;
  createdByName: string;
  createdAt: string;
  approvedByName: string;
  approvedAt: string | null;
  payslips: Payslip[];
}

export interface PayrollListItem {
  id: string;
  periodStart: string;
  periodEnd: string;
  releaseDate: string;
  status: PayrollStatus;
  staffCount: number;
  totalNet: number;
}

/** What a staff member sees: their own payslip plus the payroll's dates. */
export interface MyPayslip extends Payslip {
  periodStart: string;
  periodEnd: string;
  releaseDate: string;
  approvedAt: string;
}

/** A staff member's payslip in their own list: dates and attendance only, no amounts. The amounts
 * (`MyPayslip`) are only sent after they re-enter their password. */
export type MyPayslipSummary = Pick<
  MyPayslip,
  'id' | 'periodStart' | 'periodEnd' | 'releaseDate' | 'approvedAt' | 'daysWorked' | 'halfDays' | 'absentDays'
>;

/** Someone who can be put on a payroll: active staff with a daily rate. */
export interface PayrollStaff {
  id: string;
  firstName: string;
  lastName: string;
  dailyRate: number;
}

export interface PayrollEarnings {
  userId: string;
  commission: number;
  commissionOrders: number;
  bonusItems: PayrollEarningsBonusItem[];
}

/** A day's unpaid daily bonus, before the run form's own attendance is applied. */
export interface PayrollEarningsBonusItem {
  /** YYYY-MM-DD */
  date: string;
  amount: number;
  /** Another payroll marks this person absent that day: no bonus unless this one has them working. */
  absentElsewhere: boolean;
  /** From before the period, completed by a late payment. Always paid. */
  late: boolean;
}

export interface PayslipInput {
  userId: string;
  days: PayrollDay[];
  /** Extra pay, e.g. a shortfall from the last payout. */
  adjustments: PayrollItem[];
  deductions: PayrollItem[];
  includeCommission: boolean;
  includeBonus: boolean;
}

export interface PayrollInput {
  periodStart: string;
  periodEnd: string;
  releaseDate: string;
  payslips: PayslipInput[];
}
