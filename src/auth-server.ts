// A tiny FAKE authorization server (SPEC.md §3.3, §5.5, §7, §10). The demo runs two of them:
//
// - "Acme ID", a person's own general-purpose AS, on its own port.
// - Example Air's loyalty sign-in ("Sign in with Example Air", SPEC §10), mounted on the site's own origin,
//   so its issuer is `members.issuer`. Only it may put a `membership` claim in tokens the site honours.
//
// - GET  /.well-known/oauth-authorization-server : RFC 8414 metadata (found via the site's RFC 9728 PRM).
// - POST /oauth/token      : issues the person's token for one agent key. No real login: the `consent`
//                            option (a CLI flag in the demo) stands in for the person clicking "Allow".
//                            Each consent creates a new grant (`grant_id`, SPEC §7). With `offline_access`
//                            (required when the agent asks for `events`, SPEC §3.4) it also issues a refresh
//                            token bound to the agent key: `grant_type=refresh_token` needs a DPoP proof
//                            (RFC 9449) signed by the key in `cnf.jkt`. Not rotated by default (SPEC §3.4:
//                            the key binding protects it); with `rotateRefreshTokens` each refresh returns a
//                            new one, and the previous one keeps working until the new one is first used.
// - POST /oauth/revoke     : RFC 7009. Revokes the token's whole grant (SPEC §7), refresh token included.
// SPEC §5.5, §7: the next three need the site to authenticate as an OAuth client (private_key_jwt,
// RFC 7523), with a Client ID Metadata Document as its client_id, which must be https (SPEC §5.5; an
// http client_id on a loopback address only with `allowLoopbackHttpClientIds`, SPEC §9). Unknown callers
// get 401 invalid_client.
// - POST /oauth/introspect : RFC 7662, so sites can check a token (SPEC §7). Only for tokens whose `aud`
//                            is on the client's origin.
// - POST /oauth/grant-status : SPEC §7 grant status: is this grant still active, and what does it allow now?
//                            Asked by grant_id, not by token. Only for grants whose resource is on the
//                            client's origin.
//                            Its RFC 8414 metadata says how long a site may rely on an answer
//                            (`agent_policy_grant_max_age`, SPEC §7: at most 60 s; 0 for the site's own AS).
//                            v10: answers no longer carry their own `max_age`; the metadata is the one place.
// - POST /oauth/token grant_type=client_credentials : (v9) a short token for the AS's own MCP endpoint.
// - /agent-policy/mcp      : SPEC §7.3 (v9), with `grantEvents`: an MCP server whose only feature is the
//                            Events extension (SEP-3415), with one event type, `agent_policy.grant_changed`.
//                            A site subscribes by webhook and hears at once when a person changes or
//                            revokes a grant for its resource, so it need not ask grant status on every
//                            write; while its subscription is live it may rely on an answer for
//                            `agent_policy_grant_events_max_age` (here 900 s) instead of 60.
// - POST /bc-authorize, POST /bc-authorize/:id : a CIBA-shaped back channel (SPEC §5.5). `approve` stands in
//                            for the person's app drawing the card and the passkey tap. A card with
//                            `choices` (an event's offers, SPEC §11.4) is answered with the chosen offer_id.
// - POST /bc-cancel        : SPEC §5.5 (v8): the site withdraws a card the agent cancelled. The person's app
//                            removes it (`withdraw` stands in for that), and a later answer is ignored: the
//                            request stays `cancelled`.
// - GET  /oauth/authorize, POST /oauth/token grant_type=authorization_code : SPEC §5.1 (v10), OpenID Connect
//                            for the site's approval page. The site, as the client it already is, asks for an
//                            ID token whose `sub` is the one grant status gave it (the `claims` parameter,
//                            OIDC Core §5.5.1); the AS answers only if that person is the one signed in here
//                            (the demo's stand-in for the AS's own session: an `x-demo-person` header), and
//                            otherwise sends the browser back with `login_required`. v11: with
//                            `pairwiseSubjects` the agent's tokens name the person differently; grant status
//                            and ID tokens for the site's client agree, and that is the bridge.
// - SPEC §11.1 (v11): a grant with events whose agent has not refreshed, and none of whose tokens a site has
//                            introspected, for `agent_policy_events_idle_lapse` (30 days) loses its events;
//                            the AS says so on its grant-change feed. `controls.lapseIdleGrants` is its sweep.
// - SPEC §5.5 (v11): `controls.setConfirmChannel` stands in for the person choosing, at this AS, that approvals
//                            come to their phone (`confirm_channel: "ciba"` in the grant's authorization_details).
// - GET  /jwks.json        : the AS signing key.
import express from "express";
import { randomUUID, createHash } from "node:crypto";
import { SignJWT, calculateJwkThumbprint, createLocalJWKSet, decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, jwtVerify, type JWK } from "jose";
import * as z from "zod/v4";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { EventsExtension, InMemoryWebhookSubscriptionStore, type WebhookSender } from "@modelcontextprotocol/server/ext/events";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { AutoAcceptConditions } from "./policy.ts";
import { tokenClock } from "./clock.ts";

