import express, { Router } from "express";

import {
  handleStripeWebhook,
  handlePaystackWebhook,
} from "../../Controllers/Payment/Billing.controller";

const router = Router();

// Webhooks — mounted before express.json() in index.ts.
// Each webhook route uses a dedicated express.raw() parser so signature
// verification receives the exact request bytes. Paystack (HMAC SHA-512) and
// Stripe both require the unmodified raw body — reserializing a parsed body
// would change the bytes and break verification.
// test webhook
router.post(
  "/test/webhooks/stripe",
  express.raw({ type: "application/json" }),
  handleStripeWebhook,
);
router.post(
  "/test/webhooks/paystack",
  express.raw({ type: "application/json" }),
  handlePaystackWebhook,
);

// live webhook
router.post(
  "/live/webhooks/stripe",
  express.raw({ type: "application/json" }),
  handleStripeWebhook,
);
router.post(
  "/live/webhooks/paystack",
  express.raw({ type: "application/json" }),
  handlePaystackWebhook,
);

export default router;
