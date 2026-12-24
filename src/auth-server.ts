// A tiny FAKE authorization server (SPEC.md §3.3, §5.5, §7, §10). The demo runs two of them:
//
// - "Acme ID", a person's own general-purpose AS, on its own port.
// - Example Air's loyalty sign-in ("Sign in with Example Air", SPEC §10), mounted on the site's own origin,
//   so its issuer is `members.issuer`. Only it may put a `membership` claim in tokens the site honours.
//
// - GET  /.well-known/oauth-authorization-server : RFC 8414 metadata (found via the site's RFC 9728 PRM).
// - POST /oauth/token      : issues the person's token for one agent key. No real login: the `consent`
//                            option (a CLI flag in the demo) stands in for the person clicking "Allow".
//                            Each consent creates a new grant (`grant_id`, SPEC §7). Sending `grant_id`
//                            instead re-issues a token from an existing grant (a stand-in for a refresh token).
// - POST /oauth/revoke     : RFC 7009. Revokes the token's whole grant (SPEC §7).
// - POST /oauth/introspect : RFC 7662, so sites can check a token (SPEC §7).
// - POST /oauth/grant-status : SPEC §7 grant status: is this grant still active? Asked by grant_id, not by
//                            token, so it keeps answering after every token from the grant has expired
//                            (sites run it before each event delivery, SPEC §11.1).
// - POST /bc-authorize, GET /bc-authorize/:id : a CIBA-shaped back channel (SPEC §5.5). `approve` stands in
//                            for the person's app drawing the card and the passkey tap. A card with
//                            `choices` (an event's offers, SPEC §11.4) is answered with the chosen offer_id.
// - GET  /jwks.json        : the AS signing key.
import express from "express";
import { randomUUID, createHash } from "node:crypto";
import { SignJWT, decodeJwt, exportJWK, generateKeyPair, type JWK } from "jose";
import type { AutoAcceptConditions } from "./policy.ts";
import { tokenClock } from "./clock.ts";

/**
 * SPEC §3.3, §11.1, §11.4: one event type the person wants. `inbox` is the private URL the agent made for
 * this grant at consent time; `auto_accept` names the actions the agent may accept without asking, each
 * with the conditions the person set.
 */
export interface EventSubscription {
  inbox: string;
  auto_accept?: Record<string, AutoAcceptConditions>;
}

/** RFC 9396 `authorization_details` entry of type `agent-policy` (SPEC §3.3). */
export interface AgentPolicyDetails {
  type: "agent-policy";
  actions: string[];
  limits?: Record<string, { amount: number; currency: string; per: "transaction" | "day" }>;
  /** SPEC §11.1: which event types the person wants, and which offers the agent may accept alone. */
  events?: Record<string, EventSubscription>;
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
  login_hint: string; // the person (`sub`)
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
}

type ConfirmStatus = "pending" | "approved" | "denied";

interface Grant {
  id: string;
  sub: string;
  agent: string;
  jkt: string;
  resource: string;
  details: AgentPolicyDetails[];
  revoked: boolean;
}

