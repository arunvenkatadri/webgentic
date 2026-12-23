// The agent operator's origin. Web Bot Auth: the `Signature-Agent` header names this origin, and its
// key directory lives at /.well-known/http-message-signatures-directory (a JWKS). SPEC §11.1: the same
// directory advertises the agent's event inbox (`agent_inbox`), served here at POST /inbox.
//
// One inbox serves all of the operator's agent instances; it hands each delivery to the instance that
// holds the event's grant. The instance verifies the site's signature before it trusts anything.
import express from "express";
import { HTTP_MESSAGE_SIGNATURES_DIRECTORY, type RequestDescriptor } from "web-bot-auth";
import type { JWK } from "jose";

export interface InboxHandler {
  /** Returns the HTTP status to answer with. */
  receive(request: RequestDescriptor, rawBody: Uint8Array): Promise<number>;
}

export interface OperatorControls {
  /** Answer the next n deliveries with 503 without reading them (a flaky inbox). */
  failNext(n: number): void;
  /** Process the next delivery, then drop the connection before the 2xx reaches the site (a lost ack). */
  dropNextAck(): void;
}

export function createOperatorApp(publicOrigin: string, getKeys: () => JWK[], route: (grantId: string) => InboxHandler | undefined) {
  const app = express();
  let failures = 0;
  let dropAck = false;

  app.get(HTTP_MESSAGE_SIGNATURES_DIRECTORY, (_req, res) => {
    // NOTE: the Web Bot Auth draft also asks for this response to be signed by the listed keys.
    // Omitted here to keep the demo small.
    res
      .type("application/http-message-signatures-directory+json")
      .send(JSON.stringify({ keys: getKeys(), agent_inbox: `${publicOrigin}/inbox` }));
  });

  app.post("/inbox", express.raw({ type: "*/*" }), async (req, res) => {
    if (failures > 0) {
      failures--;
      res.status(503).set("Retry-After", "1").end();
      return;
    }
    const raw = new Uint8Array(req.body instanceof Buffer ? req.body : Buffer.alloc(0));
    let grantId: string | undefined;
    try {
      grantId = JSON.parse(Buffer.from(raw).toString("utf8")).grant_id; // routing only; not trusted yet
    } catch {
      res.status(400).end();
      return;
    }
    const handler = grantId ? route(grantId) : undefined;
    if (!handler) {
      res.status(404).end();
      return;
    }
    const fields: { name: string; value: string }[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) fields.push({ name: req.rawHeaders[i], value: req.rawHeaders[i + 1] });
    // The site signed the public https URL; this server sits behind the (simulated) TLS front end.
    const status = await handler.receive({ kind: "request", method: req.method, targetUri: `${publicOrigin}${req.originalUrl}`, fields }, raw);
    if (dropAck) {
      dropAck = false;
      req.socket.destroy();
      return;
    }
    res.status(status).end();
  });

  const controls: OperatorControls = {
    failNext: (n) => (failures = n),
    dropNextAck: () => (dropAck = true),
  };
  return { app, controls };
}
