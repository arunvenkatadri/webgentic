# Contributing

Thanks for helping. This repository holds a **draft spec** ([SPEC.md](SPEC.md)) and a **reference
demo** that implements it. Feedback on either is useful.

## Feedback on the spec

Open an issue. Please quote the section (for example "§5 step 4"), say what is wrong or unclear, and
if you can, show a request or a sequence of steps that breaks it. The README's "Spec feedback" section
lists what we already know.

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
  `test/gateway.test.ts`. If you change behaviour, update the README's "Code ↔ spec" table.
- If the spec leaves something open and the code has to choose, note the choice in the README's
  "Spec feedback" section rather than hiding it in the code.
- Never commit keys, tokens or real personal data. The demo generates its keys at runtime.
- CI runs the type check, the tests and the demo on Node 22 for every pull request.

## License

The project is licensed under the [Apache License 2.0](LICENSE). Under section 5 of that license,
anything you submit for inclusion is under the same license unless you say otherwise.