/** SPEC §7.3 (v9): the one event type of an AS's grant-change feed. */
export const GRANT_CHANGED_EVENT = "agent_policy.grant_changed";
/** SPEC §7.3 (v9): how long a site with a live grant-change subscription may rely on an answer (≤ 900 s). */
export const GRANT_EVENTS_MAX_AGE_S = 900;

/**
 * SPEC §3.3, §11.4: one event type the person wants. `auto_accept` names the actions the agent may accept
 * without asking, each with the conditions the person set. v9: no `inbox`: where events go is the agent's
 * Events-extension webhook subscription, made after consent (SPEC §11.1).
 */
export interface EventSubscription {
  auto_accept?: Record<string, AutoAcceptConditions>;
}

/** RFC 9396 `authorization_details` entry of type `agent-policy` (SPEC §3.3). */
export interface AgentPolicyDetails {
  type: "agent-policy";
  actions: string[];
  limits?: Record<string, { amount: number; currency: string; per: "transaction" | "day" }>;
  /** SPEC §11.1: which event types the person wants, and which offers the agent may accept alone. */
  events?: Record<string, EventSubscription>;
  /**
   * SPEC §5.5 (v11): the person set at their AS that approvals come to their phone. The site then pushes
   * the card (CIBA) even when the agent's client could open the approval page. Absent: the default.
   */
  confirm_channel?: "ciba";
}

/** SPEC §5.1 one offer on a card with choices (SPEC §11.4: the person picks on the card). */
export interface DisplayChoice {
  offer_id: string;
  action: string;
  summary: string;
  amount: number;
  currency: string;
  hold_until: string;
}

/** SPEC §5.1 approval card. */
export interface DisplayCard {
  site: string;
  action: string;
  summary: string;
  amount?: number;
  currency?: string;
  items: { label: string; value: string }[];
  /** SPEC §5.1, §11.4: the event's offers; the person's pick is the approval. */
  choices?: DisplayChoice[];
}

/** SPEC §5.5: `binding_message` is `display.summary` only; the full card goes in `authorization_details`. */
export interface ConfirmRequest {
  client_id: string; // the site, as a CIBA client
  login_hint: string; // the person: the `sub` grant status gave the site's own client (SPEC §5.5, v11)
  binding_message: string;
  authorization_details: [{ type: "agent-policy-confirmation"; agent: string; display: DisplayCard }];
}

export interface Membership {
  program: string;
  id_hash: string;
  tier: string;
}

export interface AuthServerOptions {
  issuer: string;
  /** Shown to the person ("Acme ID", "Example Air"). */
  name: string;
  /** Stand-in for the person's consent screen. */
  consent: boolean;
  /**
   * Stand-in for the person's app buzzing with "Approve this booking?". For a card with `choices`, return
   * the chosen offer_id (`true` takes the only choice); `false` is no.
   */
  approve: (req: ConfirmRequest, from: string) => Promise<boolean | string>;
  /** Loyalty accounts this AS knows: `sub` -> tier. Puts a `membership` claim in their tokens (SPEC §10). */
  members?: Record<string, string>;
  program?: string;
  /** fetch for client metadata documents (SPEC §5.5, §7). */
  fetch?: typeof fetch;
  /**
   * SPEC §9 local development only: accept an http client_id whose host is a loopback address. A
   * production AS refuses every http client_id (SPEC §5.5). Off by default.
   */
  allowLoopbackHttpClientIds?: boolean;
  /** SPEC §3.4: rotate the refresh token on each refresh (allowed, not required, for key-bound ones). */
  rotateRefreshTokens?: boolean;
  /**
   * SPEC §7 (v8): `agent_policy_grant_max_age` in the metadata: how long a site may rely on an answer about a
   * grant (a grant status answer, or a token's copy from its `iat`). 0 to 60 seconds; default 60.
   */
  grantMaxAgeS?: number;
  /** SPEC §5.5 (v8): stand-in for the person's app removing a card the site withdrew. */
  withdraw?: (req: ConfirmRequest, from: string) => void;
  /**
   * SPEC §7.3 (v9): serve the grant-change feed. `trustedOrigins`: webhook origins allowed over plain http
   * (local development, SPEC §9). `fetch`: how webhooks are sent. `onDelivery`: told of each POST (demo).
   */
  grantEvents?: { trustedOrigins?: string[]; fetch?: typeof fetch; onDelivery?: (body: unknown, status: number | string) => void };
  /**
   * SPEC §5.1 (v11): pairwise subject identifiers (OIDC Core §8.1), one sector per client: the agent's
   * tokens carry one `sub`, and grant status, ID tokens and CIBA use another, the one for the site's client.
   * Off by default (public identifiers).
   */
  pairwiseSubjects?: boolean;
  /**
   * SPEC §11.1 (v11): a grant with events and no refresh, and no introspection of its tokens (a call at a
   * site), for this long lapses for events. Default and most: 30 days. Stated as
   * `agent_policy_events_idle_lapse` (seconds) in the metadata.
   */
  eventsIdleLapseS?: number;
}

