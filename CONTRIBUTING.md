# Contributing

Thanks for helping. This repository holds **Allenwrench**, an open standard for what AI agents may do on a website, and for
whom: a **draft spec** ([SPEC.md](SPEC.md)) and a **reference
demo** that implements it. Feedback on either is useful.

## Feedback on the spec

Open an issue. Please quote the section (for example "§5 step 4"), say what is wrong or unclear, and
if you can, show a request or a sequence of steps that breaks it. [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md)
lists what we already know is open; to comment on one, name it by its number (for example "Q4").

The spec is frozen for review at v11: changes to SPEC.md start as an issue, not a pull request.

## Changes to the code

```sh
npm install
npm run typecheck
npm test
npm run demo
```

Needs Node.js 22.7 or later; there is no build step (Node runs the TypeScript directly).

- Keep the demo small and dependency-light. It is meant to be read.
- Every rule in the gateway should point at the spec section it implements, and should have a test in
  `test/gateway.test.ts`. If you change behaviour, update the "Code ↔ spec" table in
  [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md).
- If the spec leaves something open and the code has to choose, note the choice in
  [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) ("Choices the code makes") rather than hiding it in the code.
- Never commit keys, tokens or real personal data. The demo generates its keys at runtime.
- CI runs the type check, the tests and the demo on Node 22 for every pull request.

## License

The project is licensed under the [Apache License 2.0](LICENSE). Under section 5 of that license,
anything you submit for inclusion is under the same license unless you say otherwise.
