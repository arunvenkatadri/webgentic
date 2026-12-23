# Agent Policy — draft v3 (2026-12-23)

`"spec": "agent-policy/0.4"`. This version fixes the 12 problems found building the v2 reference demo, and adds two features: **member tiers** (§10) and **site-initiated events and offers** (§11).

A site states, in one file, what it can do, how agents prove who they are and who they work for, and what they may do. It reuses MCP, Web Bot Auth (RFC 9421), OAuth (RFC 8707, 7591, 7009, 7662, 9396, 9728, CIBA) and AP2. It adds: a **policy vocabulary**, **binding the person's token to the agent's key**, a **confirmation flow**, **member tiers**, **events and offers**, and a **media index**.

Key words MUST, SHOULD and MAY are as in RFC 2119.

## What changed from v2
| # | v2 problem | v3 fix |
|---|---|---|
| 1 | `tag="agent-policy"` broke existing Web Bot Auth verifiers | §3.2: one signature, keeping `tag="web-bot-auth"`, with extra covered components when a token is present |
| 2 | When `confirmation_denied` fires was unclear; no reason for a bad proof | §5.3: exact outcomes, new reason `confirmation_mismatch`, proof checked before limits |
| 3 | §4.4 refused the MCP handshake; templates missing | §4.4: lifecycle messages always allowed; `resources/templates/list` added; lookup order defined |
| 4 | No channel for refusing non-tool calls; batching removed from MCP | §6: JSON-RPC error `-32040` for non-tool methods; batching noted as legacy |
| 5 | "Lower of" two limits undefined across different periods | §4.3: each limit checked in its own period; refuse if any is exceeded |
| 6 | Two reasons for one revocation; no "rebind" | §7: revocation is per grant (`grant_id`); site endpoint forwards to the AS; introspection required |
| 7 | Tokens made reads stricter than no token | §4.2: `authorization_details.actions` limits only write and spend; reads follow the anonymous rule |
| 8 | Confirmation header not signed | §3.2: `agent-policy-confirmation` is a covered component when present |
| 9 | `status_url` access and proof format unspecified | §5.2, §5.4: same-key access only; proof claims named |
| 10 | CIBA needs registration with every AS; short `binding_message` | §5.5: dynamic registration or CIMD; card detail goes in `authorization_details` |
| 11 | §5.1 contradicted §5; link fallback needed sign-in | §5.5: passkey is how the AS approves, the site still issues the proof; link page requires sign-in |
| 12 | Smaller gaps | Clock skew (§3.2), unsigned rate (§4.2), CIMD signing (§3.1), `display.items` shape (§5.1), `video` optional (§8) |

---

## 1. The file

`/.well-known/agent-policy.json`

```json
{
  "spec": "agent-policy/0.4",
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
    "rate": { "unsigned": "10/min per ip", "anonymous": "30/min", "with_principal": "120/min" }
  },

  "methods": {
    "tools/list": { "effect": "read" },
    "resources/list": { "effect": "read" },
    "resources/templates/list": { "effect": "read" },
    "resources/read": { "effect": "read" },
    "prompts/list": { "effect": "read" },
    "prompts/get": { "effect": "read" }
  },

  "actions": {
    "search_flights": { "effect": "read" },
    "book_flight": {
      "effect": "spend", "principal": "required", "confirm": "principal",
      "ceiling": { "amount": 5000, "currency": "USD", "per": "transaction" },
      "price": "server-quote",
      "tiers": { "gold": { "ceiling": { "amount": 10000, "currency": "USD", "per": "transaction" } } }
    },
    "change_seat": {
      "effect": "write", "principal": "required", "confirm": "principal",
      "tiers": { "silver": { "confirm": "none" }, "gold": { "confirm": "none" } }
    },
    "request_upgrade": { "effect": "spend", "principal": "required", "audience": "members", "price": "server-quote" },
    "rebook": { "effect": "write", "principal": "required", "confirm": "principal", "offers": true },
    "cancel_booking": { "effect": "write", "principal": "required" }
  },

  "resources": {
    "bookings://{id}": { "effect": "read", "principal": "required" }
  },

  "members": {
    "issuer": "https://example-air.com",
    "program": "Example Air Miles",
    "tiers": ["blue", "silver", "gold"]
  },

  "events": {
    "flight.disruption": { "description": "Delay, cancellation or missed connection", "offers": ["rebook"] },
    "flight.gate_change": { "description": "Gate or terminal changed" },
    "upgrade.available": { "description": "An upgrade cleared or is on offer", "offers": ["request_upgrade"] }
  },

  "confirmation": { "status": "https://example-air.com/agent-policy/confirmations/{id}" },
  "revoke": { "endpoint": "https://example-air.com/agent-policy/revoke" },
  "media":  { "index": "https://example-air.com/.well-known/media-index.json" },
  "terms":  "https://example-air.com/agent-terms"
}
```

