import { randomUUID } from 'node:crypto';

import { supabase } from '../config/supabaseClient.js';
import { normalizePhone } from '../utils/phPhone.js';
import { appendOrderActivity, diffOrder } from './orderActivity.js';
import type {
  CustomerRanking,
  NeedsAttentionOrder,
  Order,
  OrderInput,
  OrderItem,
  OrderItemInput,
  OrderItemPricing,
  OrderStats,
  PartialPaymentsSummary,
  PartialToPackSummary,
  OrderUpdateInput,
  OrRequest,
  OrRequestInput,
  Payment,
  ShippingAddress,
  StickerQuotation,
  TrashedOrderDetail,
  TrashedOrderSummary,
} from '../types/order.js';

interface OrderItemRow {
  id: string;
  product_id: string;
  product_name: string;
  product_category: string;
  selected_options: unknown;
  quantity: number;
  notes: string;
  pricing: unknown;
  line_total: number | string;
  sticker_quotation: Record<string, unknown> | null;
  sort_order: number;
}

interface OrderRow {
  id: string;
  order_number: string;
  customer_name: string;
  customer_phone: string;
  status: string;
  subtotal: number | string;
  discount: number | string;
  total: number | string;
  notes: string;
  channel: string;
  additional_fees: number | string;
  layout_fee: number | string;
  layout_by: string | null;
  layout_by_user: ActorRow | ActorRow[] | null;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  created_by_user: ActorRow | ActorRow[] | null;
  status_updated_by: string | null;
  status_updated_by_user: ActorRow | ActorRow[] | null;
  status_updated_at: string | null;
  shipping_address: Record<string, unknown> | null;
  payment_status: string;
  payment_method: string | null;
  payment_down_payment: number | string;
  payment_balance: number | string;
  arranged_at: string | null;
  or_request: OrRequestRow | OrRequestRow[] | null;
  items: OrderItemRow[];
  // list_orders (the RPC) returns the actors' names flattened instead of the joined user objects
  // ORDER_SELECT embeds; mapRowToOrder reads whichever is present.
  created_by_name?: string | null;
  status_updated_by_name?: string | null;
  layout_by_name?: string | null;
}

interface OrRequestRow {
  id: string;
  name: string;
  address: string;
  tin: string | null;
  invoice_number: string | null;
  created_at: string;
  updated_at: string;
}

interface ActorRow {
  first_name: string;
  last_name: string;
}

// Embeds created_by/status_updated_by/layout_by's display name via their FK to users in the
// same query (PostgREST needs the explicit !<fkey> hint since orders has 3 separate FKs to
// users), instead of getOrder issuing up to 3 additional round-trips after the fact — each of
// those was its own request to Supabase, multiplying this endpoint's exposure to any latency on
// Supabase's side threefold.
const ORDER_SELECT = `
  id, order_number, customer_name, customer_phone, status,
  subtotal, discount, total, notes, channel, additional_fees, layout_fee, layout_by,
  created_at, updated_at, created_by, status_updated_by, status_updated_at,
  shipping_address,
  payment_status, payment_method, payment_down_payment, payment_balance, arranged_at,
  or_request:order_or_requests ( id, name, address, tin, invoice_number, created_at, updated_at ),
  items:order_items ( id, product_id, product_name, product_category,
    selected_options, quantity, notes, pricing, line_total, sticker_quotation, sort_order ),
  created_by_user:users!orders_created_by_fkey ( first_name, last_name ),
  status_updated_by_user:users!orders_status_updated_by_fkey ( first_name, last_name ),
  layout_by_user:users!orders_layout_by_fkey ( first_name, last_name )
`;

function actorName(value: ActorRow | ActorRow[] | null | undefined, flatName?: string | null): string {
  const row = Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
  return row ? `${row.first_name} ${row.last_name}`.trim() : (flatName ?? '').trim();
}