/** Test and demo hooks: what the person can change at their AS without a new consent (SPEC §7, §11.1). */
export interface AuthServerControls {
  /** The person changes which event types this grant receives, and their auto_accept rules. */
  setEvents(grantId: string, events: Record<string, EventSubscription>): void;
  /** SPEC §7 (v8): the person changes what the agent may do, or their limits, at their AS. */
  setPermissions(grantId: string, change: { actions?: string[]; limits?: AgentPolicyDetails["limits"] }): void;
  /** SPEC §5.5 (v11): the person sets whether approvals come to their phone (`ciba`) or as the default. */
  setConfirmChannel(grantId: string, channel: "ciba" | undefined): void;
  /**
   * SPEC §11.1 (v11): the AS's periodic sweep: every grant with events whose agent has not refreshed, or
   * been introspected at a site, for `agent_policy_events_idle_lapse` loses its events. Returns those grants.
   */
  lapseIdleGrants(): string[];
  /** Test hook: grant status answers 503 (the AS is down). */
  setGrantStatusDown(down: boolean): void;
  /** Test hook: behave like a stock CIBA AS with no cancel endpoint (SPEC §5.5). */
  setCancelSupported(supported: boolean): void;
  /**
   * Test hook, SPEC §7.3 (v10): the AS loses its grant-change subscriptions without a word (a restart with
   * an in-memory store), so it sends nothing more. The site notices at its next refresh.
   */
  loseFeedSubscriptions(): Promise<void>;
}

type ConfirmStatus = "pending" | "approved" | "denied" | "cancelled";

interface Grant {
  id: string;
  /** The person, as this AS knows them. What a client sees is `subFor(sub, client)` (pairwise or public). */
  sub: string;
  agent: string;
  jkt: string;
  resource: string;
  details: AgentPolicyDetails[];
  revoked: boolean;
  /** SPEC §3.4: the refresh token, bound to `jkt`; lives as long as the grant. */
  refreshToken?: string;
  /**
   * SPEC §3.4 with rotation: the one it replaced, still accepted until `refreshToken` is first used, so an
   * agent whose refresh response was lost can retry with the old one.
   */
  previousRefreshToken?: string;
  /** SPEC §11.1 (v11): the last time (token clock) the agent refreshed, or one of its tokens was introspected. */
  lastSeen: number;
}

/** SPEC §11.1 (v11): the default, and the most, an AS waits before a grant with events and no activity lapses for events. */
export const EVENTS_IDLE_LAPSE_S = 30 * 86_400;

const DPOP_MAX_AGE_S = 60;
const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