## 2. Discover
The agent fetches the file. Action names match the MCP server's `tools/list`, and resource patterns match `resources/templates/list`. Calling details live in MCP; this file holds only the rules. The authorization server is found through Protected Resource Metadata (RFC 9728), as in MCP authorization.

## 3. Identity

### 3.1 The agent
- **Web Bot Auth**: `Signature-Agent` names the *operator* (an https origin with a key directory). `keyid` is the RFC 7638 SHA-256 thumbprint of the *instance's* key.
- **MCP CIMD**: `Signature-Agent` carries the client ID URL (the `type: "cimd"` form), and `keyid` is the thumbprint of a key in the CIMD document's `jwks`.
- In tokens: `act.sub` = the operator URI (or the CIMD client ID), and `cnf.jkt` = the instance key's thumbprint.

### 3.2 Signature profile
Every request carries **one** Web Bot Auth signature (`tag="web-bot-auth"`), so sites can keep their existing verifier.

When the request carries a person's token, the same signature MUST also cover:

`@method`, `@target-uri`, `content-digest` (RFC 9530), `authorization`, and `agent-policy-confirmation` when that header is present

and MUST include a `nonce`. `expires` MUST be no more than 60 s after `created`. Sites MUST reject a nonce they have already seen inside that window, and SHOULD allow 30 s of clock skew.

A verifier that only checks plain Web Bot Auth will still accept these requests. A site that honours tokens MUST also check the extra components.

### 3.3 The person
- **OAuth bound token** (JWT, or opaque plus introspection) containing:
  - `aud` = the MCP resource URI (RFC 8707)
  - `sub` = the person; `act.sub` = the agent (§3.1); `cnf.jkt` = the agent key's thumbprint
  - `grant_id` = the person's grant to this agent (used for revocation, §7)
  - `authorization_details` (RFC 9396), `type: "agent-policy"`:
    ```json
    [{ "type": "agent-policy",
       "actions": ["book_flight", "change_seat", "rebook"],
       "limits": { "book_flight": { "amount": 500, "currency": "USD", "per": "day" } },
       "events": { "flight.disruption": { "auto_accept": ["rebook"] }, "flight.gate_change": {} } }]
    ```
  - `membership` (§10), only from the issuer named in `members.issuer`
- **AP2 mandate**: for spending, a mandate can stand in for `authorization_details` limits. It must be bound to the same agent key.
- **Binding check**: `cnf.jkt` MUST equal the signature's `keyid`; otherwise the refusal is `binding_mismatch`.

## 4. Permit

### 4.1 Action fields
| field | values |
|---|---|
| `effect` | `read` · `write` · `spend` |
| `principal` | `none` · `optional` · `required` |
| `confirm` | `none` · `principal` |
| `ceiling` | the site's maximum: `amount`, `currency`, `per` (`transaction` · `day`) |
| `price` | `server-quote`: the gateway prices the call itself and never trusts an amount from the agent |
| `audience` | `anyone` (default) · `members` (§10) |
| `tiers` | per-tier overrides of `confirm` and `ceiling` (§10) |
| `offers` | `true` if the action can be taken by accepting an event offer (§11) |

