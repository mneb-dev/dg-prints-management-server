import { Router } from 'express';

import {
  countTrashedOrders,
  createOrder,
  findOrdersByNumber,
  getOrder,
  getOrderStats,
  getTrashedOrder,
  listNeedsAttention,
  listOrders,
  listSalesPoints,
  listTopCustomers,
  listTrashedOrders,
  markOrdersArranged,
  purgeTrashedOrder,
  restoreTrashedOrder,
  saveOrRequest,
  searchCustomers,
  setOrderArranged,
  trashOrder,
  TrashRestoreConflictError,
  updateOrder,
} from '../data/orderStore.js';
import { getOrderActivity } from '../data/orderActivity.js';
import type { Order } from '../types/order.js';
import { getProductStatuses } from '../data/productStore.js';
import { findExistingUserIds } from '../data/userStore.js';
import { CUSTOMER_RANKING_WINDOW_DAYS } from '../config/env.js';
import { requireAuth, requirePermission, requireRole } from '../middleware/auth.js';
import { NOTES_MAX_LENGTH } from '../utils/limits.js';
import { normalizeShippingAddress, validateShippingParts } from '../utils/phAddress.js';
import { isValidPhMobileNumber } from '../utils/phPhone.js';
import { parseLimit, parsePage, parsePageSize, parseSortBy, parseSortDir, queryString } from './pagination.js';

const router = Router();

router.use(requireAuth);

const ORDER_SORT_KEYS = ['order_number', 'customer_name', 'total', 'created_at', 'status_updated_at'] as const;
const MAX_RECENT_LIMIT = 200;

async function validateActiveProducts(items: unknown): Promise<string | null> {
  if (!Array.isArray(items) || items.length === 0) return null;
  const ids = [
    ...new Set(
      items
        .map((item) => (item as { productId?: unknown } | null)?.productId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    ),
  ];
  if (ids.length === 0) return null;
  const byId = await getProductStatuses(ids);
  // Same checks and messages as before, in item order: the first missing product, then the first
  // inactive one.
  const missing = ids.find((id) => !byId.has(id));
  if (missing) {
    return `Product not found: ${missing}`;
  }
  const inactiveId = ids.find((id) => {
    const product = byId.get(id)!;
    return product.status !== 'Active' || product.deletedAt;
  });
  if (inactiveId) {
    return `Cannot save order: product "${byId.get(inactiveId)!.name}" is inactive.`;
  }
  return null;
}

function validateOrderNotes(notes: unknown): string | null {
  if (notes === undefined || notes === null) return null;
  if (typeof notes !== 'string' || notes.length > NOTES_MAX_LENGTH) {
    return `"notes" must be a string of at most ${NOTES_MAX_LENGTH} characters`;
  }
  return null;
}

function validateAdditionalFeesNotes(additionalFees: unknown, notes: unknown): string | null {
  if (additionalFees === undefined) return null;
  const fees = Number(additionalFees);
  if (Number.isFinite(fees) && fees > 0 && (typeof notes !== 'string' || !notes.trim())) {
    return '"notes" is required when "additionalFees" is greater than 0';
  }
  return null;
}

async function validateLayoutBy(layoutFee: unknown, layoutBy: unknown): Promise<string | null> {
  if (layoutFee === undefined) return null;
  const fee = Number(layoutFee);
  if (!Number.isFinite(fee) || fee <= 0) return null;
  if (typeof layoutBy !== 'string' || !layoutBy.trim()) {
    return '"layoutBy" is required when "layoutFee" is greater than 0';
  }
  const existing = await findExistingUserIds([layoutBy]);
  if (!existing.has(layoutBy)) {
    return `User not found: ${layoutBy}`;
  }
  return null;
}

function validateCustomerName(customerName: unknown, required: boolean): string | null {
  if (customerName === undefined || customerName === null) {
    return required ? '"customerName" is required' : null;
  }
  if (typeof customerName !== 'string' || !customerName.trim()) {
    return '"customerName" is required';
  }
  if (customerName.length > 60) {
    return '"customerName" must be at most 60 characters';
  }
  return null;
}

function validateCustomerPhone(customerPhone: unknown): string | null {
  if (customerPhone === undefined || customerPhone === null || customerPhone === '') return null;
  if (typeof customerPhone !== 'string' || !isValidPhMobileNumber(customerPhone)) {
    return '"customerPhone" must be a valid PH mobile number';
  }
  return null;
}

function validateShippingAddress(shippingAddress: unknown): string | null {
  if (shippingAddress === undefined || shippingAddress === null) return null;
  if (typeof shippingAddress !== 'object') {
    return '"shippingAddress" must be an object';
  }
  const { name, address, phone } = shippingAddress as { name?: unknown; address?: unknown; phone?: unknown };
  if (name !== undefined && (typeof name !== 'string' || name.length > 60)) {
    return '"shippingAddress.name" must be a string of at most 60 characters';
  }
  if (address !== undefined && (typeof address !== 'string' || address.length > 250)) {
    return '"shippingAddress.address" must be a string of at most 250 characters';
  }
  if (phone !== undefined && (typeof phone !== 'string' || !isValidPhMobileNumber(phone))) {
    return '"shippingAddress.phone" must be a valid PH mobile number';
  }
  return validateShippingParts((shippingAddress as { parts?: unknown }).parts);
}

/** Stores only known shipping fields, with `address` recomposed from structured parts when sent. */
function withNormalizedShippingAddress<T extends Record<string, unknown>>(body: T): T {
  if (!('shippingAddress' in body)) return body;
  return { ...body, shippingAddress: normalizeShippingAddress(body.shippingAddress) };
}

function validateOrRequest(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) {
    return '"name" and "address" are required';
  }
  const { name, address, tin, invoiceNumber } = body as {
    name?: unknown;
    address?: unknown;
    tin?: unknown;
    invoiceNumber?: unknown;
  };
  if (typeof name !== 'string' || !name.trim()) {
    return '"name" is required';
  }
  if (name.length > 120) {
    return '"name" must be at most 120 characters';
  }
  if (typeof address !== 'string' || !address.trim()) {
    return '"address" is required';
  }
  if (address.length > 250) {
    return '"address" must be at most 250 characters';
  }
  if (tin !== undefined && tin !== null && (typeof tin !== 'string' || tin.length > 20)) {
    return '"tin" must be a string of at most 20 characters';
  }
  if (
    invoiceNumber !== undefined &&
    invoiceNumber !== null &&
    (typeof invoiceNumber !== 'string' || invoiceNumber.length > 50)
  ) {
    return '"invoiceNumber" must be a string of at most 50 characters';
  }
  return null;
}

