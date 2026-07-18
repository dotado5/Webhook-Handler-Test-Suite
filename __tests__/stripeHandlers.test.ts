/**
 * Executes the REAL Stripe per-event handler bodies (§7.1) — the routing tests
 * in stripeWebhookFlow.test.ts spy on these methods, so this file drives them
 * directly to cover the handler logic and the lookup helpers
 * (resolveInvoiceSubscriptionContext, getUserIdFromCustomer, etc.).
 *
 * Private methods are invoked through `(webhookHandler as any)` — deliberate, so
 * the assertions exercise the actual code paths rather than a reimplementation.
 */
import { queryOf, docOf, userSnapshot, EMPTY_SNAPSHOT } from "./helpers/webhookTestUtils";

jest.mock("../src/config/firebase", () => ({
  db: { collectionGroup: jest.fn() },
  admin: {},
}));
jest.mock("../src/config/stripe", () => ({
  __esModule: true,
  default: {
    subscriptions: { retrieve: jest.fn(async () => ({ id: "sub_1", metadata: {} })) },
    customers: { retrieve: jest.fn(async () => ({ email: "buyer@example.com" })) },
    checkout: { sessions: { retrieve: jest.fn() } },
  },
}));
jest.mock("../src/Services/SubscriptionService", () => ({
  __esModule: true,
  default: {
    syncSubscriptionFromStripe: jest.fn(async () => ({ synced: true })),
    syncCheckoutSessionPromoAudit: jest.fn(),
    recordPayment: jest.fn(),
    recordSubscriptionHistory: jest.fn(),
    invalidateEntitlementCache: jest.fn(),
    activateDirectSubscription: jest.fn(),
    mapStripeStatus: jest.fn(() => "active"),
    getPlanBySlug: jest.fn(async () => ({ name: "Pro" })),
  },
  collections: {
    users: { where: jest.fn(), doc: jest.fn() },
    userSubscriptions: jest.fn(),
    webhookFailures: { doc: jest.fn() },
  },
}));
jest.mock("../src/Services/reminder.service", () => ({
  reminderService: { handleFailedInvoice: jest.fn() },
}));
jest.mock("../src/Services/InvoiceService", () => ({
  __esModule: true,
  default: { generateInvoice: jest.fn(async () => ({ invoiceDoc: { invoice_number: "1" }, pdfBuffer: Buffer.from("x") })) },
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
import stripe from "../src/config/stripe";
import webhookHandler from "../src/Handlers/WebhookHandler";

const handler = webhookHandler as any;
const usersWhere = collections.users.where as jest.Mock;
const usersDoc = collections.users.doc as jest.Mock;
const userSubscriptions = collections.userSubscriptions as unknown as jest.Mock;
const webhookFailuresDoc = collections.webhookFailures.doc as jest.Mock;
const recordPayment = subscriptionService.recordPayment as jest.Mock;
const activate = subscriptionService.activateDirectSubscription as jest.Mock;
const subRetrieve = stripe.subscriptions.retrieve as jest.Mock;

/** A userSubscriptions QUERY whose .get() yields one sub doc with a spyable ref.update. */
function subSnapshot(data: Record<string, unknown>, update = jest.fn()) {
  return queryOf({
    empty: false,
    docs: [{ id: "subdoc_1", data: () => data, ref: { update } }],
  });
}

beforeEach(() => {
  usersWhere.mockReturnValue(queryOf(userSnapshot()));
  usersDoc.mockReturnValue(
    docOf({ exists: true, data: () => ({ FirstName: "Ada", LastName: "L", Email: "buyer@example.com" }) }),
  );
  userSubscriptions.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
  webhookFailuresDoc.mockReturnValue(docOf({ exists: false }));
});

// ─────────────────────────────────────────────
// handleSubscriptionPlanChange
// ─────────────────────────────────────────────
describe("handleSubscriptionPlanChange", () => {
  it("patches plan/status fields on the local sub and records history", async () => {
    const update = jest.fn(async () => undefined);
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro" }, update));
    const sub = {
      id: "sub_1",
      customer: "cus_1",
      metadata: { user_id: "u1", plan_slug: "pro" },
      status: "active",
      cancel_at_period_end: false,
      items: { data: [{ price: { recurring: { interval: "year" } } }] },
    };

    await handler.handleSubscriptionPlanChange(sub, { id: "evt_1" });

    expect(userSubscriptions).toHaveBeenCalledWith("u1");
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ plan_slug: "pro", billing_interval: "year", status: "active" }),
    );
    expect(subscriptionService.recordSubscriptionHistory).toHaveBeenCalled();
    expect(subscriptionService.invalidateEntitlementCache).toHaveBeenCalledWith("u1");
  });

  it("records a webhook failure when the user cannot be resolved", async () => {
    usersWhere.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
    (stripe.customers.retrieve as jest.Mock).mockResolvedValue({ email: null });
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);
    const sub = {
      id: "sub_1",
      customer: "cus_missing",
      metadata: {},
      status: "active",
      cancel_at_period_end: false,
      items: { data: [{ price: { recurring: { interval: "month" } } }] },
    };

    await handler.handleSubscriptionPlanChange(sub, { id: "evt_1", type: "customer.subscription.updated" });

    expect(failureDoc.set).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "user_not_found" }),
      { merge: true },
    );
  });
});