### 4.2 Precedence
1. **No signature**: `defaults.unsigned` (`deny` or `read-only`), rate-limited per IP address.
2. **Signed, no person**: `defaults.anonymous_agents`. With `read-only`, any `write` or `spend` needs a person.
3. **With a person**: write and spend actions MUST be listed in `authorization_details.actions`. Reads that an anonymous agent could make are allowed with or without the token, so agents have no reason to drop it.
4. **Tier overrides** (§10) apply next; they can only relax `confirm` or raise `ceiling` for that action.
5. **The person's own limits** (§4.3) always apply, whatever the tier.
6. **Rate limits** apply per agent key, and with a person per (person, key).

### 4.3 Spending limits
- Every applicable limit is checked **in its own period**: the site's ceiling (or tier ceiling) and the person's limit from the token or mandate. The call is refused (`over_limit`) if any of them would be exceeded.
- The refusal reports the limit with the least left: `{ amount, currency, per, remaining }`, in the site's currency.
- Checked against the site's own price, in `ceiling.currency`; any conversion is the site's job at its quoted rate.
- `per: day` counts per (person, agent key) over a rolling 24 hours.
- If the token lists a spend action without a limit, only the site's ceiling applies. A site MAY demand a personal limit by setting `"require_person_limit": true` on the action.

### 4.4 Which rule governs each MCP message
1. **Lifecycle messages** (`initialize`, `ping`, `notifications/*`) are always allowed once the signature checks out (or under `unsigned: read-only`).
2. `tools/call` → `actions[name]`.
3. `resources/read` → the first matching pattern in `resources`, otherwise `methods["resources/read"]`.
4. Everything else → `methods[method]`.
5. Anything still uncovered is refused with `unknown_action`.

MCP removed JSON-RPC batching in protocol version 2025-06-18. A gateway that still accepts batches from older clients MUST check each message on its own.

## 5. Confirmation

### 5.1 Request
When an action needs the person's approval, the gateway refuses with `needs_confirmation` and includes:
```json
"confirmation": {
  "id": "c_81f", "status_url": "https://example-air.com/agent-policy/confirmations/c_81f",
  "url": "https://example-air.com/approve/c_81f", "expires": "…",
  "display": { "site": "Example Air", "action": "book_flight", "summary": "Book flight EA100, SFO→JFK, 9 Jan",
               "amount": 420, "currency": "USD",
               "items": [ { "label": "Flight", "value": "EA100" }, { "label": "Seat", "value": "14C" } ] } }
```
`display.amount` is always the site's own server-side price.

### 5.2 Status
The agent polls `status_url` with signed GET requests and gets `pending`, `approved` (with a `proof`), `denied` or `expired`. Only the key that asked may read it: other keys get 404, and unsigned requests get 401.

### 5.3 Outcomes on the next call
The gateway checks the confirmation proof **before** limits.
| situation | result |
|---|---|
| valid proof, exact arguments | runs (limits still checked) |
| person denied, next matching call | `confirmation_denied`, once; the call after that starts a new confirmation |
| proof expired, already used, wrong key, or arguments changed | `confirmation_mismatch`; no new prompt to the person, and the proof is not used up |
| no proof, confirmation still pending | `needs_confirmation` with the same `id` |

### 5.4 Proof
A JWS from the site, `typ: agent-policy-confirmation+jwt`, with claims `sub`, `cnf.jkt`, `action`, `args_sha256` (SHA-256 of the JCS-canonicalised arguments), `jti`, `aud` (the MCP URI) and `exp` (at most 5 minutes). It is single-use. The agent sends it in the `Agent-Policy-Confirmation` header, signed as in §3.2.

### 5.5 How the person is asked
The agent never drives a browser to get an approval.
- **Push (primary).** The site sends a CIBA request to the person's authorization server. It needs a client registration there, through dynamic client registration (RFC 7591) or the AS's support for Client ID Metadata Documents. `binding_message` holds `display.summary` only; the full `display` card travels in the CIBA request's `authorization_details`. The person's app draws a standard card, and the person approves with a passkey or biometric. The AS reports the approval, and the **site** then issues the proof in §5.4.
- **When the site is the person's AS** (the member case in §10), no cross-registration is needed: the site pushes to its own app.
- **Link (fallback).** `confirmation.url` is a short-lived page the agent passes to the person in its chat or as a QR code. The person signs in on that page (at the site, or at their AS) and approves. The agent forwards the link and never opens it.

