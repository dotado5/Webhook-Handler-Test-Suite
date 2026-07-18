import { type Request, type Response } from "express";
import subscriptionService, { collections } from "../../Services/SubscriptionService";
import entitlementService from "../../Services/EntitlementService";
import webhookHandler from "../../Handlers/WebhookHandler";
import { logger } from "firebase-functions/v2";

const getRawRequestBody = (req: Request): Buffer => {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (Buffer.isBuffer(rawBody)) return rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return Buffer.from(req.body);
  return Buffer.from(JSON.stringify(req.body ?? {}));
};

// ─────────────────────────────────────────────
// Webhook handlers
// IMPORTANT: These routes must be mounted BEFORE express.json() in index.ts
// so that rawBodySaver can capture the raw buffer for Stripe signature verification.
// ─────────────────────────────────────────────

export const handleStripeWebhook = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const rawBody =
      (req as Request & { rawBody?: Buffer }).rawBody ??
      (Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(JSON.stringify(req.body ?? {})));

    const result = await webhookHandler.handleWebhook(
      rawBody,
      req.headers["stripe-signature"] as string,
    );
    res.status(200).json(result);
  } catch (err) {
    if ((err as Error).message === "Invalid webhook signature") {
      // Return only a generic 400 — never echo request internals or any part of
      // the signing secret in the response body.
      res.status(400).json({ error: "Invalid signature" });
      return;
    }
    logger.error("Webhook processing error:", err);
    res.status(500).json({ error: "Webhook processing failed" });
  }
};
export const createCustomerPortalSession = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const url = await subscriptionService.createPortalSession(req.user!.email);
    res.status(201).json({ portal_url: url });
  } catch (err) {
    logger.error("Portal session creation failed:", err);
    res.status(400).json({ error: (err as Error).message });
  }
};

export const reactivateSubscription = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    await subscriptionService.reactivateSubscription(req.user!.id);
    res
      .status(201)
      .json({ success: true, message: "Subscription reactivated" });
  } catch (err) {
    logger.error("Reactivation failed:", err);
    res.status(400).json({ error: (err as Error).message });
  }
};

export const getInvoices = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const limit = Math.min(parseInt((req.query.limit as string) ?? "20"), 100);
    const startAfter = req.query.start_after as string | undefined;
    const history = await subscriptionService.getPaymentHistory(
      req.user!.id,
      limit,
      startAfter,
    );
    res.status(201).json({ invoices: history });
  } catch (err) {
    logger.error("Failed to fetch invoices:", err);
    res.status(500).json({ error: "Failed to load payment history" });
  }
};

export const getEntitlements = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    // Usage is keyed by the Users-collection document `Id` (resolved via email),
    // not the Firebase uid on req.user.id — same resolution the metering uses.
    const email = req.user?.email;
    if (!email) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const snapshot = await collections.users
      .where("Email", "==", email)
      .get();
    if (snapshot.empty) {
      res.status(404).json({ error: "User profile not found" });
      return;
    }

    const userId = snapshot.docs[0].data().Id as string;
    const usage = await entitlementService.getAllUsage(userId);
    res.status(200).json(usage);
  } catch (err) {
    logger.error("Failed to fetch entitlements:", err);
    res.status(500).json({ error: "Failed to load entitlements" });
  }
};

export const handlePaystackWebhook = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const rawBody = getRawRequestBody(req);
    const result = await webhookHandler.handlePaystackWebhook(
      rawBody,
      req.headers["x-paystack-signature"] as string,
    );
    res.status(200).json(result);
  } catch (err) {
    if ((err as Error).message === "Invalid webhook signature") {
      res.status(400).json({ error: "Invalid signature" });
      return;
    }
    logger.error("Paystack webhook processing failed:", err);
    res.status(500).json({ error: "Webhook processing failed" });
  }
};
