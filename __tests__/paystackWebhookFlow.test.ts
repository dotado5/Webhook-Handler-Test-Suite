/**
 * Unit tests for the Paystack webhook flow in WebhookHandler.
 *
 * Covers §4.2 (signature), §5 (idempotency), §7.2 (routing & handlers), and
 * §8 (failure → status) from webhook-test-suite-requirements.md. Multi-project
 * routing (§6) lives in multiProjectRouting.test.ts / paystackRouter.test.ts.
 *
 * Firestore, the provider SDKs, and the project router are mocked at the module
 * boundary so this exercises the handler's decision logic with no I/O and no
 * network. (The previous version let a real `plan: "PLN_..."` payload reach the
 * live Paystack plan API — the router mock below removes that.)
 */
import {
  signPaystack,
  queryOf,
  docOf,
  userSnapshot,
  EMPTY_SNAPSHOT,
} from "./helpers/webhookTestUtils";

// ── Mock the heavy module boundaries before importing the handler ──
jest.mock("../src/Services/SubscriptionService", () => ({
  __esModule: true,
  default: {
    activateDirectSubscription: jest.fn(),
    getPlanByPaystackCode: jest.fn(),
    readPaystackSubscriptionCode: jest.fn(),
    recordPayment: jest.fn(),
    recordSubscriptionHistory: jest.fn(),
    invalidateEntitlementCache: jest.fn(),
    stashPaystackSubscriptionCode: jest.fn(),
  },
  collections: {
    users: { where: jest.fn() },
    userSubscriptions: jest.fn(),
    paystackCheckouts: { doc: jest.fn() },
    processedEvents: { doc: jest.fn() },
    webhookFailures: { doc: jest.fn() },
  },
}));
jest.mock("../src/config/firebase", () => ({ db: {}, admin: {} }));
jest.mock("../src/config/stripe", () => ({ __esModule: true, default: {} }));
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

// Router boundary — keep every event local by default so these tests focus on
// the per-event handler logic, not project resolution (§6 tests own that).
jest.mock("../src/Handlers/paystackRouter", () => ({
  __esModule: true,
  LOCAL_PROJECT_ID: "aicvjobs",
  FALLBACK_UNRESOLVED_TO_LOCAL: true,
  resolveProject: jest.fn(async () => ({ projectId: "aicvjobs", via: "metadata" })),
  isForeignProject: jest.fn(() => false),
  forwardToProject: jest.fn(async () => true),
}));

import subscriptionService, {
  collections,
} from "../src/Services/SubscriptionService";
import { reminderService } from "../src/Services/reminder.service";
import webhookHandler from "../src/Handlers/WebhookHandler";

const activate = subscriptionService.activateDirectSubscription as jest.Mock;
const getPlanByCode = subscriptionService.getPlanByPaystackCode as jest.Mock;
const readSubCode = subscriptionService.readPaystackSubscriptionCode as jest.Mock;
const recordPayment = subscriptionService.recordPayment as jest.Mock;
const stashSubCode = subscriptionService.stashPaystackSubscriptionCode as jest.Mock;
const usersWhere = collections.users.where as jest.Mock;
const userSubscriptions = collections.userSubscriptions as unknown as jest.Mock;
const paystackCheckoutsDoc = collections.paystackCheckouts.doc as jest.Mock;
const processedEventsDoc = collections.processedEvents.doc as jest.Mock;
const webhookFailuresDoc = collections.webhookFailures.doc as jest.Mock;
const handleFailedInvoice = reminderService.handleFailedInvoice as jest.Mock;
const handleNotRenewing = reminderService.handleNotRenewing as jest.Mock;

const SECRET = "sk_test_secret";
const sign = (body: unknown) => signPaystack(body, SECRET);

beforeEach(() => {
  process.env.PAYSTACK_SECRET_KEY = SECRET;
  // Defaults: nothing found, nothing processed, no plan/sub-code recovery.
  usersWhere.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
  userSubscriptions.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
  paystackCheckoutsDoc.mockReturnValue(docOf({ exists: false }));
  processedEventsDoc.mockReturnValue(docOf({ exists: false }));
  webhookFailuresDoc.mockReturnValue(docOf({ exists: false }));
  getPlanByCode.mockResolvedValue(null);
  readSubCode.mockResolvedValue(null);
  activate.mockResolvedValue(undefined);
});

