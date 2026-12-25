// SPEC §11 (v9): site-initiated events and offers, delivered through the MCP Events extension (SEP-3415,
// `io.modelcontextprotocol/events`), with the official SDK's implementation (experimental in 2.6).
//
// Site side (`createSiteEvents`): one emit-only event type per `events` entry in agent-policy.json, served
// by webhook only. The subscription's principal is the grant (`grant_id`), so a person's grant has its own
// subscriptions, one per event type (the extension keys a subscription by principal, URL, name and
// arguments). An event is emitted for one grant and `match` sends it only to that grant's subscriptions.
// The SDK verifies each webhook endpoint with a challenge, signs every POST (Standard Webhooks HMAC with the
// secret the agent chose), retries, and sends signed `gap` and `terminated` control bodies.
//
// What stays Agent Policy's: the event body (`SiteEvent`: binding offers with `hold_until` and `facts`),
// the rule that the site checks the grant before every event, and that revoking the grant ends its
// subscriptions (`terminated`, Forbidden). v10: the grant, not a TTL, bounds a subscription's life, so the
// site grants the longest lifetime it can (the SDK can't grant SEP-3415's "no expiry", so a year), and an
// agent need not wake up to refresh it. A 410 from a closed receiver now drops that one delivery, as
// SEP-3415 says (v9 ended the subscription); the agent ends its subscriptions with `events/unsubscribe`.
// v11: a subscription whose receiver has answered only 410 for `defaults.gone_after` (default and most
// PT24H) is ended by the site, so one an agent left behind does not take deliveries for ever.
//
// Agent side: `verifyWebhookRequest` from the SDK client (in agent.ts).
import { randomUUID } from "node:crypto";
import * as z from "zod/v4";
import { EventsError, EventsExtension, InMemoryWebhookSubscriptionStore, type EmitOnlyEventHandle, type WebhookSender } from "@modelcontextprotocol/server/ext/events";
import { goneAfterMs, type AgentPolicy, type OfferFacts } from "./policy.ts";
import { tokenClock } from "./clock.ts";

/** SPEC §11.2 offer. `price` is binding; `hold_until` is how long the site keeps the terms. */
export interface EventOffer {
  offer_id: string;
  action: string;
  args: Record<string, unknown>;
  price: { amount: number; currency: string };
  hold_until: string;
  facts: OfferFacts;
  display: { summary: string };
}

/** SPEC §11.2 event body: the Events extension's `data`. */
export interface SiteEvent {
  event_id: string;
  type: string;
  site: string;
  sub: string;
  grant_id: string;
  occurred_at: string;
  expires: string;
  summary: string;
  offers?: EventOffer[];
  [k: string]: unknown;
}

export interface DeliveryResult {
  event_id: string;
  delivered: boolean;
  /** The receiver answered 410 Gone: that delivery is dropped (SEP-3415), the subscription stays (SPEC §11.1, v10). */
  gone?: boolean;
  /** SPEC §11.1 (v11): its receiver had answered only 410 for `gone_after`, so the site ended the subscription. */
  ended?: boolean;
  attempts: { at: number; status: number | string }[];
}

/** One attempt to POST to an agent's webhook: an event, or a control body (verification, gap, terminated). */
export interface Attempt {
  subscriptionId?: string;
  kind: "event" | "verification" | "gap" | "terminated";
  event?: SiteEvent;
  status: number | string;
  attempt: number;
  /** When the attempt was made (ms). */
  at: number;
}

export interface SiteEventsOptions {
  policy: AgentPolicy;
  /** fetch, with the demo's https-operator → localhost mapping. */
  fetch: typeof fetch;
  /** The waits between attempts (SEP-3415 suggests 3 to 5 attempts within 10 to 15 minutes). */
  retryDelaysMs: number[];
  /** SPEC §11.1 (v10): the lifetime granted to a subscription (default a year; the grant bounds it). */
  ttlMs?: number;
  onAttempt?: (a: Attempt, nextDelayMs?: number) => void;
}

const EventPayload = z.looseObject({
  event_id: z.string(),
  type: z.string(),
  site: z.string(),
  sub: z.string(),
  grant_id: z.string(),
  occurred_at: z.string(),
  expires: z.string(),
  summary: z.string(),
});

/** SPEC §11.1 (v10): what the site grants: SEP-3415's `refreshBefore: null` where it can, here a year. */
export const SUBSCRIPTION_TTL_MS = 365 * 86_400_000;

