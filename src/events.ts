// SPEC §11: site-initiated events and offers.
//
// Site side (`EventOutbox`): sign each event with the SITE's own key (published at the site's
// /.well-known/http-message-signatures-directory) under the §11.3 profile, and POST it to the grant's
// private inbox (from the token's `authorization_details.events[type].inbox`). At least once: retry with
// exponential backoff until a 2xx or the event's `expires`. 410 Gone means the inbox is closed: stop.
//
// Agent side (`verifyEvent`): check that signature against the directory of the origin the agent holds the
// grant with (never one named by the event), before reading anything in the body.
import { randomUUID } from "node:crypto";
import { calculateJwkThumbprint, type JWK } from "jose";
import { createSignature, verifySignature, type RequestDescriptor } from "http-message-sig";
import { generateNonce, HTTP_MESSAGE_SIGNATURES_DIRECTORY } from "web-bot-auth";
import { signerFromJWK, verifierFromJWK } from "web-bot-auth/crypto";
import { contentDigest, type AgentKey } from "./keys.ts";
import type { OfferFacts } from "./policy.ts";

/** SPEC §3.2 / §11.3 clock skew (kept here as well as in the gateway to avoid an import cycle). */
const CLOCK_SKEW_S = 30;
/** SPEC §11.3 event signature profile. */
export const EVENT_SIGNATURE_TAG = "agent-policy-event";
export const EVENT_COMPONENTS = ["@method", "@target-uri", "content-digest"];
export const MAX_EVENT_SIGNATURE_LIFETIME_S = 60;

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

/** SPEC §11.2 event body. */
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
  /** The inbox answered 410 Gone: closed for good (SPEC §11.1). */
  gone?: boolean;
  attempts: { at: number; status: number | string }[];
}

export class EventOutbox {
  constructor(
    private opts: {
      key: AgentKey; // the site's event-signing key
      /** fetch, with the demo's https-operator → localhost mapping. */
      fetch: typeof fetch;
      /** First retry delay; doubles each time (SPEC §11.2 "retries with backoff"). */
      baseDelayMs: number;
      onAttempt?: (ev: SiteEvent, attempt: number, status: number | string, nextDelayMs?: number) => void;
    },
  ) {}

  newEventId() {
    return `ev_${randomUUID().slice(0, 8)}`;
  }

  newEvent(e: Omit<SiteEvent, "event_id" | "occurred_at"> & { event_id?: string }): SiteEvent {
    return { event_id: this.newEventId(), occurred_at: new Date().toISOString(), ...e } as SiteEvent;
  }

  /** POST the event to `inbox` until a 2xx, or until it expires. The same bytes (same event_id) every time. */
  async deliver(event: SiteEvent, inbox: string): Promise<DeliveryResult> {
    const body = JSON.stringify(event);
    const result: DeliveryResult = { event_id: event.event_id, delivered: false, attempts: [] };
    let delay = this.opts.baseDelayMs;
    for (let attempt = 1; ; attempt++) {
      let status: number | string;
      try {
        const res = await this.opts.fetch(inbox, { method: "POST", headers: await this.sign(inbox, body), body });
        status = res.status;
        await res.arrayBuffer().catch(() => {});
      } catch (err) {
        status = `network error (${(err as Error).cause ? ((err as Error).cause as Error).message : (err as Error).message})`;
      }
      result.attempts.push({ at: Date.now(), status });
      const ok = typeof status === "number" && status >= 200 && status < 300;
      if (status === 410) result.gone = true;
      const giveUp = status === 410 || Date.now() + delay > Date.parse(event.expires);
      this.opts.onAttempt?.(event, attempt, status, ok || giveUp ? undefined : delay);
      if (ok) {
        result.delivered = true;
        return result;
      }
      if (giveUp) return result;
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }

  /** A fresh signature per attempt (new nonce, new created), over the same body. */
  private async sign(url: string, body: string): Promise<Headers> {
    const headers = new Headers({ "content-type": "application/json", "content-digest": contentDigest(body) });
    const created = Math.floor(Date.now() / 1000);
    const sig = await createSignature(new Request(url, { method: "POST", headers }), {
      label: "sig1",
      components: EVENT_COMPONENTS,
      parameters: { created, expires: created + MAX_EVENT_SIGNATURE_LIFETIME_S, nonce: generateNonce(), keyid: this.opts.key.jkt, alg: "ed25519", tag: EVENT_SIGNATURE_TAG },
      signer: await signerFromJWK(this.opts.key.privateJwk as any),
    });
    headers.set("signature", sig.signature);
    headers.set("signature-input", sig.signatureInput);
    return headers;
  }
}

/**
 * Agent side: verify the site's signature on an incoming event (SPEC §11.3). `siteOrigin` is the origin the
 * agent holds the grant with; the key always comes from its directory. Throws if it does not check out.
 */
export async function verifyEvent(
  request: RequestDescriptor,
  rawBody: Uint8Array,
  siteOrigin: string,
  fetchDirectory: (url: string) => Promise<{ keys: JWK[] }>,
  nonces: Map<string, number>,
): Promise<void> {
  const digest = request.fields.find((f) => f.name.toLowerCase() === "content-digest")?.value;
  if (!digest || digest !== contentDigest(rawBody)) throw new Error("Content-Digest missing or does not match the body");
  const v = await verifySignature(request, {
    policy: {
      algorithms: ["ed25519"],
      requiredComponents: EVENT_COMPONENTS,
      requiredParameters: ["created", "expires", "nonce", "keyid", "tag"],
      clockSkew: CLOCK_SKEW_S,
    },
    resolveVerifier: async (c) => {
      if (c.parameters.tag !== EVENT_SIGNATURE_TAG) throw new Error(`tag must be ${EVENT_SIGNATURE_TAG}`);
      const dir = await fetchDirectory(new URL(HTTP_MESSAGE_SIGNATURES_DIRECTORY, siteOrigin).href);
      for (const key of dir.keys) if ((await calculateJwkThumbprint(key, "sha256")) === c.parameters.keyid) return verifierFromJWK(key as any);
      throw new Error(`key ${c.parameters.keyid} is not in ${siteOrigin}'s key directory`);
    },
  });
  if (Number(v.parameters.expires) - Number(v.parameters.created) > MAX_EVENT_SIGNATURE_LIFETIME_S) {
    throw new Error(`event signature expires more than ${MAX_EVENT_SIGNATURE_LIFETIME_S} s after created`);
  }
  const nonce = String(v.parameters.nonce);
  const now = Date.now();
  for (const [n, exp] of nonces) if (exp < now) nonces.delete(n);
  if (nonces.has(nonce)) throw new Error("replayed event delivery: nonce already seen");
  nonces.set(nonce, (Number(v.parameters.expires) + CLOCK_SKEW_S) * 1000);
}