// ─────────────────────────────────────────────
// §4.2 Signature verification
// ─────────────────────────────────────────────
describe("Paystack — signature verification", () => {
  it("rejects a wrong (but hex) signature", async () => {
    const { rawBody } = sign({ event: "charge.success", data: { reference: "ps_1" } });
    await expect(
      webhookHandler.handlePaystackWebhook(rawBody, "deadbeef"),
    ).rejects.toThrow("Invalid webhook signature");
    expect(activate).not.toHaveBeenCalled();
  });

  it("rejects a non-hex signature header before any hashing", async () => {
    const { rawBody } = sign({ event: "charge.success", data: { reference: "ps_1" } });
    await expect(
      webhookHandler.handlePaystackWebhook(rawBody, "not-a-hex-sig!"),
    ).rejects.toThrow("Invalid webhook signature");
  });

  it("rejects a missing signature header", async () => {
    const { rawBody } = sign({ event: "charge.success", data: { reference: "ps_1" } });
    await expect(
      webhookHandler.handlePaystackWebhook(rawBody, undefined as unknown as string),
    ).rejects.toThrow("Invalid webhook signature");
  });

  it("rejects when PAYSTACK_SECRET_KEY is unset", async () => {
    delete process.env.PAYSTACK_SECRET_KEY;
    const { rawBody, signature } = sign({ event: "charge.success", data: {} });
    await expect(
      webhookHandler.handlePaystackWebhook(rawBody, signature),
    ).rejects.toThrow("Invalid webhook signature");
  });

  it("rejects a tampered body under an otherwise-valid signature", async () => {
    const { signature } = sign({ event: "charge.success", data: { reference: "ps_1" } });
    const tampered = Buffer.from(
      JSON.stringify({ event: "charge.success", data: { reference: "ps_TAMPERED" } }),
    );
    await expect(
      webhookHandler.handlePaystackWebhook(tampered, signature),
    ).rejects.toThrow("Invalid webhook signature");
  });
});

// ─────────────────────────────────────────────
// §5 Idempotency
// ─────────────────────────────────────────────
describe("Paystack — idempotency", () => {
  it("skips an already-processed event and does not re-activate", async () => {
    processedEventsDoc.mockReturnValue(docOf({ exists: true }));
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_dup",
        metadata: { email: "buyer@example.com", plan_slug: "pro_monthly" },
      },
    });
    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);
    expect(result).toEqual({ status: "already_processed" });
    expect(activate).not.toHaveBeenCalled();
  });

  it("marks the event processed on success (idempotency key persisted)", async () => {
    const processedDoc = docOf({ exists: false });
    processedEventsDoc.mockReturnValue(processedDoc);
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_ref_1",
        amount: 5000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
        metadata: {
          email: "buyer@example.com",
          plan_slug: "pro_monthly",
          billing_interval: "month",
        },
      },
    });
    await webhookHandler.handlePaystackWebhook(rawBody, signature);
    expect(processedDoc.set).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────
