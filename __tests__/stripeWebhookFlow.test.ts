/**
 * Unit tests for the Stripe webhook flow in WebhookHandler.
 *
 * Covers §4.1 (signature, incl. replay/timestamp — Stripe-only), §5 (idempotency
 * ordering: check BEFORE routing), §7.1 (dispatch per event type), and §8
 * (failure → rethrow) from webhook-test-suite-requirements.md.
 *
 * The real Stripe SDK verifies signatures (`constructEvent`) so the actual
 * verification contract is exercised; every OUTBOUND SDK call (subscriptions /
 * customers / checkout retrieve) is a jest.fn so nothing hits the network.
 * Routing is asserted by spying on the handler's own private dispatch methods.
 */
import { signStripe } from "./helpers/webhookTestUtils";

const WEBHOOK_SECRET = "whsec_test_secret";

// config/stripe: real crypto for constructEvent, mocked outbound calls.
jest.mock("../src/config/stripe", () => {
  const StripeReal = jest.requireActual("stripe");
  const real = new StripeReal("sk_test_dummy", { apiVersion: "2025-01-27.acacia" });
  return {
    __esModule: true,
    default: {
      webhooks: {
        constructEvent: real.webhooks.constructEvent.bind(real.webhooks),
      },
      subscriptions: { retrieve: jest.fn() },
      customers: { retrieve: jest.fn() },
      checkout: { sessions: { retrieve: jest.fn() } },
      promotionCodes: { retrieve: jest.fn(), list: jest.fn() },
    },
    stripeWebhookSecret: WEBHOOK_SECRET,
  };
});
jest.mock("../src/config/firebase", () => ({ db: {}, admin: {} }));
jest.mock("../src/Services/SubscriptionService", () => ({
  __esModule: true,
  default: {
    syncPromoCodeAudit: jest.fn(),
    syncCheckoutSessionPromoAudit: jest.fn(),
    syncSubscriptionFromStripe: jest.fn(async () => ({ synced: true })),
    mapStripeStatus: jest.fn(() => "active"),
    recordPayment: jest.fn(),
    recordSubscriptionHistory: jest.fn(),
    invalidateEntitlementCache: jest.fn(),
    activateDirectSubscription: jest.fn(),
    getPlanBySlug: jest.fn(async () => ({ name: "Pro" })),
  },
  collections: {
    users: { where: jest.fn(), doc: jest.fn() },
    userSubscriptions: jest.fn(),
    processedEvents: { doc: jest.fn() },
    webhookFailures: { doc: jest.fn() },
  },
}));
jest.mock("../src/Services/reminder.service", () => ({
  reminderService: {
    handleFailedInvoice: jest.fn(),
    handleExpiringCards: jest.fn(),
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
  resolveProject: jest.fn(),
  isForeignProject: jest.fn(() => false),
  forwardToProject: jest.fn(),
}));

import subscriptionService, {
  collections,
} from "../src/Services/SubscriptionService";
import { reminderService } from "../src/Services/reminder.service";
import webhookHandler from "../src/Handlers/WebhookHandler";
import { docOf } from "./helpers/webhookTestUtils";

const processedEventsDoc = collections.processedEvents.doc as jest.Mock;

/** Build a Stripe event envelope + a valid (or timestamp-controlled) signature. */
function stripeEvent(
  type: string,
  object: Record<string, unknown>,
  opts: { id?: string; timestamp?: number } = {},
) {
  const event = {
    id: opts.id ?? "evt_1",
    type,
    data: { object },
  };
  const { rawBody, signature } = signStripe(event, WEBHOOK_SECRET, opts.timestamp);
  return { rawBody: Buffer.from(rawBody), signature };
}

beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  processedEventsDoc.mockReturnValue(docOf({ exists: false }));
});

afterEach(() => {
  jest.restoreAllMocks();
});

// ─────────────────────────────────────────────
// §4.1 Signature verification
// ─────────────────────────────────────────────
describe("Stripe — signature verification", () => {
  it("accepts a validly-signed event and routes it", async () => {
    const spy = jest
      .spyOn(webhookHandler as any, "handleSubscriptionDeleted")
      .mockResolvedValue(undefined);
    const { rawBody, signature } = stripeEvent("customer.subscription.deleted", {
      id: "sub_1",
      metadata: { user_id: "u1" },
    });

    const result = await webhookHandler.handleWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "customer.subscription.deleted" });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("rejects a tampered signature", async () => {
    const { rawBody } = stripeEvent("customer.subscription.deleted", { id: "sub_1" });
    await expect(
      webhookHandler.handleWebhook(rawBody, "t=1,v1=deadbeef"),
    ).rejects.toThrow("Invalid webhook signature");
  });

  it("rejects a missing signature header", async () => {
    const { rawBody } = stripeEvent("customer.subscription.deleted", { id: "sub_1" });
    await expect(
      webhookHandler.handleWebhook(rawBody, undefined as unknown as string),
    ).rejects.toThrow("Invalid webhook signature");
  });

  it("rejects an expired timestamp (replay protection — Stripe only)", async () => {
    // 15 minutes old — well past Stripe's default 300s tolerance.
    const stale = Math.floor(Date.now() / 1000) - 15 * 60;
    const { rawBody, signature } = stripeEvent(
      "customer.subscription.deleted",
      { id: "sub_1" },
      { timestamp: stale },
    );
    await expect(
      webhookHandler.handleWebhook(rawBody, signature),
    ).rejects.toThrow("Invalid webhook signature");
  });

  it("rejects a valid signature over malformed JSON", async () => {
    const garbage = "{ not valid json";
    const { signature } = signStripe(garbage as unknown as object, WEBHOOK_SECRET);
    // signStripe JSON.stringifies; sign the garbage string directly instead.
    const crypto = require("crypto");
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(`${ts}.${garbage}`)
      .digest("hex");
    await expect(
      webhookHandler.handleWebhook(Buffer.from(garbage), `t=${ts},v1=${sig}`),
    ).rejects.toThrow("Invalid webhook signature");
    expect(signature).toBeDefined();
  });
});

