// The agent operator's origin. Web Bot Auth: the `Signature-Agent` header names this origin, and its
// key directory lives at /.well-known/http-message-signatures-directory (a JWKS).
//
// SPEC §11.1: inboxes are private, one per grant. An agent instance asks the operator for a new inbox
// URL when its person consents (`open`), and closes it when the person disconnects or the grant is
// revoked (`close`). The URL is unguessable and is the only routing: POST /inbox/{id} goes to the one
// agent instance that holds that grant, which verifies the site's signature before it trusts anything.
// A closed inbox answers 410 Gone; an id that never existed answers 404.
import express from "express";
import { randomBytes } from "node:crypto";
import { HTTP_MESSAGE_SIGNATURES_DIRECTORY, type RequestDescriptor } from "web-bot-auth";
import type { JWK } from "jose";

export interface InboxHandler {
  /** Returns the HTTP status to answer with. */
  receive(request: RequestDescriptor, rawBody: Uint8Array, inbox: string): Promise<number>;
}

/** What an agent instance uses to make and close its private inboxes. */
export interface Inboxes {
  open(handler: InboxHandler): string;
  close(url: string): void;
}

export interface OperatorControls {
  /** Answer the next n deliveries with 503 without reading them (a flaky inbox). */
  failNext(n: number): void;
  /** Process the next delivery, then drop the connection before the 2xx reaches the site (a lost ack). */
  dropNextAck(): void;
}

export function createOperatorApp(publicOrigin: string, getKeys: () => JWK[]) {
  const app = express();
  const open = new Map<string, InboxHandler>(); // inbox id -> agent instance
  const closed = new Set<string>();
  let failures = 0;
  let dropAck = false;

  app.get(HTTP_MESSAGE_SIGNATURES_DIRECTORY, (_req, res) => {
    // NOTE: the Web Bot Auth draft also asks for this response to be signed by the listed keys.
    // Omitted here to keep the demo small.
    // SPEC §3.2, §7: sites may cache this for max-age; a removed key stops working within that time.
    res.set("Cache-Control", "max-age=60").type("application/http-message-signatures-directory+json").send(JSON.stringify({ keys: getKeys() }));
  });

  app.post("/inbox/:id", express.raw({ type: "*/*" }), async (req, res) => {
    const id = String(req.params.id);
    if (closed.has(id)) {
      res.status(410).end(); // SPEC §11.1: the site MUST stop sending here
      return;
    }
    const handler = open.get(id);
    if (!handler) {
      res.status(404).end();
      return;
    }
    if (failures > 0) {
      failures--;
      res.status(503).set("Retry-After", "1").end();
      return;
    }
    const raw = new Uint8Array(req.body instanceof Buffer ? req.body : Buffer.alloc(0));
    const fields: { name: string; value: string }[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) fields.push({ name: req.rawHeaders[i], value: req.rawHeaders[i + 1] });
    // The site signed the public https URL; this server sits behind the (simulated) TLS front end.
    const url = `${publicOrigin}${req.originalUrl}`;
    const status = await handler.receive({ kind: "request", method: req.method, targetUri: url, fields }, raw, url);
    if (dropAck) {
      dropAck = false;
      req.socket.destroy();
      return;
    }
    res.status(status).end();
  });

  const inboxes: Inboxes = {
    open(handler) {
      const id = randomBytes(18).toString("base64url"); // unguessable: the URL is the capability
      open.set(id, handler);
      return `${publicOrigin}/inbox/${id}`;
    },
    close(url) {
      const id = new URL(url).pathname.split("/").pop()!;
      if (open.delete(id)) closed.add(id);
    },
  };
  const controls: OperatorControls = {
    failNext: (n) => (failures = n),
    dropNextAck: () => (dropAck = true),
  };
  return { app, controls, inboxes };
}
