import { formatEventDate } from "@/lib/format";

type TicketStateProps = {
  ticket: {
    sales_state: "on_sale" | "not_started" | "ended" | "sold_out" | "cancelled";
    remaining: number | null;
    sales_starts_at: string | null;
  };
  timeZone: string;
};

export function TicketState({ ticket, timeZone }: TicketStateProps) {
  switch (ticket.sales_state) {
    case "on_sale":
      return ticket.remaining !== null ? (
        <span className="text-sm text-amber-700 dark:text-amber-400">Only {ticket.remaining} left</span>
      ) : null;
    case "sold_out":
      return <span className="text-sm text-neutral-500">Sold out</span>;
    case "not_started":
      return (
        <span className="text-sm text-neutral-500">
          On sale {ticket.sales_starts_at ? formatEventDate(ticket.sales_starts_at, timeZone) : "soon"}
        </span>
      );
    case "ended":
      return <span className="text-sm text-neutral-500">Sales ended</span>;
    case "cancelled":
      return <span className="text-sm text-neutral-500">Unavailable</span>;
  }
}