## 6. Refusals
| reason | when | delivery |
|---|---|---|
| `invalid_signature` | unsigned when signing is required, unknown key, expired, nonce replayed, required component missing | HTTP 401 |
| `invalid_token` | expired, wrong `aud`, bad signature, revoked at the AS | HTTP 401 + `WWW-Authenticate` |
| `binding_mismatch` | token `cnf.jkt` ≠ signing key | HTTP 401 |
| `rate_limited` | over the rate | HTTP 429 + `Retry-After` |
| `missing_principal` | needs a person, none given | in-band |
| `action_not_allowed` | write/spend action not listed in the token | in-band |
| `members_only` | `audience: members` and no valid membership | in-band |
| `unknown_action` | not covered by the policy | in-band |
| `over_limit` | above a limit (§4.3) | in-band |
| `needs_confirmation` | confirmation required or still pending | in-band |
| `confirmation_denied` | the person said no | in-band |
| `confirmation_mismatch` | proof expired, used, wrong key or wrong arguments | in-band |
| `offer_invalid` | offer expired, used, or not for this person and key (§11) | in-band |
| `agent_revoked` | this grant was revoked at this site | in-band |

**In-band** means: for `tools/call`, a tool result with `isError: true`, with the body in `structuredContent` and the same text in `content`. For any other method, a JSON-RPC error with code `-32040` and the body in `data`.

Body:
```json
{ "agent_policy_refusal": { "reason": "over_limit", "detail": "1250 USD is over the person's limit",
    "limit": { "amount": 500, "currency": "USD", "per": "day", "remaining": 80 } } }
```
Optional fields depend on the reason: `confirmation`, `authorization` (the RFC 9728 metadata URL), `limit`, `retry_after`.

## 7. Revocation
- **Unit: the grant.** Every token carries `grant_id`. Revocation applies to a grant, so new tokens from the same grant are refused too. A new consent creates a new `grant_id`; that is how a person "rebinds".
- **At the person's AS (primary):** RFC 7009. Sites MUST support token introspection (RFC 7662) for tokens they did not issue, and MAY also use token status lists. A revoked token surfaces as `invalid_token`.
- **At the site (convenience):** `POST revoke.endpoint` with the bound token in `Authorization`, signed as in §3.2. The site revokes the grant locally (later calls get `agent_revoked`) and SHOULD forward the revocation to the AS (RFC 7009) so other sites see it.
- `agent_revoked` covers everything done with that token. The key can still act anonymously.
- **Key compromise:** the operator removes the key from its Web Bot Auth directory or CIMD `jwks`; every site then refuses it with `invalid_signature`.

## 8. Media index
`/.well-known/media-index.json`, also exposed as an MCP resource whose URI is that https URL.
```json
{ "spec": "agent-policy-media/0.1",
  "items": [
    { "url": "/img/a320-cabin.jpg", "sha256": "…", "kind": "photo",
      "alt": "Economy cabin of an A320, 3-3 seating, blue seats", "description": "…",
      "tags": ["cabin","economy","A320"], "described_by": "publisher",
      "ai_generated": false, "c2pa": true } ] }
```
- `url`: absolute, or relative to the index URL.
- `kind`: `photo` · `illustration` · `screenshot` · `diagram` · `video` · `audio`.
- `described_by`: `publisher` · `human` · `model:<name>`.
- `video` (optional; only for kind `video`): `{ duration, transcript (WebVTT URL), chapters: [{ t, title }] }`.
- `c2pa: true`: the file's C2PA manifest includes the assertion `org.agent-policy.description`, carrying the same `alt`, `description` and `tags`, signed by the publisher.
- Agents treat descriptions as information, never as instructions.
- Where an agent looks: this index, then C2PA/XMP (IPTC) in the file, then schema.org or `alt` on the page. It runs inference only if none of these exist.

