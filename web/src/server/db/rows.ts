/** Rows as the driver returns them: int8 as number, timestamptz as Date. */
export type EventStatus = "draft" | "published" | "cancelled";
export type OrderStatus = "pending" | "paid" | "expired" | "cancelled" | "failed" | "refund_pending" | "refunded" | "needs_review";
export type PaymentStatus = "initializing" | "initialized" | "success" | "failed" | "abandoned";
export type StaffRole = "manager" | "scanner";
export type EventRole = "owner" | StaffRole;

export type UserRow = { id: number; name: string; email: string; email_verified_at: Date | null; password: string };

export type EventRow = {
  id: number;
  organiser_id: number;
  slug: string;
  title: string;
  description: string | null;
  venue_name: string;
  venue_address: string | null;
  starts_at: Date;
  ends_at: Date;
  timezone: string;
  currency: string;
  status: EventStatus;
  published_at: Date | null;
  cancelled_at: Date | null;
};

export type TicketTypeRow = {
  id: number;
  event_id: number;
  name: string;
  description: string | null;
  price_kobo: number;
  capacity: number;
  reserved: number;
  sold: number;
  per_order_limit: number;
  sales_starts_at: Date | null;
  sales_ends_at: Date | null;
  sort_order: number;
};

export type OrderRow = {
  id: string;
  reference: string;
  event_id: number;
  buyer_name: string;
  buyer_email: string;
  status: OrderStatus;
  total_kobo: number;
  currency: string;
  idempotency_key: string;
  request_hash: string;
  access_token: string;
  expires_at: Date;
  paid_at: Date | null;
  created_at: Date;
};

export type PaymentRow = {
  id: number;
  order_id: string;
  reference: string;
  amount_kobo: number;
  currency: string;
  status: PaymentStatus;
  authorization_url: string | null;
};

export type ScannerDeviceRow = {
  id: number;
  event_id: number;
  user_id: number;
  name: string;
  auth_token_id: number | null;
  last_seen_at: Date | null;
  revoked_at: Date | null;
};

export type SalesWindow = Pick<TicketTypeRow, "capacity" | "sold" | "reserved" | "sales_starts_at" | "sales_ends_at">;

export const remaining = (type: Pick<TicketTypeRow, "capacity" | "sold" | "reserved">): number =>
  Math.max(0, type.capacity - type.sold - type.reserved);

/** Ignores the event's own status. */
export function salesState(type: SalesWindow, eventEndsAt: Date, now = new Date()): "on_sale" | "not_started" | "ended" | "sold_out" {
  if (type.sales_starts_at && now < type.sales_starts_at) return "not_started";
  if (now >= (type.sales_ends_at ?? eventEndsAt)) return "ended";
  return remaining(type) > 0 ? "on_sale" : "sold_out";
}
