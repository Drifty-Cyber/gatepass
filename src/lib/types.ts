/** Shapes and checks shared by server and browser code. Nothing here is secret. */
export type SalesState = "on_sale" | "not_started" | "ended" | "sold_out" | "cancelled";

export type PublicTicketType = {
  id: number;
  name: string;
  description: string | null;
  price_kobo: number;
  sales_state: SalesState;
  remaining: number | null;
  max_per_order: number;
  sales_starts_at: string | null;
  sales_ends_at: string | null;
};

export type PublicEvent = {
  slug: string;
  title: string;
  description: string | null;
  venue_name: string;
  venue_address: string | null;
  starts_at: string;
  ends_at: string;
  timezone: string;
  currency: string;
  status: "published" | "cancelled";
  organiser_name: string;
  ticket_types: PublicTicketType[];
  /** False when the server has no payment keys. */
  payments_available?: boolean;
};

export type OrderStatus =
  | "pending"
  | "paid"
  | "expired"
  | "cancelled"
  | "failed"
  | "refund_pending"
  | "refunded"
  | "needs_review";

export type Order = {
  id: string;
  reference: string;
  status: OrderStatus;
  buyer_name: string;
  buyer_email: string;
  total_kobo: number;
  currency: string;
  expires_at: string;
  created_at: string;
  event: { slug: string; title: string; venue_name: string; starts_at: string; timezone: string; cancelled: boolean };
  items: { ticket_type_id: number; name: string; quantity: number; unit_price_kobo: number }[];
  payment_status: "initializing" | "initialized" | "success" | "failed" | "abandoned" | null;
  /** True once a refund exists, whatever its state. */
  has_refund: boolean;
  tickets: { id: string; ticket_type: string; status: "valid" | "used" | "void"; qr_payload: string | null }[];
  access_token?: string;
};

/** Only Paystack's hosted checkout may receive our buyers. */
export function isPaystackCheckoutUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && ["checkout.paystack.com", "paystack.com"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

export type ApiError = {
  status: number;
  message: string;
  code?: string;
  details?: Record<string, unknown>;
  fieldErrors?: Record<string, string[]>;
};

export const SLUG_PATTERN = /^[a-z0-9-]{1,80}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Organiser dashboard

export type Me = { id: number; name: string; email: string; email_verified: boolean };

export type DashboardEvent = {
  id: number;
  slug: string;
  title: string;
  description: string | null;
  venue_name: string;
  venue_address: string | null;
  starts_at: string;
  ends_at: string;
  timezone: string;
  currency: string;
  status: "draft" | "published" | "cancelled";
  my_role: "owner" | "manager" | "scanner" | null;
  ticket_types?: {
    id: number;
    name: string;
    price_kobo: number;
    capacity: number;
    sold: number;
    reserved: number;
    remaining: number;
    per_order_limit: number;
  }[];
};

export type EventStats = {
  totals: {
    capacity: number;
    sold: number;
    reserved: number;
    admitted: number;
    revenue_kobo: number;
    orders_paid: number;
    orders_pending: number;
    refunds: number;
    refunds_waiting: number;
    /** Refunds that ran out of tries. Also counted in needs_review. */
    refunds_failed: number;
    needs_review: number;
    scan_conflicts: number;
  };
  ticket_types: { id: number; name: string; capacity: number; sold: number; admitted: number; revenue_kobo: number }[];
  admissions_per_minute: { minute: string; admitted: number }[];
};

export type OrderRow = {
  id: string;
  reference: string;
  buyer_name: string;
  buyer_email: string;
  status: string;
  total_kobo: number;
  tickets: number;
  created_at: string;
};

export type StaffRow = { user_id: number; name: string; email: string; role: string };
export type InvitationRow = { id: number; email: string; role: string; expires_at: string };
export type ConflictRow = {
  ticket_id: string;
  ticket_type: string | null;
  order_reference: string | null;
  holder: string | null;
  first_admitted_at: string | null;
  first_admitted_by: string | null;
  second_admitted_at: string | null;
  second_admitted_by: string;
};

// Scanner

export type StaffEvent = {
  id: number;
  title: string;
  venue_name: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  status: "draft" | "published" | "cancelled";
  my_role: "owner" | "manager" | "scanner" | null;
};

export type ScanResult = {
  result: "admitted" | "already_used" | "invalid" | "wrong_event" | "void" | "event_cancelled";
  message: string;
  ticket: { type: string; holder: string } | null;
  used_at: string | null;
  used_by: string | null;
};

export function firstError(error: ApiError): string {
  return Object.values(error.fieldErrors ?? {})[0]?.[0] ?? error.message;
}

/** One message per field, for forms. */
export function errorsByField(error: ApiError): Record<string, string> {
  return Object.fromEntries(Object.entries(error.fieldErrors ?? {}).map(([field, messages]) => [field, messages[0]]));
}
