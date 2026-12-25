// Starts the parties on localhost (random ports): the person's own authorization server ("Acme ID"),
// the agent operator (key directory + private event inboxes), and the Example Air site, which also runs Example
// Air's loyalty sign-in on its own origin. Used by the demo and the tests.
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { JWK } from "jose";
import { createAuthServer, type AuthServerOptions } from "./auth-server.ts";
import { createOperatorApp, inboxPath } from "./operator.ts";
import { createSite, type SiteOptions } from "./site.ts";

/**
 * The agent operator's identity. Web Bot Auth requires `Signature-Agent` to be https, so the operator
 * is named by this https origin; the site's fetcher maps it to the local operator server
 * (the demo's only stand-in for DNS + TLS, SPEC §9).
 */
export const OPERATOR_ORIGIN = "https://agents.example-operator.test";

/** Example Air Miles accounts (SPEC §10). */
export const MEMBERS: Record<string, string> = { "user:alice": "gold", "user:sam": "silver", "user:bea": "blue" };
/** Acme ID is not Example Air: whatever `membership` it claims must be ignored (SPEC §10). */
export const ACME_CLAIMS: Record<string, string> = { "user:mallory": "gold" };

async function listen(): Promise<{ server: Server; url: string }> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

export interface StackOptions
  extends Partial<Pick<AuthServerOptions, "consent" | "approve" | "rotateRefreshTokens" | "withdraw" | "eventsIdleLapseS">>,
    Pick<SiteOptions, "unsigned" | "retryBaseMs" | "onDeliveryAttempt" | "directoryFetchRate" | "directoryRefetchMs" | "newDirectoryRate" | "grantEvents" | "retryAfterS" | "subscriptionTtlMs" | "onGrantChanged"> {
  /** SPEC §5.1 (v11): Acme ID uses pairwise subject identifiers (the demo turns this on; tests choose). */
  pairwiseAcme?: boolean;
}