// ─────────────────────────────────────────────
// handleSubscriptionDeleted
// ─────────────────────────────────────────────
describe("handleSubscriptionDeleted", () => {
  it("cancels the local sub and records history", async () => {
    const update = jest.fn(async () => undefined);
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro", billing_interval: "month" }, update));

    await handler.handleSubscriptionDeleted({ id: "sub_1", metadata: { user_id: "u1" } });

    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
    expect(subscriptionService.invalidateEntitlementCache).toHaveBeenCalledWith("u1");
  });

  it("no-ops when the subscription carries no user_id", async () => {
    await handler.handleSubscriptionDeleted({ id: "sub_1", metadata: {} });
    expect(subscriptionService.invalidateEntitlementCache).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────
// handleInvoicePaid / handleInvoicePaymentFailed
// ─────────────────────────────────────────────
function invoiceFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "in_1",
    customer: "cus_1",
    currency: "usd",
    amount_paid: 5000,
    amount_due: 5000,
    description: "Invoice",
    parent: { subscription_details: { subscription: "sub_1" } },
    lines: {
      data: [
        {
          description: "Pro plan",
          parent: { subscription_item_details: { subscription: "sub_1" } },
        },
      ],
    },
    status_transitions: { paid_at: 1_700_000_000 },
    customer_email: "buyer@example.com",
    payments: { data: [{ payment: { payment_intent: "pi_1" } }] },
    ...overrides,
  };
}

describe("handleInvoicePaid", () => {
  it("syncs the subscription, records a paid payment, and generates an invoice", async () => {
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro", billing_interval: "month" }));

    await handler.handleInvoicePaid(invoiceFixture(), { id: "evt_1", type: "invoice.paid" });

    expect(subRetrieve).toHaveBeenCalledWith("sub_1");
    expect(subscriptionService.syncSubscriptionFromStripe).toHaveBeenCalled();
    expect(recordPayment).toHaveBeenCalledWith(
      "FIRESTORE_DOC_ID",
      "in_1",
      expect.objectContaining({ status: "paid", amount: 5000 }),
    );
  });

  it("records a failure and skips when no user resolves", async () => {
    usersWhere.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
    (require("../src/config/firebase").db.collectionGroup as jest.Mock).mockReturnValue(
      queryOf(EMPTY_SNAPSHOT),
    );
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);

    await handler.handleInvoicePaid(invoiceFixture(), { id: "evt_1", type: "invoice.paid" });

    expect(recordPayment).not.toHaveBeenCalled();
    expect(failureDoc.set).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "user_not_found" }),
      { merge: true },
    );
  });
});

