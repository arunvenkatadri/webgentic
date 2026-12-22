// The agent operator's origin. Web Bot Auth: the `Signature-Agent` header names this origin, and its
// key directory lives at /.well-known/http-message-signatures-directory (a JWKS).
import express from "express";
import { HTTP_MESSAGE_SIGNATURES_DIRECTORY } from "web-bot-auth";
import type { JWK } from "jose";

export function createOperatorApp(getKeys: () => JWK[]) {
  const app = express();
  app.get(HTTP_MESSAGE_SIGNATURES_DIRECTORY, (_req, res) => {
    // NOTE: the Web Bot Auth draft also asks for this response to be signed by the listed keys.
    // Omitted here to keep the demo small.
    res.type("application/http-message-signatures-directory+json").send(JSON.stringify({ keys: getKeys() }));
  });
  return app;
}
