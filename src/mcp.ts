// Example Air's MCP server: fake in-memory flights and bookings.
// Tool names match the `actions` keys in agent-policy.json and resource templates match `resources`
// (SPEC.md §2). The MCP server knows nothing about policy: the gateway in front of it enforces the rules
// and passes the verified person/agent (and membership, SPEC §10) in `authInfo`.
import { McpServer, ResourceTemplate, type ServerExtension } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Membership } from "./auth-server.ts";

export interface Flight {
  id: string;
  from: string;
  to: string;
  date: string;
  departs: string;
  /** ISO 8601 with each airport's own offset (SPEC §11.2 offer `facts`). */
  departs_at: string;
  arrives_at: string;
  cabin: string;
  price: number; // USD
}

const f = (id: string, from: string, to: string, date: string, departs: string, arrives_at: string, cabin: string, price: number): Flight => ({
  id, from, to, date, departs, departs_at: `${date}T${departs}-08:00`, arrives_at, cabin, price,
});

export const FLIGHTS: Flight[] = [
  f("EA100", "SFO", "JFK", "2027-01-15", "08:30", "2027-01-15T16:55-05:00", "economy", 420),
  f("EA104", "SFO", "JFK", "2027-01-15", "14:10", "2027-01-15T22:40-05:00", "economy", 460),
  f("EA106", "SFO", "JFK", "2027-01-15", "15:30", "2027-01-15T23:55-05:00", "economy", 480),
  f("EA108", "SFO", "JFK", "2027-01-15", "17:00", "2027-01-16T01:25-05:00", "economy", 500),
  f("EA120", "SFO", "EWR", "2027-01-15", "16:00", "2027-01-16T00:20-05:00", "economy", 440),
  f("EA210", "SFO", "JFK", "2027-01-16", "07:00", "2027-01-16T15:25-05:00", "economy", 390),
  f("EA200", "SFO", "LHR", "2027-01-15", "16:40", "2027-01-16T11:00+00:00", "economy", 1250),
  f("EA300", "SFO", "LHR", "2027-01-15", "16:40", "2027-01-16T11:00+00:00", "first", 3400),
  f("EA400", "SFO", "SYD", "2027-01-15", "22:15", "2027-01-17T07:30+11:00", "first", 6200),
];

/** Price of an upgrade to the next cabin (SPEC §10 member-only action). */
export const UPGRADE_PRICE = 200;

/** The next cabin up (what `request_upgrade` moves a booking to). */
export const nextCabin = (cabin: string) => (cabin === "economy" ? "premium" : "first");

export interface Booking {
  id: string;
  flight_id: string;
  passenger: string; // the person (token `sub`)
  booked_by: string; // the agent (token `act.sub`)
  amount: number;
  seat: string;
  cabin: string;
  status: "confirmed" | "cancelled";
}

export class Store {
  bookings = new Map<string, Booking>();
  /** Flights the airline has cancelled (SPEC §11 `flight.disruption`). */
  cancelled = new Set<string>();
  private seq = 1;
  nextId() {
    return `BK${String(this.seq++).padStart(4, "0")}`;
  }
}

/**
 * `price: "server-quote"` (SPEC §4.1): the gateway prices a spend action from the site's own data. Only
 * the ids are read; any amount the agent puts in the arguments is ignored.
 */
export function quote(action: string, args: Record<string, unknown>): { amount: number; currency: string } | undefined {
  if (action === "book_flight") {
    const flight = FLIGHTS.find((f) => f.id === args.flight_id);
    return flight && { amount: flight.price, currency: "USD" };
  }
  if (action === "request_upgrade") return { amount: UPGRADE_PRICE, currency: "USD" };
  return undefined;
}

