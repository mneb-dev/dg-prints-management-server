export interface SelectedOption {
  optionId: string;
  optionName: string;
  value: string;
}

export interface OrderItemPricing {
  pricingType: string;
  pricingEntryId: string;
  unitPrice: number;
  unit: string;
  width?: number;
  height?: number;
  packageName?: string;
  size?: { width: number; height: number; unit: string };
  // The value + unit the user entered in the quotation form for "Per Unit" (sq.ft.) pricing,
  // before conversion to feet for pricing math (`width`/`height` above stay in feet).
  displaySize?: { width: number; height: number; unit: string };
}

export interface StickerQuotation {
  package: string | null;
  width?: number;
  height?: number;
  unit?: string;
  quantity?: number;
  free?: number;
}

export interface OrderItem {
  id: string;
  productId: string;
  productName: string;
  productCategory: string;
  selectedOptions: SelectedOption[];
  quantity: number;
  notes: string;
  pricing: OrderItemPricing;
  lineTotal: number;
  stickerQuotationPackage?: string | null;
  stickerQuotationResult?: unknown;
  stickerQuotation?: StickerQuotation | null;
}

/** The structured pieces of a delivery address (portal order form). `address` is composed from these. */
export interface ShippingAddressParts {
  /** House/unit no., street, subdivision. */
  detail: string;
  barangay: string;
  city: string;
  /** SPX's spelling (portal address data comes from SPX's template); accepted by `isKnownProvince`. */
  province: string;
  zip: string;
}

export interface ShippingAddress {
  name: string;
  phone: string;
  /** One-line address every reader uses; composed from `parts` when they're present. */
  address: string;
  fee: number;
  /** Absent on older orders and online shop orders, which only have the one-line `address`. */
  parts?: ShippingAddressParts;
}

export interface OrRequest {
  id: string;
  name: string;
  address: string;
  tin: string | null;
  invoiceNumber: string | null;
  createdAt: string;
  updatedAt: string;
}

export type OrRequestInput = {
  name: string;
  address: string;
  tin?: string;
  invoiceNumber?: string;
};

export interface Payment {
  status: string;
  method: string | null;
  downPayment: number;
  balance: number;
}

export interface Order {
  id: string;
  orderNumber: string;
  customerName: string;
  customerPhone: string;
  status: string;
  items: OrderItem[];
  subtotal: number;
  discount: number;
  total: number;
  notes: string;
  channel: string;
  additionalFees: number;
  layoutFee: number;
  layoutBy: string | null;
  layoutByName: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  createdByName: string;
  statusUpdatedBy: string | null;
  statusUpdatedByName: string;
  statusUpdatedAt: string | null;
  shippingAddress: ShippingAddress | null;
  payment: Payment;
  orRequest: OrRequest | null;
  /** Shipment arranged (booked in SPX) — independent of status; set via PUT /orders/:id/arranged. */
  arranged: boolean;
  arrangedAt: string | null;
  /** Paid through the online shop's PayMongo checkout — its payment can then only be marked refunded. */
  paidOnline: boolean;
}

export type OrderActivityAction =
  | 'created'
  | 'edited'
  | 'arranged'
  | 'unarranged'
  | 'or_request'
  | 'spx_import'
  | 'commission_released'
  | 'commission_unreleased'
  | 'status_renamed'
  | 'deleted'
  | 'restored';

/**
 * One changed value. `field` is a dotted path into the order (`payment.status`,
 * `shippingAddress.parts.city`), or `item` for a line item, where `from`/`to` are the line's
 * summary and `detail` lists what changed on that line (`item` = null side → added/removed).
 */
export interface OrderActivityChange {
  field: string;
  from: unknown;
  to: unknown;
  /** For `item` changes: the item's product name. */
  label?: string;
  detail?: { field: string; from: unknown; to: unknown }[];
}

/** One stored entry in orders.activity_log. `by` is a user id (null = online shop / system). */
export interface OrderActivityEntry {
  at: string;
  by: string | null;
  action: OrderActivityAction;
  changes?: OrderActivityChange[];
  note?: string;
}