function mapOrRequestRow(value: OrRequestRow | OrRequestRow[] | null | undefined): OrRequest | null {
  const row = Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    address: row.address,
    tin: row.tin,
    invoiceNumber: row.invoice_number,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function foldStickerQuotation(
  item: OrderItemInput | OrderItem
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  if (item.stickerQuotationPackage !== undefined) {
    out.stickerQuotationPackage = item.stickerQuotationPackage;
  }
  if (item.stickerQuotationResult !== undefined) {
    out.stickerQuotationResult = item.stickerQuotationResult;
  }
  if (item.stickerQuotation !== undefined) {
    out.stickerQuotation = item.stickerQuotation;
  }
  return Object.keys(out).length ? out : null;
}

function unfoldStickerQuotation(value: Record<string, unknown> | null) {
  return {
    stickerQuotationPackage: value?.stickerQuotationPackage as string | null | undefined,
    stickerQuotationResult: value?.stickerQuotationResult,
    stickerQuotation: value?.stickerQuotation as StickerQuotation | null | undefined,
  };
}

function mapRowToOrder(row: OrderRow): Order {
  const items = [...row.items]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((item) => ({
      id: item.id,
      productId: item.product_id,
      productName: item.product_name,
      productCategory: item.product_category,
      selectedOptions: (item.selected_options ?? []) as OrderItem['selectedOptions'],
      quantity: item.quantity,
      notes: item.notes,
      pricing: (item.pricing ?? {}) as OrderItemPricing,
      lineTotal: Number(item.line_total),
      ...unfoldStickerQuotation(item.sticker_quotation),
    }));

  return {
    id: row.id,
    orderNumber: row.order_number,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    status: row.status,
    items,
    subtotal: Number(row.subtotal),
    discount: Number(row.discount),
    total: Number(row.total),
    notes: row.notes,
    channel: row.channel,
    additionalFees: Number(row.additional_fees),
    layoutFee: Number(row.layout_fee),
    layoutBy: row.layout_by,
    layoutByName: actorName(row.layout_by_user, row.layout_by_name),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    createdByName: actorName(row.created_by_user, row.created_by_name),
    statusUpdatedBy: row.status_updated_by,
    statusUpdatedByName: actorName(row.status_updated_by_user, row.status_updated_by_name),
    statusUpdatedAt: row.status_updated_at,
    shippingAddress: row.shipping_address as ShippingAddress | null,
    payment: {
      status: row.payment_status,
      method: row.payment_method,
      downPayment: Number(row.payment_down_payment),
      balance: Number(row.payment_balance),
    },
    orRequest: mapOrRequestRow(row.or_request),
    arranged: row.arranged_at !== null,
    arrangedAt: row.arranged_at,
    paidOnline: false, // set by markPaidOnline
  };
}

/** Sets `paidOnline` on orders created by a paid PayMongo checkout (see shop_checkouts). */
async function markPaidOnline(orders: Order[]): Promise<Order[]> {
  if (orders.length === 0) return orders;
  const { data, error } = await supabase
    .from('shop_checkouts')
    .select('order_id')
    .eq('status', 'paid')
    .in(
      'order_id',
      orders.map((order) => order.id)
    );
  if (error) throw new Error(error.message);
  const paid = new Set((data ?? []).map((row) => row.order_id as string));
  return orders.map((order) => ({ ...order, paidOnline: paid.has(order.id) }));
}

/** Snake_case payload for the `upsert_order` RPC (also frozen as-is by shop checkouts awaiting payment). */
export function toRpcPayload(order: Order) {
  return {
    id: order.id,
    customer_name: order.customerName,
    customer_phone: normalizePhone(order.customerPhone ?? ''),
    status: order.status,
    subtotal: order.subtotal,
    discount: order.discount,
    total: order.total,
    notes: order.notes,
    channel: order.channel,
    additional_fees: order.additionalFees,
    layout_fee: order.layoutFee,
    layout_by: order.layoutBy,
    created_at: order.createdAt,
    created_by: order.createdBy,
    status_updated_by: order.statusUpdatedBy,
    status_updated_at: order.statusUpdatedAt,
    shipping_address: order.shippingAddress
      ? { ...order.shippingAddress, phone: normalizePhone(order.shippingAddress.phone ?? '') }
      : null,
    payment_status: order.payment.status,
    payment_method: order.payment.method,
    payment_down_payment: order.payment.downPayment,
    payment_balance: order.payment.balance,
    items: order.items.map((item, index) => ({
      id: item.id,
      product_id: item.productId,
      product_name: item.productName,
      product_category: item.productCategory,
      selected_options: item.selectedOptions,
      quantity: item.quantity,
      notes: item.notes,
      pricing: item.pricing,
      line_total: item.lineTotal,
      sticker_quotation: foldStickerQuotation(item),
      sort_order: index,
    })),
  };
}

function normalizeItems(
  items: OrderItemInput[] | undefined,
  forceNewIds = false
): OrderItem[] {
  return (items ?? []).map((item) => ({
    id: forceNewIds ? randomUUID() : item.id ?? randomUUID(),
    productId: item.productId ?? '',
    productName: item.productName ?? '',
    productCategory: item.productCategory ?? '',
    selectedOptions: item.selectedOptions ?? [],
    quantity: item.quantity ?? 1,
    notes: item.notes ?? '',
    pricing: {
      pricingType: item.pricing?.pricingType ?? 'Per Unit',
      pricingEntryId: item.pricing?.pricingEntryId ?? '',
      unitPrice: item.pricing?.unitPrice ?? 0,
      unit: item.pricing?.unit ?? '',
      width: item.pricing?.width,
      height: item.pricing?.height,
      packageName: item.pricing?.packageName,
      size: item.pricing?.size,
      displaySize: item.pricing?.displaySize,
    },
    lineTotal: item.lineTotal ?? 0,
    stickerQuotationPackage: item.stickerQuotationPackage,
    stickerQuotationResult: item.stickerQuotationResult,
    stickerQuotation: item.stickerQuotation,
  }));
}

export interface ListOrdersParams {
  page: number;
  pageSize: number;
  search?: string;
  category?: string;
  /** Comma-separated list of one or more order statuses (a single status has no comma). */
  status?: string;
  paymentStatus?: string;
  createdBy?: string;
  dateFrom?: string;
  dateTo?: string;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  channel?: string;
  hasOr?: boolean;
  arranged?: boolean;
}

export interface ListOrdersResult {
  items: Order[];
  total: number;
  page: number;
  pageSize: number;
}

export async function listOrders(params: ListOrdersParams): Promise<ListOrdersResult> {
  const {
    page,
    pageSize,
    search,
    category,
    status,
    paymentStatus,
    createdBy,
    dateFrom,
    dateTo,
    sortBy,
    sortDir,
    channel,
    hasOr,
    arranged,
  } = params;
  const statusList = status
    ? status.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const { data, error } = await supabase.rpc('list_orders', {
    p_search: search || null,
    p_category: category || null,
    p_status: statusList && statusList.length > 0 ? statusList : null,
    p_payment_status: paymentStatus || null,
    p_created_by: createdBy || null,
    p_date_from: dateFrom || null,
    p_date_to: dateTo || null,
    p_limit: pageSize,
    p_offset: (page - 1) * pageSize,
    p_sort_by: sortBy,
    p_sort_dir: sortDir,
    p_has_or: hasOr === undefined ? null : hasOr,
    p_channel: channel || null,
    p_arranged: arranged === undefined ? null : arranged,
  });
  if (error) throw new Error(error.message);
  const payload = data as unknown as { rows: OrderRow[]; total: number };
  return {
    items: await markPaidOnline(payload.rows.map(mapRowToOrder)),
    total: payload.total,
    page,
    pageSize,
  };
}

interface CustomerRankingRow {
  customer_name: string;
  customer_phone: string;
  shipping_address: Record<string, unknown> | null;
  total_spent: number | string;
  order_count: number | string;
}

function mapCustomerRankingRow(row: CustomerRankingRow): CustomerRanking {
  return {
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    shippingAddress: row.shipping_address as ShippingAddress | null,
    totalSpent: Number(row.total_spent),
    orderCount: Number(row.order_count),
  };
}

export async function listTopCustomers(days: number): Promise<CustomerRanking[]> {
  const { data, error } = await supabase.rpc('top_customers', { p_days: days });
  if (error) throw new Error(error.message);
  return (data as unknown as CustomerRankingRow[]).map(mapCustomerRankingRow);
}

/** Every customer who has ever ordered (any status, any date) whose name contains `query` —
 * powers the order form's Customer Name suggestions. Totals are all-time. */
export async function searchCustomers(query: string, limit: number): Promise<CustomerRanking[]> {
  const { data, error } = await supabase.rpc('search_customers', { p_query: query, p_limit: limit });
  if (error) throw new Error(error.message);
  return (data as unknown as CustomerRankingRow[]).map(mapCustomerRankingRow);
}

interface StatusAgingRow {
  oldestAt: string | null;
  over3d: number | string;
  over7d: number | string;
}

interface OrderStatsRow {
  byStatus: Record<string, number>;
  agingByStatus?: Record<string, StatusAgingRow>;
  byPaymentStatus: Record<string, number>;
  byChannel: Record<string, number>;
  outstandingBalance: number | string;
  totalOrders: number | string;
  /** Added by 20261202091000_order_stats_partial_payments.sql; absent on an older database. */
  partialPayments?: {
    count: number | string;
    balance: number | string;
    oldestAt: string | null;
    over7d: number | string;
  };
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Partially paid orders for the Orders page follow-up banner. Same unfiltered row set order_stats()
// counts (so `count` matches byPaymentStatus.partially_paid and the paymentStatus list filter).
// Fallback only: order_stats() computes this itself once 20261202091000 is applied — remove this
// function after that migration is on every environment.
async function getPartialPaymentsSummary(): Promise<PartialPaymentsSummary> {
  const { data, error } = await supabase
    .from('orders')
    .select('payment_balance, created_at')
    .eq('payment_status', 'partially_paid');
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { payment_balance: number | string; created_at: string }[];
  const weekAgo = Date.now() - WEEK_MS;
  let balance = 0;
  let oldestAt: string | null = null;
  let over7d = 0;
  for (const row of rows) {
    balance += Number(row.payment_balance ?? 0);
    if (!oldestAt || row.created_at < oldestAt) oldestAt = row.created_at;
    if (new Date(row.created_at).getTime() < weekAgo) over7d += 1;
  }
  return { count: rows.length, balance: Math.round(balance * 100) / 100, oldestAt, over7d };
}

/** The "To Pack" status key — found by its label, since keys can be renamed; 'pack' as seeded.
 * Same rule as the portal's toPackStatus() (spx-export.ts). */
async function resolveToPackStatusKey(): Promise<string> {
  const { data, error } = await supabase.from('order_statuses').select('name, label');
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { name: string; label: string }[];
  return rows.find((row) => row.label.trim().toLowerCase() === 'to pack')?.name ?? 'pack';
}

// Partially paid orders already in "To Pack": ready to ship but the customer still owes a balance.
// They also can't go out through Export to SPX (paid orders only), so the banner calls them out.
async function getPartialToPackSummary(): Promise<PartialToPackSummary> {
  const statusKey = await resolveToPackStatusKey();
  const { data, error } = await supabase
    .from('orders')
    .select('payment_balance, created_at')
    .eq('payment_status', 'partially_paid')
    .eq('status', statusKey);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { payment_balance: number | string; created_at: string }[];
  let balance = 0;
  let oldestAt: string | null = null;
  for (const row of rows) {
    balance += Number(row.payment_balance ?? 0);
    if (!oldestAt || row.created_at < oldestAt) oldestAt = row.created_at;
  }
  return { count: rows.length, balance: Math.round(balance * 100) / 100, oldestAt, statusKey };
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Philippine time is UTC+8 all year (no DST).
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Midnight today in Asia/Manila, as a UTC ISO string. */
function startOfManilaDay(now = Date.now()): string {
  return new Date(Math.floor((now + MANILA_OFFSET_MS) / DAY_MS) * DAY_MS - MANILA_OFFSET_MS).toISOString();
}

// Orders created today (Philippine time), any status — the portal's Orders nav badge.
async function countOrdersCreatedToday(): Promise<number> {
  const { count, error } = await supabase
    .from('orders')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', startOfManilaDay());
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function getOrderStats(): Promise<OrderStats> {
  const [{ data, error }, createdToday, toPack] = await Promise.all([
    supabase.rpc('order_stats'),
    countOrdersCreatedToday(),
    getPartialToPackSummary(),
  ]);
  if (error) throw new Error(error.message);
  const row = data as unknown as OrderStatsRow;
  // Read from the same order_stats() scan when the database has it; otherwise a second query.
  const partialPayments: PartialPaymentsSummary = row.partialPayments
    ? {
        count: Number(row.partialPayments.count ?? 0),
        balance: Number(row.partialPayments.balance ?? 0),
        oldestAt: row.partialPayments.oldestAt ?? null,
        over7d: Number(row.partialPayments.over7d ?? 0),
      }
    : await getPartialPaymentsSummary();
  return {
    partialPayments: { ...partialPayments, toPack },
    createdToday,
    byStatus: row.byStatus ?? {},
    // Left undefined (so it's dropped from the JSON) when the database's order_stats() predates
    // the aging migration — the portal then hides its aging hints instead of showing every order
    // as "newer".
    agingByStatus: row.agingByStatus
      ? Object.fromEntries(
          Object.entries(row.agingByStatus).map(([status, aging]) => [
            status,
            { oldestAt: aging.oldestAt ?? null, over3d: Number(aging.over3d ?? 0), over7d: Number(aging.over7d ?? 0) },
          ])
        )
      : undefined,
    byPaymentStatus: row.byPaymentStatus ?? {},
    byChannel: row.byChannel ?? {},
    outstandingBalance: Number(row.outstandingBalance ?? 0),
    totalOrders: Number(row.totalOrders ?? 0),
  };
}

// Statuses that never appear in the "Needs attention" list: closed orders (terminal + released)
// and curing, which is a planned wait. Same exclusions as the dashboard tiles' late chips.
const NEEDS_ATTENTION_EXCLUDED_STATUSES = ['cancelled', 'refunded', 'returned', 'released', 'curing'];
// Matches order_stats()' `over3d` bucket: an order waiting this long in its stage is late.
const LATE_AFTER_MS = 3 * DAY_MS;

/**
 * The active orders that have waited longest (3+ days) in their current stage, oldest first.
 * Active orders are a small set, so they're sorted here — PostgREST can't order by
 * coalesce(status_updated_at, created_at).
 */
export async function listNeedsAttention(limit = 8): Promise<NeedsAttentionOrder[]> {
  const { data, error } = await supabase
    .from('orders')
    .select('id, order_number, customer_name, status, status_updated_at, created_at')
    .not('status', 'in', `(${NEEDS_ATTENTION_EXCLUDED_STATUSES.join(',')})`);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as {
    id: string;
    order_number: string;
    customer_name: string;
    status: string;
    status_updated_at: string | null;
    created_at: string;
  }[];
  const cutoff = Date.now() - LATE_AFTER_MS;
  return rows
    .map((row) => ({
      id: row.id,
      orderNumber: row.order_number,
      customerName: row.customer_name,
      status: row.status,
      waitingSince: row.status_updated_at ?? row.created_at,
    }))
    .filter((row) => new Date(row.waitingSince).getTime() < cutoff)
    .sort((a, b) => new Date(a.waitingSince).getTime() - new Date(b.waitingSince).getTime())
    .slice(0, limit);
}

export async function getOrder(id: string): Promise<Order | undefined> {
  const { data, error } = await supabase
    .from('orders')
    .select(ORDER_SELECT)
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return undefined;

  const [order] = await markPaidOnline([mapRowToOrder(data as unknown as OrderRow)]);
  return order;
}

/** A new, not-yet-saved order. `actorId` is the staff user creating it; null for online shop orders. */
export function buildOrder(input: OrderInput, actorId: string | null): Order {
  const now = new Date().toISOString();
  const payment: Payment = {
    status: input.payment?.status ?? 'unpaid',
    method: input.payment?.method ?? null,
    downPayment: input.payment?.downPayment ?? 0,
    balance: input.payment?.balance ?? 0,
  };

  return {
    id: randomUUID(),
    orderNumber: '',
    customerName: input.customerName ?? '',
    customerPhone: input.customerPhone ?? '',
    status: input.status ?? 'pending',
    items: normalizeItems(input.items, true),
    subtotal: input.subtotal ?? 0,
    discount: input.discount ?? 0,
    total: input.total ?? 0,
    notes: input.notes ?? '',
    channel: input.channel ?? '',
    additionalFees: input.additionalFees ?? 0,
    layoutFee: input.layoutFee ?? 0,
    layoutBy: input.layoutBy ?? null,
    layoutByName: '',
    createdAt: now,
    updatedAt: now,
    createdBy: actorId,
    createdByName: '',
    statusUpdatedBy: actorId,
    statusUpdatedByName: '',
    statusUpdatedAt: now,
    shippingAddress: input.shippingAddress ?? null,
    payment,
    orRequest: null,
    arranged: false,
    arrangedAt: null,
    paidOnline: false,
  };
}

/** `actorId` is the staff user creating it; null for orders placed through the online shop. */
export async function createOrder(input: OrderInput, actorId: string | null): Promise<Order> {
  const order = buildOrder(input, actorId);
  const { error } = await supabase.rpc('upsert_order', { payload: toRpcPayload(order) });
  if (error) throw new Error(error.message);
  await appendOrderActivity([order.id], {
    by: actorId,
    action: 'created',
    ...(actorId ? {} : { note: order.channel || 'Online shop' }),
  });

  const created = await getOrder(order.id);
  if (!created) throw new Error('Failed to load created order');
  return created;
}

/** `loaded` is the order as the caller already read it (PUT /orders/:id loads it for the paid-online
 * check), so it isn't fetched a second time. */
export async function updateOrder(
  id: string,
  input: OrderUpdateInput,
  actorId: string,
  loaded?: Order
): Promise<Order | undefined> {
  const existing = loaded ?? (await getOrder(id));
  if (!existing) return undefined;

  const statusChanged = input.status !== undefined && input.status !== existing.status;
  const now = new Date().toISOString();

  const updated: Order = {
    ...existing,
    ...input,
    items: input.items ? normalizeItems(input.items) : existing.items,
    payment: input.payment
      ? {
          status: input.payment.status ?? existing.payment.status,
          method: input.payment.method ?? existing.payment.method,
          downPayment: input.payment.downPayment ?? existing.payment.downPayment,
          balance: input.payment.balance ?? existing.payment.balance,
        }
      : existing.payment,
    id: existing.id,
    orderNumber: existing.orderNumber,
    updatedAt: now,
    createdAt: input.createdAt ?? existing.createdAt,
    createdBy: input.createdBy !== undefined ? input.createdBy : existing.createdBy,
    statusUpdatedBy:
      input.statusUpdatedBy !== undefined
        ? input.statusUpdatedBy
        : statusChanged
          ? actorId
          : existing.statusUpdatedBy,
    statusUpdatedAt:
      input.statusUpdatedAt !== undefined
        ? input.statusUpdatedAt
        : statusChanged
          ? now
          : existing.statusUpdatedAt,
  };

  const { error } = await supabase.rpc('upsert_order', { payload: toRpcPayload(updated) });
  if (error) throw new Error(error.message);

  const result = await getOrder(id);
  if (!result) throw new Error('Failed to load updated order');

  const changes = diffOrder(existing, result);
  if (changes.length > 0) await appendOrderActivity([id], { by: actorId, action: 'edited', changes });
  return result;
}

/** Staff can't set or change the invoice number (it's issued by the office) — for them the stored
 * value is kept whatever they send, so saving the OR form never wipes an admin-entered number. */
export async function saveOrRequest(
  orderId: string,
  input: OrRequestInput,
  role: string | undefined,
  actorId: string
): Promise<Order | undefined> {
  const existing = await getOrder(orderId);
  if (!existing) return undefined;

  const invoiceNumber =
    role === 'staff' ? (existing.orRequest?.invoiceNumber ?? null) : (input.invoiceNumber ?? null);

  const { error } = await supabase.from('order_or_requests').upsert(
    {
      order_id: orderId,
      name: input.name,
      address: input.address,
      tin: input.tin ?? null,
      invoice_number: invoiceNumber,
    },
    { onConflict: 'order_id' }
  );
  if (error) throw new Error(error.message);

  const updated = await getOrder(orderId);
  if (updated) {
    const before = existing.orRequest;
    const after = updated.orRequest;
    const changes = (['name', 'address', 'tin', 'invoiceNumber'] as const)
      .map((key) => ({ field: `orRequest.${key}`, from: before?.[key] ?? null, to: after?.[key] ?? null }))
      .filter((change) => change.from !== change.to);
    if (changes.length > 0) {
      await appendOrderActivity([orderId], { by: actorId, action: 'or_request', changes });
    }
  }
  return updated;
}

/** Marks/unmarks the order's shipment as arranged (booked in SPX). Independent of order status;
 * arranged_at records when it was marked and is cleared on unmark. */
export async function setOrderArranged(
  orderId: string,
  arranged: boolean,
  actorId: string
): Promise<Order | undefined> {
  // Only a real change is written (and logged); re-marking keeps the original arranged_at.
  const query = supabase
    .from('orders')
    .update({ arranged_at: arranged ? new Date().toISOString() : null })
    .eq('id', orderId);
  const { data, error } = await (arranged ? query.is('arranged_at', null) : query.not('arranged_at', 'is', null)).select(
    'id'
  );
  if (error) throw new Error(error.message);
  if ((data?.length ?? 0) > 0) {
    await appendOrderActivity([orderId], { by: actorId, action: arranged ? 'arranged' : 'unarranged' });
  }

  // Nothing updated means the order was already in that state, or doesn't exist (→ undefined).
  return getOrder(orderId);
}

/** Marks several orders arranged in one update (the SPX bookings import). Only orders not already
 * arranged are touched, so an existing arranged_at is never overwritten. */
export async function markOrdersArranged(orderIds: string[], actorId: string): Promise<void> {
  if (orderIds.length === 0) return;
  const { data, error } = await supabase
    .from('orders')
    .update({ arranged_at: new Date().toISOString() })
    .in('id', orderIds)
    .is('arranged_at', null)
    .select('id');
  if (error) throw new Error(error.message);
  const updatedIds = (data ?? []).map((row) => row.id as string);
  await appendOrderActivity(updatedIds, { by: actorId, action: 'spx_import' });
}

export interface SalesPoint {
  id: string;
  createdAt: string;
  createdBy: string | null;
  status: string;
  total: number;
  payment: { status: string; balance: number };
}

// PostgREST returns at most 1,000 rows per request by default, so larger ranges are read in pages.
const SALES_POINTS_PAGE = 1000;

/** Just the fields the dashboard sales chart sums, for every order created in the window —
 * instead of paging full orders (items, options, pricing) through list_orders. */
export async function listSalesPoints(params: {
  dateFrom: string;
  dateTo: string;
  createdBy?: string;
}): Promise<SalesPoint[]> {
  const points: SalesPoint[] = [];
  for (let from = 0; ; from += SALES_POINTS_PAGE) {
    let query = supabase
      .from('orders')
      .select('id, created_at, created_by, status, total, payment_status, payment_balance')
      .gte('created_at', params.dateFrom)
      .lte('created_at', params.dateTo)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + SALES_POINTS_PAGE - 1);
    if (params.createdBy) query = query.eq('created_by', params.createdBy);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    for (const row of rows) {
      points.push({
        id: row.id as string,
        createdAt: row.created_at as string,
        createdBy: (row.created_by as string | null) ?? null,
        status: row.status as string,
        total: Number(row.total),
        payment: { status: row.payment_status as string, balance: Number(row.payment_balance) },
      });
    }
    if (rows.length < SALES_POINTS_PAGE) break;
  }
  return points;
}

/** id / arranged state of the orders with these order numbers (for the SPX bookings import). */
export async function findOrdersByNumber(
  orderNumbers: string[]
): Promise<{ id: string; orderNumber: string; customerName: string; arrangedAt: string | null }[]> {
  if (orderNumbers.length === 0) return [];
  const { data, error } = await supabase
    .from('orders')
    .select('id, order_number, customer_name, arranged_at')
    .in('order_number', orderNumbers);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    orderNumber: row.order_number as string,
    customerName: row.customer_name as string,
    arrangedAt: (row.arranged_at as string | null) ?? null,
  }));
}