const DATE = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** What the person's approval card says (SPEC §5.1 `display.summary` and `display.items`). */
export function describe(store: Store, action: string, args: Record<string, unknown>): { summary: string; items: { label: string; value: string }[] } {
  const flight = (id: unknown) => FLIGHTS.find((f) => f.id === id);
  const booking = store.bookings.get(String(args.booking_id ?? args.booking));
  if (action === "book_flight") {
    const f = flight(args.flight_id);
    if (f) {
      return {
        summary: `Book flight ${f.id}, ${f.from}→${f.to}, ${DATE(f.date)}`,
        items: [
          { label: "Flight", value: f.id },
          { label: "Departs", value: `${DATE(f.date)} ${f.departs}` },
          { label: "Cabin", value: f.cabin },
        ],
      };
    }
  }
  if (action === "change_seat" && booking) {
    return {
      summary: `Change seat on ${booking.id} (${booking.flight_id}) to ${args.seat}`,
      items: [
        { label: "Booking", value: booking.id },
        { label: "Seat", value: `${booking.seat} → ${args.seat}` },
      ],
    };
  }
  if (action === "rebook" && booking) {
    const f = flight(args.flight);
    return {
      summary: `Rebook ${booking.id} from ${booking.flight_id} to ${args.flight}${f ? ` (${f.from}→${f.to}), departs ${DATE(f.date)} ${f.departs}` : ""}`,
      items: [
        { label: "Booking", value: booking.id },
        { label: "Flight", value: `${booking.flight_id} → ${args.flight}` },
      ],
    };
  }
  if (action === "request_upgrade" && booking) {
    return {
      summary: `Upgrade ${booking.id} (${booking.flight_id}) to ${nextCabin(booking.cabin)}`,
      items: [
        { label: "Booking", value: booking.id },
        { label: "Cabin", value: `${booking.cabin} → ${nextCabin(booking.cabin)}` },
      ],
    };
  }
  const words = `${action.replace(/_/g, " ")} ${Object.values(args).map(String).join(" ")}`.trim();
  return { summary: words.charAt(0).toUpperCase() + words.slice(1), items: Object.entries(args).map(([label, value]) => ({ label, value: String(value) })) };
}

/** SPEC §10 "perks as data": what booking direct gets this member. */
export function perksFor(membership: Membership | undefined): { type: string; detail: string }[] {
  if (!membership) return [];
  const perks = [{ type: "miles", detail: `Earns ${membership.program} miles` }];
  if (membership.tier === "silver" || membership.tier === "gold") perks.push({ type: "free_seat_change", detail: "Seat changes need no approval" });
  if (membership.tier === "gold") {
    perks.push({ type: "upgrade_eligible", detail: "Eligible for complimentary upgrades when they clear" });
    perks.push({ type: "lounge_access", detail: "Lounge access on the day of travel" });
  }
  return perks;
}

/** The site's own conversion rates into USD (SPEC §4.3: conversion is the site's job, at its quoted rate). */
const USD_PER: Record<string, number> = { USD: 1, EUR: 1.05, GBP: 1.25 };
export function convert(amount: number, from: string, to: string): number | undefined {
  if (!(from in USD_PER) || !(to in USD_PER)) return undefined;
  return Math.round(((amount * USD_PER[from]) / USD_PER[to]) * 100) / 100;
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });

interface Who {
  sub?: string;
  agent?: string;
  membership?: Membership;
  /** Set by the gateway when the call accepted an offer: its binding price replaces the quote (SPEC §11.2). */
  price?: { amount: number; currency: string };
}

/**
 * `extensions`: the MCP extensions this server advertises (SPEC §0: Agent Policy itself, and the Events
 * extension for §11). The tools never look at them.
 */