export async function createAuthServer(opts: AuthServerOptions) {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid: `${opts.name.toLowerCase().replace(/\W+/g, "-")}-1`, alg: "EdDSA", use: "sig" };
  const confirmations = new Map<string, { status: ConfirmStatus; req: ConfirmRequest; choice?: string }>();
  const grants = new Map<string, Grant>();
  const revokedTokens = new Set<string>(); // jti

  const app = express.Router();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: opts.issuer,
      token_endpoint: `${opts.issuer}/oauth/token`,
      revocation_endpoint: `${opts.issuer}/oauth/revoke`,
      introspection_endpoint: `${opts.issuer}/oauth/introspect`,
      agent_policy_grant_status_endpoint: `${opts.issuer}/oauth/grant-status`, // SPEC §7
      backchannel_authentication_endpoint: `${opts.issuer}/bc-authorize`,
      jwks_uri: `${opts.issuer}/jwks.json`,
      authorization_details_types_supported: ["agent-policy", "agent-policy-confirmation"],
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
        { program: opts.program ?? opts.name, id_hash: createHash("sha256").update(`${opts.issuer}|${g.sub}`).digest("base64url"), tier }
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
      .setSubject(g.sub)
      .setAudience(g.resource)
      .setIssuedAt(tokenClock.nowS())
      .setExpirationTime(tokenClock.nowS() + 900) // 15 minutes
      .setJti(randomUUID())
      .sign(privateKey);
  };

  // Simplified grant: { user, resource, authorization_details, agent: { id, jkt } } -> key-bound token.
  // A real deployment would use the authorization-code flow (or token exchange) with a consent screen
  // that shows the requested authorization_details, and refresh tokens instead of `grant_id`.
  app.post("/oauth/token", async (req, res) => {
    const { user, resource, authorization_details, agent, grant_id } = req.body ?? {};
    if (grant_id) {
      const g = grants.get(String(grant_id));
      if (!g || g.revoked) {
        res.status(400).json({ error: "invalid_grant", error_description: "the grant is unknown or revoked" });
        return;
      }
      res.json({ access_token: await mint(g), token_type: "Bearer", expires_in: 900, grant_id: g.id });
      return;
    }
    const details = authorization_details as AgentPolicyDetails[] | undefined;
    if (!user || !resource || !agent?.id || !agent?.jkt || !details?.some((d) => d.type === "agent-policy")) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    // SPEC §11.1: the agent sends a private inbox URL per grant; the AS keeps it in authorization_details.
    for (const d of details) {
      for (const [type, sub] of Object.entries(d.events ?? {})) {
        if (!/^https:\/\//.test(String(sub?.inbox))) {
          res.status(400).json({ error: "invalid_authorization_details", error_description: `events.${type} needs an https inbox` });
          return;
        }
      }
    }
    if (!opts.consent) {
      res.status(403).json({ error: "access_denied", error_description: "the person did not consent" });
      return;
    }
    // A new consent is a new grant: that is how a person "rebinds" after a revocation (SPEC §7).
    const g: Grant = { id: `g_${randomUUID().slice(0, 8)}`, sub: user, agent: agent.id, jkt: agent.jkt, resource, details, revoked: false };
    grants.set(g.id, g);
    res.json({ access_token: await mint(g), token_type: "Bearer", expires_in: 900, grant_id: g.id, authorization_details: details });
  });

  // RFC 7009. Anyone holding the token may revoke it: presenting it can only remove access.
  // SPEC §7: revocation applies to the grant, so every token from it stops working.
  app.post("/oauth/revoke", (req, res) => {
    try {
      const claims = decodeJwt(String(req.body?.token ?? ""));
      if (claims.jti) revokedTokens.add(claims.jti);
      const g = grants.get(String(claims.grant_id));
      if (g) g.revoked = true;
    } catch {
      // RFC 7009 §2.2: invalid tokens do not cause an error response
    }
    res.status(200).end();
  });

  // RFC 7662 (unauthenticated here because everything runs on localhost).
  app.post("/oauth/introspect", (req, res) => {
    let claims;
    try {
      claims = decodeJwt(String(req.body?.token ?? ""));
    } catch {
      res.json({ active: false });
      return;
    }
    const expired = (claims.exp ?? 0) * 1000 < tokenClock.now();
    const g = grants.get(String(claims.grant_id));
    const active = claims.iss === opts.issuer && !expired && !revokedTokens.has(String(claims.jti)) && !!g && !g.revoked;
    res.json(active ? { active, sub: claims.sub, cnf: claims.cnf, exp: claims.exp, grant_id: claims.grant_id } : { active: false });
  });

  // SPEC §7 grant status. Asked by grant_id, so it outlives every access token from the grant. It answers
  // only about grants for the asking resource (the site names its MCP resource URI; a real AS would also
  // authenticate the site as a client, as for RFC 7662 introspection). Unknown, revoked, or another
  // resource's grant: { active: false } and nothing else.
  app.post("/oauth/grant-status", (req, res) => {
    const g = grants.get(String(req.body?.grant_id ?? ""));
    if (!g || g.revoked || g.resource !== String(req.body?.resource ?? "")) {
      res.json({ active: false });
      return;
    }
    res.json({ active: true, grant_id: g.id, sub: g.sub, act: { sub: g.agent }, cnf: { jkt: g.jkt }, resource: g.resource });
  });

  // CIBA-shaped back channel (OpenID CIBA §7.1, heavily simplified: no client registration or
  // authentication, and the site polls this endpoint instead of the token endpoint).
  app.post("/bc-authorize", (req, res) => {
    const body = req.body as ConfirmRequest;
    const id = randomUUID();
    const entry: { status: ConfirmStatus; req: ConfirmRequest; choice?: string } = { status: "pending", req: body };
    confirmations.set(id, entry);
    const choices = body.authorization_details?.[0]?.display?.choices;
    opts.approve(body, opts.name).then(
      (answer) => {
        // SPEC §11.4: on a card with choices, picking one is the approval.
        const choice = typeof answer === "string" ? answer : answer && choices?.length === 1 ? choices[0].offer_id : undefined;
        if (choices?.length && !choices.some((ch) => ch.offer_id === choice)) entry.status = "denied";
        else entry.status = answer ? "approved" : "denied";
        if (entry.status === "approved" && choice) entry.choice = choice;
      },
      () => (entry.status = "denied"),
    );
    res.json({ auth_req_id: id, expires_in: 120 });
  });

  app.get("/bc-authorize/:id", (req, res) => {
    const entry = confirmations.get(req.params.id);
    if (!entry) {
      res.status(404).json({ error: "unknown_auth_req_id" });
      return;
    }
    res.json({ status: entry.status, sub: entry.req.login_hint, ...(entry.choice ? { offer_id: entry.choice } : {}) });
  });

  return app;
}
