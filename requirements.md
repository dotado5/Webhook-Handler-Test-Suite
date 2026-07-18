# Webhook Handler Test Suite — Requirements (grounded)

> This supersedes the generic `webhook-handler-test-suite-requirements.md`. It is
> rewritten against the **actual** code on this repo — `functions/src/Handlers/WebhookHandler.ts`,
> `functions/src/Handlers/paystackRouter.ts`, `functions/src/Services/SubscriptionService.ts`,
> the Express wiring in `functions/src/index.ts`, and the HTTP layer in
> `functions/src/Controllers/Payment/Billing.controller.ts` + `functions/src/Routes/Payment/BillingRoutes.ts`.
> Where the original doc assumed something that isn't true here, the divergence is
> called out inline as **[was:]**.

## 1. Context

Full unit + integration test suite for the **dual-provider** (Stripe **and** Paystack)
webhook handler that provisions subscriptions. This repo is a Firebase Functions
codebase; the webhook surface is a plain Express app, so it is directly testable
with Supertest without deploying.

- **Language:** TypeScript
- **Test tooling:** Jest (installed), `ts-jest` (installed), Supertest (**not yet
  installed — add**), `stripe` SDK test helpers for the Stripe path, Node `crypto`
  HMAC for the Paystack path.
- **Idempotency store:** Firestore (`ProcessedEvents` collection) — **plus** a
  second, stronger idempotency layer inside a Firestore **transaction** (see §5).
- **HTTP framework:** Express (`resumeApp` in `index.ts`), running under Firebase
  Functions. Routes mounted **before** `express.json()`; each webhook route uses a
  dedicated `express.raw({ type: "application/json" })` so signature verification
  sees the exact bytes.
- **Retry ownership:** No internal retry/backoff. Correctness = returning the right
  status code so Stripe/Paystack retry (5xx) or stop (2xx/4xx). Confirmed: the
  controller maps `"Invalid webhook signature"` → **400**, any other thrown error →
  **500**, success → **200**.
- **Source of truth:** the real handler code paths. Tests must not reimplement them.

## 2. Goals

- Prove correctness under normal, adversarial, and failure conditions for **both**
  providers and for the **multi-project router** (§6) — the last is the newest and
  least-covered surface on this branch and must not be skipped.
- High branch coverage (target ≥90% branches, ≥95% lines) on: the two webhook
  entry points, `paystackRouter`, the idempotency helpers, and the provisioning
  transaction in `SubscriptionService.activateDirectSubscription`.
- Tests that assert **side effects and ordering**, not just status codes.

## 3. Scope

### In scope
- Stripe signature verification (`stripe.webhooks.constructEvent`).
- Paystack signature verification (hand-rolled HMAC-SHA512, hex-format guard,
  `timingSafeEqual`).
- Event routing / dispatch for both providers.
- **Multi-project routing** (Paystack): project resolution, forwarding,
  dead-lettering, rollout fallback flag, project-scoped idempotency keys.
- Idempotency enforcement, at both layers (see §5).
- Failure → status-code behavior (transient DB errors, handler exceptions).
- HTTP-layer integration tests via Supertest against the real Express app.

