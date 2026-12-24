// The clock that access tokens are issued and checked against (the authorization servers' `iat`/`exp`
// and introspection, and the gateway's JWT check). The demo and the tests move it forward to show what
// happens once a 15-minute token has expired (SPEC §7 grant status, §11.1) without waiting 15 minutes.
// Everything else (signatures, nonces, offer holds, rates) uses the real clock.
let offsetMs = 0;

export const tokenClock = {
  now: () => Date.now() + offsetMs,
  /** Seconds since the epoch, for JWT `iat` / `exp`. */
  nowS: () => Math.floor((Date.now() + offsetMs) / 1000),
  date: () => new Date(Date.now() + offsetMs),
  advance(ms: number) {
    offsetMs += ms;
  },
  reset() {
    offsetMs = 0;
  },
};
