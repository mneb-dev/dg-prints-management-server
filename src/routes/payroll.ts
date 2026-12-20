import type { NextFunction, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';

import {
  approvePayroll,
  deleteDraftPayroll,
  getPayroll,
  getMyPayslip,
  getPayrollEarnings,
  listMyPayslips,
  listPayrolls,
  listPayrollStaff,
  PayrollRuleError,
  reopenPayroll,
  savePayroll,
} from '../data/payrollStore.js';
import { getUserByIdWithHash } from '../data/userStore.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { PAYROLL_DAY_STATUSES } from '../types/payroll.js';
import type { PayrollDay, PayrollInput, PayrollItem, PayslipInput } from '../types/payroll.js';
import { parsePage, parsePageSize, queryString } from './pagination.js';

const router = Router();

router.use(requireAuth);

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PERIOD_DAYS = 62;
const MAX_STAFF = 100;
const MAX_ITEMS = 20;
const MAX_REMARKS_LENGTH = 60;
const MAX_AMOUNT = 1_000_000;

function isDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_ONLY_REGEX.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  // Rejects dates that don't exist (2026-02-31 would roll over to March).
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function periodError(start: unknown, end: unknown): string | null {
  if (!isDateOnly(start) || !isDateOnly(end)) return 'The pay period needs a valid start and end date';
  if (start > end) return 'The pay period must start before it ends';
  if ((Date.parse(end) - Date.parse(start)) / 86_400_000 + 1 > MAX_PERIOD_DAYS) {
    return `The pay period cannot be longer than ${MAX_PERIOD_DAYS} days`;
  }
  return null;
}

type Parsed<T> = { value: T } | { error: string };

/** A payslip's adjustments or deductions. */
function parseItems(raw: unknown, noun: 'adjustment' | 'deduction'): Parsed<PayrollItem[]> {
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) return { error: `"${noun}s" must be a list of at most ${MAX_ITEMS}` };
  const items: PayrollItem[] = [];
  for (const item of raw as Record<string, unknown>[]) {
    const amount = item?.amount;
    const remarks = typeof item?.remarks === 'string' ? item.remarks.trim() : '';
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount > MAX_AMOUNT || Math.round(amount * 100) <= 0) {
      return { error: `Each ${noun} needs an amount greater than 0` };
    }
    if (!remarks || remarks.length > MAX_REMARKS_LENGTH) {
      return { error: `Each ${noun} needs a remark of at most ${MAX_REMARKS_LENGTH} characters` };
    }
    items.push({ amount: Math.round(amount * 100) / 100, remarks });
  }
  return { value: items };
}

function parsePayslip(raw: unknown): Parsed<PayslipInput> {
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body.userId !== 'string' || !UUID_REGEX.test(body.userId)) return { error: 'Each payslip needs a valid "userId"' };

  if (!Array.isArray(body.days) || body.days.length > MAX_PERIOD_DAYS) return { error: '"days" must be a list of days' };
  const days: PayrollDay[] = [];
  const seen = new Set<string>();
  for (const day of body.days as Record<string, unknown>[]) {
    const status = PAYROLL_DAY_STATUSES.find((value) => value === day?.status);
    if (!isDateOnly(day?.date) || !status) return { error: 'Each day needs a date and a status of present, half or absent' };
    if (seen.has(day.date)) return { error: `${day.date} is listed twice for the same person` };
    seen.add(day.date);
    days.push({ date: day.date, status });
  }

  // Optional so portals from before adjustments existed keep working.
  const adjustments = parseItems(body.adjustments ?? [], 'adjustment');
  if ('error' in adjustments) return adjustments;
  const deductions = parseItems(body.deductions, 'deduction');
  if ('error' in deductions) return deductions;

  return {
    value: {
      userId: body.userId,
      days: days.sort((a, b) => a.date.localeCompare(b.date)),
      adjustments: adjustments.value,
      deductions: deductions.value,
      includeCommission: body.includeCommission !== false,
      includeBonus: body.includeBonus !== false,
    },
  };
}

function parsePayroll(raw: unknown): Parsed<PayrollInput> {
  const body = (raw ?? {}) as Record<string, unknown>;
  const rangeError = periodError(body.periodStart, body.periodEnd);
  if (rangeError) return { error: rangeError };
  if (!isDateOnly(body.releaseDate)) return { error: 'A release date is required' };
  if (!Array.isArray(body.payslips) || body.payslips.length === 0) return { error: 'Pick at least one staff member' };
  if (body.payslips.length > MAX_STAFF) return { error: `A payroll cannot have more than ${MAX_STAFF} staff` };

  const payslips: PayslipInput[] = [];
  for (const item of body.payslips) {
    const parsed = parsePayslip(item);
    if ('error' in parsed) return parsed;
    if (payslips.some((slip) => slip.userId === parsed.value.userId)) {
      return { error: 'A staff member is listed twice in this payroll' };
    }
    payslips.push(parsed.value);
  }
  return {
    value: {
      periodStart: body.periodStart as string,
      periodEnd: body.periodEnd as string,
      releaseDate: body.releaseDate,
      payslips,
    },
  };
}