export async function startStack(opts: StackOptions = {}) {
  const as = await listen();
  const operator = await listen();
  const site = await listen();

  const approve = opts.approve ?? (async () => true);
  const consent = opts.consent ?? true;
  // SPEC §9: the site's client_id is an http loopback URL here, so both ASes are in local-development mode.
  const local = { allowLoopbackHttpClientIds: true, rotateRefreshTokens: opts.rotateRefreshTokens, eventsIdleLapseS: opts.eventsIdleLapseS };
  // SPEC §7.3 (v9): Acme ID also offers a grant-change feed (MCP Events); the site's receiver is plain http
  // on a loopback address, allowed for local development (SPEC §9).
  const acmeAuth = await createAuthServer({ issuer: as.url, name: "Acme ID", consent, approve, withdraw: opts.withdraw, members: ACME_CLAIMS, program: "Example Air Miles", grantMaxAgeS: 60, grantEvents: { trustedOrigins: [site.url] }, pairwiseSubjects: opts.pairwiseAcme, ...local });
  const acme = express().use(acmeAuth);
  // SPEC §7 (v8): Example Air's own sign-in is on the site, so the site reads the grant as it is now (max-age
  // 0); Acme ID lets sites rely on an answer for 60 s.
  const memberAuth = await createAuthServer({ issuer: site.url, name: "Example Air", consent, approve, withdraw: opts.withdraw, members: MEMBERS, program: "Example Air Miles", grantMaxAgeS: 0, ...local });

  const operatorKeys: JWK[] = [];
  const op = createOperatorApp(OPERATOR_ORIGIN, () => operatorKeys);
  const netFetch: typeof fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const inbox = inboxPath(url, OPERATOR_ORIGIN);
    return fetch(inbox ? `${operator.url}${inbox}` : url.replace(OPERATOR_ORIGIN, operator.url), init);
  };

  const s = await createSite({
    origin: site.url,
    externalIssuers: [as.url],
    memberAuth,
    unsigned: opts.unsigned,
    netFetch,
    retryBaseMs: opts.retryBaseMs ?? 20,
    onDeliveryAttempt: opts.onDeliveryAttempt,
    directoryFetchRate: opts.directoryFetchRate,
    directoryRefetchMs: opts.directoryRefetchMs,
    newDirectoryRate: opts.newDirectoryRate,
    grantEvents: opts.grantEvents,
    retryAfterS: opts.retryAfterS,
    subscriptionTtlMs: opts.subscriptionTtlMs,
    onGrantChanged: opts.onGrantChanged,
  });

  as.server.on("request", acme);
  operator.server.on("request", op.app);
  site.server.on("request", s.app);
  await s.start(); // SPEC §7.3: subscribe to Acme ID's grant-change feed

  /**
   * The person's browser (SPEC §5.1, v10). It is signed in at the person's AS (the demo's stand-in for that
   * session: an `x-demo-person` header, which only an AS reads) and keeps the site's cookies, one jar per
   * person. It follows redirects, so the approval page's OpenID Connect sign-in at the grant's issuer runs
   * as in a real browser.
   */
  const jars = new Map<string, string>();
  async function browse(url: string, person: string, init: RequestInit = {}) {
    let current = url;
    let req = init;
    for (let hop = 0; hop < 8; hop++) {
      const headers = new Headers(req.headers);
      headers.set("x-demo-person", person);
      const jar = jars.get(person);
      if (jar && new URL(current).origin === site.url) headers.set("cookie", jar);
      const res = await fetch(current, { ...req, headers, redirect: "manual" });
      const set = res.headers.get("set-cookie");
      if (set && new URL(current).origin === site.url) jars.set(person, set.split(";")[0]);
      if (res.status < 300 || res.status >= 400) return res;
      current = new URL(res.headers.get("location")!, current).href;
      req = {};
    }
    throw new Error("too many redirects");
  }

  /**
   * The person on the site's approval page (SPEC §5.1): signed in there (by OpenID Connect at their AS, v10)
   * as `person`, it shows the card (the `approve` stand-in decides, as on a phone) and sends the answer.
   * Returns the page's outcome.
   */
  async function openApproval(url: string, person: string, from = "Example Air web") {
    const page = await browse(url, person);
    const shown = (await page.json()) as any;
    if (page.status !== 200) return { ...shown, status: page.status };
    const answer = await approve(shown.request, shown.signed_in ? `${from} (signed in at ${shown.signed_in.iss})` : from);
    const res = await browse(url, person, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(typeof answer === "string" ? { approve: true, offer_id: answer } : { approve: answer === true }),
    });
    return { ...((await res.json()) as any), status: res.status };
  }

  return {
    /** Acme ID, the person's own AS. */
    authUrl: as.url,
    /** Example Air's loyalty sign-in (= `members.issuer`). */
    memberAuthUrl: site.url,
    operatorUrl: OPERATOR_ORIGIN,
    operatorLocalUrl: operator.url,
    siteUrl: site.url,
    site: s,
    /** What the person can change at each AS without a new consent (SPEC §7). */
    authControls: { acme: acmeAuth.controls, member: memberAuth.controls },
    operator: op.controls,
    /** The operator's private receivers (SPEC §11.1): agents open one per grant and close it on disconnect. */
    inboxes: op.inboxes,
    openApproval,
    browse,
    /** Publish an agent's public key in the operator's directory. */
    publishKey: (jwk: JWK) => operatorKeys.push(jwk),
    /** Key compromise (SPEC §7): the operator removes the key from its directory. */
    unpublishKey: (kid: string) => {
      const i = operatorKeys.findIndex((k) => k.kid === kid);
      if (i >= 0) operatorKeys.splice(i, 1);
    },
    acmeAuth,
    async close() {
      s.stop();
      for (const srv of [as.server, operator.server, site.server]) {
        srv.closeAllConnections();
        await new Promise((r) => srv.close(r));
      }
    },
  };
}