### Out of scope
- Load/performance testing.
- Testing Stripe's/Paystack's own retry scheduling.
- Live calls to Stripe/Paystack APIs in CI (mock the SDK and the router's `fetch`).

## 4. Functional Requirements — Signature Verification

Two **separate** provider paths with different contracts. Do not share assertions.

### 4.1 Stripe (`handleWebhook`)
- Valid signature → event passed to router. Use `stripe.webhooks.generateTestHeaderString`
  to sign a real payload against a known secret (`STRIPE_WEBHOOK_SECRET`).
- Invalid/tampered signature → `constructEvent` throws → handler throws
  `"Invalid webhook signature"` → **400**; no routing runs.
- Missing `stripe-signature` header → throws → **400**.
- **Expired timestamp (replay):** `constructEvent` enforces the default timestamp
  tolerance — assert a stale `t=` in the header is rejected. **This protection
  exists for Stripe only.**
- Malformed JSON under a valid signature → rejected/handled without crashing.

### 4.2 Paystack (`handlePaystackWebhook`)
- Missing `PAYSTACK_SECRET_KEY` or missing signature → throws → **400**.
- **Non-hex signature header** → the format guard (`/^[0-9a-f]+$/i`) rejects before
  any `Buffer.from(..., "hex")` → **400**. (Dedicated test; this is `Bug #12`.)
- Valid HMAC-SHA512(rawBody) in hex → accepted. Sign with the `crypto` helper
  salvaged from the existing test (`sign()` in `paystackWebhookFlow.test.ts`).
- Tampered body / wrong secret → length mismatch or `timingSafeEqual` false → **400**.
- **[was:]** the generic doc listed "expired timestamp → rejected" as universal.
  **Paystack has no timestamp/replay check** — it is pure HMAC over the body. Assert
  this explicitly as *absent by design*, and treat replay safety as owned by the
  idempotency layer (§5), not signature verification.

## 5. Functional Requirements — Idempotency

There are **two** layers. Tests must cover both and know which one actually guards
each side effect.

### 5.1 `ProcessedEvents` (coarse, non-atomic)
- `isEventProcessed(eventId)` = `doc.exists`; `markEventProcessed` = `doc.set`.
- Stripe `eventId` = `event.id`. Paystack `eventId` = **project-scoped**
  `` `${projectId}:${event.event}:${stableId}` `` where `stableId = data.id ||
  data.reference || md5(rawBody)`.
- Duplicate delivery → second call returns `{ status: "already_processed" }`, 2xx,
  no re-activation.
- **Ordering finding (Stripe):** check is **before** routing — assert a duplicate
  never reaches the switch.
- **Ordering finding (Paystack):** `resolveProject` (which may hit the Paystack
  plan API) runs **before** the `isEventProcessed` check. Assert this ordering and
  flag it — a duplicate can trigger a plan-API fetch before short-circuiting.
- **Non-atomic:** it's read-then-write. Two concurrent duplicates can both pass
  `isEventProcessed`. Do **not** rely on this layer for the race test.

### 5.2 The provisioning transaction (fine, atomic — the real guard)
- `activateDirectSubscription` runs `db.runTransaction` and returns early if the
  payment doc (`Users/{Id}/Payments/{reference}`) already exists.
- **This** is where §"concurrent duplicate → only one side effect" must be tested,
  against the **Firebase emulator**, not mocks. Two near-simultaneous
  `charge.success` deliveries with the same reference → exactly one activation, one
  payment doc, one history entry.
- Deterministic doc IDs elsewhere (payments keyed by invoice id / reference) give
  natural dedup — assert a repeat `set` merges rather than duplicating.

### 5.3 Idempotency-record write failure → fail safe
- If `markEventProcessed` throws, the handler rethrows → **500** → provider retries.
  Assert the event is **not** silently dropped. (Note the retry then relies on §5.2
  to avoid a double side effect — worth an explicit test of that interaction.)

## 6. Functional Requirements — Multi-Project Routing (Paystack)

**Not present in the original doc. This is the core of the current branch and the
largest untested surface.** All of `paystackRouter.ts` plus the routing block in
`handlePaystackWebhook`.

### 6.1 Project resolution (`resolveProject`)
- **Via metadata:** `data.metadata.project_id` present and on the allowlist
  (`KNOWN_PROJECTS`) → `{ via: "metadata" }`. Cover the three metadata shapes:
  plain object, JSON string, and `custom_fields[]` entry (`extractProjectIdFromMetadata`).
- **Normalization:** ids are trimmed + lowercased at every entry point — assert
  `"project_b"` in env matches `"project_b"` in a payload.
- **Not-allowlisted metadata id** → treated as unresolved (not trusted), logged.
- **Via plan name:** no metadata → `extractPlanCode` (must start with `PLN_`,
  across all payload shapes) → `getPlanByCode` (cached) → `classifyProjectByPlanName`
  (`aicvjobs?` vs `project_b`, first-match-wins) → `{ via: "plan_name" }`.
- **Unresolved:** no metadata match and no plan-name match → `{ projectId: null }`.

### 6.2 Plan cache
- `getPlanByCode` uses a 10-min TTL cache; on a miss against a warm cache it forces
  **one** refresh before giving up. Assert: cache hit avoids `fetch`; unknown code
  triggers exactly one refetch; TTL expiry refetches.
- `fetchAllPlans` throwing (non-ok / `status:false`) propagates out of
  `resolveProject` → handler 5xx (transient; Paystack retries). Assert it is **not**
  swallowed into a dead-letter.

### 6.3 Rollout fallback flag
- `FALLBACK_UNRESOLVED_TO_LOCAL` **on** (default): unresolved → processed **locally**
  (logged), not dead-lettered.
- **off:** unresolved → `recordPaystackWebhookFailure(`unresolved:...`)` +
  `{ status: "dead_lettered" }`, returns 2xx (retrying won't add routing info).
- `subscription.expiring_cards` **skips resolution entirely** and stays local — assert
  no `resolveProject` call for it.

### 6.4 Forwarding to a foreign project (`forwardToProject`)
- Foreign project (`isForeignProject`) → forward the **exact verified bytes**, signed
  with `x-router-signature` = HMAC-SHA512(rawBody, **router shared secret** — a
  *different* secret from the Paystack key).
- Downstream 2xx → `markEventProcessed` + `{ status: "forwarded" }`.
- Downstream non-2xx → handler **throws** → **500**, event **not** marked processed
  (Paystack retries). Assert not-marked.
- **Misconfigured target** (missing `ingestUrl`/`sharedSecret`) → `forwardToProject`
  throws → **500** (don't drop the event). Assert.

### 6.5 Project-scoped idempotency
- The idempotency key includes `projectId`, so identical `stableId`s from different
  projects don't collide. Assert two projects, same stable id, both process.

## 7. Functional Requirements — Event Routing & Handlers

Use the **real** event names. `charge.refunded` from the original doc is **not
handled** — do not test for it.

### 7.1 Stripe (`handleWebhook` switch)
Each routes to the named handler; assert dispatch + the correct payload shape:
- `customer.subscription.updated` → `handleSubscriptionPlanChange`
- `customer.subscription.deleted` → `handleSubscriptionDeleted`
- `invoice.paid` → `handleInvoicePaid`
- `invoice.payment_failed` → `handleInvoicePaymentFailed` **and** `reminderService.handleFailedInvoice`
- `checkout.session.completed` → `handleCheckoutCompleted`
- `promotion_code.updated` → `subscriptionService.syncPromoCodeAudit`
- unknown type → `default` debug-log, **2xx no-op**, marked processed, no 500.

### 7.2 Paystack (`handlePaystackWebhook` switch)
- `charge.success` → `handlePaystackChargeSuccess`; on `activated:false` a
  `WebhookFailure` is recorded before marking processed (missing metadata isn't
  silently lost). Cover the fallback chain: metadata → `PaystackCheckouts` by
  reference → `plan_code` via catalog → active-sub-by-email → payload interval.
- `subscription.expiring_cards` → `reminderService.handleExpiringCards`
- `invoice.failed` / `invoice.payment_failed` → `handlePaystackInvoiceFailed`
- `subscription.not_renewing` / `subscription.disable` → `handlePaystackSubscriptionDeleted`
- `subscription.create` → `handlePaystackSubscriptionCreate` (stashes `SUB_` code;
  order-independent handoff with `charge.success`)
- unknown type → `default` debug-log, **2xx no-op**.
- **`user.Id` vs Firestore doc id:** subscription paths are keyed by the `Id` field,
  not the document id — assert with a fixture where they differ (salvage the existing
  test for this).
- One malformed-but-signature-valid known event → handler fails predictably, records
  a failure, rethrows → 500, process doesn't crash.

## 8. Functional Requirements — Failure & Status Codes

- Transient Firestore error mid-processing → rethrow → **500**; assert the side
  effect did **not** partially apply (the §5.2 transaction is all-or-nothing).
- Handler throws unexpected error → controller catches → **500**, logged, no crash;
  for Paystack a `WebhookFailure(reason: "processing_error")` is recorded and the
  event is **not** marked processed.
- Success → **200** exactly once.
- **No-timeout finding:** the router's `fetch` (plan lookup, `forwardToProject`) and
  the Stripe SDK calls have **no explicit timeout**. There is no code path to assert
  a timeout on — document this as a finding/recommendation (add an AbortController /
  request timeout), not a passing test.

## 9. Test Architecture

- **Unit tests** — mock at the module boundary (`SubscriptionService`, `config/firebase`,
  `config/stripe`, `reminder.service`, `InvoiceService`, and `node-fetch` for the
  router). Fast, no I/O. Salvage from `functions/__tests__/paystackWebhookFlow.test.ts`:
  the `sign()` HMAC helper, `queryOf`/`docOf`/`userSnapshot` Firestore mocks, and the
  module-mock setup.
- **Integration tests** — Supertest against `resumeApp`, hitting the real routes
  (`/test/webhooks/paystack`, `/test/webhooks/stripe`, and the `/live/...` pair).
  Verifies the raw-body plumbing and status-code mapping end to end.
- **Emulator tier** — Firebase Emulator Suite for the §5.2 race test and any test that
  needs real transaction semantics. Everything else stays mocked.
- Mock all outbound provider calls; never hit Stripe/Paystack in CI, even test mode.
- No fake timers needed (no backoff exists). The plan-cache TTL test can inject/patch
  the clock rather than sleeping.

## 10. Coverage & Quality Bar

- ≥90% branch / ≥95% line on: `WebhookHandler.ts`, `paystackRouter.ts`, the
  idempotency helpers, and `activateDirectSubscription`.
- Every `if`/`switch`/`catch` in those modules has ≥1 dedicated test.
- No wall-clock delays; no order-dependent shared state across files.
- No test passes by asserting status alone — pair each with a side-effect assertion.

## 11. Deliverables

- `functions/__tests__/**` suite covering §4–§8 (unit) and the Supertest/emulator tiers.
- `functions/TESTING.md` — structure, how to run (`jest`, `jest --coverage`), emulator
  + env setup, provider test keys. **(Written after the suite exists.)**
- Coverage config: **migrate `functions/jest.config.js` → `jest.config.ts`**, add
  `collectCoverageFrom` (the modules above) and `coverageThreshold` enforcing §10 so
  CI fails under threshold. Currently there are **no thresholds**.

## 12. Repo cleanup flagged during mapping

- `package.json` `test:webhooks` points at `__tests__/stripeWebhookFlow.test.js`
  which **does not exist**, and there is **no Stripe test at all** — fix the script
  and add the Stripe suite.
- `supertest` is not installed; `firebase-functions-test` is in devDeps but unused.
- The one existing test is `.test.ts` (matches `jest.config.js` `testMatch`), so keep
  the `.ts` convention; the stale `.js` reference in the npm script is the mismatch.

## 13. Open items — resolved

- **Providers:** both Stripe and Paystack are live in the handler; test at equal depth.
- **Multi-project routing:** in scope, Paystack-only, largest new surface (§6).
- **Idempotency:** two layers; the race test targets the transaction (§5.2) on the emulator.
- **Replay protection:** Stripe via SDK timestamp tolerance; **absent for Paystack** by design.
- **Timeouts:** none exist — recommendation, not a test.
