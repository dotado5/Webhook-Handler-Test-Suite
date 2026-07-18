# Testing — Webhook Suite

How the webhook test suite is structured, how to run it, and what setup it needs.
Requirements this suite implements live in [`./requirements.md`](./requirements.md).

## TL;DR

```bash
npm install
npm test                 # run everything (jest --runInBand)
npm run test:coverage    # run with coverage + enforce thresholds
npm run test:webhooks    # run only the __tests__ webhook suite
```

No env vars, emulator, or provider keys are needed for the default run — every
external boundary (Firestore, Stripe/Paystack SDKs, the project router,
`node-fetch`) is mocked. The one exception is the emulator race test (see below),
which is skipped unless an emulator is running.

## Layout

```
webhook-test-suite/
  src/                                 # handler under test (+ resolvable stubs for mocked deps)
    Handlers/WebhookHandler.ts         #   dual-provider webhook handler
    Handlers/paystackRouter.ts         #   multi-project router
    Controllers/Payment/Billing.controller.ts
    Routes/Payment/BillingRoutes.ts
    Services/  config/  types/         #   stubs + the shared type file (see README)
  __tests__/
    helpers/webhookTestUtils.ts        # shared: signers + Firestore mock builders (not a test file)
    paystackWebhookFlow.test.ts        # Paystack handler: sig, idempotency, routing, failures
    paystackHandlers.test.ts           # Paystack sub-handler edge branches (direct calls)
    stripeWebhookFlow.test.ts          # Stripe handler: sig (real constructEvent), dispatch
    stripeHandlers.test.ts             # executes the real Stripe per-event handler bodies
    paystackRouter.test.ts             # multi-project router in isolation (§6)
    multiProjectRouting.test.ts        # handler-level multi-project routing (§6)
    webhookHttp.integration.test.ts    # Supertest → real BillingRoutes (status-code contract)
    idempotencyRace.emulator.test.ts   # GUARDED: real Firestore transaction race (§5.2)
  jest.config.js                       # testMatch, ts-jest transform, coverage gates
```

99 tests pass on the default run; 1 (the emulator race) is skipped unless enabled.

## Two testing styles, on purpose

- **Unit** — every heavy import is `jest.mock`'d at the module boundary. Fast, no
  I/O, no network. The Firestore chainable mocks (`queryOf`/`docOf`/`userSnapshot`)
  and the signers (`signPaystack`, `signStripe`) live in
  `__tests__/helpers/webhookTestUtils.ts`.
- **Integration (Supertest)** — `webhookHttp.integration.test.ts` builds a minimal
  Express app that mounts the **real** `BillingRoutes` (which carry their own
  `express.raw()`), so the raw-body plumbing and the controller's 200/400/500
  mapping are exercised end to end. Only the outermost services are mocked.

### Signing is real, not faked
Signature tests use the actual verification contract, not a mocked boolean:
- **Stripe** — `signStripe` calls the SDK's `generateTestHeaderString`, and the
  handler verifies with the real `stripe.webhooks.constructEvent`. This is why the
  replay/timestamp test works (Stripe enforces the 300s tolerance).
- **Paystack** — `signPaystack` computes a real HMAC-SHA512 over the exact bytes;
  the handler verifies the same way. There is **no** timestamp/replay check on the
  Paystack path — that is by design (see the requirements doc §4.2).

### Router env is read at module load
`paystackRouter.ts` reads env (`PAYSTACK_PROJECT_2_*`, the fallback flag) when the
module loads, so `paystackRouter.test.ts` loads a fresh copy per scenario via
`jest.isolateModules` with the env it needs. When adding router tests, follow the
`loadRouter(env, fetchImpl)` helper rather than importing the module at the top.

### Sending raw bodies through Supertest
Superagent mangles a `Buffer` body, so integration tests send the JSON **string**
under `Content-Type: application/json` and sign over the same bytes. If you send a
Buffer you'll get a signature mismatch (400) because `express.raw` never sees your
bytes.

## Coverage

`npm run test:coverage` collects coverage on the three target modules and enforces
per-file thresholds (in `jest.config.js`):

| Module | Branch gate | Line gate | Actual (branch / line) |
|---|---|---|---|
| `paystackRouter.ts` | 90% | 95% | ~95% / ~98% |
| `WebhookHandler.ts` | 70% | 95% | ~71% / ~99% |

> **On WebhookHandler branch coverage (~71%):** statements, lines and functions
> are all ~96-99%, but branch coverage plateaus at ~71%. The remaining gap is not
> missing logic — it is the file's pervasive defensive `??` / `||` / `?.`
> fallbacks (e.g. `metadata.email || data.customer?.email`), each of which counts
> as a branch needing both sides exercised. Closing it to 90% would take ~30
> nullish-permutation tests that add little behavioural signal, so the gate is set
> just below the real number to catch regressions instead.

## The emulator race test (§5.2)

`idempotencyRace.emulator.test.ts` is the one test that must hit **real** Firestore
transaction semantics — it proves two concurrent duplicate `charge.success`
deliveries produce exactly one activation. That guarantee comes from the
`db.runTransaction` in `SubscriptionService.activateDirectSubscription`, **not**
from the (non-atomic) `ProcessedEvents` check, so it can't be mocked.

It is guarded (`describe.skip` unless `FIRESTORE_EMULATOR_HOST` is set) and
lazy-requires the real modules, so the default suite stays green with no emulator.

Run it with the Firebase emulator:

```bash
# one-shot: boots the emulator, runs the test, tears down
firebase emulators:exec --only firestore "npx jest idempotencyRace.emulator"

# or against an already-running emulator
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx jest idempotencyRace.emulator
```

The test seeds its own `Users/{id}` and `SubscriptionPlans/{slug}` docs in
`beforeAll` and uses a demo project id (`demo-webhook-test`), so it needs no real
credentials — just the Firestore emulator.

## Adding tests

- Put new webhook tests under `__tests__/`, named `*.test.ts`. Helpers go under
  `__tests__/helpers/` (ignored by `testMatch`).
- Reuse the mock builders and signers from `helpers/webhookTestUtils.ts`.
- To assert a Stripe **routing** decision, spy on the private handler
  (`jest.spyOn(webhookHandler as any, "handleX")`). To assert a handler's
  **behaviour**, call it directly (see `stripeHandlers.test.ts`) with the
  Firestore collections mocked.
- Firestore `set()` mocks must return a Promise — several handler paths do
  `.set(...).catch(...)`, which throws on a non-thenable.