type Handler = (req: Request, res: Response) => Promise<void>;

/** Payroll rule refusals ("already approved", "amounts changed"…) are 409s, anything else a 500. */
function handle(handler: Handler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res).catch((err: unknown) => {
      if (err instanceof PayrollRuleError) res.status(409).json({ error: err.message });
      else next(err);
    });
  };
}

// The only payroll route staff can use. Always the caller's own id, whatever the query says, and
// only approved payrolls.
router.get(
  '/mine',
  handle(async (req, res) => {
    const pageSize = parsePageSize(req.query.pageSize);
    if (typeof pageSize !== 'number') {
      res.status(400).json({ error: pageSize.error });
      return;
    }
    res.json(await listMyPayslips(req.user!.sub, parsePage(req.query.page), pageSize));
  })
);

// Per server instance, keyed by the signed-in user. Only wrong passwords count.
const openPayslipLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => `payslip-open:${req.user!.sub}`,
  skipSuccessfulRequests: true,
  message: { error: 'Too many wrong passwords. Please try again in a few minutes.' },
});

// A payslip's amounts, only after the staff member re-enters their password (shared computers).
// A wrong password is a 403, not a 401: the portal signs the user out on any 401.
router.post(
  '/mine/:payslipId/open',
  openPayslipLimiter,
  handle(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { payslipId } = req.params;
    if (!UUID_REGEX.test(payslipId)) {
      res.status(404).json({ error: 'Payslip not found' });
      return;
    }
    const password = req.body?.password;
    if (typeof password !== 'string' || !password) {
      res.status(400).json({ error: '"password" is required' });
      return;
    }
    const user = await getUserByIdWithHash(req.user!.sub);
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      res.status(403).json({ error: 'Incorrect password.' });
      return;
    }
    const payslip = await getMyPayslip(req.user!.sub, payslipId);
    if (!payslip) {
      res.status(404).json({ error: 'Payslip not found' });
      return;
    }
    res.json(payslip);
  })
);

// Everything below is admin/superadmin only.
router.use(requireRole('admin', 'superadmin'));

router.param('id', (req, res, next, id: string) => {
  if (!UUID_REGEX.test(id)) {
    res.status(404).json({ error: `Payroll not found: ${id}` });
    return;
  }
  next();
});

router.get(
  '/',
  handle(async (req, res) => {
    const pageSize = parsePageSize(req.query.pageSize);
    if (typeof pageSize !== 'number') {
      res.status(400).json({ error: pageSize.error });
      return;
    }
    res.json(await listPayrolls(parsePage(req.query.page), pageSize));
  })
);

router.get(
  '/staff',
  handle(async (_req, res) => {
    res.json({ rows: await listPayrollStaff() });
  })
);

router.get(
  '/earnings',
  handle(async (req, res) => {
    const dateFrom = queryString(req.query.dateFrom);
    const dateTo = queryString(req.query.dateTo);
    const error = periodError(dateFrom, dateTo);
    if (error) {
      res.status(400).json({ error });
      return;
    }
    const payrollId = queryString(req.query.payrollId);
    if (payrollId && !UUID_REGEX.test(payrollId)) {
      res.status(400).json({ error: '"payrollId" must be a valid id' });
      return;
    }
    res.json({ rows: await getPayrollEarnings(dateFrom, dateTo, payrollId || undefined) });
  })
);

router.get(
  '/:id',
  handle(async (req, res) => {
    const payroll = await getPayroll(req.params.id);
    if (!payroll) {
      res.status(404).json({ error: `Payroll not found: ${req.params.id}` });
      return;
    }
    res.json(payroll);
  })
);

router.post(
  '/',
  handle(async (req, res) => {
    const parsed = parsePayroll(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const id = await savePayroll(parsed.value, req.user!.sub);
    res.status(201).json(await getPayroll(id));
  })
);

router.put(
  '/:id',
  handle(async (req, res) => {
    const parsed = parsePayroll(req.body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const id = await savePayroll(parsed.value, req.user!.sub, req.params.id);
    res.json(await getPayroll(id));
  })
);

router.delete(
  '/:id',
  handle(async (req, res) => {
    if (!(await deleteDraftPayroll(req.params.id))) {
      res.status(409).json({ error: 'Only drafts can be deleted. Reopen this payroll first.' });
      return;
    }
    res.status(204).send();
  })
);

// `expectedTotal` is the total net pay on the admin's screen; a mismatch is refused (409).
router.post(
  '/:id/approve',
  handle(async (req, res) => {
    const expectedTotal = req.body?.expectedTotal;
    if (typeof expectedTotal !== 'number' || !Number.isFinite(expectedTotal)) {
      res.status(400).json({ error: '"expectedTotal" must be a number' });
      return;
    }
    await approvePayroll(req.params.id, expectedTotal, req.user!.sub);
    res.json(await getPayroll(req.params.id));
  })
);

router.post(
  '/:id/reopen',
  handle(async (req, res) => {
    await reopenPayroll(req.params.id, req.user!.sub);
    res.json(await getPayroll(req.params.id));
  })
);

export default router;
