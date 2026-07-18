/**
 * Handler-level tests for multi-project routing inside handlePaystackWebhook (§6).
 *
 * The router itself is unit-tested in paystackRouter.test.ts; here the router is
 * MOCKED so each routing branch of the handler can be driven deterministically:
 * resolution skip, unresolved→fallback, unresolved→dead-letter, foreign→forward
 * (success/fail), and project-scoped idempotency keys.
 */
import {
  signPaystack,
  queryOf,
  docOf,
  userSnapshot,
  EMPTY_SNAPSHOT,
} from "./helpers/webhookTestUtils";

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
  isForeignProject: jest.fn(),
  forwardToProject: jest.fn(),
}));

import subscriptionService, {
  collections,
} from "../src/Services/SubscriptionService";
import { reminderService } from "../src/Services/reminder.service";
import * as paystackRouter from "../src/Handlers/paystackRouter";
import webhookHandler from "../src/Handlers/WebhookHandler";

const activate = subscriptionService.activateDirectSubscription as jest.Mock;
const usersWhere = collections.users.where as jest.Mock;
const userSubscriptions = collections.userSubscriptions as unknown as jest.Mock;
const paystackCheckoutsDoc = collections.paystackCheckouts.doc as jest.Mock;
const processedEventsDoc = collections.processedEvents.doc as jest.Mock;
const webhookFailuresDoc = collections.webhookFailures.doc as jest.Mock;

const resolveProject = paystackRouter.resolveProject as jest.Mock;
const isForeignProject = paystackRouter.isForeignProject as jest.Mock;
const forwardToProject = paystackRouter.forwardToProject as jest.Mock;

const SECRET = "sk_test_secret";
const sign = (body: unknown) => signPaystack(body, SECRET);

