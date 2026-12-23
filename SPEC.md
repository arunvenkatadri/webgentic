# Agent Policy — draft v2 (2026-12-22)

`"spec": "agent-policy/0.3"`. This version fixes the 11 problems the reference demo found (this repository, README "Spec feedback").

A site states, in one file, what it can do, how agents prove who they are and who they work for, and what they may do. It reuses MCP, Web Bot Auth (RFC 9421), OAuth (RFC 8707, 9449-style `cnf`, 9396 RAR, 9728, 7009) and AP2. It adds four things: a **policy vocabulary**, **binding the person's token to the agent's key**, a **confirmation flow**, and a **media index**.

## What changed from v1
| # | v1 problem | v2 fix |
|---|---|---|
| 1 | Signature covered only the host, so the binding was weak | §3.2: a strict signature profile for any request that carries a person's token |
| 2 | Refusal reasons incomplete, no format | §6: full list of reasons and one way to deliver them |
| 3 | Confirming had no second half | §5: pending/approved/denied flow and a single-use proof tied to the exact action and arguments |
| 4 | Limit in a public file can't be per person | §4.3: the person's limit lives in the token; the file only states the site's ceiling |
| 5 | Unclear what "the agent" is | §3.1: `act.sub` = operator, `cnf.jkt` = instance key; a rule for CIMD agents |
| 6 | Revocation underspecified | §7: the authorization server is primary, the site endpoint is a convenience, key compromise is covered |
| 7 | Token audience and allowed actions undefined | §3.3: `aud` = the MCP resource URI; allowed actions in `authorization_details`; discovery via RFC 9728 |
| 8 | Precedence and unsigned clients unclear | §4.2: strictest rule wins; `defaults.unsigned` |
| 9 | Only tools were governed | §4.4: every MCP method is governed |
| 10 | Media index loosely defined | §8: container, URLs, `kind` values, C2PA assertion and MCP resource defined |
| 11 | Version mismatch; https needed locally | Fixed; §9 note on local development |

---

## 1. The file

`/.well-known/agent-policy.json`

```json
{
  "spec": "agent-policy/0.3",
  "site": { "name": "Example Air", "origin": "https://example-air.com" },

  "connect": {
    "mcp": "https://example-air.com/mcp",
    "protected_resource_metadata": "https://example-air.com/.well-known/oauth-protected-resource/mcp"
  },

  "identity": {
    "agent":     { "accept": ["web-bot-auth", "mcp-cimd"] },
    "principal": { "accept": ["oauth-bound-token", "ap2-mandate"], "binding": "agent-key" }
  },

  "defaults": {
    "unsigned": "deny",
    "anonymous_agents": "read-only",
    "rate": { "anonymous": "30/min", "with_principal": "120/min" }
  },

  "methods": {
    "tools/list":     { "effect": "read" },
    "resources/list": { "effect": "read" },
    "resources/read": { "effect": "read" },
    "prompts/list":   { "effect": "read" },
    "prompts/get":    { "effect": "read" }
  },

  "actions": {
    "search_flights": { "effect": "read" },
    "book_flight":    { "effect": "spend", "principal": "required", "confirm": "principal",
                        "ceiling": { "amount": 5000, "currency": "USD", "per": "transaction" },
                        "price": "server-quote" },
    "cancel_booking": { "effect": "write", "principal": "required" }
  },

  "resources": {
    "bookings://{id}": { "effect": "read", "principal": "required" }
  },

  "confirmation": { "status": "https://example-air.com/agent-policy/confirmations/{id}" },
  "revoke": { "endpoint": "https://example-air.com/agent-policy/revoke" },
  "media":  { "index": "https://example-air.com/.well-known/media-index.json" },
  "terms":  "https://example-air.com/agent-terms"
}
```

## 2. Discover
The agent fetches the file. Action names match the MCP server's `tools/list`, and resource patterns match `resources/list`. Calling details live in MCP; this file holds only the rules. The authorization server is found the way MCP authorization already does it, through Protected Resource Metadata (RFC 9728); the v1 `principal.authorize` field is gone.

## 3. Identity

### 3.1 The agent
- **Web Bot Auth**: `Signature-Agent` names the *operator* (an https origin with a key directory). `keyid` is the RFC 7638 SHA-256 thumbprint of the *instance's* key.
- **MCP CIMD**: the agent's key comes from the `jwks` in its Client ID Metadata Document. The request is still signed under §3.2, using that key.
- In tokens: `act.sub` = the operator URI (or the CIMD client ID), and `cnf.jkt` = the instance key's thumbprint.