describe("handleInvoicePaymentFailed", () => {
  it("records a failed payment", async () => {
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro", billing_interval: "month" }));

    await handler.handleInvoicePaymentFailed(invoiceFixture());

    expect(recordPayment).toHaveBeenCalledWith(
      "FIRESTORE_DOC_ID",
      "in_1",
      expect.objectContaining({ status: "failed" }),
    );
  });
});

// ─────────────────────────────────────────────
// handleCheckoutCompleted
// ─────────────────────────────────────────────
describe("handleCheckoutCompleted", () => {
  it("activates a direct (one-off payment) subscription", async () => {
    const session = {
      id: "cs_1",
      mode: "payment",
      payment_status: "paid",
      currency: "usd",
      amount_total: 5000,
      payment_intent: "pi_1",
      metadata: { email: "buyer@example.com", plan_slug: "pro", billing_interval: "one_off" },
    };

    await handler.handleCheckoutCompleted(session);

    expect(subscriptionService.syncCheckoutSessionPromoAudit).toHaveBeenCalled();
    expect(activate).toHaveBeenCalledWith(
      "pro",
      "pi_1",
      "stripe",
      "one_off",
      "buyer@example.com",
      expect.objectContaining({ amount: 5000 }),
    );
  });

  it("syncs a subscription-mode checkout from Stripe", async () => {
    subRetrieve.mockResolvedValue({ id: "sub_1", metadata: { email: "buyer@example.com" } });
    const session = {
      id: "cs_1",
      mode: "subscription",
      subscription: "sub_1",
      customer_details: { email: "buyer@example.com" },
      metadata: {},
    };

    await handler.handleCheckoutCompleted(session);

    expect(subRetrieve).toHaveBeenCalledWith("sub_1");
    expect(subscriptionService.syncSubscriptionFromStripe).toHaveBeenCalled();
  });

  it("throws when a subscription-mode sync is skipped (→ 5xx retry)", async () => {
    (subscriptionService.syncSubscriptionFromStripe as jest.Mock).mockResolvedValue({
      synced: false,
      reason: "user_not_found",
    });
    subRetrieve.mockResolvedValue({ id: "sub_1", metadata: {} });
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);
    const session = {
      id: "cs_1",
      mode: "subscription",
      subscription: "sub_1",
      customer_details: { email: "buyer@example.com" },
      metadata: {},
    };

    await expect(handler.handleCheckoutCompleted(session)).rejects.toThrow(/sync skipped/);
    expect(failureDoc.set).toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────
// Helper / fallback branch coverage
// ─────────────────────────────────────────────
describe("WebhookHandler — Stripe helper & fallback branches", () => {
  it("resolves the user via email lookup when metadata + customer both miss", async () => {
    // No user_id, no stripe_customer_id match → email lookup wins.
    (stripe.customers.retrieve as jest.Mock).mockResolvedValue({
      email: "buyer@example.com",
      deleted: false,
    });
    usersWhere.mockImplementation((field: string) =>
      queryOf(field === "Email" ? userSnapshot() : EMPTY_SNAPSHOT),
    );
    const update = jest.fn(async () => undefined);
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro" }, update));

    await handler.handleSubscriptionPlanChange(
      {
        id: "sub_1",
        customer: "cus_1",
        metadata: {},
        status: "active",
        cancel_at_period_end: false,
        items: { data: [{ price: { recurring: { interval: "month" } } }] },
      },
      { id: "evt_1" },
    );

    expect(stripe.customers.retrieve).toHaveBeenCalledWith("cus_1");
    expect(update).toHaveBeenCalled();
  });

  it("no-ops when there is no local subscription doc to patch", async () => {
    userSubscriptions.mockReturnValue(queryOf(EMPTY_SNAPSHOT));

    await handler.handleSubscriptionPlanChange(
      {
        id: "sub_1",
        customer: "cus_1",
        metadata: { user_id: "u1" },
        status: "active",
        cancel_at_period_end: false,
        items: { data: [{ price: { recurring: { interval: "month" } } }] },
      },
      { id: "evt_1" },
    );

    expect(subscriptionService.recordSubscriptionHistory).not.toHaveBeenCalled();
  });

  it("records a subscription_sync_failed audit but still records the payment", async () => {
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro", billing_interval: "month" }));
    subRetrieve.mockRejectedValue(new Error("stripe timeout"));
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);

    await handler.handleInvoicePaid(invoiceFixture(), { id: "evt_1", type: "invoice.paid" });

    expect(failureDoc.set).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "subscription_sync_failed" }),
      { merge: true },
    );
    expect(recordPayment).toHaveBeenCalled(); // sync failure is non-fatal
  });

  it("handles an invoice with no resolvable subscription id", async () => {
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro", billing_interval: "month" }));
    const invoice = invoiceFixture({
      parent: { subscription_details: { subscription: null } },
      lines: { data: [{ description: "x", parent: { subscription_item_details: { subscription: null } } }] },
    });

    await handler.handleInvoicePaid(invoice, { id: "evt_1", type: "invoice.paid" });

    expect(subRetrieve).not.toHaveBeenCalled(); // no sub id → no retrieve
    expect(recordPayment).toHaveBeenCalled();
  });

  it("falls back to the invoice line item for the subscription id", async () => {
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro", billing_interval: "month" }));
    const invoice = invoiceFixture({
      parent: { subscription_details: { subscription: null } },
      lines: {
        data: [{ description: "x", parent: { subscription_item_details: { subscription: "sub_line" } } }],
      },
    });

    await handler.handleInvoicePaymentFailed(invoice);

    expect(recordPayment).toHaveBeenCalledWith(
      "FIRESTORE_DOC_ID",
      "in_1",
      expect.objectContaining({ status: "failed" }),
    );
  });

  it("resolves the sub via a collection-group query when the user path misses", async () => {
    userSubscriptions.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
    (require("../src/config/firebase").db.collectionGroup as jest.Mock).mockReturnValue(
      queryOf({
        empty: false,
        docs: [
          {
            id: "cg_sub",
            data: () => ({ user_id: "u2", plan_slug: "pro", billing_interval: "month" }),
            ref: { parent: { parent: { id: "u2" } } },
          },
        ],
      }),
    );

    await handler.handleInvoicePaymentFailed(invoiceFixture());

    expect(recordPayment).toHaveBeenCalledWith(
      "u2",
      "in_1",
      expect.objectContaining({ subscription_doc_id: "cg_sub" }),
    );
  });

  it("swallows a renewal-invoice generation failure (fire-and-forget)", async () => {
    userSubscriptions.mockReturnValue(subSnapshot({ plan_slug: "pro", billing_interval: "month" }));
    subRetrieve.mockResolvedValue({ id: "sub_1", metadata: {} });
    (require("../src/Services/InvoiceService").default.generateInvoice as jest.Mock).mockRejectedValue(
      new Error("pdf boom"),
    );

    await expect(
      handler.handleInvoicePaid(invoiceFixture(), { id: "evt_1", type: "invoice.paid" }),
    ).resolves.toBeUndefined();
    // let the fire-and-forget .catch settle
    await new Promise((resolve) => setImmediate(resolve));

    expect(recordPayment).toHaveBeenCalled();
  });

  it("getEmailFromCustomer returns null for a deleted customer", async () => {
    (stripe.customers.retrieve as jest.Mock).mockResolvedValue({ deleted: true });
    const email = await handler.getEmailFromCustomer("cus_gone");
    expect(email).toBeNull();
  });

  it("getEmailFromCustomer returns null when the lookup throws", async () => {
    (stripe.customers.retrieve as jest.Mock).mockRejectedValue(new Error("stripe down"));
    const email = await handler.getEmailFromCustomer("cus_err");
    expect(email).toBeNull();
  });
});