const chargeSuccess = (reference = "ps_ref") => ({
  event: "charge.success",
  data: {
    reference,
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

beforeEach(() => {
  process.env.PAYSTACK_SECRET_KEY = SECRET;
  usersWhere.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
  userSubscriptions.mockReturnValue(queryOf(EMPTY_SNAPSHOT));
  paystackCheckoutsDoc.mockReturnValue(docOf({ exists: false }));
  processedEventsDoc.mockReturnValue(docOf({ exists: false }));
  webhookFailuresDoc.mockReturnValue(docOf({ exists: false }));
  activate.mockResolvedValue(undefined);
  // Reset the mutable flag + router fns each test.
  (paystackRouter as any).FALLBACK_UNRESOLVED_TO_LOCAL = true;
  resolveProject.mockResolvedValue({ projectId: "aicvjobs", via: "metadata" });
  isForeignProject.mockReturnValue(false);
  forwardToProject.mockResolvedValue(true);
});

// ─────────────────────────────────────────────
// §6.3 resolution skip
// ─────────────────────────────────────────────
describe("multi-project — resolution skipping", () => {
  it("skips project resolution for subscription.expiring_cards", async () => {
    const { rawBody, signature } = sign({
      event: "subscription.expiring_cards",
      data: { digest: true },
    });

    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(resolveProject).not.toHaveBeenCalled();
    expect(reminderService.handleExpiringCards).toHaveBeenCalled();
    expect(result).toEqual({ status: "processed", type: "subscription.expiring_cards" });
  });
});

// ─────────────────────────────────────────────
// §6.3 unresolved → fallback vs dead-letter
// ─────────────────────────────────────────────
describe("multi-project — unresolved events", () => {
  it("processes locally when unresolved and the rollout fallback is ON", async () => {
    resolveProject.mockResolvedValue({ projectId: null, via: "unresolved", planCode: null });
    (paystackRouter as any).FALLBACK_UNRESOLVED_TO_LOCAL = true;

    const { rawBody, signature } = sign(chargeSuccess());
    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(result).toEqual({ status: "processed", type: "charge.success" });
    expect(isForeignProject).toHaveBeenCalledWith("aicvjobs");
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("dead-letters (2xx, no side effect) when unresolved and the fallback is OFF", async () => {
    resolveProject.mockResolvedValue({ projectId: null, via: "unresolved", planCode: null });
    (paystackRouter as any).FALLBACK_UNRESOLVED_TO_LOCAL = false;
    const failureDoc = docOf({ exists: false });
    webhookFailuresDoc.mockReturnValue(failureDoc);

    const { rawBody, signature } = sign(chargeSuccess());
    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(result).toEqual({ status: "dead_lettered", type: "charge.success" });
    expect(activate).not.toHaveBeenCalled();
    expect(failureDoc.set).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "project_unresolved" }),
      { merge: true },
    );
  });
});

// ─────────────────────────────────────────────
// §6.4 foreign project forwarding
// ─────────────────────────────────────────────
describe("multi-project — foreign forwarding", () => {
  it("forwards a foreign event and marks it processed on downstream 2xx", async () => {
    resolveProject.mockResolvedValue({ projectId: "project_b", via: "metadata" });
    isForeignProject.mockReturnValue(true);
    forwardToProject.mockResolvedValue(true);
    const processedDoc = docOf({ exists: false });
    processedEventsDoc.mockReturnValue(processedDoc);

    const { rawBody, signature } = sign(chargeSuccess());
    const result = await webhookHandler.handlePaystackWebhook(rawBody, signature);

    expect(forwardToProject).toHaveBeenCalledWith("project_b", rawBody);
    expect(result).toEqual({ status: "forwarded", type: "charge.success", project: "project_b" });
    expect(processedDoc.set).toHaveBeenCalledTimes(1);
    expect(activate).not.toHaveBeenCalled(); // never processed locally
  });

  it("throws (5xx) and does NOT mark processed when the downstream forward fails", async () => {
    resolveProject.mockResolvedValue({ projectId: "project_b", via: "metadata" });
    isForeignProject.mockReturnValue(true);
    forwardToProject.mockResolvedValue(false);
    const processedDoc = docOf({ exists: false });
    processedEventsDoc.mockReturnValue(processedDoc);

    const { rawBody, signature } = sign(chargeSuccess());

    await expect(
      webhookHandler.handlePaystackWebhook(rawBody, signature),
    ).rejects.toThrow(/Forward to project project_b/);
    expect(processedDoc.set).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────
// §6.5 project-scoped idempotency key
// ─────────────────────────────────────────────
describe("multi-project — project-scoped idempotency", () => {
  it("keys the idempotency record by projectId:event:stableId", async () => {
    resolveProject.mockResolvedValue({ projectId: "project_b", via: "metadata" });
    isForeignProject.mockReturnValue(true);
    forwardToProject.mockResolvedValue(true);

    const { rawBody, signature } = sign(chargeSuccess("ps_scoped"));
    await webhookHandler.handlePaystackWebhook(rawBody, signature);

    // isEventProcessed + markEventProcessed both address the scoped id.
    expect(processedEventsDoc).toHaveBeenCalledWith("project_b:charge.success:ps_scoped");
  });

  it("does not collide across projects for the same stable id", async () => {
    // Same stable id, two different projects → two distinct idempotency keys.
    resolveProject.mockResolvedValueOnce({ projectId: "aicvjobs", via: "metadata" });
    const local = sign(chargeSuccess("SAME_ID"));
    await webhookHandler.handlePaystackWebhook(local.rawBody, local.signature);

    resolveProject.mockResolvedValueOnce({ projectId: "project_b", via: "metadata" });
    isForeignProject.mockReturnValue(true);
    const foreign = sign(chargeSuccess("SAME_ID"));
    await webhookHandler.handlePaystackWebhook(foreign.rawBody, foreign.signature);

    expect(processedEventsDoc).toHaveBeenCalledWith("aicvjobs:charge.success:SAME_ID");
    expect(processedEventsDoc).toHaveBeenCalledWith("project_b:charge.success:SAME_ID");
  });
});
