// The agent operator's origin. Web Bot Auth: the `Signature-Agent` header names this origin, and its
// key directory lives at /.well-known/http-message-signatures-directory (a JWKS).
//
// SPEC §11.1: event receivers are private, one per grant. An agent instance asks the operator for a new
// receiver URL when its person consents (`open`), subscribes to the site's events there (the MCP Events
// extension's webhook delivery), and closes it when the person disconnects or the grant is revoked
// (`close`). The URL is unguessable and is the only routing: a POST to it goes to the one agent instance
// that holds that grant, which checks the Standard Webhooks signature with the secret it chose for that
// subscription before it trusts anything. Each receiver has its own host name (`<id>.inbox.<operator>`):
// the Events extension says endpoint challenges SHOULD be rate-limited per destination host. A closed receiver answers 410
// Gone; an id that never existed answers 404.
import express from "express";
import { randomBytes } from "node:crypto";
import { HTTP_MESSAGE_SIGNATURES_DIRECTORY } from "web-bot-auth";
import type { JWK } from "jose";

export interface InboxHandler {
  /** One webhook request, as the public URL received it. */
  receive(request: Request, inbox: string): Promise<Response>;
}

/** What an agent instance uses to make and close its private receivers. */
export interface Inboxes {
  open(handler: InboxHandler): string;
  close(url: string): void;
}

export interface OperatorControls {
  /** Answer the next n event deliveries with 503 without reading them (a flaky receiver). */
  failNext(n: number): void;
  /** Process the next event delivery, then drop the connection before the 2xx reaches the site (a lost ack). */
  dropNextAck(): void;
}

/** `https://<id>.inbox.agents.example-operator.test/` → the local path `/inbox/<id>`. */
export function inboxPath(url: string, publicOrigin: string): string | undefined {
  const u = new URL(url);
  const suffix = `.inbox.${new URL(publicOrigin).host}`;
  return u.host.endsWith(suffix) ? `/inbox/${u.host.slice(0, -suffix.length)}${u.pathname === "/" ? "" : u.pathname}` : undefined;
}

export function createOperatorApp(publicOrigin: string, getKeys: () => JWK[]) {
  const app = express();
  const open = new Map<string, InboxHandler>(); // receiver id -> agent instance
  const closed = new Set<string>();
  let failures = 0;
  let dropAck = false;
  const publicUrl = (id: string) => `https://${id}.inbox.${new URL(publicOrigin).host}/`;

  app.get(HTTP_MESSAGE_SIGNATURES_DIRECTORY, (_req, res) => {
    // NOTE: the Web Bot Auth draft also asks for this response to be signed by the listed keys.
    // Omitted here to keep the demo small.
    // SPEC §3.2, §7: sites may cache this for max-age; a removed key stops working within that time.
    res.set("Cache-Control", "max-age=60").type("application/http-message-signatures-directory+json").send(JSON.stringify({ keys: getKeys() }));
  });

  app.post("/inbox/:id", express.raw({ type: "*/*" }), async (req, res) => {
    const id = String(req.params.id);
    if (closed.has(id)) {
      res.status(410).end(); // SPEC §11.1: closed; SEP-3415 drops that delivery (v10: the subscription stays until the agent unsubscribes)
      return;
    }
    const handler = open.get(id);
    if (!handler) {
      res.status(404).end();
      return;
    }
    const raw = req.body instanceof Buffer ? req.body : Buffer.alloc(0);
    let kind: unknown;
    try {
      kind = JSON.parse(raw.toString("utf8"))?.type;
    } catch {}
    const isEvent = kind !== "verification" && kind !== "gap" && kind !== "terminated";
    if (isEvent && failures > 0) {
      failures--;
      res.status(503).set("Retry-After", "1").end();
      return;
    }
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    // The site signed for the public https URL; this server sits behind the (simulated) TLS front end.
    const url = publicUrl(id);
    const answer = await handler.receive(new Request(url, { method: "POST", headers, body: raw }), url);
    if (isEvent && dropAck) {
      dropAck = false;
      req.socket.destroy();
      return;
    }
    res.status(answer.status).set(Object.fromEntries(answer.headers)).send(Buffer.from(await answer.arrayBuffer()));
  });

  const inboxes: Inboxes = {
    open(handler) {
      const id = randomBytes(16).toString("hex"); // unguessable: the URL is the capability
      open.set(id, handler);
      return publicUrl(id);
    },
    close(url) {
      const id = new URL(url).host.split(".")[0];
      if (open.delete(id)) closed.add(id);
    },
  };
  const controls: OperatorControls = {
    failNext: (n) => (failures = n),
    dropNextAck: () => (dropAck = true),
  };
  return { app, controls, inboxes };
}
