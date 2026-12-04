import { supabase } from '../config/supabaseClient.js';
import type {
  Order,
  OrderActivity,
  OrderActivityChange,
  OrderActivityEntry,
  OrderItem,
} from '../types/order.js';

/**
 * Per-order activity history, kept in orders.activity_log (append-only JSONB, see
 * 20261204090000_add_order_activity_log.sql). Every change to an order is logged: `diffOrder`
 * compares whole orders generically, so a field added to Order later is picked up automatically.
 */

// Order fields that aren't compared: identity, values the system derives on every save, display
// names joined from users (the ids next to them are compared), and state that has its own entries.
const SKIPPED_ORDER_FIELDS = new Set<string>([
  'id',
  'orderNumber',
  'items',
  'updatedAt',
  'layoutByName',
  'createdByName',
  'statusUpdatedByName',
  'orRequest',
  'arranged',
  'arrangedAt',
  'paidOnline',
]);

// Item fields that aren't compared: identity and values derived from others.
const SKIPPED_ITEM_FIELDS = new Set<string>([
  'id',
  'productId',
  'productCategory',
  'stickerQuotationResult',
  'stickerQuotationPackage',
  'pricing.pricingEntryId',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Nested objects become dotted paths; arrays and primitives are leaves. undefined → null. */
function flatten(value: unknown, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (isPlainObject(value)) {
    for (const [key, inner] of Object.entries(value)) {
      flatten(inner, prefix ? `${prefix}.${key}` : key, out);
    }
  } else if (prefix) {
    out[prefix] = value === undefined ? null : value;
  }
  return out;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function diffFlat(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  skip: (field: string) => boolean
): { field: string; from: unknown; to: unknown }[] {
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const changes: { field: string; from: unknown; to: unknown }[] = [];
  for (const field of fields) {
    if (skip(field)) continue;
    const from = before[field] ?? null;
    const to = after[field] ?? null;
    if (!sameValue(from, to)) changes.push({ field, from, to });
  }
  return changes;
}

function topLevel(field: string): string {
  const dot = field.indexOf('.');
  return dot === -1 ? field : field.slice(0, dot);
}

/** Item comparison shape: options as "Name: value" text instead of ids. */
function comparableItem(item: OrderItem): Record<string, unknown> {
  return flatten({
    ...item,
    selectedOptions: item.selectedOptions.map((option) => `${option.optionName}: ${option.value}`).join(', '),
  });
}

/** Short text that identifies a line, e.g. "2 × Tarpaulin (Size: 2x3, Finish: Matte)". */
export function itemSummary(item: OrderItem): string {
  const options = item.selectedOptions
    .filter((option) => option.value)
    .map((option) => `${option.optionName}: ${option.value}`)
    .join(', ');
  return `${item.quantity} × ${item.productName}${options ? ` (${options})` : ''}`;
}

/** One change per added, removed or edited line, matched by item id (order of lines is ignored). */
export function diffItems(before: OrderItem[], after: OrderItem[]): OrderActivityChange[] {
  const beforeById = new Map(before.map((item) => [item.id, item]));
  const afterIds = new Set(after.map((item) => item.id));
  const changes: OrderActivityChange[] = [];

  for (const item of before) {
    if (!afterIds.has(item.id)) {
      changes.push({ field: 'item', label: item.productName, from: itemSummary(item), to: null });
    }
  }
  for (const item of after) {
    const previous = beforeById.get(item.id);
    if (!previous) {
      changes.push({ field: 'item', label: item.productName, from: null, to: itemSummary(item) });
      continue;
    }
    const detail = diffFlat(comparableItem(previous), comparableItem(item), (field) =>
      SKIPPED_ITEM_FIELDS.has(field)
    );
    if (detail.length > 0) {
      changes.push({
        field: 'item',
        label: item.productName,
        from: itemSummary(previous),
        to: itemSummary(item),
        detail,
      });
    }
  }
  return changes;
}

/** Every changed value between two saved versions of an order (both as read back from the DB). */
export function diffOrder(before: Order, after: Order): OrderActivityChange[] {
  const statusChanged = before.status !== after.status;
  const changes: OrderActivityChange[] = diffFlat(flatten(before), flatten(after), (field) => {
    const top = topLevel(field);
    if (SKIPPED_ORDER_FIELDS.has(top)) return true;
    // A status change stamps who/when itself — only an admin editing them directly is news.
    return statusChanged && (top === 'statusUpdatedBy' || top === 'statusUpdatedAt');
  });
  return [...changes, ...diffItems(before.items, after.items)];
}

/**
 * Appends one entry to each order. Best-effort: the change itself is already saved, so a failure
 * here is logged and swallowed rather than failing the request. Returns the ids that got it.
 */
export async function appendOrderActivity(
  orderIds: string[],
  entry: Omit<OrderActivityEntry, 'at'> & { at?: string },
  options: { onlyIfEmpty?: boolean } = {}
): Promise<string[]> {
  if (orderIds.length === 0) return [];
  const full: OrderActivityEntry = { at: new Date().toISOString(), ...entry };
  try {
    const { data, error } = await supabase.rpc('append_order_activity', {
      p_order_ids: orderIds,
      p_entry: full,
      p_only_if_empty: options.onlyIfEmpty ?? false,
    });
    if (error) throw new Error(error.message);
    return ((data ?? []) as unknown[]).map((row) =>
      typeof row === 'string' ? row : String((row as Record<string, unknown>).append_order_activity)
    );
  } catch (err) {
    console.error('[order-activity] failed to record', { orderIds, action: entry.action, err });
    return [];
  }
}

// Fields whose values are user ids, resolved to names for display.
const USER_ID_FIELDS = new Set(['createdBy', 'layoutBy', 'statusUpdatedBy']);

async function loadUserNames(ids: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return {};
  const { data, error } = await supabase.from('users').select('id, first_name, last_name').in('id', unique);
  if (error) throw new Error(error.message);
  const names: Record<string, string> = {};
  for (const row of (data ?? []) as { id: string; first_name: string; last_name: string }[]) {
    names[row.id] = `${row.first_name} ${row.last_name}`.trim();
  }
  return names;
}

/** The order's history, newest first, with user names resolved live. */
export async function getOrderActivity(order: Order): Promise<OrderActivity> {
  const { data, error } = await supabase.from('orders').select('activity_log').eq('id', order.id).maybeSingle();
  if (error) throw new Error(error.message);
  const stored = (Array.isArray(data?.activity_log) ? data.activity_log : []) as OrderActivityEntry[];

  const entries = [...stored];
  // Orders from before the log existed have no "created" entry: rebuild it from the order.
  if (!entries.some((entry) => entry.action === 'created')) {
    entries.unshift({ at: order.createdAt, by: order.createdBy, action: 'created' });
  }

  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.by) ids.push(entry.by);
    for (const change of entry.changes ?? []) {
      if (!USER_ID_FIELDS.has(change.field)) continue;
      if (typeof change.from === 'string') ids.push(change.from);
      if (typeof change.to === 'string') ids.push(change.to);
    }
  }
  const users = await loadUserNames(ids);

  return {
    entries: entries
      .map((entry, index) => ({ entry, index }))
      // Newest first; entries with the same timestamp keep their stored order reversed.
      .sort((a, b) => Date.parse(b.entry.at) - Date.parse(a.entry.at) || b.index - a.index)
      .map(({ entry }) => ({ ...entry, byName: entry.by ? (users[entry.by] ?? '') : '' })),
    users,
  };
}
