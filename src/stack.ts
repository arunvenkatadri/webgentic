// Starts the three parties on localhost (random ports): the fake authorization server, the agent
// operator's key directory, and the Example Air site. Used by the demo and the tests.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { JWK } from "jose";
import { createAuthServer, type AuthServerOptions } from "./auth-server.ts";
import { createOperatorApp } from "./operator.ts";
import { createSite, type SiteOptions } from "./site.ts";

/**
 * The agent operator's identity. Web Bot Auth requires `Signature-Agent` to be https, so the operator
 * is named by this https origin; the site's directory fetcher maps it to the local operator server
 * (the demo's only stand-in for DNS + TLS).
 */
export const OPERATOR_ORIGIN = "https://agents.example-operator.test";

async function listen(): Promise<{ server: Server; url: string }> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

export async function startStack(opts: Partial<Pick<AuthServerOptions, "consent" | "approve">> & Pick<SiteOptions, "unsigned"> = {}) {
  const as = await listen();
  const operator = await listen();
  const site = await listen();

  const operatorKeys: JWK[] = [];
  const authApp = await createAuthServer({
    issuer: as.url,
    consent: opts.consent ?? true,
    approve: opts.approve ?? (async () => true),
  });
  const s = createSite({
    origin: site.url,
    authServer: as.url,
    unsigned: opts.unsigned,
    fetchDirectory: async (url) => {
      const res = await fetch(url.replace(OPERATOR_ORIGIN, operator.url));
      if (!res.ok) throw new Error(`key directory ${url} returned ${res.status}`);
      return (await res.json()) as { keys: JWK[] };
    },
  });

  as.server.on("request", authApp);
  operator.server.on("request", createOperatorApp(() => operatorKeys));
  site.server.on("request", s.app);

  return {
    authUrl: as.url,
    operatorUrl: OPERATOR_ORIGIN,
    operatorLocalUrl: operator.url,
    siteUrl: site.url,
    site: s,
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