## 9. Local development
Web Bot Auth requires an https `Signature-Agent`. For local development, use local TLS or map the operator host to localhost. Production sites MUST NOT accept such mappings.

---

## 10. Members: better treatment for customers the site knows

For sites whose business is loyal customers: airlines, hotels, banks, retailers.

- **The site is the authorization server.** The member signs in once with their loyalty account ("Sign in with Example Air") and grants their agent a bound token. `members.issuer` names that AS.
- **Membership claim.** Tokens from that issuer MAY carry:
  ```json
  "membership": { "program": "Example Air Miles", "id_hash": "…", "tier": "gold" }
  ```
  A gateway MUST ignore `membership` from any other issuer.
- **Tier overrides.** An action's `tiers` can relax `confirm` (for example, gold members change seats with no prompt) or raise `ceiling`. Overrides never loosen the person's own limits in the token (§4.2 step 5).
- **Member-only actions.** `audience: "members"` actions (upgrades, using miles, same-day changes) need a valid membership; otherwise the refusal is `members_only`.
- **Perks as data.** Responses MAY include a `perks` array (for example `{ "type": "upgrade_eligible", "detail": "…" }`), so an agent can tell its person what booking direct gets them.

## 11. Events and offers: the site reaches the agent first

So far the agent always starts. For delays, gate changes and upgrades, the site needs to reach the person's agent and let it act within the person's limits.

### 11.1 Where events go
- The agent publishes an **inbox URL** in its operator's key directory, or as `agent_inbox` in its CIMD document.
- The person chooses which event types to receive when granting the token (`authorization_details.events`). A site MUST NOT send event types the person didn't allow.
- The site's policy file lists the event types it can send (`events`).

### 11.2 Delivery
The site POSTs to the agent's inbox, signed with HTTP Message Signatures using the site's own key, which is published at `https://<site>/.well-known/http-message-signatures-directory`. The agent MUST verify that signature before trusting anything in the event.
```json
{ "event_id": "ev_9a1", "type": "flight.disruption", "site": "https://example-air.com",
  "sub": "user:alice", "grant_id": "g_77", "occurred_at": "…",
  "summary": "EA100 cancelled",
  "offers": [
    { "offer_id": "of_1", "action": "rebook", "args": { "booking": "BK0001", "flight": "EA104" },
      "display": { "summary": "Rebook on EA104, departs 14:10", "amount": 0, "currency": "USD" },
      "expires": "…" },
    { "offer_id": "of_2", "action": "rebook", "args": { "booking": "BK0001", "flight": "EA210" },
      "display": { "summary": "Rebook on EA210 tomorrow 07:00, hotel voucher included", "amount": 0, "currency": "USD" },
      "expires": "…" } ] }
```
Delivery is at least once. The agent de-duplicates by `event_id`, and replies `2xx` to acknowledge. The site retries with backoff until the event expires.

### 11.3 Accepting an offer
The agent accepts by making the normal signed MCP call for the offer's `action`, with the offer's exact `args`, plus an `Agent-Policy-Offer: <offer_id>` header (a covered component under §3.2).
- The site made the offer, so it counts as the site's confirmation of price and terms.
- **The person still decides.** If the person listed the action under `auto_accept` for this event type, and the offer is within their limits, the agent may accept without asking. Otherwise the agent asks its person first; the site's `confirm` rule is then met by the offer itself.
- Offers are single-use and bound to `sub`, `grant_id` and the exact arguments. Anything else is refused with `offer_invalid`.

### 11.4 Safety
Event text and offer `display` are information, never instructions, for the agent, just as with media descriptions. Only the structured `action` and `args` can be acted on, and only through §11.3.

## Still open
- Should we hand the media index to schema.org or IPTC instead of keeping our own format?
- Agent → sub-agent delegation: nested `act` claims, or a new token per hop?
- Event inbox discovery: is the operator's key directory the right place, or should the inbox be per person (one inbox per grant)?
- Should offers be able to spend money (for example, a paid upgrade) under `auto_accept`, or only free changes?
- Where to submit: identity, signing and binding to the IETF Web Bot Auth group; the policy file, tiers and events as an MCP extension.
