// A tiny FAKE authorization server (SPEC.md §3 and §4 `confirm`).
//
// - POST /oauth/authorize : issues the person's token for one agent key. There is no real login:
//   the `consent` option (a CLI flag in the demo) stands in for the person clicking "Allow".
//   The token is a JWT with an actor claim (`act`, RFC 8693) naming the agent and a confirmation
//   claim (`cnf.jkt`, as in DPoP/RFC 9449) holding the thumbprint of the agent's Web Bot Auth key.
// - POST /bc-authorize, GET /bc-authorize/:id : a CIBA-shaped back channel the site uses to ask the
//   person to confirm an action. `approve` decides (auto-approve, or a CLI prompt in the demo).
// - GET /jwks.json : the AS signing key, so the site can verify tokens.
import express from "express";
import { randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair, type JWK } from "jose";

export interface ConfirmRequest {
  sub: string;
  agent: string;
  binding_message: string;
  details: unknown;
}

export interface AuthServerOptions {
  issuer: string;
  /** Stand-in for the person's consent screen. */
  consent: boolean;
  /** Stand-in for the person's phone buzzing with "Approve this booking?". */
  approve: (req: ConfirmRequest) => Promise<boolean>;
}

export async function createAuthServer(opts: AuthServerOptions) {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid: "as-1", alg: "EdDSA", use: "sig" };
  const confirmations = new Map<string, { status: "pending" | "approved" | "denied"; req: ConfirmRequest }>();

  const app = express();
  app.use(express.json());

  app.get("/jwks.json", (_req, res) => {
    res.json({ keys: [publicJwk] });
  });

  // Simplified grant: { user, audience, agent: { id, jkt } } -> key-bound access token.
  // A real deployment would use the authorization-code flow (or token exchange) with
  // requested_actor / actor_token from draft-oauth-ai-agents-on-behalf-of-user.
  app.post("/oauth/authorize", async (req, res) => {
    const { user, audience, agent } = req.body ?? {};
    if (!user || !audience || !agent?.id || !agent?.jkt) {
      res.status(400).json({ error: "invalid_request" });
      return;
    }
    if (!opts.consent) {
      res.status(403).json({ error: "access_denied", error_description: "the person did not consent" });
      return;
    }
    const token = await new SignJWT({
      act: { sub: agent.id }, // the agent acting for the person
      cnf: { jkt: agent.jkt }, // binding: only valid on requests signed by this key
    })
      .setProtectedHeader({ alg: "EdDSA", kid: publicJwk.kid, typ: "at+jwt" })
      .setIssuer(opts.issuer)
      .setSubject(user)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("15m")
      .setJti(randomUUID())
      .sign(privateKey);
    res.json({ access_token: token, token_type: "Bearer", expires_in: 900 });
  });

  // CIBA-shaped back-channel confirmation (OpenID CIBA §7.1, heavily simplified; the site is
  // not authenticated here because everything runs on localhost).
  app.post("/bc-authorize", (req, res) => {
    const body = req.body as ConfirmRequest;
    const id = randomUUID();
    const entry = { status: "pending" as const, req: body } as { status: "pending" | "approved" | "denied"; req: ConfirmRequest };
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
    res.json({ status: entry.status, sub: entry.req.sub });
  });

  return app;
}
