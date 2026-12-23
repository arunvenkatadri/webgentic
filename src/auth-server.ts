// A tiny FAKE authorization server: the person's AS (SPEC.md §3.3, §5, §7).
//
// - GET  /.well-known/oauth-authorization-server : RFC 8414 metadata (found via the site's RFC 9728 PRM).
// - POST /oauth/token      : issues the person's token for one agent key. No real login: the `consent`
//                            option (a CLI flag in the demo) stands in for the person clicking "Allow".
//                            JWT with `aud` = the MCP resource URI (RFC 8707), `act.sub` = the agent operator,
//                            `cnf.jkt` = the agent key thumbprint, and RFC 9396 `authorization_details`
//                            holding the actions the person allowed and their own limits.
// - POST /oauth/revoke     : RFC 7009. Revokes the token *and* the (person, key) grant behind it, so every
//                            site that introspects sees it at once (SPEC §7, the primary place).
// - POST /oauth/introspect : RFC 7662, so sites can check revocation.
// - POST /bc-authorize, GET /bc-authorize/:id : a CIBA-shaped back channel. The site is the CIBA client
//                            (SPEC §5 step 2); `approve` stands in for the person's phone.
// - GET  /jwks.json        : the AS signing key.
import express from "express";
import { randomUUID } from "node:crypto";
import { SignJWT, decodeJwt, exportJWK, generateKeyPair, type JWK } from "jose";

export interface AgentPolicyDetails {
  type: "agent-policy";
  actions: string[];
  limits?: Record<string, { amount: number; currency: string; per: "transaction" | "day" }>;
}

export interface ConfirmRequest {
  client_id: string; // the site, as a registered CIBA client
  login_hint: string; // the person (`sub`)
  agent: string;
  binding_message: string;
  /** SPEC §5.1 approval card, drawn by the person's app. */
  display: { site: string; action: string; summary: string; amount?: number; currency?: string; items: { name: string; value: unknown }[]; expires?: string };
}

export interface AuthServerOptions {
  issuer: string;
  /** Stand-in for the person's consent screen. */
  consent: boolean;
  /** Stand-in for the person's phone buzzing with "Approve this booking?". */
  approve: (req: ConfirmRequest) => Promise<boolean>;
}

type ConfirmStatus = "pending" | "approved" | "denied";

export async function createAuthServer(opts: AuthServerOptions) {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid: "as-1", alg: "EdDSA", use: "sig" };
  const confirmations = new Map<string, { status: ConfirmStatus; req: ConfirmRequest }>();
  const revokedTokens = new Set<string>(); // jti
  const revokedGrants = new Set<string>(); // `${sub} ${jkt}`, cleared when the person consents again (rebinds)

  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: opts.issuer,
      token_endpoint: `${opts.issuer}/oauth/token`,
      revocation_endpoint: `${opts.issuer}/oauth/revoke`,
      introspection_endpoint: `${opts.issuer}/oauth/introspect`,
      backchannel_authentication_endpoint: `${opts.issuer}/bc-authorize`,
      jwks_uri: `${opts.issuer}/jwks.json`,
      authorization_details_types_supported: ["agent-policy"],
    });
  });

  app.get("/jwks.json", (_req, res) => {
    res.json({ keys: [publicJwk] });
  });

  // Simplified grant: { user, resource, authorization_details, agent: { id, jkt } } -> key-bound token.
  // A real deployment would use the authorization-code flow (or token exchange) with a consent screen
  // that shows the requested authorization_details.
  app.post("/oauth/token", async (req, res) => {
    const { user, resource, authorization_details, agent } = req.body ?? {};
    const details = authorization_details as AgentPolicyDetails[] | undefined;
    if (!user || !resource || !agent?.id || !agent?.jkt || !details?.some((d) => d.type === "agent-policy")) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    if (!opts.consent) {
      res.status(403).json({ error: "access_denied", error_description: "the person did not consent" });
      return;
    }
    revokedGrants.delete(`${user} ${agent.jkt}`); // consenting again rebinds this key
    const token = await new SignJWT({
      act: { sub: agent.id }, // the agent acting for the person (SPEC §3.1: the operator)
      cnf: { jkt: agent.jkt }, // binding: only valid on requests signed by this key
      authorization_details: details,
    })
      .setProtectedHeader({ alg: "EdDSA", kid: publicJwk.kid, typ: "at+jwt" })
      .setIssuer(opts.issuer)
      .setSubject(user)
      .setAudience(resource)
      .setIssuedAt()
      .setExpirationTime("15m")
      .setJti(randomUUID())
      .sign(privateKey);
    res.json({ access_token: token, token_type: "Bearer", expires_in: 900, authorization_details: details });
  });

  // RFC 7009. Anyone holding the token may revoke it: presenting it can only remove access.
  app.post("/oauth/revoke", (req, res) => {
    try {
      const claims = decodeJwt(String(req.body?.token ?? ""));
      if (claims.jti) revokedTokens.add(claims.jti);
      const jkt = (claims.cnf as { jkt?: string } | undefined)?.jkt;
      if (claims.sub && jkt) revokedGrants.add(`${claims.sub} ${jkt}`);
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
    const jkt = (claims.cnf as { jkt?: string } | undefined)?.jkt;
    const expired = (claims.exp ?? 0) * 1000 < Date.now();
    const active = !expired && !revokedTokens.has(String(claims.jti)) && !revokedGrants.has(`${claims.sub} ${jkt}`);
    res.json(active ? { active, sub: claims.sub, cnf: claims.cnf, exp: claims.exp } : { active: false });
  });

  // CIBA-shaped back channel (OpenID CIBA §7.1, heavily simplified: no client authentication, and the
  // site polls this endpoint instead of the token endpoint).
  app.post("/bc-authorize", (req, res) => {
    const body = req.body as ConfirmRequest;
    const id = randomUUID();
    const entry: { status: ConfirmStatus; req: ConfirmRequest } = { status: "pending", req: body };
    confirmations.set(id, entry);
    opts.approve(body).then(
      (ok) => (entry.status = ok ? "approved" : "denied"),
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
    res.json({ status: entry.status, sub: entry.req.login_hint });
  });

  return app;
}