export function createSiteEvents(opts: SiteEventsOptions) {
  const store = new InMemoryWebhookSubscriptionStore();
  /** subscription id -> grant and type, while it lives. */
  const subscriptions = new Map<string, { grantId: string; type: string }>();
  const attempts = new Map<string, number>(); // webhook-id -> attempts so far
  /** SPEC §11.1 (v11): subscription id -> when (token clock) its receiver first answered 410 with no 2xx since. */
  const goneSince = new Map<string, number>();
  const log: Attempt[] = [];

  const sender: WebhookSender = async (r) => {
    const body = JSON.parse(r.body) as Record<string, any>;
    const subscriptionId = r.headers["x-mcp-subscription-id"] ?? r.headers["X-MCP-Subscription-Id"];
    const webhookId = r.headers["webhook-id"];
    const n = (attempts.get(webhookId) ?? 0) + 1;
    attempts.set(webhookId, n);
    const kind: Attempt["kind"] = body.type === "verification" || body.type === "gap" || body.type === "terminated" ? body.type : "event";
    const a: Attempt = { subscriptionId, kind, event: kind === "event" ? (body.data as SiteEvent) : undefined, status: 0, attempt: n, at: Date.now() };
    let out: Awaited<ReturnType<WebhookSender>>;
    try {
      const res = await opts.fetch(r.url, { method: "POST", headers: r.headers, body: r.body, signal: r.signal });
      a.status = res.status;
      out = { status: res.status, body: await res.text() };
    } catch (err) {
      const e = err as Error & { cause?: Error };
      a.status = `network error (${e.cause?.message ?? e.message})`;
      out = { error: "connection_refused" };
    }
    log.push(a);
    const ok = typeof a.status === "number" && a.status >= 200 && a.status < 300;
    if (subscriptionId && kind === "event") {
      if (ok) goneSince.delete(subscriptionId);
      else if (a.status === 410 && !goneSince.has(subscriptionId)) goneSince.set(subscriptionId, tokenClock.now());
    }
    const next = ok || a.status === 410 || a.status === 413 ? undefined : opts.retryDelaysMs[n - 1];
    opts.onAttempt?.(a, next);
    return out;
  };

  const extension = new EventsExtension({
    webhookTtlMs: opts.ttlMs ?? SUBSCRIPTION_TTL_MS,
    webhookSender: sender,
    webhookStore: store,
    webhookRetryDelaysMs: opts.retryDelaysMs,
    // SPEC §11.1: events are per grant. The gateway puts the verified grant_id in authInfo.
    getPrincipal: (ctx) => (ctx.http?.authInfo?.extra?.grant_id as string | undefined) ?? null,
    onerror: () => {},
  });

  const handles = new Map<string, EmitOnlyEventHandle<Record<string, unknown>>>();
  for (const [type, e] of Object.entries(opts.policy.events)) {
    handles.set(
      type,
      extension.registerEvent(type, {
        emitOnly: true,
        replay: false, // an event is for one grant, now; nothing to replay to a later subscriber
        delivery: { poll: false, push: false }, // SPEC §11.1 (v9): webhook only; see the gap list in SPEC §11.6
        description: e.description,
        payloadSchema: EventPayload,
        match: (ctx, ev) => ctx.principal === ev.data.grant_id,
        onSubscribe: (ctx) => void subscriptions.set(ctx.subscriptionId, { grantId: ctx.principal!, type }),
        onUnsubscribe: (ctx) => {
          subscriptions.delete(ctx.subscriptionId);
          goneSince.delete(ctx.subscriptionId);
        },
      }) as EmitOnlyEventHandle<Record<string, unknown>>,
    );
  }

  /** The live subscriptions of a grant, by event type. */
  const ofGrant = (grantId: string) => [...subscriptions].filter(([, s]) => s.grantId === grantId).map(([id, s]) => ({ id, ...s }));

  /** End these subscriptions with a signed `terminated` (Forbidden), and forget them. */
  async function end(ended: { id: string; type: string }[], why: string) {
    for (const s of ended) await handles.get(s.type)!.terminate(new EventsError("forbidden", why), { subscriptionId: s.id }).catch(() => {});
    await extension.settled();
    for (const s of ended) {
      subscriptions.delete(s.id);
      goneSince.delete(s.id);
    }
    return ended;
  }

  return {
    extension,
    subscriptions,
    ofGrant,
    log,
    newEvent(e: Omit<SiteEvent, "event_id" | "occurred_at"> & { event_id?: string }): SiteEvent {
      return { event_id: `ev_${randomUUID().slice(0, 8)}`, occurred_at: new Date().toISOString(), ...e } as SiteEvent;
    },
    /** Emit one event for its grant, wait until the SDK has delivered it (or given up), and say what happened. */
    async deliver(event: SiteEvent): Promise<DeliveryResult> {
      const from = log.length;
      await handles.get(event.type)!.emit({ eventId: event.event_id, data: event });
      await extension.settled();
      const mine = log.slice(from).filter((a) => a.kind === "event" && a.event?.event_id === event.event_id);
      const delivered = mine.some((a) => typeof a.status === "number" && a.status >= 200 && a.status < 300);
      // SPEC §11.1 (v11): a receiver that has answered only 410 for `gone_after` loses its subscription.
      const limit = goneAfterMs(opts.policy);
      const stale = ofGrant(event.grant_id).filter((s) => s.type === event.type && tokenClock.now() - (goneSince.get(s.id) ?? Infinity) >= limit);
      if (stale.length) await end(stale, `the receiver has answered 410 Gone for ${opts.policy.defaults.gone_after ?? "PT24H"}`);
      return { event_id: event.event_id, delivered, gone: mine.some((a) => a.status === 410), ...(stale.length ? { ended: true } : {}), attempts: mine.map((a) => ({ at: a.at, status: a.status })) };
    },
    /** SPEC §11.1: the grant was revoked: end each of its subscriptions with a signed `terminated` (Forbidden). */
    async terminate(grantId: string, why: string) {
      return end(ofGrant(grantId), why);
    },
    /** SPEC §11.1 (v11): end the grant's subscriptions for event types it no longer lists (`terminated`). */
    async endTypes(grantId: string, keep: (type: string) => boolean, why: string) {
      return end(ofGrant(grantId).filter((s) => !keep(s.type)), why);
    },
  };
}
export type SiteEvents = ReturnType<typeof createSiteEvents>;
