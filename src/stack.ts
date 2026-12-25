// Starts the parties on localhost (random ports): the person's own authorization server ("Acme ID"),
// the agent operator (key directory + private event inboxes), and the Example Air site, which also runs Example
// Air's loyalty sign-in on its own origin. Used by the demo and the tests.
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { JWK } from "jose";
import { createAuthServer, type AuthServerOptions } from "./auth-server.ts";
import { createOperatorApp } from "./operator.ts";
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
  extends Partial<Pick<AuthServerOptions, "consent" | "approve" | "rotateRefreshTokens" | "withdraw">>,
    Pick<SiteOptions, "unsigned" | "retryBaseMs" | "onDeliveryAttempt" | "directoryFetchRate" | "directoryRefetchMs" | "newDirectoryRate"> {}

export async function startStack(opts: StackOptions = {}) {
  const as = await listen();
  const operator = await listen();
  const site = await listen();

  const approve = opts.approve ?? (async () => true);
  const consent = opts.consent ?? true;
  // SPEC §9: the site's client_id is an http loopback URL here, so both ASes are in local-development mode.
  const local = { allowLoopbackHttpClientIds: true, rotateRefreshTokens: opts.rotateRefreshTokens };
  const acmeAuth = await createAuthServer({ issuer: as.url, name: "Acme ID", consent, approve, withdraw: opts.withdraw, members: ACME_CLAIMS, program: "Example Air Miles", grantMaxAgeS: 60, ...local });
  const acme = express().use(acmeAuth);
  // SPEC §7 (v8): Example Air's own sign-in is on the site, so the site reads the grant as it is now (max-age
  // 0); Acme ID lets sites rely on an answer for 60 s.
  const memberAuth = await createAuthServer({ issuer: site.url, name: "Example Air", consent, approve, withdraw: opts.withdraw, members: MEMBERS, program: "Example Air Miles", grantMaxAgeS: 0, ...local });

  const operatorKeys: JWK[] = [];
  const op = createOperatorApp(OPERATOR_ORIGIN, () => operatorKeys);
  const netFetch: typeof fetch = (input, init) => fetch(String(input instanceof Request ? input.url : input).replace(OPERATOR_ORIGIN, operator.url), init);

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
  });

  as.server.on("request", acme);
  operator.server.on("request", op.app);
  site.server.on("request", s.app);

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
    /** The operator's private inboxes (SPEC §11.1): agents open one per grant and close it on disconnect. */
    inboxes: op.inboxes,
    /** Publish an agent's public key in the operator's directory. */
    publishKey: (jwk: JWK) => operatorKeys.push(jwk),
    /** Key compromise (SPEC §7): the operator removes the key from its directory. */
    unpublishKey: (kid: string) => {
      const i = operatorKeys.findIndex((k) => k.kid === kid);
      if (i >= 0) operatorKeys.splice(i, 1);
    },
    async close() {
      for (const srv of [as.server, operator.server, site.server]) {
        srv.closeAllConnections();
        await new Promise((r) => srv.close(r));
      }
    },
  };
}