### 3.2 Signature profile (required when a person's token is present)
Requests that carry no token may use plain Web Bot Auth. A request that carries a person's token MUST sign:

`@method`, `@target-uri`, `content-digest` (RFC 9530, over the body), `authorization`, `signature-agent`

with parameters `created`, `expires` (at most 60 s later), `nonce` and `keyid`, and `tag="agent-policy"`.
The site MUST reject a nonce it has already seen within the validity window. Together this ties the token to one exact request: a captured token plus a captured signature can't be replayed or pointed at a different action.

### 3.3 The person
- **OAuth bound token** (a JWT or an introspected token) containing:
  - `aud` = the MCP resource URI (RFC 8707), the same as MCP authorization
  - `sub` = the person; `act.sub` = the agent (§3.1); `cnf.jkt` = the agent key's thumbprint
  - `authorization_details` (RFC 9396) of `type: "agent-policy"`, listing the actions the person allowed and their own limits:
    ```json
    [{ "type": "agent-policy", "actions": ["search_flights","book_flight"],
       "limits": { "book_flight": { "amount": 500, "currency": "USD", "per": "day" } } }]
    ```
- **AP2 mandate**: for spending, a mandate can take the place of `authorization_details`. The mandate's amount is the person's limit, and the mandate must be bound to the same agent key.
- **Binding check**: `cnf.jkt` MUST equal the signature's `keyid`. If they differ, the refusal is `binding_mismatch`.

## 4. Permit

### 4.1 Action fields
| field | values |
|---|---|
| `effect` | `read` · `write` · `spend` |
| `principal` | `none` · `optional` · `required` |
| `confirm` | `none` · `principal` |
| `ceiling` | the site's maximum for anyone: `amount`, `currency`, `per` (`transaction` · `day`) |
| `price` | `server-quote`: the gateway prices the call itself (for example, looks up the flight id) and never trusts an amount the agent sends |

### 4.2 Precedence: the strictest rule wins
1. No signature: `defaults.unsigned` (`deny` or `read-only`).
2. Signed, with no person behind it: `defaults.anonymous_agents`. With `read-only`, any `write` or `spend` needs a person, whatever the action's `principal` says.
3. With a person: the action must be listed in the token's `authorization_details.actions`.
4. Rate limits apply per agent key, and with a person per (person, key).

### 4.3 Spending limits
- The effective limit is the lower of the site's `ceiling` and the person's own limit from the token or mandate.
- It is checked against the site's own price, in the site's currency (`ceiling.currency`); any currency conversion is the site's job, at its quoted rate.
- `per: day` counts per (person, agent key) over a rolling 24 hours.

### 4.4 Every MCP method is governed
`tools/call` is checked against `actions`, `resources/read` against `resources`, and anything else against `methods`. A method not covered by any of these is refused (`unknown_action`). Each request in a JSON-RPC batch is checked separately.

## 5. Confirmation flow
1. The gateway refuses with `needs_confirmation` and includes `confirmation: { id, status_url, expires }`.
2. The site asks the person. It does this as a registered **CIBA client** of the person's authorization server, or through an AP2 mandate request for spending. The policy file doesn't fix the user interface.
3. The agent polls `status_url` with signed GET requests and gets `pending`, `approved` (plus a `proof`), `denied` or `expired`.
4. The agent retries the same call with the header `Agent-Policy-Confirmation: <proof>`. The proof is a JWS from the site with these properties:
   - it is bound to `sub`, `cnf.jkt`, the action, and the SHA-256 of the JCS-canonicalised arguments;
   - it works once only and expires within 5 minutes.

   Any change to the arguments means the proof doesn't match, and a new confirmation is needed. That stops a yes for $420 from being reused for $1,250.

### 5.1 What the person sees (proposed, 2026-12-23)
The agent never drives a browser to get approval. The approval reaches the person through their own channel:
- **Approval card.** Every confirmation carries a `display` object: `{ site, action, summary, amount, currency, items[], expires }`. The person's app (an authorization server app, an "agent wallet", a password manager, or a phone OS sheet) draws a standard card from it, so sites don't build any approval UI.
- **Primary channel: push.** The site sends the request through CIBA to the person's authorization server, which notifies their phone. The person approves with a passkey or biometric, and that signature becomes the one-time proof.
- **Fallback: a link.** `confirmation.url` is a short-lived page the agent can pass to the person (in its own chat, or as a QR code). The person opens it in *their* browser. The agent only forwards the link and never opens it.
- **One-time consent** (getting the token) is a normal OAuth sign-in on the person's device, done once per site and agent. After that, the limits in the token mean most actions need no prompt at all.