export async function createAuthServer(opts: AuthServerOptions) {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid: `${opts.name.toLowerCase().replace(/\W+/g, "-")}-1`, alg: "EdDSA", use: "sig" };
  const confirmations = new Map<string, { status: ConfirmStatus; req: ConfirmRequest; choice?: string }>();
  const grants = new Map<string, Grant>();
  const revokedTokens = new Set<string>(); // jti
  const seenJtis = new Map<string, number>(); // DPoP proofs and client assertions: jti -> expiry
  const doFetch = opts.fetch ?? fetch;
  const grantMaxAgeS = Math.min(60, Math.max(0, opts.grantMaxAgeS ?? 60));
  let grantStatusDown = false;
  let cancelSupported = true;
  const idleLapseS = Math.min(EVENTS_IDLE_LAPSE_S, Math.max(0, opts.eventsIdleLapseS ?? EVENTS_IDLE_LAPSE_S));
  /**
   * SPEC §5.1 (v11): the `sub` a client sees. With pairwise identifiers the sector is the client (for the
   * agent's tokens, the agent operator; for grant status, ID tokens and CIBA, the site's client_id), so
   * the agent's token and the site's ID token name the person differently, and grant status is the bridge.
   */
  const pairwiseSalt = randomUUID();
  const subFor = (person: string, sector: string) =>
    opts.pairwiseSubjects ? `ps_${createHash("sha256").update(`${pairwiseSalt}|${new URL(sector).origin}|${person}`).digest("base64url").slice(0, 22)}` : person;
  /**
   * SPEC §11.1 (v11): a grant with events whose agent has neither refreshed nor been introspected at a
   * site for the idle period lapses for events: the AS removes them (other permissions stay) and says so on
   * its grant-change feed. Checked before the AS answers anything about the grant, and by the sweep.
   */
  function lapseIfIdle(g: Grant): boolean {
    if (g.revoked || tokenClock.now() - g.lastSeen <= idleLapseS * 1000) return false;
    if (!g.details.some((d) => Object.keys(d.events ?? {}).length > 0)) return false;
    g.details = g.details.map((d) => (d.type === "agent-policy" ? { ...d, events: {} } : d));
    void grantChanged(g, "permissions");
    return true;
  }

  const once = (jti: string | undefined, ttlS: number) => {
    const now = Date.now();
    for (const [k, exp] of seenJtis) if (exp < now) seenJtis.delete(k);
    if (!jti || seenJtis.has(jti)) return false;
    seenJtis.set(jti, now + ttlS * 1000);
    return true;
  };

  /**
   * SPEC §5.5, §7: the site authenticates with private_key_jwt (RFC 7523). Its client_id is the URL of a
   * Client ID Metadata Document listing its keys. Returns the client_id, or undefined (401 invalid_client).
   */
  async function authenticateClient(body: any): Promise<string | undefined> {
    try {
      if (body?.client_assertion_type !== CLIENT_ASSERTION_TYPE) return undefined;
      const assertion = String(body.client_assertion ?? "");
      const clientId = String(decodeJwt(assertion).iss);
      // SPEC §5.5: a client_id is an https URL. SPEC §9: http only on a loopback address, and only if allowed.
      const u = new URL(clientId);
      const loopback = u.hostname === "localhost" || u.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(u.hostname);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback && opts.allowLoopbackHttpClientIds)) return undefined;
      const doc = (await (await doFetch(clientId)).json()) as { client_id: string; jwks: { keys: JWK[] } };
      if (doc.client_id !== clientId) return undefined;
      const { payload } = await jwtVerify(assertion, createLocalJWKSet(doc.jwks as any), { issuer: clientId, subject: clientId, audience: opts.issuer, maxTokenAge: "120s" });
      if (!payload.exp || !once(payload.jti, 120)) return undefined;
      return clientId;
    } catch {
      return undefined;
    }
  }
  const sameOrigin = (a: string, b: string) => {
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  };
  const invalidClient = (res: express.Response) => res.status(401).json({ error: "invalid_client", error_description: "authenticate as a registered client (private_key_jwt)" });

  /** RFC 9449 DPoP proof for `POST token_endpoint`, signed by the key whose thumbprint is `jkt`. */
  async function checkDpop(proof: string | undefined, jkt: string): Promise<string | undefined> {
    if (!proof) return "a DPoP proof signed by the agent's key is required";
    try {
      const header = decodeProtectedHeader(proof);
      if (header.typ !== "dpop+jwt" || !header.jwk) return "DPoP proof needs typ dpop+jwt and a jwk";
      if ((await calculateJwkThumbprint(header.jwk as JWK, "sha256")) !== jkt) return "DPoP proof is not signed by the key this grant is bound to";
      const { payload } = await jwtVerify(proof, await importJWK(header.jwk as JWK, String(header.alg)), { typ: "dpop+jwt", maxTokenAge: `${DPOP_MAX_AGE_S}s` });
      if (payload.htm !== "POST" || payload.htu !== `${opts.issuer}/oauth/token`) return "DPoP proof is for another request";
      if (!once(payload.jti, DPOP_MAX_AGE_S * 2)) return "DPoP proof replayed";
      return undefined;
    } catch (e) {
      return `bad DPoP proof: ${(e as Error).message}`;
    }
  }

  const app = express.Router();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: opts.issuer,
      token_endpoint: `${opts.issuer}/oauth/token`,
      revocation_endpoint: `${opts.issuer}/oauth/revoke`,
      introspection_endpoint: `${opts.issuer}/oauth/introspect`,
      // SPEC §5.1 (v10): OpenID Connect for the site's approval page, with a requested `sub` value.
      authorization_endpoint: `${opts.issuer}/oauth/authorize`,
      response_types_supported: ["code"],
      scopes_supported: ["openid"],
      subject_types_supported: [opts.pairwiseSubjects ? "pairwise" : "public"],
      id_token_signing_alg_values_supported: ["EdDSA"],
      claims_parameter_supported: true,
      agent_policy_grant_status_endpoint: `${opts.issuer}/oauth/grant-status`, // SPEC §7
      agent_policy_grant_max_age: grantMaxAgeS, // SPEC §7 (v8)
      agent_policy_events_idle_lapse: idleLapseS, // SPEC §11.1 (v11)
      // SPEC §7.3 (v9): the grant-change feed, an MCP server with the Events extension.
      ...(opts.grantEvents ? { agent_policy_grant_events_endpoint: `${opts.issuer}/agent-policy/mcp`, agent_policy_grant_events_max_age: GRANT_EVENTS_MAX_AGE_S } : {}),
      backchannel_authentication_endpoint: `${opts.issuer}/bc-authorize`,
      ...(cancelSupported ? { agent_policy_backchannel_cancel_endpoint: `${opts.issuer}/bc-cancel` } : {}), // SPEC §5.5 (v8)
      jwks_uri: `${opts.issuer}/jwks.json`,
      authorization_details_types_supported: ["agent-policy", "agent-policy-confirmation"],
      grant_types_supported: ["authorization_code", "refresh_token", "urn:openid:params:grant-type:ciba", ...(opts.grantEvents ? ["client_credentials"] : [])],
      dpop_signing_alg_values_supported: ["EdDSA"],
      token_endpoint_auth_methods_supported: ["private_key_jwt", "none"],
      client_id_metadata_document_supported: true,
      service_name: opts.name,
    });
  });

  app.get("/jwks.json", (_req, res) => {
    res.json({ keys: [publicJwk] });
  });

  const mint = (g: Grant) => {
    const tier = opts.members?.[g.sub];
    const membership: Membership | undefined = tier
      ? // SPEC §10: base64url SHA-256 of issuer + "|" + sub
        { program: opts.program ?? opts.name, id_hash: createHash("sha256").update(`${opts.issuer}|${subFor(g.sub, g.agent)}`).digest("base64url"), tier }
      : undefined;
    return new SignJWT({
      act: { sub: g.agent }, // the agent acting for the person (SPEC §3.1: the operator)
      cnf: { jkt: g.jkt }, // binding: only valid on requests signed by this key
      grant_id: g.id, // SPEC §3.3, §7: the unit of revocation
      authorization_details: g.details,
      ...(membership ? { membership } : {}),
    })
      .setProtectedHeader({ alg: "EdDSA", kid: publicJwk.kid, typ: "at+jwt" })
      .setIssuer(opts.issuer)
      .setSubject(subFor(g.sub, g.agent)) // SPEC §5.1 (v11): pairwise or public; the sector is the agent's client
      .setAudience(g.resource)
      .setIssuedAt(tokenClock.nowS())
      .setExpirationTime(tokenClock.nowS() + 900) // 15 minutes
      .setJti(randomUUID())
      .sign(privateKey);
  };

  // Simplified grant: { user, resource, authorization_details, agent: { id, jkt }, offline_access } ->
  // key-bound token (+ refresh token). A real deployment would use the authorization-code flow (or token
  // exchange) with a consent screen that shows the requested authorization_details.
  app.post("/oauth/token", async (req, res) => {
    const { user, resource, authorization_details, agent, offline_access, grant_type, refresh_token } = req.body ?? {};
    if (grant_type === "client_credentials" && opts.grantEvents) {
      // SPEC §7.3 (v9): a site, as a registered client, gets a short token for this AS's grant-change feed.
      const client = await authenticateClient(req.body);
      if (!client) return void invalidClient(res);
      const access_token = await new SignJWT({ scope: "agent_policy.grant_events" })
        .setProtectedHeader({ alg: "EdDSA", kid: publicJwk.kid, typ: "at+jwt" })
        .setIssuer(opts.issuer)
        .setSubject(client)
        .setAudience(`${opts.issuer}/agent-policy/mcp`)
        .setIssuedAt()
        .setExpirationTime("10m")
        .setJti(randomUUID())
        .sign(privateKey);
      return void res.json({ access_token, token_type: "Bearer", expires_in: 600 });
    }
    if (grant_type === "authorization_code") {
      // SPEC §5.1 (v10): the site's approval page exchanges the code for an ID token, as its client.
      const client = await authenticateClient(req.body);
      const c = codes.get(String(req.body?.code ?? ""));
      codes.delete(String(req.body?.code ?? ""));
      if (!client) return void invalidClient(res);
      if (!c || c.clientId !== client || c.redirectUri !== String(req.body?.redirect_uri ?? "") || c.exp < Date.now()) {
        return void res.status(400).json({ error: "invalid_grant" });
      }
      const id_token = await new SignJWT({ ...(c.nonce ? { nonce: c.nonce } : {}), auth_time: Math.floor(c.authTime / 1000) })
        .setProtectedHeader({ alg: "EdDSA", kid: publicJwk.kid, typ: "JWT" })
        .setIssuer(opts.issuer)
        .setSubject(subFor(c.sub, client)) // SPEC §5.1 (v11): the identifier grant status gives this same client
        .setAudience(client)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return void res.json({ id_token, token_type: "Bearer" });
    }
    if (grant_type === "refresh_token") {
      // SPEC §3.4: the refresh token is bound to the agent key, so a stolen one is useless without it.
      const presented = String(refresh_token ?? "");
      const g = [...grants.values()].find((x) => (x.refreshToken && x.refreshToken === presented) || (x.previousRefreshToken && x.previousRefreshToken === presented));
      if (!g || g.revoked) {
        res.status(400).json({ error: "invalid_grant", error_description: "the grant is unknown or revoked" });
        return;
      }
      const why = await checkDpop(req.get("dpop"), g.jkt);
      if (why) {
        res.status(400).json({ error: "invalid_dpop_proof", error_description: why });
        return;
      }
      lapseIfIdle(g); // SPEC §11.1 (v11): a refresh after the idle period does not bring the events back
      g.lastSeen = tokenClock.now();
      // SPEC §3.4 rotation (optional): the new one replaces the presented one; the previous one keeps working
      // until the new one is first used, so a lost response can be retried. Using the new one retires the old.
      if (opts.rotateRefreshTokens) {
        if (presented === g.refreshToken) g.previousRefreshToken = undefined;
        g.previousRefreshToken = g.previousRefreshToken ?? presented;
        g.refreshToken = `rt_${randomUUID()}`;
      }
      res.json({ access_token: await mint(g), token_type: "Bearer", expires_in: 900, grant_id: g.id, refresh_token: g.refreshToken });
      return;
    }
    const details = authorization_details as AgentPolicyDetails[] | undefined;
    if (!user || !resource || !agent?.id || !agent?.jkt || !details?.some((d) => d.type === "agent-policy")) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    // SPEC §3.4: an agent that asks for events must be able to act on them later, so it needs offline access.
    if (details.some((d) => Object.keys(d.events ?? {}).length > 0) && offline_access !== true) {
      res.status(400).json({ error: "invalid_authorization_details", error_description: "events need offline_access (a key-bound refresh token)" });
      return;
    }
    if (!opts.consent) {
      res.status(403).json({ error: "access_denied", error_description: "the person did not consent" });
      return;
    }
    // A new consent is a new grant: that is how a person "rebinds" after a revocation (SPEC §7).
    const g: Grant = { id: `g_${randomUUID().slice(0, 8)}`, sub: user, agent: agent.id, jkt: agent.jkt, resource, details, revoked: false, lastSeen: tokenClock.now() };
    if (offline_access === true) g.refreshToken = `rt_${randomUUID()}`;
    grants.set(g.id, g);
    res.json({ access_token: await mint(g), token_type: "Bearer", expires_in: 900, grant_id: g.id, authorization_details: details, ...(g.refreshToken ? { refresh_token: g.refreshToken } : {}) });
  });

  // SPEC §5.1 (v10): OpenID Connect authorization endpoint, for a site's approval page. The client is a
  // Client ID Metadata Document (SPEC §5.5), and `redirect_uri` must be one it lists. The person is whoever
  // is signed in at this AS (stand-in: `x-demo-person`). With `claims.id_token.sub.value`, the AS answers
  // only if that is the person signed in (OIDC Core §5.5.1), and otherwise `login_required`.
  const codes = new Map<string, { clientId: string; redirectUri: string; sub: string; nonce?: string; exp: number; authTime: number }>();
  app.get("/oauth/authorize", async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const clientId = String(q.client_id ?? "");
    let doc: { client_id?: string; redirect_uris?: string[] } | undefined;
    try {
      const u = new URL(clientId);
      const loopback = u.hostname === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(u.hostname);
      if (u.protocol === "https:" || (u.protocol === "http:" && loopback && opts.allowLoopbackHttpClientIds)) doc = (await (await doFetch(clientId)).json()) as typeof doc;
    } catch {
      doc = undefined;
    }
    const redirectUri = String(q.redirect_uri ?? "");
    if (!doc || doc.client_id !== clientId || !doc.redirect_uris?.includes(redirectUri)) return void res.status(400).json({ error: "invalid_request", error_description: "unknown client_id or redirect_uri" });
    const back = (params: Record<string, string>) => {
      const u = new URL(redirectUri);
      for (const [k, v] of Object.entries({ ...params, ...(q.state ? { state: q.state } : {}) })) u.searchParams.set(k, v);
      res.redirect(302, u.href);
    };
    if (q.response_type !== "code" || !String(q.scope ?? "").split(" ").includes("openid")) return void back({ error: "invalid_request" });
    const person = req.get("x-demo-person");
    if (!person) return void back({ error: "login_required" }); // a real AS shows its sign-in page here
    let wanted: string | undefined;
    try {
      wanted = q.claims ? JSON.parse(q.claims)?.id_token?.sub?.value : undefined;
    } catch {
      return void back({ error: "invalid_request" });
    }
    // OIDC Core §5.5.1: a requested sub value gets a positive answer only for that person.
    // SPEC §5.1 (v11): the value is the `sub` grant status gave this client, so compare in this client's sector.
    if (wanted !== undefined && wanted !== subFor(person, clientId)) return void back({ error: "login_required", error_description: "the person signed in here is not the one asked for" });
    const code = randomUUID();
    codes.set(code, { clientId, redirectUri, sub: person, nonce: q.nonce, exp: Date.now() + 60_000, authTime: Date.now() });
    back({ code });
  });

  // RFC 7009. Anyone holding the token may revoke it: presenting it can only remove access.
  // SPEC §7: revocation applies to the grant, so every token from it stops working.
  app.post("/oauth/revoke", (req, res) => {
    const t = String(req.body?.token ?? "");
    const byRefresh = [...grants.values()].find((x) => (x.refreshToken && x.refreshToken === t) || (x.previousRefreshToken && x.previousRefreshToken === t));
    if (byRefresh) {
      byRefresh.revoked = true;
      void grantChanged(byRefresh, "revoked");
      res.status(200).end();
      return;
    }
    try {
      const claims = decodeJwt(String(req.body?.token ?? ""));
      if (claims.jti) revokedTokens.add(claims.jti);
      const g = grants.get(String(claims.grant_id));
      if (g && !g.revoked) {
        g.revoked = true;
        void grantChanged(g, "revoked");
      }
    } catch {
      // RFC 7009 §2.2: invalid tokens do not cause an error response
    }
    res.status(200).end();
  });

  // RFC 7662, for authenticated clients, about tokens for their own origin.
  app.post("/oauth/introspect", async (req, res) => {
    const client = await authenticateClient(req.body);
    if (!client) return void invalidClient(res);
    let claims;
    try {
      claims = decodeJwt(String(req.body?.token ?? ""));
    } catch {
      res.json({ active: false });
      return;
    }
    const expired = (claims.exp ?? 0) * 1000 < tokenClock.now();
    const g = grants.get(String(claims.grant_id));
    // SPEC §11.1 (v11): an introspection is a call at a site, so it counts as the agent being alive.
    if (g && claims.iss === opts.issuer && !expired && sameOrigin(String(claims.aud), client)) {
      lapseIfIdle(g);
      g.lastSeen = tokenClock.now();
    }
    const active = claims.iss === opts.issuer && !expired && !revokedTokens.has(String(claims.jti)) && !!g && !g.revoked && sameOrigin(String(claims.aud), client);
    res.json(active ? { active, sub: claims.sub, cnf: claims.cnf, exp: claims.exp, grant_id: claims.grant_id } : { active: false });
  });

  // SPEC §7 grant status. Asked by grant_id, so it outlives every access token from the grant. Only for an
  // authenticated client, and only about grants whose resource is on that client's origin. Unknown,
  // revoked, or another resource's grant: { active: false } and nothing else. The answer carries what the
  // grant allows now (SPEC §7: the site uses it, not the copy in an old token).
  app.post("/oauth/grant-status", async (req, res) => {
    if (grantStatusDown) {
      res.status(503).json({ error: "temporarily_unavailable" });
      return;
    }
    const client = await authenticateClient(req.body);
    if (!client) return void invalidClient(res);
    const g = grants.get(String(req.body?.grant_id ?? ""));
    if (!g || g.revoked || g.resource !== String(req.body?.resource ?? "") || !sameOrigin(g.resource, client)) {
      res.json({ active: false });
      return;
    }
    lapseIfIdle(g); // SPEC §11.1 (v11)
    // v10: no per-answer max_age (v9 had one); `agent_policy_grant_max_age` in the metadata is the one place.
    // SPEC §5.1 (v11): `sub` is the person as this client sees them (pairwise: the site's sector), the value
    // the site asks for on its approval page and sends as CIBA's login_hint.
    res.json({ active: true, grant_id: g.id, sub: subFor(g.sub, client), act: { sub: g.agent }, cnf: { jkt: g.jkt }, resource: g.resource, authorization_details: g.details });
  });

  // CIBA-shaped back channel (OpenID CIBA §7.1, heavily simplified: no client registration or
  // authentication, and the site polls this endpoint instead of the token endpoint).
  app.post("/bc-authorize", async (req, res) => {
    const client = await authenticateClient(req.body);
    if (!client || client !== (req.body as ConfirmRequest).client_id) return void invalidClient(res);
    const body = req.body as ConfirmRequest;
    const id = randomUUID();
    const entry: { status: ConfirmStatus; req: ConfirmRequest; choice?: string } = { status: "pending", req: body };
    confirmations.set(id, entry);
    const choices = body.authorization_details?.[0]?.display?.choices;
    opts.approve(body, opts.name).then(
      (answer) => {
        if (entry.status === "cancelled") return; // SPEC §5.5: withdrawn; a late answer does nothing
        // SPEC §11.4: on a card with choices, picking one is the approval.
        const choice = typeof answer === "string" ? answer : answer && choices?.length === 1 ? choices[0].offer_id : undefined;
        if (choices?.length && !choices.some((ch) => ch.offer_id === choice)) entry.status = "denied";
        else entry.status = answer ? "approved" : "denied";
        if (entry.status === "approved" && choice) entry.choice = choice;
      },
      () => {
        if (entry.status === "pending") entry.status = "denied";
      },
    );
    res.json({ auth_req_id: id, expires_in: 120 });
  });

  app.post("/bc-authorize/:id", async (req, res) => {
    const client = await authenticateClient(req.body);
    if (!client) return void invalidClient(res);
    const entry = confirmations.get(req.params.id);
    if (!entry || entry.req.client_id !== client) {
      res.status(404).json({ error: "unknown_auth_req_id" });
      return;
    }
    res.json({ status: entry.status, sub: entry.req.login_hint, ...(entry.choice ? { offer_id: entry.choice } : {}) });
  });

  // SPEC §5.5 (v8): the site withdraws a card (the agent cancelled its confirmation). Only the client that
  // asked may. A pending card leaves the person's app; from then on its status is `cancelled` and an answer
  // the person gives anyway (a stale screen) does nothing. A card already answered stays answered: the
  // site, which keeps its own record, has the last word.
  app.post("/bc-cancel", async (req, res) => {
    if (!cancelSupported) {
      res.status(404).end();
      return;
    }
    const client = await authenticateClient(req.body);
    if (!client) return void invalidClient(res);
    const entry = confirmations.get(String(req.body?.auth_req_id ?? ""));
    if (!entry || entry.req.client_id !== client) {
      res.status(404).json({ error: "unknown_auth_req_id" });
      return;
    }
    if (entry.status === "pending") {
      entry.status = "cancelled";
      opts.withdraw?.(entry.req, opts.name);
    }
    res.json({ status: entry.status });
  });

  // SPEC §7.3 (v9): the grant-change feed. One event type; each site gets only the grants whose resource is
  // on its origin (the subscription's principal is the site's client_id).
  const feed = opts.grantEvents;
  const sender: WebhookSender = async (r) => {
    try {
      const res = await (feed?.fetch ?? fetch)(r.url, { method: "POST", headers: r.headers, body: r.body, signal: r.signal });
      const body = await res.text();
      feed?.onDelivery?.(JSON.parse(r.body), res.status);
      return { status: res.status, body };
    } catch {
      feed?.onDelivery?.(JSON.parse(r.body), "network error");
      return { error: "connection_refused" };
    }
  };
  const feedStore = new InMemoryWebhookSubscriptionStore();
  const grantEvents = feed
    ? new EventsExtension({
        webhookTtlMs: 60 * 60_000,
        webhookSender: sender,
        webhookStore: feedStore,
        webhookRetryDelaysMs: [50, 200, 800],
        trustedOrigins: feed.trustedOrigins ?? [],
        getPrincipal: (ctx) => (ctx.http?.authInfo?.extra?.client as string | undefined) ?? null,
        onerror: () => {},
      })
    : undefined;
  const changed = grantEvents?.registerEvent(GRANT_CHANGED_EVENT, {
    emitOnly: true,
    replay: false,
    delivery: { poll: false, push: false },
    description: "A person changed or revoked a grant for a resource on your origin (SPEC §7.3)",
    payloadSchema: z.object({ grant_id: z.string(), resource: z.string(), change: z.enum(["permissions", "revoked"]), changed_at: z.string() }),
    match: (ctx, ev) => !!ctx.principal && sameOrigin(ev.data.resource, ctx.principal),
  });
  const emitting = new Set<Promise<unknown>>();
  function grantChanged(g: Grant, change: "permissions" | "revoked") {
    const p = (async () => changed?.emit({ eventId: `gc_${randomUUID().slice(0, 8)}`, data: { grant_id: g.id, resource: g.resource, change, changed_at: new Date(tokenClock.now()).toISOString() } }))().catch(() => {});
    emitting.add(p);
    void p.finally(() => emitting.delete(p));
    return p;
  }
  if (grantEvents) {
    const mcp = toNodeHandler(createMcpHandler(() => new McpServer({ name: `${opts.name} grant events`, version: "0.12.0" }, { extensions: [grantEvents] }), { legacy: "reject" }));
    app.all("/agent-policy/mcp", async (req, res) => {
      try {
        const token = (req.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        const { payload } = await jwtVerify(token, publicKey, { issuer: opts.issuer, audience: `${opts.issuer}/agent-policy/mcp` });
        (req as any).auth = { token, clientId: String(payload.sub), scopes: ["agent_policy.grant_events"], extra: { client: String(payload.sub) } };
      } catch {
        return void res.status(401).set("WWW-Authenticate", 'Bearer error="invalid_token"').json({ error: "invalid_token" });
      }
      await mcp(req, res, req.body);
    });
  }

  const controls: AuthServerControls = {
    setEvents(grantId, events) {
      const g = grants.get(grantId)!;
      g.details = g.details.map((d) => (d.type === "agent-policy" ? { ...d, events } : d));
      void grantChanged(g, "permissions");
    },
    setPermissions(grantId, change) {
      const g = grants.get(grantId)!;
      g.details = g.details.map((d) => (d.type === "agent-policy" ? { ...d, ...(change.actions ? { actions: change.actions } : {}), ...(change.limits ? { limits: change.limits } : {}) } : d));
      void grantChanged(g, "permissions");
    },
    setConfirmChannel(grantId, channel) {
      const g = grants.get(grantId)!;
      g.details = g.details.map((d) => {
        if (d.type !== "agent-policy") return d;
        const { confirm_channel: _, ...rest } = d;
        return channel ? { ...rest, confirm_channel: channel } : rest;
      });
      void grantChanged(g, "permissions");
    },
    lapseIdleGrants() {
      return [...grants.values()].filter((g) => lapseIfIdle(g)).map((g) => g.id);
    },
    setGrantStatusDown(down) {
      grantStatusDown = down;
    },
    setCancelSupported(supported) {
      cancelSupported = supported;
    },
    async loseFeedSubscriptions() {
      const ids: string[] = [];
      for await (const r of feedStore.listByName(GRANT_CHANGED_EVENT)) ids.push(r.id);
      for (const id of ids) await feedStore.delete(id);
    },
  };
  return Object.assign(app, { controls, settled: async () => {
    await Promise.all(emitting);
    await grantEvents?.settled();
  } });
}