/** Moves the order to Trash (trashed_orders, see 20261218090000_add_order_trash.sql): it leaves
 * every list and total right away, and an admin can restore it or delete it for good. The trash
 * entry is appended to its activity log. Returns false when there's no such order. */
export async function trashOrder(id: string, actorId: string, reason: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('trash_order', { p_id: id, p_actor: actorId, p_reason: reason });
  if (error) throw new Error(error.message);
  return Boolean(data);
}

interface TrashedOrderRow {
  id: string;
  order_number: string;
  customer_name: string;
  total: number | string;
  reason: string;
  deleted_by: string | null;
  deleted_at: string;
  deleted_by_user: ActorRow | ActorRow[] | null;
}

const TRASHED_ORDER_SUMMARY_SELECT =
  'id, order_number, customer_name, total, reason, deleted_by, deleted_at, deleted_by_user:users!trashed_orders_deleted_by_fkey ( first_name, last_name )';

function mapTrashedOrderSummary(row: TrashedOrderRow): TrashedOrderSummary {
  return {
    id: row.id,
    orderNumber: row.order_number,
    customerName: row.customer_name,
    total: Number(row.total),
    reason: row.reason,
    deletedBy: row.deleted_by,
    deletedByName: actorName(row.deleted_by_user),
    deletedAt: row.deleted_at,
  };
}

