/**
 * Executes the REAL Paystack per-event handler bodies directly to cover the
 * edge branches the flow-level tests don't reach (early returns on missing
 * fields, the subscription-code lookup, charge.success without a reference).
 * Complements paystackWebhookFlow.test.ts (which drives the public entry point).
 */
import { queryOf, docOf, userSnapshot, EMPTY_SNAPSHOT } from "./helpers/webhookTestUtils";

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
jest.mock("../src/Handlers/paystackRouter", () => ({
  __esModule: true,
  LOCAL_PROJECT_ID: "aicvjobs",
  FALLBACK_UNRESOLVED_TO_LOCAL: true,
  resolveProject: jest.fn(),
  isForeignProject: jest.fn(() => false),
  forwardToProject: jest.fn(),
}));

import subscriptionService, { collections } from "../src/Services/SubscriptionService";
import { reminderService } from "../src/Services/reminder.service";
import webhookHandler from "../src/Handlers/WebhookHandler";

const handler = webhookHandler as any;
const activate = subscriptionService.activateDirectSubscription as jest.Mock;
const recordPayment = subscriptionService.recordPayment as jest.Mock;
const stashSubCode = subscriptionService.stashPaystackSubscriptionCode as jest.Mock;
const usersWhere = collections.users.where as jest.Mock;
const userSubscriptions = collections.userSubscriptions as unknown as jest.Mock;
const paystackCheckoutsDoc = collections.paystackCheckouts.doc as jest.Mock;
const handleFailedInvoice = reminderService.handleFailedInvoice as jest.Mock;
const handleNotRenewing = reminderService.handleNotRenewing as jest.Mock;

beforeEach(() => {
  usersWhere.mockReturnValue(queryOf(userSnapshot()));
  userSubscriptions.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
  paystackCheckoutsDoc.mockReturnValue(docOf({ exists: false }));
});

// ─────────────────────────────────────────────
// handlePaystackChargeSuccess — no reference
// ─────────────────────────────────────────────
describe("handlePaystackChargeSuccess — without a transaction reference", () => {
  it("activates from metadata and skips the checkout-completed write", async () => {
    const result = await handler.handlePaystackChargeSuccess({
      amount: 5000,
      currency: "NGN",
      customer: { email: "buyer@example.com" },
      metadata: { email: "buyer@example.com", plan_slug: "pro_monthly", billing_interval: "month" },
    });

    expect(result).toEqual({ activated: true });
    expect(activate).toHaveBeenCalledTimes(1);
    // No reference → the pending-checkout completion write is never attempted.
    expect(paystackCheckoutsDoc).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────
// handlePaystackInvoiceFailed
// ─────────────────────────────────────────────
describe("handlePaystackInvoiceFailed", () => {
  it("only fires the reminder when the payload has no customer email", async () => {
    await handler.handlePaystackInvoiceFailed({ amount: 1000, currency: "NGN" });

    expect(handleFailedInvoice).toHaveBeenCalledTimes(1);
    expect(recordPayment).not.toHaveBeenCalled();
  });

  it("resolves subscription_doc_id from the subscription_code and records the failed payment", async () => {
    usersWhere.mockReturnValue(queryOf(userSnapshot()));
    userSubscriptions.mockReturnValue(
      queryOf({ empty: false, docs: [{ id: "subdoc_9", data: () => ({}) }] }),
    );

    await handler.handlePaystackInvoiceFailed({
      customer: { email: "buyer@example.com" },
      subscription: { subscription_code: "SUB_x" },
      reference: "ref_fail",
      amount: 1000,
      currency: "NGN",
    });

    expect(userSubscriptions).toHaveBeenCalledWith("USER_ID");
    expect(recordPayment).toHaveBeenCalledWith(
      "USER_ID",
      "ref_fail",
      expect.objectContaining({ status: "failed", subscription_doc_id: "subdoc_9" }),
    );
    expect(handleFailedInvoice).toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────
// handlePaystackSubscriptionDeleted — missing fields
// ─────────────────────────────────────────────
describe("handlePaystackSubscriptionDeleted", () => {
  it("only fires the not-renewing reminder when subscription_code is absent", async () => {
    await handler.handlePaystackSubscriptionDeleted({ customer: { email: "buyer@example.com" } });

    expect(handleNotRenewing).toHaveBeenCalledTimes(1);
    expect(userSubscriptions).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────
// handlePaystackSubscriptionCreate — missing fields
// ─────────────────────────────────────────────
describe("handlePaystackSubscriptionCreate", () => {
  it("warns and returns without stashing when subscription_code is absent", async () => {
    await handler.handlePaystackSubscriptionCreate({ customer: { email: "buyer@example.com" } });

    expect(stashSubCode).not.toHaveBeenCalled();
    expect(usersWhere).not.toHaveBeenCalled();
  });
});
