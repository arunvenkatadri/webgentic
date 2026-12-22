# Agent Policy — draft v1 (2026-12-22)

A site tells agents, in one file, what it can do, how to prove who you are, and what you're allowed to do.
It reuses existing standards and adds two new things: a **policy vocabulary** and **binding a person's token to an agent's key**.

File: `/.well-known/agent-policy.json` (not `agent.json`, which clashes with A2A agent cards).

```json
{
  "spec": "agent-policy/0.2",
  "site": { "name": "Example Air", "origin": "https://example-air.com" },

  "connect": { "mcp": "https://example-air.com/mcp" },

  "identity": {
    "agent":     { "accept": ["web-bot-auth", "mcp-cimd"] },
    "principal": { "accept": ["oauth-actor-token", "ap2-mandate"],
                   "authorize": "https://example-air.com/oauth/authorize",
                   "binding": "agent-key" }
  },

  "actions": {
    "search_flights": { "effect": "read" },
    "book_flight":    { "effect": "spend", "principal": "required",
                        "limit": { "amount": 2000, "currency": "USD", "per": "transaction" },
                        "confirm": "principal" },
    "cancel_booking": { "effect": "write", "principal": "required" }
  },

  "defaults": { "anonymous_agents": "read-only", "rate": "60/min" },

  "media": { "index": "https://example-air.com/.well-known/media-index.json" },

  "revoke": { "endpoint": "https://example-air.com/agent-policy/revoke" },
  "terms": "https://example-air.com/agent-terms"
}
```

## 1. Discover
The agent fetches `/.well-known/agent-policy.json`. Action names match the MCP server's `tools/list`; the details of each call live in MCP, and this file adds only the rules.

## 2. Identify the agent (reused)
Every request is signed with HTTP Message Signatures following Web Bot Auth (RFC 9421; the `Signature-Agent` header points to the operator's key directory). MCP CIMD is also accepted.

## 3. Identify the person (reused, plus one new piece)
- The person's token is an OAuth token with an actor (`act`) claim naming the agent, or an AP2 mandate when money moves.
- **New: `binding: "agent-key"`.** The token carries a `cnf` claim holding the thumbprint of the agent's Web Bot Auth key (the same idea as DPoP and mTLS-bound tokens). A token is only valid on requests signed by that exact key. Stealing the token is useless, and revoking one agent's binding leaves the person's other agents working.

## 4. Permit (new)
| field | meaning |
|---|---|
| `effect` | `read` · `write` · `spend`, so an agent knows how risky an action is before calling it |
| `principal` | `none` · `optional` · `required`: does this action need a person behind it |
| `limit` | spend cap per transaction or per day |
| `confirm` | `none` · `principal`: the site asks the person before running it (via the OAuth/CIBA back-channel or AP2) |
| `defaults.anonymous_agents` | what a signed agent with no person behind it may do |

When an action is refused, the gateway returns a machine-readable reason: `missing_principal`, `over_limit`, `needs_confirmation`, `agent_revoked`.

## 5. Media metadata (new section, see below)
`media.index` points to a list of the site's photos and videos with what's in each one, so agents don't have to run vision models to find out.

---

## Media: telling agents what a photo or video shows without inference

**Most of this already exists.** It just isn't required anywhere, and it isn't tied to who said it.

| Where | Existing standard | What it carries |
|---|---|---|
| Inside the file | **IPTC Photo Metadata** (stored as XMP) | Alt text (accessibility) and extended description fields, keywords, people and places shown |
| Inside the file | **C2PA content credentials** | Signed record of origin and edits; can carry assertions such as "AI-generated" |
| Beside the file (video) | **WebVTT** | captions, transcript, chapters with timestamps |
| On the page | **schema.org** `ImageObject` / `VideoObject` | caption, description, transcript, duration, thumbnail |
| On the page | HTML `alt` | short description |

**What we add:**
1. **A media index** at `/.well-known/media-index.json` (also served as an MCP resource), with one entry per file:
   ```json
   { "url": "/img/a320-cabin.jpg", "sha256": "…",
     "alt": "Economy cabin of an A320, 3-3 seating, blue seats",
     "description": "…", "tags": ["cabin","economy","A320"],
     "kind": "photo", "ai_generated": false,
     "video": { "duration": "PT2M10S", "transcript": "/v/tour.vtt",
                "chapters": [{ "t": "PT0S", "title": "Boarding" }] },
     "described_by": "publisher", "signed": "c2pa" }
   ```
2. **Hash plus signature, so descriptions can be trusted.** The `sha256` ties the description to the exact bytes. Including the description in the file's C2PA manifest means the publisher signed it, so the agent can tell "the site says this" from "someone scraped a guess". `described_by` is `publisher`, `human` or `model:<name>`, so a description a model wrote is labelled as such.
3. **Treat descriptions as data, not instructions.** A description is text supplied by someone else; agents must never follow commands found inside it. The spec says this explicitly, because a caption is an easy place to hide a prompt injection.
4. **Fallback order for agents:** media index → C2PA/XMP inside the file → schema.org/`alt` on the page → run inference only if none of these exist.

## Open questions
- Hand the media index to schema.org / IPTC instead of defining our own format?
- Multi-hop delegation (agent → sub-agent): carry nested `act` claims, or require a new token per hop?
- Is `confirm: principal` over the CIBA back-channel enough, or do we need our own confirm flow?
