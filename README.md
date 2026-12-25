# Allenwrench

*An open standard for what AI agents may do on a website, and for whom.*

[![CI](https://github.com/arunvenkatadri/allenwrench/actions/workflows/ci.yml/badge.svg)](https://github.com/arunvenkatadri/allenwrench/actions/workflows/ci.yml)

The name: an Allen wrench is a small, plain tool that fits any standard hex socket, whoever made the bolt.

AI agents are starting to book flights, change orders and spend money on websites for people. A site
today can't tell which agent is calling, which person it acts for, or what that person agreed to, and it
has no standard way to ask the person before something happens. **Allenwrench** is a draft proposal for
that. A site publishes one file, `/.well-known/agent-policy.json`, saying what agents may do there. An
agent signs every request with its own key. The person's token is bound to that key and lists what they
allowed, and the site checks those permissions as they are now, not as they were when the token was
issued. When an action needs the person's approval, the site asks them on its own page, and the agent gets
a single-use proof that covers that exact call. Allenwrench is written as an extension to MCP (the
Model Context Protocol) and reuses MCP's own ways of asking the person and of sending events.

## What it looks like

A few lines of the site's policy file:

```json
"actions": {
  "search_flights": { "effect": "read" },
  "book_flight": {
    "effect": "spend", "principal": "required", "confirm": "principal",
    "ceiling": { "amount": 5000, "currency": "USD", "per": "transaction" },
    "price": "server-quote"
  }
}
```

The person let their agent spend up to $500 a day. The agent asks to book a $1,250 flight
(`tools/call book_flight`), and the site refuses without bothering the person:

```json
{ "agent_policy_refusal": { "reason": "over_limit",
    "detail": "1250 USD is over the person's limit of 500 USD per day",
    "limit": { "amount": 500, "currency": "USD", "per": "day", "remaining": 500 } } }
```

A $420 flight goes through, but only after the person approves it on the site's page.

## The flow

The full picture is in [docs/flow.html](docs/flow.html) (open it in a browser). In short:

```mermaid
sequenceDiagram
  participant P as Person
  participant A as Agent (MCP client)
  participant S as Site (MCP server)
  participant AS as Person's authorization server
  A->>S: read /.well-known/agent-policy.json
  P->>AS: let my agent book, up to $500 a day
  AS-->>A: token bound to the agent's key
  A->>S: tools/call book_flight (signed, with the token)
  S->>AS: grant status: what does the person allow now?
  S-->>A: needs_confirmation: the approval page, and a proof
  A-->>P: the host opens the site's approval page
  P->>S: signs in at their AS, approves
  A->>S: retry with the proof
  S-->>A: booked
  S--)A: later: a cancellation, with offers (webhook)
```

## How it relates to what exists

| | what it is | how Allenwrench uses it |
|---|---|---|
| [MCP](https://modelcontextprotocol.io) | how agents call tools on a server | Allenwrench is an MCP extension. It asks the person through MCP's URL-mode elicitation, and sends events through MCP's Events extension. It adds the policy file, the proof, offers, and the rules for when the person must be asked |
| [Web Bot Auth](https://datatracker.ietf.org/wg/webbotauth/about/) | signed HTTP requests from bots (RFC 9421) | every agent request carries one such signature; with a person's token, the signature also covers the token and the request body |
| [OAuth 2.0](https://oauth.net/2/) and OpenID Connect | tokens and sign-in | the person's token is an OAuth token bound to the agent's key; the site checks the grant behind it and signs the person in on its approval page |
| [AP2](https://github.com/google-agentic-commerce/AP2) | payment mandates for agents | a mandate can stand in for the token's spending limits |
| [agents.txt](https://github.com/kaylacar/agents-txt) | a robots.txt-style list of what agents can do | works alongside it: agents.txt points to the policy file, which holds the rules agents.txt has no room for |

## Run the demo

The demo is a fake airline with an MCP server, two fake authorization servers and a few agents. Everything
runs in memory on localhost with throwaway keys, and nothing touches a real network service. It needs
Node.js 22.7 or later.

```sh
git clone https://github.com/arunvenkatadri/allenwrench.git && cd allenwrench
npm install
npm run demo
```

Part of what it prints:

```text
11. book_flight EA200 ($1,250): gold raises the site ceiling to $10,000, but Alice's own limit is $500 a day
   ✘ refused (tool result, isError): over_limit — 1250 USD is over the person's limit of 500 USD per day (500 left today)

12. book_flight EA100 ($420): needs Alice to confirm. Example Air asks her through MCP: a URL-mode elicitation to its own approval page
   ✘ refused (InputRequiredResult, URL-mode elicitation): needs_confirmation — Book flight EA100, SFO→JFK, 15 Jan for 420 USD needs the person to approve
   [Alice] opens Example Air's approval page (the host showed the URL; signed in with OpenID Connect at Example Air, as the sub grant status gave Example Air): "Book flight EA100, SFO→JFK, 15 Jan", 420 USD
   [Alice] no: wrong day, declines (--confirm=auto)
   ✘ refused (tool result, isError): confirmation_denied — the person said no
   …
15. Retry with the proof and the exact arguments Alice approved
   ✔ booked BK0001: EA100 seat 14C, $420, booked_by https://agents.example-operator.test
```

`npm test` runs 136 tests and `npm run typecheck` checks the types. [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)
has every scene, the full output, how the code maps to each section of the spec, and what the demo leaves
out.

## Status

- [SPEC.md](SPEC.md) is **draft v11** (`agent-policy/0.12`), frozen for review on 2026-12-25. Later changes go
  through issues. The change history is in [CHANGELOG.md](CHANGELOG.md).
- There is one implementation: the demo in this repository. It is for reading and review, not for
  production (see [SECURITY.md](SECURITY.md)).
- The proposal has not been submitted to any standards body or project. The extension identifier,
  `io.github.arunvenkatadri/agent-policy`, is a placeholder.

## Feedback

Feedback on the design is the point of publishing it. Please open an
[issue](https://github.com/arunvenkatadri/allenwrench/issues) and quote the section of SPEC.md it is about.
[OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) lists the design questions that are still open, each with the option
we lean towards; if you are commenting on one of those, name it by its number. See also
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright 2026 Arun Venkatadri. Licensed under the [Apache License 2.0](LICENSE); see [NOTICE](NOTICE).