// §7.2 charge.success — activation + fallbacks
// ─────────────────────────────────────────────
describe("Paystack charge.success — activation", () => {
  it("activates when metadata is complete", async () => {
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_ref_1",
        amount: 5000,
        currency: "NGN",
        customer: { email: "buyer@example.com", customer_code: "CUS_1" },
        metadata: {
          email: "buyer@example.com",
          plan_slug: "pro_monthly",
          billing_interval: "month",
        },
      },
    });

    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "charge.success" });
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledWith(
      "pro_monthly",
      "ps_ref_1",
      "paystack",
      "month",
      "buyer@example.com",
      expect.objectContaining({ amount: 5000, status: "paid" }),
    );
    expect(webhookFailuresDoc).not.toHaveBeenCalled();
  });

  it("recovers plan_slug from PaystackCheckouts when metadata omits it", async () => {
    paystackCheckoutsDoc.mockReturnValue(
      docOf({ exists: true, data: () => ({ plan_slug: "pro_yearly", billing_interval: "year" }) }),
    );
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_ref_2",
        amount: 50000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
        metadata: { email: "buyer@example.com" }, // no plan_slug
      },
    });

    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "charge.success" });
    expect(activate).toHaveBeenCalledWith(
      "pro_yearly",
      "ps_ref_2",
      "paystack",
      "year",
      "buyer@example.com",
      expect.objectContaining({ amount: 50000 }),
    );
  });

  it("recovers plan_slug + interval from plan_code via the catalog (renewal)", async () => {
    getPlanByCode.mockResolvedValue({
      plan: { slug: "pro_yearly" },
      interval: "year",
    });
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_renewal_1",
        amount: 50000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
        plan: { plan_code: "PLN_annual" },
        metadata: {},
      },
    });

    await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(getPlanByCode).toHaveBeenCalledWith("PLN_annual");
    expect(activate).toHaveBeenCalledWith(
      "pro_yearly",
      "ps_renewal_1",
      "paystack",
      "year", // recovered from the catalog, not defaulted to month
      "buyer@example.com",
      expect.any(Object),
    );
  });

  it("recovers plan_slug + interval from the existing active sub (last resort)", async () => {
    usersWhere.mockReturnValue(queryOf(userSnapshot()));
    userSubscriptions.mockReturnValue(
      queryOf({
        empty: false,
        docs: [
          {
            id: "sub_existing",
            data: () => ({
              provider: "paystack",
              plan_slug: "pro_yearly",
              billing_interval: "year",
              paystack_reference: "SUB_existing",
            }),
          },
        ],
      }),
    );
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_renewal_2",
        amount: 50000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
        metadata: {}, // no plan_slug, no plan_code, no checkout
      },
    });

    await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(activate).toHaveBeenCalledWith(
      "pro_yearly",
      "ps_renewal_2",
      "paystack",
      "year",
      "buyer@example.com",
      expect.any(Object),
    );
  });

  it("adopts a stashed SUB_ code when the payload carries none", async () => {
    readSubCode.mockResolvedValue("SUB_stashed");
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_ref_5",
        amount: 5000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
        metadata: { email: "buyer@example.com", plan_slug: "pro_monthly" },
      },
    });

    await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(readSubCode).toHaveBeenCalledWith("buyer@example.com", "pro_monthly");
    expect(activate).toHaveBeenCalledWith(
      "pro_monthly",
      "ps_ref_5",
      "paystack",
      "month",
      "buyer@example.com",
      expect.objectContaining({
        metadata: expect.objectContaining({ subscription_code: "SUB_stashed" }),
      }),
    );
  });
});

// ─────────────────────────────────────────────
// §7.2 / §8 no-op skips recorded as failures
// ─────────────────────────────────────────────
describe("Paystack charge.success — no-op skips recorded, not silently dropped", () => {
  it("records plan_slug_missing and does not activate", async () => {
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_ref_3",
        customer: { email: "buyer@example.com" },
        metadata: { email: "buyer@example.com" },
      },
    });

    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "charge.success" });
    expect(activate).not.toHaveBeenCalled();
    expect(failureDoc.set).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "paystack",
        reason: "plan_slug_missing",
        event_type: "charge.success",
      }),
      { merge: true },
    );
  });

  it("records email_missing when no email is present", async () => {
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);
    const { rawBody, signature } = sign({
      event: "charge.success",
      data: { reference: "ps_ref_4", metadata: {} },
    });

    await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(activate).not.toHaveBeenCalled();
    expect(failureDoc.set).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "email_missing" }),
      { merge: true },
    );
  });
});

