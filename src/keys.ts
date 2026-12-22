// Agent keys: Ed25519 JWKs. The Web Bot Auth `keyid` is the RFC 7638 JWK thumbprint, and the same
// thumbprint is what the person's token carries in `cnf.jkt` (SPEC.md §3, binding: "agent-key").
import { generateKeyPairSync, createHash } from "node:crypto";
import { calculateJwkThumbprint, type JWK } from "jose";

export interface AgentKey {
  privateJwk: JWK; // includes `d`; never leaves the agent
  publicJwk: JWK;
  jkt: string; // RFC 7638 SHA-256 thumbprint, base64url
}

export async function generateAgentKey(): Promise<AgentKey> {
  const { privateKey } = generateKeyPairSync("ed25519");
  const privateJwk = privateKey.export({ format: "jwk" }) as JWK;
  const { d: _d, ...publicJwk } = privateJwk;
  const jkt = await calculateJwkThumbprint(publicJwk, "sha256");
  return { privateJwk: { ...privateJwk, kid: jkt, alg: "EdDSA" }, publicJwk: { ...publicJwk, kid: jkt, alg: "EdDSA" }, jkt };
}

/** RFC 9530 Content-Digest for a request body. */
export function contentDigest(body: string | Uint8Array): string {
  return `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
