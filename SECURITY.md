# Security

## Status: draft, not for production

This repository is the **Allenwrench reference demo for a draft proposal** ([SPEC.md](SPEC.md), `agent-policy/0.12`).
It exists so that people can read, run and criticise the design. Do not deploy it or copy it into a
production system:

- Everything runs on localhost and is held in memory. Keys are generated fresh on every run and thrown away.
  No keys, tokens or secrets are stored in the repository.
- Both authorization servers (the person's own "Acme ID" and Example Air's loyalty sign-in) are **fakes**:
  no login and no real consent screen. The site authenticates to them with `private_key_jwt`, but its
  client_id is an http URL on localhost, and the loyalty member list is hard-coded.
- The agent's event receivers and the site's Events subscriptions (the MCP SDK's in-memory store) are demos: no persistence, no queue, and
  the agent's offer handling is scripted code, not a language model. The prompt-injection examples show
  where the text arrives, not that a model would resist it.
- The agent operator's https identity is mapped to a local http server (SPEC §9). A real site must never
  accept such a mapping.
- The approval page's "signed-in person" is a request header the demo sets (`x-demo-person`), a stand-in for a real sign-in session; the site's grant-change webhook URL and its approval page are http on loopback (the AS accepts the webhook only because the demo lists the site in its Events `trustedOrigins`; SPEC §9).
- Signed key-directory responses, token status lists, refresh-token rotation, AP2 mandates, MCP CIMD and C2PA checks are not
  implemented (see "Not implemented" in [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)).
- The draft is frozen for review, not finished. A security property it claims may not hold yet;
  [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) lists the known gaps.

## Reporting a problem

There are two kinds of report, and both are welcome:

1. **A flaw in the draft spec** (a replay, a confused deputy, a way to spend more than the person
   allowed, a refusal that leaks something). Open a normal GitHub issue: the design is public, and the
   discussion should be too.
2. **A bug in this code that could hurt someone who reuses it** (for example, a check that passes when
   it should fail). Report it privately through GitHub's private vulnerability reporting: the
   **Security** tab of the repository, then **Report a vulnerability**. Please include the steps or a
   failing test.

This is a draft maintained in spare time, so there is no fixed response time. As the demo has no
deployments, fixes are made in the open once the issue is understood.
