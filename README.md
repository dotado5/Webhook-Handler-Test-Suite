# Webhook Handler Test Suite

A unit + integration test suite for a **dual-provider (Stripe + Paystack) subscription
webhook handler** with **multi-project routing**, built to demonstrate testing judgment
under adversarial and failure conditions — not just coverage-chasing.

The system under test verifies provider signatures, enforces idempotency against a
Firestore-backed store (plus an atomic provisioning transaction), routes events to the
right handlers, fans one shared Paystack account's events out to multiple projects, and
returns the status codes that drive **provider-side retries** (there is no internal
retry logic — correctness *is* returning 2xx vs 5xx correctly).

```bash
npm install
npm test              # 99 tests, ~seconds, no external services
npm run test:coverage # same, with coverage gates enforced
```

No env vars, emulator, or provider API keys are needed for the default run.

## What it covers

| Area | Highlights |
|---|---|
| **Signature verification** | Stripe via the real `stripe.webhooks.constructEvent` (incl. replay/timestamp tolerance); Paystack via real HMAC-SHA512 with a hex-format guard. Tested as *separate* provider contracts. |
| **Idempotency** | Two layers: the coarse `ProcessedEvents` check **and** the atomic `runTransaction` that is the real "exactly once" guarantee. Ordering (check-before-side-effect) is asserted explicitly. |
| **Event routing** | Every supported Stripe and Paystack event routes to the correct handler; unknown events are acknowledged as 2xx no-ops (a 5xx would make the provider retry forever). |
| **Multi-project routing** | Project resolution by `metadata.project_id` and by `plan_code → plan name`; a cached plan lookup; a rollout fallback flag; signed forwarding to a foreign project; dead-lettering; project-scoped idempotency keys. |
| **Failure → status code** | Transient errors rethrow as 5xx (retry) with no partial side effect; unexpected throws are caught, logged, and 5xx'd without crashing; audit records are written even when the primary write fails. |
| **HTTP layer** | Supertest drives the real Express routes end-to-end for the 200 / 400 / 500 contract and the raw-body plumbing signature verification depends on. |

Full requirements: [`requirements.md`](./requirements.md). Test structure and how-to-run:
[`TESTING.md`](./TESTING.md).

## Design decisions worth calling out

- **Signing is real, not stubbed.** Signature tests use each provider's actual
  verification path (`generateTestHeaderString` + `constructEvent` for Stripe; a real
  HMAC for Paystack), so they exercise the true contract instead of a mocked boolean.
- **The race test targets the transaction, not the coarse check.** The
  `ProcessedEvents` existence check is non-atomic; the real "one side effect under
  concurrent duplicates" guarantee comes from a Firestore `runTransaction`. That test
  ([`idempotencyRace.emulator.test.ts`](./__tests__/idempotencyRace.emulator.test.ts))
  runs against the **Firebase emulator**, not mocks — and is skipped by default so the
  suite is green with zero setup (see TESTING.md to enable it).
- **Two styles, deliberately.** Fast unit tests mock at the module boundary; a Supertest
  tier boots the real routes so the raw-body → signature → status-code path is proven
  for real.
- **Findings, not just green checks.** The suite encodes real observations — e.g. that
  Paystack project resolution runs *before* the idempotency short-circuit, that Paystack
  has no replay/timestamp protection (by design, unlike Stripe), and that there are no
  outbound-call timeouts (flagged in the requirements doc, not faked into a passing
  test).

## Repository shape (important)

This is an **extract** of a larger Firebase Functions application, packaged to run
standalone:

- `src/Handlers/WebhookHandler.ts`, `src/Handlers/paystackRouter.ts`,
  `src/Controllers/Payment/Billing.controller.ts`, `src/Routes/Payment/BillingRoutes.ts`
  and `src/types/subscriptionFlow.type.ts` are the **real code under test**, copied
  verbatim.
- The other files under `src/Services/`, `src/config/`, and
  `src/Controllers/Payment/PaystackPlans.controller.ts` are **intentionally hollow
  stubs / type extracts**. Every test replaces them with `jest.mock(...)`, so their
  runtime bodies never execute — they exist only so the vendored source's import paths
  resolve. Each is clearly commented as such.

That boundary is exactly what makes the handler testable in isolation: its heavy
collaborators (Firestore, the Stripe/Paystack SDKs, notification/invoice services) are
seams, and the suite drives the handler by controlling those seams.

## Stack

TypeScript · Jest · ts-jest · Supertest · Express · the `stripe` SDK · Node `crypto` ·
Firestore semantics (mocked for unit tests, real via the emulator for the race test).
