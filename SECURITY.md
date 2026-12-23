# Security

## Status: draft, not for production

This repository is a **reference demo for a draft proposal** ([SPEC.md](SPEC.md), `agent-policy/0.3`).
It exists so that people can read, run and criticise the design. Do not deploy it or copy it into a
production system:

- Everything runs on localhost and is held in memory. Keys are generated fresh on every run and thrown away.
  No keys, tokens or secrets are stored in the repository.
- The authorization server is a **fake**: it has no login, no client authentication, and no real consent
  screen. Its CIBA back channel and introspection endpoints are not authenticated.
- The agent operator's https identity is mapped to a local http server (SPEC §9). A real site must never
  accept such a mapping.
- Signed key-directory responses, token status lists, AP2 mandates, MCP CIMD and C2PA checks are not
  implemented (see "Not implemented" in the README).
- The draft itself is still changing. A security property it claims may not hold yet; the README's
  "Spec feedback" lists known gaps.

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
