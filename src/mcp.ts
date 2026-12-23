// Example Air's MCP server: fake in-memory flights and bookings.
// Tool names match the `actions` keys in agent-policy.json and resource templates match `resources`
// (SPEC.md §2). The MCP server knows nothing about policy: the gateway in front of it enforces the rules
// and passes the verified person/agent in `authInfo`.
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export interface Flight {
  id: string;
  from: string;
  to: string;
  date: string;
  cabin: string;
  price: number; // USD
}

export const FLIGHTS: Flight[] = [
  { id: "EA100", from: "SFO", to: "JFK", date: "2027-01-15", cabin: "economy", price: 420 },
  { id: "EA200", from: "SFO", to: "LHR", date: "2027-01-15", cabin: "economy", price: 1250 },
  { id: "EA300", from: "SFO", to: "LHR", date: "2027-01-15", cabin: "first", price: 3400 },
  { id: "EA400", from: "SFO", to: "SYD", date: "2027-01-15", cabin: "first", price: 6200 },
];

export interface Booking {
  id: string;
  flight_id: string;
  passenger: string; // the person (token `sub`)
  booked_by: string; // the agent (token `act.sub`)
  amount: number;
  status: "confirmed" | "cancelled";
}

export class Store {
  bookings = new Map<string, Booking>();
  private seq = 1;
  nextId() {
    return `BK${String(this.seq++).padStart(4, "0")}`;
  }
}

/**
 * `price: "server-quote"` (SPEC §4.1): the gateway prices a spend action from the site's own data. Only
 * `flight_id` is read; any amount the agent puts in the arguments is ignored.
 */
export function quote(action: string, args: Record<string, unknown>): { amount: number; currency: string } | undefined {
  if (action !== "book_flight") return undefined;
  const flight = FLIGHTS.find((f) => f.id === args.flight_id);
  if (!flight) return undefined;
  return { amount: flight.price, currency: "USD" };
}

/** The site's own conversion rates into USD (SPEC §4.3: conversion is the site's job, at its quoted rate). */
const USD_PER: Record<string, number> = { USD: 1, EUR: 1.05, GBP: 1.25 };
export function convert(amount: number, from: string, to: string): number | undefined {
  if (!(from in USD_PER) || !(to in USD_PER)) return undefined;
  return Math.round(((amount * USD_PER[from]) / USD_PER[to]) * 100) / 100;
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

export function createMcpServer(store: Store, media: { uri: string; index: () => unknown }) {
  const server = new McpServer({ name: "example-air", version: "0.1.0" });

  server.registerTool(
    "search_flights",
    {
      description: "Search Example Air flights. Prices are in USD.",
      inputSchema: { from: z.string(), to: z.string(), date: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ from, to, date }) =>
      json(FLIGHTS.filter((f) => f.from === from && f.to === to && (!date || f.date === date))),
  );

  server.registerTool(
    "book_flight",
    {
      description: "Book a seat on a flight for the signed-in person. Charges the flight price.",
      inputSchema: { flight_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ flight_id }, extra) => {
      const flight = FLIGHTS.find((f) => f.id === flight_id);
      if (!flight) return { ...json({ error: "unknown flight" }), isError: true };
      const who = extra.authInfo?.extra as { sub: string; agent: string };
      const booking: Booking = {
        id: store.nextId(),
        flight_id,
        passenger: who.sub,
        booked_by: who.agent,
        amount: flight.price,
        status: "confirmed",
      };
      store.bookings.set(booking.id, booking);
      return json(booking);
    },
  );

  server.registerTool(
    "cancel_booking",
    {
      description: "Cancel one of the signed-in person's bookings.",
      inputSchema: { booking_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ booking_id }, extra) => {
      const who = extra.authInfo?.extra as { sub: string };
      const booking = store.bookings.get(booking_id);
      if (!booking || booking.passenger !== who.sub) return { ...json({ error: "no such booking" }), isError: true };
      booking.status = "cancelled";
      return json(booking);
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
      const who = extra.authInfo?.extra as { sub?: string } | undefined;
      const booking = store.bookings.get(String(id));
      if (!booking || booking.passenger !== who?.sub) throw new Error("no such booking");
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(booking) }] };
    },
  );

  return server;
}