function validateItemNotes(items: unknown): string | null {
  if (!Array.isArray(items)) return null;
  for (const item of items) {
    const notes = (item as { notes?: unknown } | null)?.notes;
    if (notes !== undefined && (typeof notes !== 'string' || notes.length > NOTES_MAX_LENGTH)) {
      return `Item "notes" must be a string of at most ${NOTES_MAX_LENGTH} characters`;
    }
  }
  return null;
}

const ADMIN_METADATA_KEYS = ['createdAt', 'createdBy', 'statusUpdatedAt', 'statusUpdatedBy'] as const;

// createdAt/createdBy/statusUpdatedAt/statusUpdatedBy are normally derived server-side
// (see orderStore.ts#updateOrder); only admin/superadmin may override them directly.
async function validateAdminMetadata(
  body: Record<string, unknown>,
  role: string | undefined
): Promise<{ status: number; error: string } | null> {
  const present = ADMIN_METADATA_KEYS.filter((key) => body[key] !== undefined);
  if (present.length === 0) return null;
  if (role !== 'admin' && role !== 'superadmin') {
    return { status: 403, error: 'Only admin or superadmin can modify created/status metadata' };
  }
  for (const key of ['createdAt', 'statusUpdatedAt'] as const) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
      return { status: 400, error: `"${key}" must be a valid date` };
    }
    if (Date.parse(value) > Date.now()) {
      return { status: 400, error: `"${key}" cannot be in the future` };
    }
  }
  const userKeys = ['createdBy', 'statusUpdatedBy'] as const;
  // Both ids looked up in one query, then checked in the original order, so the same error wins.
  const existing = await findExistingUserIds(
    userKeys.map((key) => body[key]).filter((value): value is string => typeof value === 'string')
  );
  for (const key of userKeys) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      return { status: 400, error: `"${key}" must be a user id` };
    }
    if (!existing.has(value)) {
      return { status: 400, error: `User not found: ${value}` };
    }
  }
  return null;
}