// ─────────────────────────────────────────────
// §5 Idempotency — check happens BEFORE routing
// ─────────────────────────────────────────────
describe("Stripe — idempotency precedes routing", () => {
  it("short-circuits a duplicate before the switch runs", async () => {
    processedEventsDoc.mockReturnValue(docOf({ exists: true }));
    const spy = jest
      .spyOn(webhookHandler as any, "handleSubscriptionDeleted")
      .mockResolvedValue(undefined);
    const { rawBody, signature } = stripeEvent("customer.subscription.deleted", {
      id: "sub_1",
      metadata: { user_id: "u1" },
    });

    const result = await webhookHandler.handleWebhook(rawBody, signature);

    expect(result).toEqual({ status: "already_processed" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("marks the event processed after a successful dispatch", async () => {
    const processedDoc = docOf({ exists: false });
    processedEventsDoc.mockReturnValue(processedDoc);
    jest
      .spyOn(webhookHandler as any, "handleSubscriptionDeleted")
      .mockResolvedValue(undefined);
    const { rawBody, signature } = stripeEvent("customer.subscription.deleted", {
      id: "sub_1",
      metadata: { user_id: "u1" },
    });

    await webhookHandler.handleWebhook(rawBody, signature);

    expect(processedDoc.set).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────
// §7.1 Event routing / dispatch
// ─────────────────────────────────────────────
describe("Stripe — event routing", () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ["customer.subscription.updated", "handleSubscriptionPlanChange", { id: "sub_1" }],
    ["customer.subscription.deleted", "handleSubscriptionDeleted", { id: "sub_1" }],
    ["invoice.paid", "handleInvoicePaid", { id: "in_1" }],
    ["invoice.payment_failed", "handleInvoicePaymentFailed", { id: "in_1" }],
    ["checkout.session.completed", "handleCheckoutCompleted", { id: "cs_1" }],
  ];

  it.each(cases)("routes %s → %s", async (type, method, object) => {
    const spy = jest
      .spyOn(webhookHandler as any, method)
      .mockResolvedValue(undefined);
    const { rawBody, signature } = stripeEvent(type, object);

    const result = await webhookHandler.handleWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("routes invoice.payment_failed to the reminder service as well", async () => {
    jest
      .spyOn(webhookHandler as any, "handleInvoicePaymentFailed")
      .mockResolvedValue(undefined);
    const { rawBody, signature } = stripeEvent("invoice.payment_failed", { id: "in_1" });

    await webhookHandler.handleWebhook(rawBody, signature);

    expect(reminderService.handleFailedInvoice).toHaveBeenCalledTimes(1);
  });

  it("routes promotion_code.updated to syncPromoCodeAudit", async () => {
    const { rawBody, signature } = stripeEvent("promotion_code.updated", { id: "promo_1" });

    const result = await webhookHandler.handleWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "promotion_code.updated" });
    expect(subscriptionService.syncPromoCodeAudit).toHaveBeenCalledTimes(1);
  });

  it("acknowledges an unknown event type as a 2xx no-op", async () => {
    const { rawBody, signature } = stripeEvent("customer.created", { id: "cus_1" });

    const result = await webhookHandler.handleWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "customer.created" });
  });
});

// ─────────────────────────────────────────────
// §8 Failure → rethrow (5xx), not marked processed
// ─────────────────────────────────────────────
describe("Stripe — failure behaviour", () => {
  it("rethrows a handler error and does not mark the event processed", async () => {
    const processedDoc = docOf({ exists: false });
    processedEventsDoc.mockReturnValue(processedDoc);
    jest
      .spyOn(webhookHandler as any, "handleInvoicePaid")
      .mockRejectedValue(new Error("firestore down"));
    const { rawBody, signature } = stripeEvent("invoice.paid", { id: "in_1" });

    await expect(
      webhookHandler.handleWebhook(rawBody, signature),
    ).rejects.toThrow("firestore down");
    expect(processedDoc.set).not.toHaveBeenCalled();
  });
});
