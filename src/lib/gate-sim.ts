/**
 * The gate simulation on the landing page: sample tickets, one phone, one
 * server. It follows the rules in scanner/decide.ts and ADR 0005 but runs only
 * in the browser, with no requests and no real codes.
 */
export type SampleTicket = { id: string; holder: string; type: string; genuine: boolean };

export const SAMPLE_TICKETS: SampleTicket[] = [
  { id: "ada", holder: "Ada O.", type: "Regular", genuine: true },
  { id: "tunde", holder: "Tunde B.", type: "VIP", genuine: true },
  { id: "copy", holder: "Edited copy", type: "VIP", genuine: false },
];

/** What a sample QR code says. The real scanner refuses it: see gate-sim.test.ts. */
export const sampleCode = (id: string): string => `GATEPASS SAMPLE, NOT A TICKET: ${id.toUpperCase()}`;

export type SimResult =
  | { kind: "admitted" | "already_used" | "invalid"; ticket: SampleTicket; offline: boolean }
  | { kind: "offline" }
  | { kind: "online"; uploaded: number };

export type SimState = {
  online: boolean;
  /** Tickets this phone knows are used. */
  usedOnPhone: string[];
  /** Tickets the server knows are used. */
  usedOnServer: string[];
  /** Scans made offline, waiting to upload. */
  queue: string[];
  result: SimResult | null;
  /** Counts actions, so the same result twice is still announced. */
  turn: number;
  done: Record<Step, boolean>;
};

export type Step = "admit" | "repeat" | "offline" | "admitOffline" | "sync";

export type SimAction = { type: "scan"; id: string } | { type: "toggleSignal" } | { type: "reset" };

export const initialSim: SimState = {
  online: true,
  usedOnPhone: [],
  usedOnServer: [],
  queue: [],
  result: null,
  turn: 0,
  done: { admit: false, repeat: false, offline: false, admitOffline: false, sync: false },
};

export function simulate(state: SimState, action: SimAction): SimState {
  const turn = state.turn + 1;
  if (action.type === "reset") return { ...initialSim, turn };

  if (action.type === "toggleSignal") {
    if (state.online) {
      return { ...state, turn, online: false, result: { kind: "offline" }, done: { ...state.done, offline: true } };
    }
    return {
      ...state,
      turn,
      online: true,
      usedOnServer: [...new Set([...state.usedOnServer, ...state.queue])],
      queue: [],
      result: { kind: "online", uploaded: state.queue.length },
      done: { ...state.done, sync: state.done.sync || state.queue.length > 0 },
    };
  }

  const ticket = SAMPLE_TICKETS.find((sample) => sample.id === action.id);
  if (!ticket) return state;
  const offline = !state.online;

  // A bad signature is refused on the phone, with or without a network.
  if (!ticket.genuine) return { ...state, turn, result: { kind: "invalid", ticket, offline } };

  const kind = state.usedOnPhone.includes(ticket.id) ? "already_used" : "admitted";
  return {
    ...state,
    turn,
    usedOnPhone: kind === "admitted" ? [...state.usedOnPhone, ticket.id] : state.usedOnPhone,
    usedOnServer: kind === "admitted" && !offline ? [...state.usedOnServer, ticket.id] : state.usedOnServer,
    queue: offline ? [...state.queue, ticket.id] : state.queue,
    result: { kind, ticket, offline },
    done: {
      ...state.done,
      admit: state.done.admit || (kind === "admitted" && !offline),
      repeat: state.done.repeat || kind === "already_used",
      admitOffline: state.done.admitOffline || (kind === "admitted" && offline),
    },
  };
}