router.get('/', async (req, res, next) => {
  try {
    let pageSize: number;
    let page: number;
    if (req.query.limit !== undefined) {
      const limit = parseLimit(req.query.limit, MAX_RECENT_LIMIT);
      if (typeof limit !== 'number') {
        res.status(400).json({ error: limit.error });
        return;
      }
      pageSize = limit;
      page = 1;
    } else {
      const parsedPageSize = parsePageSize(req.query.pageSize);
      if (typeof parsedPageSize !== 'number') {
        res.status(400).json({ error: parsedPageSize.error });
        return;
      }
      pageSize = parsedPageSize;
      page = parsePage(req.query.page);
    }
    const dateFromRaw = queryString(req.query.dateFrom);
    const dateToRaw = queryString(req.query.dateTo);

    if (
      (dateFromRaw && Number.isNaN(Date.parse(dateFromRaw))) ||
      (dateToRaw && Number.isNaN(Date.parse(dateToRaw)))
    ) {
      res.status(400).json({ error: '"dateFrom"/"dateTo" must be valid dates (YYYY-MM-DD)' });
      return;
    }

    const hasOrRaw = queryString(req.query.hasOr);
    const hasOr = hasOrRaw === 'true' ? true : hasOrRaw === 'false' ? false : undefined;
    const arrangedRaw = queryString(req.query.arranged);
    const arranged = arrangedRaw === 'true' ? true : arrangedRaw === 'false' ? false : undefined;

    const result = await listOrders({
      page,
      pageSize,
      search: queryString(req.query.search),
      category: queryString(req.query.category),
      status: queryString(req.query.status),
      paymentStatus: queryString(req.query.paymentStatus),
      createdBy: queryString(req.query.createdBy),
      dateFrom: dateFromRaw ? new Date(dateFromRaw).toISOString() : undefined,
      dateTo: dateToRaw ? new Date(`${dateToRaw}T23:59:59.999`).toISOString() : undefined,
      sortBy: parseSortBy(req.query.sortBy, ORDER_SORT_KEYS, 'created_at'),
      sortDir: parseSortDir(req.query.sortDir),
      channel: queryString(req.query.channel),
      hasOr,
      arranged,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Registered before '/:id' so "sales-points" isn't matched as an order id. The dashboard sales
// chart's data: only the fields it sums, for every order created in [dateFrom, dateTo] (both
// required, inclusive, YYYY-MM-DD — same date handling as GET /orders), optionally one creator's.
router.get('/sales-points', async (req, res, next) => {
  try {
    const dateFromRaw = queryString(req.query.dateFrom);
    const dateToRaw = queryString(req.query.dateTo);
    if (
      !dateFromRaw ||
      !dateToRaw ||
      Number.isNaN(Date.parse(dateFromRaw)) ||
      Number.isNaN(Date.parse(dateToRaw))
    ) {
      res.status(400).json({ error: '"dateFrom" and "dateTo" are required valid dates (YYYY-MM-DD)' });
      return;
    }
    const points = await listSalesPoints({
      dateFrom: new Date(dateFromRaw).toISOString(),
      dateTo: new Date(`${dateToRaw}T23:59:59.999`).toISOString(),
      createdBy: queryString(req.query.createdBy) || undefined,
    });
    res.json({ items: points });
  } catch (err) {
    next(err);
  }
});

// Registered before '/:id' so "customers" isn't matched as an order id.
router.get('/customers/top', async (req, res, next) => {
  try {
    const customers = await listTopCustomers(CUSTOMER_RANKING_WINDOW_DAYS);
    res.json({ customers, windowDays: CUSTOMER_RANKING_WINDOW_DAYS });
  } catch (err) {
    next(err);
  }
});

// Customer Name suggestions for the order form: all order history, any status. Capped at the
// name field's 60-char limit.
router.get('/customers/search', async (req, res, next) => {
  try {
    const query = queryString(req.query.q).slice(0, 60);
    const customers = await searchCustomers(query, 20);
    res.json({ customers });
  } catch (err) {
    next(err);
  }
});

// Registered before '/:id' so "stats" isn't matched as an order id.
router.get('/stats', async (req, res, next) => {
  try {
    const stats = await getOrderStats();
    res.json(stats);
  } catch (err) {
    next(err);
  }
});

// Registered before '/:id' so "needs-attention" isn't matched as an order id. The dashboard's
// "Needs attention" list: active orders waiting 3+ days in their stage, oldest first.
router.get('/needs-attention', async (req, res, next) => {
  try {
    const items = await listNeedsAttention();
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

// Registered before '/:id' so "dashboard-summary" isn't matched as an order id. Bundles the
// queries the Dashboard's manual refresh fires together (stats, last-100-orders ranking sample,
// top customers, needs-attention list) into one request.
router.get('/dashboard-summary', async (req, res, next) => {
  try {
    const [stats, recent, customers, needsAttention] = await Promise.all([
      getOrderStats(),
      listOrders({ page: 1, pageSize: 100, sortBy: 'created_at', sortDir: 'desc' }),
      listTopCustomers(CUSTOMER_RANKING_WINDOW_DAYS),
      listNeedsAttention(),
    ]);
    res.json({
      stats,
      recentOrders: recent.items,
      customers,
      windowDays: CUSTOMER_RANKING_WINDOW_DAYS,
      needsAttention,
    });
  } catch (err) {
    next(err);
  }
});

const SPX_BOOKINGS_MAX_ROWS = 500;

type SpxBookingStatus = 'will_arrange' | 'arranged' | 'already_arranged' | 'not_found' | 'invalid' | 'duplicate';

/**
 * "Import SPX bookings": the order numbers (Customer Reference No.) from SPX's order report are marked
 * arranged — the parcel is booked in SPX. `dryRun` only reports. An order listed twice uses its first row;
 * later ones are "duplicate". Admins/superadmins only.
 */
router.post('/spx-bookings', requireRole('admin', 'superadmin'), requirePermission('manage_orders'), async (req, res, next) => {
  try {
    const orderNumbers = req.body?.orderNumbers;
    const dryRun = req.body?.dryRun === true;
    if (!Array.isArray(orderNumbers) || orderNumbers.length === 0) {
      res.status(400).json({ error: '"orderNumbers" must be a non-empty array' });
      return;
    }
    if (orderNumbers.length > SPX_BOOKINGS_MAX_ROWS) {
      res.status(400).json({ error: `At most ${SPX_BOOKINGS_MAX_ROWS} orders per import` });
      return;
    }

    const numbers = orderNumbers.map((value: unknown) => (typeof value === 'string' ? value.trim() : ''));
    const found = await findOrdersByNumber([...new Set(numbers.filter(Boolean))]);
    const byNumber = new Map(found.map((order) => [order.orderNumber.toUpperCase(), order]));

    const seen = new Set<string>();
    const toArrange: string[] = [];
    const results: { orderNumber: string; status: SpxBookingStatus; orderId?: string; customerName?: string }[] = [];
    for (const orderNumber of numbers) {
      if (!orderNumber) {
        results.push({ orderNumber, status: 'invalid' });
        continue;
      }
      const key = orderNumber.toUpperCase();
      const order = byNumber.get(key);
      if (!order) {
        results.push({ orderNumber, status: 'not_found' });
        continue;
      }
      const info = { orderNumber, orderId: order.id, customerName: order.customerName };
      if (seen.has(key)) {
        results.push({ ...info, status: 'duplicate' });
        continue;
      }
      seen.add(key);
      if (order.arrangedAt) {
        results.push({ ...info, status: 'already_arranged' });
        continue;
      }
      toArrange.push(order.id);
      results.push({ ...info, status: dryRun ? 'will_arrange' : 'arranged' });
    }
    // One update for every order to mark, instead of an update + reload per order.
    if (!dryRun) await markOrdersArranged(toArrange, req.user!.sub);
    res.json({ dryRun, results });
  } catch (err) {
    next(err);
  }
});

// --- Trash (admin/superadmin): review deleted orders, restore them or delete them for good. ---
// Registered before the /:id routes so "trash" isn't read as an order id.

router.get('/trash', requireRole('admin', 'superadmin'), async (_req, res, next) => {
  try {
    res.json(await listTrashedOrders());
  } catch (err) {
    next(err);
  }
});

router.get('/trash/count', requireRole('admin', 'superadmin'), async (_req, res, next) => {
  try {
    res.json({ count: await countTrashedOrders() });
  } catch (err) {
    next(err);
  }
});

router.get('/trash/:id', requireRole('admin', 'superadmin'), async (req, res, next) => {
  try {
    const trashed = await getTrashedOrder(req.params.id);
    if (!trashed) {
      res.status(404).json({ error: 'This order is no longer in Trash.' });
      return;
    }
    res.json(trashed);
  } catch (err) {
    next(err);
  }
});

router.post('/trash/:id/restore', requireRole('admin', 'superadmin'), async (req, res, next) => {
  try {
    const restored = await restoreTrashedOrder(req.params.id, req.user!.sub);
    if (!restored) {
      res.status(404).json({ error: 'This order is no longer in Trash.' });
      return;
    }
    const order = await getOrder(req.params.id);
    res.json(order);
  } catch (err) {
    if (err instanceof TrashRestoreConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.delete('/trash/:id', requireRole('admin', 'superadmin'), async (req, res, next) => {
  try {
    const purged = await purgeTrashedOrder(req.params.id, req.user!.sub);
    if (!purged) {
      res.status(404).json({ error: 'This order is no longer in Trash.' });
      return;
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

router.get('/:id/activity', async (req, res, next) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) {
      res.status(404).json({ error: `Order not found: ${req.params.id}` });
      return;
    }
    res.json(await getOrderActivity(order));
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) {
      res.status(404).json({ error: `Order not found: ${req.params.id}` });
      return;
    }
    res.json(order);
  } catch (err) {
    next(err);
  }
});

router.post('/', requirePermission('manage_orders'), async (req, res, next) => {
  try {
    const customerNameError = validateCustomerName(req.body?.customerName, true);
    if (customerNameError) {
      res.status(400).json({ error: customerNameError });
      return;
    }
    const customerPhoneError = validateCustomerPhone(req.body?.customerPhone);
    if (customerPhoneError) {
      res.status(400).json({ error: customerPhoneError });
      return;
    }
    const productError = await validateActiveProducts(req.body?.items);
    if (productError) {
      res.status(400).json({ error: productError });
      return;
    }
    const notesError = validateOrderNotes(req.body?.notes);
    if (notesError) {
      res.status(400).json({ error: notesError });
      return;
    }
    const additionalFeesNotesError = validateAdditionalFeesNotes(req.body?.additionalFees, req.body?.notes);
    if (additionalFeesNotesError) {
      res.status(400).json({ error: additionalFeesNotesError });
      return;
    }
    const layoutByError = await validateLayoutBy(req.body?.layoutFee, req.body?.layoutBy);
    if (layoutByError) {
      res.status(400).json({ error: layoutByError });
      return;
    }
    const shippingAddressError = validateShippingAddress(req.body?.shippingAddress);
    if (shippingAddressError) {
      res.status(400).json({ error: shippingAddressError });
      return;
    }
    const itemNotesError = validateItemNotes(req.body?.items);
    if (itemNotesError) {
      res.status(400).json({ error: itemNotesError });
      return;
    }
    const order = await createOrder(withNormalizedShippingAddress(req.body), req.user!.sub);
    res.status(201).json(order);
  } catch (err) {
    next(err);
  }
});

/** The value of a settled promise, or its error re-thrown. */
function settledValue<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

const PAID_ONLINE_LOCKED =
  'This order was paid online through PayMongo — its payment can only be marked Refunded.';

/**
 * Orders paid through the online shop's PayMongo checkout keep the payment PayMongo recorded:
 * staff may only mark them refunded (after refunding in PayMongo), and can't move them to another
 * channel. Sending the payment/channel back unchanged (the edit form does) is fine.
 */
function validatePaidOnlineLock(existing: Order | undefined, body: Record<string, unknown>): string | null {
  if (body.payment === undefined && body.channel === undefined) return null;
  if (!existing?.paidOnline) return null;

  if (typeof body.channel === 'string' && body.channel !== existing.channel) return PAID_ONLINE_LOCKED;

  const payment = body.payment as Partial<Record<'status' | 'method' | 'downPayment' | 'balance', unknown>> | undefined;
  if (!payment) return null;
  const current = existing.payment;
  const unchanged =
    (payment.status ?? current.status) === current.status &&
    (payment.method ?? current.method) === current.method &&
    Number(payment.downPayment ?? current.downPayment) === current.downPayment &&
    Number(payment.balance ?? current.balance) === current.balance;
  if (unchanged) return null;
  if (payment.status === 'refunded' && current.status !== 'refunded') return null;
  return PAID_ONLINE_LOCKED;
}

router.put('/:id', requirePermission('manage_orders'), async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    // The lookups are independent, so they run together; their results are still checked below in
    // the original order, so the same error is reported as before. The order is read once here and
    // reused by the paid-online check and updateOrder.
    // allSettled + settledValue: a lookup that throws only surfaces at its original turn, after
    // any earlier validation error.
    const [metadataResult, productResult, layoutByResult, existingResult] = await Promise.allSettled([
      validateAdminMetadata(body, req.user?.role),
      validateActiveProducts(req.body?.items),
      validateLayoutBy(req.body?.layoutFee, req.body?.layoutBy),
      getOrder(req.params.id),
    ]);
    const metadataError = settledValue(metadataResult);
    if (metadataError) {
      res.status(metadataError.status).json({ error: metadataError.error });
      return;
    }
    const customerNameError = validateCustomerName(req.body?.customerName, false);
    if (customerNameError) {
      res.status(400).json({ error: customerNameError });
      return;
    }
    const customerPhoneError = validateCustomerPhone(req.body?.customerPhone);
    if (customerPhoneError) {
      res.status(400).json({ error: customerPhoneError });
      return;
    }
    const productError = settledValue(productResult);
    if (productError) {
      res.status(400).json({ error: productError });
      return;
    }
    const notesError = validateOrderNotes(req.body?.notes);
    if (notesError) {
      res.status(400).json({ error: notesError });
      return;
    }
    const additionalFeesNotesError = validateAdditionalFeesNotes(req.body?.additionalFees, req.body?.notes);
    if (additionalFeesNotesError) {
      res.status(400).json({ error: additionalFeesNotesError });
      return;
    }
    const layoutByError = settledValue(layoutByResult);
    if (layoutByError) {
      res.status(400).json({ error: layoutByError });
      return;
    }
    const shippingAddressError = validateShippingAddress(req.body?.shippingAddress);
    if (shippingAddressError) {
      res.status(400).json({ error: shippingAddressError });
      return;
    }
    const itemNotesError = validateItemNotes(req.body?.items);
    if (itemNotesError) {
      res.status(400).json({ error: itemNotesError });
      return;
    }
    const existing = settledValue(existingResult);
    const lockError = validatePaidOnlineLock(existing, body);
    if (lockError) {
      res.status(409).json({ error: lockError });
      return;
    }
    const updated = existing
      ? await updateOrder(req.params.id, withNormalizedShippingAddress(body), req.user!.sub, existing)
      : undefined;
    if (!updated) {
      res.status(404).json({ error: `Order not found: ${req.params.id}` });
      return;
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.put('/:id/or-request', requirePermission('manage_orders'), async (req, res, next) => {
  try {
    const error = validateOrRequest(req.body);
    if (error) {
      res.status(400).json({ error });
      return;
    }
    const updated = await saveOrRequest(req.params.id, req.body, req.user!.role, req.user!.sub);
    if (!updated) {
      res.status(404).json({ error: `Order not found: ${req.params.id}` });
      return;
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.put('/:id/arranged', requirePermission('manage_orders'), async (req, res, next) => {
  try {
    const arranged = req.body?.arranged;
    if (typeof arranged !== 'boolean') {
      res.status(400).json({ error: '"arranged" must be a boolean' });
      return;
    }
    const updated = await setOrderArranged(req.params.id, arranged, req.user!.sub);
    if (!updated) {
      res.status(404).json({ error: `Order not found: ${req.params.id}` });
      return;
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

const DELETE_REASON_MIN = 3;
const DELETE_REASON_MAX = 500;

/** Moves the order to Trash (not a real delete): the reason is required, admins review it. */
router.delete('/:id', requirePermission('manage_orders'), async (req, res, next) => {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < DELETE_REASON_MIN || reason.length > DELETE_REASON_MAX) {
      res.status(400).json({
        error: `Give a reason for deleting this order (${DELETE_REASON_MIN}–${DELETE_REASON_MAX} characters).`,
      });
      return;
    }
    const deleted = await trashOrder(req.params.id, req.user!.sub, reason);
    if (!deleted) {
      res.status(404).json({ error: `Order not found: ${req.params.id}` });
      return;
    }
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