/** Everything in Trash, most recently deleted first. */
export async function listTrashedOrders(): Promise<TrashedOrderSummary[]> {
  const { data, error } = await supabase
    .from('trashed_orders')
    .select(TRASHED_ORDER_SUMMARY_SELECT)
    .order('deleted_at', { ascending: false });
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as TrashedOrderRow[]).map(mapTrashedOrderSummary);
}

export async function countTrashedOrders(): Promise<number> {
  const { count, error } = await supabase.from('trashed_orders').select('id', { count: 'exact', head: true });
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** One trashed order with the full order as it was when deleted (for the Trash page preview). */
export async function getTrashedOrder(id: string): Promise<TrashedOrderDetail | undefined> {
  const { data, error } = await supabase
    .from('trashed_orders')
    .select(`${TRASHED_ORDER_SUMMARY_SELECT}, order_row, items, or_request`)
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return undefined;

  const row = data as unknown as TrashedOrderRow & {
    order_row: Record<string, unknown>;
    items: OrderItemRow[];
    or_request: OrRequestRow | null;
  };
  // The snapshot holds plain ids; resolve the people's names live, like ORDER_SELECT does.
  const actorIds = ['created_by', 'status_updated_by', 'layout_by']
    .map((key) => row.order_row[key])
    .filter((value): value is string => typeof value === 'string');
  const names = new Map<string, string>();
  if (actorIds.length > 0) {
    const { data: users, error: usersError } = await supabase
      .from('users')
      .select('id, first_name, last_name')
      .in('id', [...new Set(actorIds)]);
    if (usersError) throw new Error(usersError.message);
    for (const user of (users ?? []) as (ActorRow & { id: string })[]) {
      names.set(user.id, `${user.first_name} ${user.last_name}`.trim());
    }
  }
  const nameOf = (key: string) => {
    const value = row.order_row[key];
    return typeof value === 'string' ? (names.get(value) ?? '') : '';
  };

  const order = mapRowToOrder({
    ...(row.order_row as unknown as OrderRow),
    items: Array.isArray(row.items) ? row.items : [],
    or_request: row.or_request,
    created_by_user: null,
    status_updated_by_user: null,
    layout_by_user: null,
    created_by_name: nameOf('created_by'),
    status_updated_by_name: nameOf('status_updated_by'),
    layout_by_name: nameOf('layout_by'),
  });
  return { ...mapTrashedOrderSummary(row), order };
}

/** Thrown when a trashed order can't go back (its id or order number is taken again). */
export class TrashRestoreConflictError extends Error {}

/** Puts a trashed order back as it was. Returns false when it isn't in Trash. */
export async function restoreTrashedOrder(id: string, actorId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('restore_trashed_order', { p_id: id, p_actor: actorId });
  if (error) {
    if (error.code === 'P0409') throw new TrashRestoreConflictError(error.message);
    throw new Error(error.message);
  }
  return Boolean(data);
}

/** Permanently deletes a trashed order (and with it its activity log). Only recorded in the
 * server logs. Returns false when it isn't in Trash. */
export async function purgeTrashedOrder(id: string, actorId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('trashed_orders')
    .delete()
    .eq('id', id)
    .select('id, order_number, customer_name, total, reason, deleted_by');
  if (error) throw new Error(error.message);
  const purged = data?.[0];
  if (purged) {
    console.info('[order-activity] order permanently deleted from trash', {
      orderId: purged.id,
      orderNumber: purged.order_number,
      customerName: purged.customer_name,
      total: Number(purged.total),
      reason: purged.reason,
      trashedBy: purged.deleted_by,
      by: actorId,
      at: new Date().toISOString(),
    });
  }
  return Boolean(purged);
}