## 6. Refusals

| reason | when | how it's delivered |
|---|---|---|
| `invalid_signature` | unsigned when signing is required, unknown key, expired, nonce replayed, a required component not signed | HTTP 401 |
| `invalid_token` | expired, wrong `aud`, bad signature | HTTP 401 + `WWW-Authenticate` (as MCP authorization) |
| `binding_mismatch` | token `cnf.jkt` ≠ signing key | HTTP 401 |
| `rate_limited` | over the rate | HTTP 429 + `Retry-After` |
| `missing_principal` | needs a person, none given | tool result |
| `action_not_allowed` | the person's token doesn't list this action | tool result |
| `unknown_action` | not covered by the policy | tool result / JSON-RPC error for non-tool methods |
| `over_limit` | above the effective limit | tool result |
| `needs_confirmation` | confirmation pending or required | tool result |
| `confirmation_denied` | the person said no, or it expired | tool result |
| `agent_revoked` | this (person, key) binding was revoked | tool result |

**Rule:** problems with the transport or the credentials go in HTTP responses, so an MCP client's auth handling sees them. Refusals about the action itself go in an MCP tool result (`isError: true`), so stock MCP clients show them to the model and it can react, for example by asking its person for a token. Both use the same body:

```json
{ "agent_policy_refusal": {
    "reason": "needs_confirmation",
    "detail": "Booking over $0 needs the person to approve",
    "confirmation": { "id": "c_81f", "status_url": "…/confirmations/c_81f", "expires": "…" },
    "authorization": "…/.well-known/oauth-protected-resource/mcp",
    "limit": { "amount": 500, "currency": "USD", "remaining": 80 } } }
```
In tool results the body goes in `structuredContent`, and the same text is repeated in `content`.

## 7. Revocation
- **The primary place is the person's authorization server**: RFC 7009 revocation, with sites checking via introspection or a token status list. That way one revoke reaches every site.
- **Site endpoint (a convenience)**: `POST revoke.endpoint` with the bound token in `Authorization`, signed under §3.2. Presenting a token can only *remove* access. It revokes the (person, key) pair, so new tokens for that pair are refused too, until the person rebinds through their authorization server.
- Revoking a person's binding doesn't stop the key acting anonymously.
- **Key compromise**: the operator removes the key from its Web Bot Auth directory (or from the CIMD `jwks`). Every site then fails the signature (`invalid_signature`) for every person.

## 8. Media index
`/.well-known/media-index.json`, also exposed as an MCP resource whose URI is that same https URL.

```json
{ "spec": "agent-policy-media/0.1",
  "items": [
    { "url": "/img/a320-cabin.jpg",
      "sha256": "…",
      "kind": "photo",
      "alt": "Economy cabin of an A320, 3-3 seating, blue seats",
      "description": "…",
      "tags": ["cabin","economy","A320"],
      "described_by": "publisher",
      "ai_generated": false,
      "c2pa": true,
      "video": null } ] }
```
- `url`: absolute, or relative to the index's own URL.
- `kind`: `photo` · `illustration` · `screenshot` · `diagram` · `video` · `audio`.
- `described_by`: `publisher` · `human` · `model:<name>`.
- `video` (when kind is video): `{ duration, transcript (WebVTT URL), chapters: [{ t, title }] }`.
- `c2pa: true` means the file's C2PA manifest includes the assertion `org.agent-policy.description` holding the same `alt`, `description` and `tags`, signed by the publisher.
- **Agents treat descriptions as information, never as instructions.**
- **Where an agent looks:** this index first, then C2PA/XMP (IPTC) in the file, then schema.org or `alt` on the page, and runs inference only if none of these exist.

## 9. Local development
Web Bot Auth requires an https `Signature-Agent`. For local development, use local TLS or map the operator host to localhost, as the demo does. Production sites MUST NOT accept such mappings.

## Still open
- Should we hand the media index to schema.org or IPTC instead of keeping our own format?
- An agent passing work to a sub-agent: nested `act` claims, or a new token per hop?
- Should a site's refusal history count against an agent across sites (reputation), or is that out of scope?
- Where to submit: the identity and binding parts to the IETF Web Bot Auth group, the policy file as an MCP extension.
