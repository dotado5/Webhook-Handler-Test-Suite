/**
 * HTTP-layer integration tests (§9) — Supertest against the REAL BillingRoutes,
 * the REAL Billing.controller, and the REAL WebhookHandler. Only the outermost
 * boundaries (Firestore, provider SDKs outbound calls, project router, services)
 * are mocked, so this verifies:
 *   - the raw-body plumbing (express.raw → signature verification sees exact bytes)
 *   - the status-code contract the providers rely on: 200 / 400 / 500
 *
 * A minimal app mounts BillingRoutes exactly as index.ts does (before json()).
 */
import express from "express";
import request from "supertest";
import { signPaystack, signStripe } from "./helpers/webhookTestUtils";

const STRIPE_WEBHOOK_SECRET = "whsec_int_test";
const PAYSTACK_SECRET = "sk_test_int";

jest.mock("../src/config/firebase", () => ({ db: {}, admin: {} }));
jest.mock("../src/config/stripe", () => {
  const StripeReal = jest.requireActual("stripe");
  const real = new StripeReal("sk_test_dummy", { apiVersion: "2025-01-27.acacia" });
  return {
    __esModule: true,
    default: {
      webhooks: { constructEvent: real.webhooks.constructEvent.bind(real.webhooks) },
      subscriptions: { retrieve: jest.fn() },
      customers: { retrieve: jest.fn() },
      checkout: { sessions: { retrieve: jest.fn() } },
      promotionCodes: { retrieve: jest.fn(), list: jest.fn() },
    },
    stripeWebhookSecret: STRIPE_WEBHOOK_SECRET,
  };
});
jest.mock("../src/Services/SubscriptionService", () => ({
  __esModule: true,
  default: {
    activateDirectSubscription: jest.fn(),
    getPlanByPaystackCode: jest.fn(async () => null),
    readPaystackSubscriptionCode: jest.fn(async () => null),
    recordPayment: jest.fn(),
    recordSubscriptionHistory: jest.fn(),
    invalidateEntitlementCache: jest.fn(),
    stashPaystackSubscriptionCode: jest.fn(),
    syncPromoCodeAudit: jest.fn(),
  },
  collections: {
    users: { where: jest.fn(() => ({ where: jest.fn(), limit: jest.fn(), get: jest.fn(async () => ({ empty: true, docs: [] })) })) },
    userSubscriptions: jest.fn(),
    // NOTE: set() must return a Promise — the handler does `.set(...).catch(...)`.
    paystackCheckouts: { doc: jest.fn(() => ({ get: jest.fn(async () => ({ exists: false })), set: jest.fn(async () => undefined) })) },
    processedEvents: { doc: jest.fn(() => ({ get: jest.fn(async () => ({ exists: false })), set: jest.fn(async () => undefined) })) },
    webhookFailures: { doc: jest.fn(() => ({ get: jest.fn(async () => ({ exists: false })), set: jest.fn(async () => undefined) })) },
  },
}));
jest.mock("../src/Services/EntitlementService", () => ({
  __esModule: true,
  default: { getAllUsage: jest.fn() },
}));
jest.mock("../src/Services/reminder.service", () => ({
  reminderService: {
    handleExpiringCards: jest.fn(),
    handleFailedInvoice: jest.fn(),
    handleNotRenewing: jest.fn(),
  },
}));
jest.mock("../src/Services/InvoiceService", () => ({
  __esModule: true,
  default: { generateInvoice: jest.fn() },
}));
jest.mock("../src/Handlers/paystackRouter", () => ({
  __esModule: true,
  LOCAL_PROJECT_ID: "aicvjobs",
  FALLBACK_UNRESOLVED_TO_LOCAL: true,
  resolveProject: jest.fn(async () => ({ projectId: "aicvjobs", via: "metadata" })),
  isForeignProject: jest.fn(() => false),
  forwardToProject: jest.fn(async () => true),
}));

import subscriptionService from "../src/Services/SubscriptionService";
import BillingRoutes from "../src/Routes/Payment/BillingRoutes";

const activate = subscriptionService.activateDirectSubscription as jest.Mock;

function makeApp() {
  const app = express();
  app.use(BillingRoutes); // webhook routes carry their own express.raw()
  return app;
}

const app = makeApp();

const completeCharge = {
  event: "charge.success",
  data: {
    reference: "ps_http_1",
    amount: 5000,
    currency: "NGN",
    customer: { email: "buyer@example.com" },
    metadata: {
      email: "buyer@example.com",
      plan_slug: "pro_monthly",
      billing_interval: "month",
    },
  },
};

beforeEach(() => {
  process.env.PAYSTACK_SECRET_KEY = PAYSTACK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = STRIPE_WEBHOOK_SECRET;
  activate.mockResolvedValue(undefined);
});

// ─────────────────────────────────────────────
// Paystack route
// ─────────────────────────────────────────────
describe("POST /test/webhooks/paystack", () => {
  it("returns 200 for a valid, complete charge.success", async () => {
    const { rawBody, signature } = signPaystack(completeCharge, PAYSTACK_SECRET);

    const res = await request(app)
      .post("/test/webhooks/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", signature)
      .send(rawBody.toString());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "processed", type: "charge.success" });
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("returns 400 for an invalid signature", async () => {
    const { rawBody } = signPaystack(completeCharge, PAYSTACK_SECRET);

    const res = await request(app)
      .post("/test/webhooks/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", "deadbeef")
      .send(rawBody.toString());

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid signature" });
    expect(activate).not.toHaveBeenCalled();
  });

  it("returns 500 when processing throws (so Paystack retries)", async () => {
    activate.mockRejectedValue(new Error("firestore down"));
    const { rawBody, signature } = signPaystack(completeCharge, PAYSTACK_SECRET);

    const res = await request(app)
      .post("/test/webhooks/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", signature)
      .send(rawBody.toString());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Webhook processing failed" });
  });

  it("live and test routes behave identically", async () => {
    const { rawBody, signature } = signPaystack(completeCharge, PAYSTACK_SECRET);

    const res = await request(app)
      .post("/live/webhooks/paystack")
      .set("Content-Type", "application/json")
      .set("x-paystack-signature", signature)
      .send(rawBody.toString());

    expect(res.status).toBe(200);
  });
});

// ─────────────────────────────────────────────
// Stripe route
// ─────────────────────────────────────────────
describe("POST /test/webhooks/stripe", () => {
  it("returns 200 for a validly-signed event", async () => {
    const event = { id: "evt_http", type: "customer.created", data: { object: {} } };
    const { rawBody, signature } = signStripe(event, STRIPE_WEBHOOK_SECRET);

    const res = await request(app)
      .post("/test/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", signature)
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "processed", type: "customer.created" });
  });

  it("returns 400 for a tampered signature", async () => {
    const event = { id: "evt_http", type: "customer.created", data: { object: {} } };
    const { rawBody } = signStripe(event, STRIPE_WEBHOOK_SECRET);

    const res = await request(app)
      .post("/test/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", "t=1,v1=deadbeef")
      .send(rawBody);

    expect(res.status).toBe(400);
  });
});