/**
 * GET /orders/:id/activity, newest first. Names are resolved live from users: `byName` for the
 * actor, `users` for user ids that appear as change values (createdBy, layoutBy, statusUpdatedBy).
 */
export interface OrderActivity {
  entries: (OrderActivityEntry & { byName: string })[];
  users: Record<string, string>;
}

/** An order in Trash (GET /orders/trash). `deletedByName` is resolved live from users. */
export interface TrashedOrderSummary {
  id: string;
  orderNumber: string;
  customerName: string;
  total: number;
  reason: string;
  deletedBy: string | null;
  deletedByName: string;
  deletedAt: string;
}

/** GET /orders/trash/:id: the summary plus the order exactly as it was when deleted. */
export interface TrashedOrderDetail extends TrashedOrderSummary {
  order: Order;
}

export type OrderItemInput = Partial<Omit<OrderItem, 'pricing'>> & {
  pricing?: Partial<OrderItemPricing>;
};

export type OrderInput = Partial<
  Omit<
    Order,
    | 'id'
    | 'orderNumber'
    | 'createdAt'
    | 'updatedAt'
    | 'items'
    | 'layoutByName'
    | 'createdBy'
    | 'createdByName'
    | 'statusUpdatedBy'
    | 'statusUpdatedByName'
    | 'statusUpdatedAt'
    | 'orRequest'
    | 'arranged'
    | 'arrangedAt'
  >
> & {
  items?: OrderItemInput[];
};

// Fields only an admin/superadmin may set on update (enforced in the route layer,
// not here) — never accepted on create, and never includes the *Name fields since
// those are always resolved live from `users`, never stored as a snapshot.
export type OrderAdminEditableFields = {
  createdAt?: string;
  createdBy?: string | null;
  statusUpdatedAt?: string | null;
  statusUpdatedBy?: string | null;
};

export type OrderUpdateInput = OrderInput & OrderAdminEditableFields;

// One customer aggregated across orders within the ranking window (see `top_customers` in
// supabase/migrations/) — powers the order form's customer combobox suggestions, top-5 badge,
// and auto-fill of Phone + shipping fields from the customer's most recent order.
export interface CustomerRanking {
  customerName: string;
  customerPhone: string;
  shippingAddress: ShippingAddress | null;
  totalSpent: number;
  orderCount: number;
}

// Whole-dataset order KPI aggregates (see `order_stats()` in supabase/migrations/) — powers
// the dashboard's stat strip and status/payment/channel breakdown cards without the
// last-100 client-side cap that `fetchRecentOrdersForRankingThunk` is subject to.
// How long orders have been waiting in one status. `oldestAt` is when that status's
// longest-waiting order entered it (status_updated_at, or created_at if it never changed status).
export interface StatusAging {
  oldestAt: string | null;
  over3d: number;
  over7d: number;
}

// Partially paid orders (deposit taken, balance still owed) — powers the Orders page's
// follow-up banner. Age is measured from created_at since there's no payment timestamp.
export interface PartialPaymentsSummary {
  count: number;
  balance: number;
  oldestAt: string | null;
  over7d: number;
  /** The subset already in "To Pack" — ready to ship while a balance is still owed. */
  toPack?: PartialToPackSummary;
}

export interface PartialToPackSummary {
  count: number;
  balance: number;
  oldestAt: string | null;
  /** The "To Pack" status key (found by label; 'pack' as seeded) — the portal filters by it. */
  statusKey: string;
}

// One active order that has waited 3+ days in its current stage — the dashboard's
// "Needs attention" list. `waitingSince` = status_updated_at, or created_at when unset.
export interface NeedsAttentionOrder {
  id: string;
  orderNumber: string;
  customerName: string;
  status: string;
  waitingSince: string;
}

export interface OrderStats {
  partialPayments?: PartialPaymentsSummary;
  /** Orders created since midnight Philippine time (any status) — the portal's Orders nav badge. */
  createdToday?: number;
  byStatus: Record<string, number>;
  // Absent until the order_stats aging migration is applied to the database.
  agingByStatus?: Record<string, StatusAging>;
  byPaymentStatus: Record<string, number>;
  byChannel: Record<string, number>;
  outstandingBalance: number;
  totalOrders: number;
}