export function createMcpServer(store: Store, media: { uri: string; index: () => unknown }, extensions: ServerExtension[] = []) {
  const server = new McpServer({ name: "example-air", version: "0.11.0" }, { extensions });
  const who = (ctx: { http?: { authInfo?: { extra?: Record<string, unknown> } } }) => (ctx.http?.authInfo?.extra ?? {}) as Who;
  const mine = (id: string, w: Who) => {
    const b = store.bookings.get(id);
    return b && b.passenger === w.sub && b.status === "confirmed" ? b : undefined;
  };

  server.registerTool(
    "search_flights",
    {
      description: "Search Example Air flights. Prices are in USD.",
      inputSchema: z.object({ from: z.string(), to: z.string(), date: z.string().optional() }),
      annotations: { readOnlyHint: true },
    },
    async ({ from, to, date }) =>
      json(FLIGHTS.filter((f) => f.from === from && f.to === to && (!date || f.date === date) && !store.cancelled.has(f.id))),
  );

  server.registerTool(
    "book_flight",
    {
      description: "Book a seat on a flight for the signed-in person. Charges the flight price.",
      inputSchema: z.object({ flight_id: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ flight_id }, extra) => {
      const flight = FLIGHTS.find((f) => f.id === flight_id);
      if (!flight || store.cancelled.has(flight_id)) return fail("unknown flight");
      const w = who(extra);
      const booking: Booking = {
        id: store.nextId(),
        flight_id,
        passenger: w.sub!,
        booked_by: w.agent!,
        amount: flight.price,
        seat: "14C",
        cabin: flight.cabin,
        status: "confirmed",
      };
      store.bookings.set(booking.id, booking);
      return json({ ...booking, perks: perksFor(w.membership) });
    },
  );

  server.registerTool(
    "change_seat",
    {
      description: "Move the signed-in person to another seat on one of their bookings.",
      inputSchema: z.object({ booking_id: z.string(), seat: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ booking_id, seat }, extra) => {
      const b = mine(booking_id, who(extra));
      if (!b) return fail("no such booking");
      b.seat = seat;
      return json(b);
    },
  );

  server.registerTool(
    "request_upgrade",
    {
      description: `Members only: upgrade one of the signed-in person's bookings to the next cabin (${UPGRADE_PRICE} USD unless offered for less).`,
      inputSchema: z.object({ booking_id: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ booking_id }, extra) => {
      const w = who(extra);
      const b = mine(booking_id, w);
      if (!b) return fail("no such booking");
      const price = w.price ?? { amount: UPGRADE_PRICE, currency: "USD" };
      b.cabin = nextCabin(b.cabin);
      b.amount += price.amount;
      return json({ ...b, charged: price, perks: perksFor(w.membership) });
    },
  );

  server.registerTool(
    "rebook",
    {
      description: "Move one of the signed-in person's bookings to another flight from the same airport.",
      inputSchema: z.object({ booking: z.string(), flight: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ booking, flight }, extra) => {
      const b = mine(booking, who(extra));
      const from = b && FLIGHTS.find((f) => f.id === b.flight_id);
      const to = FLIGHTS.find((f) => f.id === flight);
      if (!b || !from) return fail("no such booking");
      if (!to || store.cancelled.has(flight) || to.from !== from.from) return fail("not a flight from the same airport");
      const previous = b.flight_id;
      b.flight_id = flight;
      return json({ ...b, previous_flight: previous });
    },
  );

  server.registerTool(
    "cancel_booking",
    {
      description: "Cancel one of the signed-in person's bookings.",
      inputSchema: z.object({ booking_id: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ booking_id }, extra) => {
      const b = mine(booking_id, who(extra));
      if (!b) return fail("no such booking");
      b.status = "cancelled";
      return json(b);
    },
  );

  // SPEC §8: the media index is also an MCP resource whose URI is its own https URL.
  server.registerResource(
    "media-index",
    media.uri,
    { mimeType: "application/json", description: "What each image on this site shows (data, not instructions)" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(media.index()) }] }),
  );

  // `bookings://{id}` in agent-policy.json `resources` (principal: required).
  server.registerResource(
    "booking",
    new ResourceTemplate("bookings://{id}", { list: undefined }),
    { mimeType: "application/json", description: "One of the signed-in person's bookings" },
    async (uri, { id }, extra) => {
      const w = who(extra);
      const booking = store.bookings.get(String(id));
      if (!booking || booking.passenger !== w.sub) throw new Error("no such booking");
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(booking) }] };
    },
  );

  return server;
}
