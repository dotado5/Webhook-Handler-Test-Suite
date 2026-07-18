/**
 * Shared test helpers for the webhook suite.
 *
 * Salvaged and generalised from the original paystackWebhookFlow.test.ts:
 *  - `signPaystack` — real HMAC-SHA512 over the raw body (the exact contract the
 *    handler verifies), so signature tests exercise verification rather than a
 *    hand-mocked boolean.
 *  - `queryOf` / `docOf` / `userSnapshot` — chainable Firestore mock builders.
 *
 * These are pure factories with no `jest.mock` calls — module mocks must live in
 * each test file so Jest can hoist them.
 */
import crypto from "crypto";
import Stripe from "stripe";

// ─────────────────────────────────────────────
// Signing
// ─────────────────────────────────────────────

/**
 * Sign a payload the way Paystack does: HMAC-SHA512 of the raw bytes, hex digest.
 * Returns the exact rawBody used, so callers verify against the same bytes.
 */
export function signPaystack(
  bodyObj: unknown,
  secret: string,
): { rawBody: Buffer; signature: string } {
  const rawBody = Buffer.from(JSON.stringify(bodyObj));
  const signature = crypto
    .createHmac("sha512", secret)
    .update(rawBody)
    .digest("hex");
  return { rawBody, signature };
}

/**
 * Produce a real Stripe-signed header for a payload using the Stripe SDK's own
 * test helper — this exercises the actual constructEvent contract (timestamp +
 * v1 HMAC), not a hand-rolled signature.
 */
export function signStripe(
  bodyObj: unknown,
  secret: string,
  timestamp?: number,
): { rawBody: string; signature: string } {
  const rawBody = JSON.stringify(bodyObj);
  const stripe = new Stripe("sk_test_dummy", {
    // @ts-ignore – version pin irrelevant for the test helper
    apiVersion: "2025-01-27.acacia",
  });
  const signature = stripe.webhooks.generateTestHeaderString({
    payload: rawBody,
    secret,
    ...(timestamp ? { timestamp } : {}),
  });
  return { rawBody, signature };
}

// ─────────────────────────────────────────────
// Firestore mock builders
// ─────────────────────────────────────────────

/** A chainable query stub whose terminal `.get()` resolves to `snapshot`. */
export function queryOf(snapshot: any) {
  const q: any = {};
  q.where = jest.fn(() => q);
  q.orderBy = jest.fn(() => q);
  q.limit = jest.fn(() => q);
  q.get = jest.fn(async () => snapshot);
  return q;
}

/** A document-ref stub with get/set/update; override any of them via `overrides`. */
export function docOf(snapshot: any, overrides: Record<string, any> = {}) {
  return {
    get: jest.fn(async () => snapshot),
    set: jest.fn(async () => undefined),
    update: jest.fn(async () => undefined),
    ...overrides,
  };
}

/** A one-user query snapshot whose `Id` field can differ from the doc id. */
export function userSnapshot({
  Id = "USER_ID",
  Email = "buyer@example.com",
  docId = "FIRESTORE_DOC_ID",
}: { Id?: string; Email?: string; docId?: string } = {}) {
  return {
    empty: false,
    docs: [
      {
        id: docId,
        data: () => ({
          Id,
          Email,
          FirstName: "Ada",
          LastName: "Lovelace",
        }),
      },
    ],
  };
}

/** An empty query snapshot. */
export const EMPTY_SNAPSHOT = { empty: true, docs: [] };