// ─────────────────────────────────────────────
// §7.2 other event routing
// ─────────────────────────────────────────────
describe("Paystack — event routing", () => {
  it("routes subscription.expiring_cards to the reminder service", async () => {
    const { rawBody, signature } = sign({
      event: "subscription.expiring_cards",
      data: { some: "digest" },
    });
    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);
    expect(result).toEqual({ status: "processed", type: "subscription.expiring_cards" });
    expect(reminderService.handleExpiringCards).toHaveBeenCalledWith({ some: "digest" });
  });

  it("routes invoice.failed to record a failed payment + reminder", async () => {
    usersWhere.mockReturnValue(queryOf(userSnapshot()));
    userSubscriptions.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
    const { rawBody, signature } = sign({
      event: "invoice.failed",
      data: {
        reference: "inv_1",
        amount: 5000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
      },
    });

    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "invoice.failed" });
    expect(recordPayment).toHaveBeenCalledWith(
      "USER_ID",
      "inv_1",
      expect.objectContaining({ status: "failed", provider: "paystack" }),
    );
    expect(handleFailedInvoice).toHaveBeenCalled();
  });

  it("routes subscription.disable to cancel the local sub + reminder", async () => {
    usersWhere.mockReturnValue(queryOf(userSnapshot()));
    const subRefUpdate = jest.fn(async () => undefined);
    userSubscriptions.mockReturnValue(
      queryOf({
        empty: false,
        docs: [
          {
            id: "sub_1",
            data: () => ({ plan_slug: "pro_monthly", billing_interval: "month" }),
            ref: { update: subRefUpdate },
          },
        ],
      }),
    );
    const { rawBody, signature } = sign({
      event: "subscription.disable",
      data: {
        subscription_code: "SUB_x",
        customer: { email: "buyer@example.com" },
      },
    });

    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "subscription.disable" });
    expect(subRefUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ status: "cancelled" }),
    );
    expect(handleNotRenewing).toHaveBeenCalled();
  });

  it("acknowledges an unknown event type as a 2xx no-op", async () => {
    const { rawBody, signature } = sign({
      event: "charge.dispute.create",
      data: { reference: "x" },
    });
    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);
    expect(result).toEqual({ status: "processed", type: "charge.dispute.create" });
    expect(activate).not.toHaveBeenCalled();
    expect(recordPayment).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────
// §7.2 user.Id vs Firestore doc id
// ─────────────────────────────────────────────
describe("Paystack subscription.create — user.Id consistency", () => {
  it("keys the subscription path by user.Id, not the Firestore doc id", async () => {
    usersWhere.mockReturnValue(
      queryOf(userSnapshot({ Id: "USER_ID", docId: "DIFFERENT_DOC_ID" })),
    );
    const subRefUpdate = jest.fn(async () => undefined);
    userSubscriptions.mockReturnValue(
      queryOf({
        empty: false,
        docs: [
          {
            id: "sub_1",
            data: () => ({ provider: "paystack", paystack_reference: "ps_oldref" }),
            ref: { update: subRefUpdate },
          },
        ],
      }),
    );
    const { rawBody, signature } = sign({
      event: "subscription.create",
      data: {
        subscription_code: "SUB_newcode",
        customer: { email: "buyer@example.com" },
      },
    });

    await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(stashSubCode).toHaveBeenCalled();
    expect(userSubscriptions).toHaveBeenCalledWith("USER_ID");
    expect(userSubscriptions).not.toHaveBeenCalledWith("DIFFERENT_DOC_ID");
    expect(subRefUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ paystack_reference: "SUB_newcode" }),
    );
  });
});

// ─────────────────────────────────────────────
// §8 failure → status code
// ─────────────────────────────────────────────
describe("Paystack — failure behaviour", () => {
  it("rethrows on a processing error and records a failure (not marked processed)", async () => {
    const processedDoc = docOf({ exists: false });
    processedEventsDoc.mockReturnValue(processedDoc);
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);
    activate.mockRejectedValue(new Error("firestore unavailable"));

    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_boom",
        amount: 5000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
        metadata: {
          email: "buyer@example.com",
          plan_slug: "pro_monthly",
          billing_interval: "month",
        },
      },
    });

    await expect(
      webhookHandler.handlePaystackWebhook(rawBody, signature),
    ).rejects.toThrow("firestore unavailable");

    // Not marked processed → Paystack will retry.
    expect(processedDoc.set).not.toHaveBeenCalled();
    // Failure recorded for audit.
    expect(failureDoc.set).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "processing_error" }),
      { merge: true },
    );
  });

  it("still rethrows the original error when failure-recording itself fails", async () => {
    processedEventsDoc.mockReturnValue(docOf({ exists: false }));
    // The audit write throws — the handler must swallow that and rethrow the
    // ORIGINAL processing error so Paystack retries (not mask it with the
    // secondary failure).
    webhookFailuresDoc.mockReturnValue(
      docOf({ exists: false }, { set: jest.fn().mockRejectedValue(new Error("audit write failed")) }),
    );
    activate.mockRejectedValue(new Error("firestore unavailable"));

    const { rawBody, signature } = sign({
      event: "charge.success",
      data: {
        reference: "ps_boom2",
        amount: 5000,
        currency: "NGN",
        customer: { email: "buyer@example.com" },
        metadata: {
          email: "buyer@example.com",
          plan_slug: "pro_monthly",
          billing_interval: "month",
        },
      },
    });

    await expect(
      webhookHandler.handlePaystackWebhook(rawBody, signature),
    ).rejects.toThrow("firestore unavailable");
  });
});
