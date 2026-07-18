import Stripe from "stripe";
import crypto from "crypto";
import { Timestamp } from "firebase-admin/firestore";
import stripe from "../config/stripe";
import { db } from "../config/firebase";
import subscriptionService, {
  collections,
} from "../Services/SubscriptionService";
import type {
  WebhookResult,
  ProcessedEventDoc,
  PaymentDoc,
  WebhookFailureDoc,
  PaystackCheckoutDoc,
  BillingInterval,
} from "../types/subscriptionFlow.type";
import { logger } from "firebase-functions/v2";
import { reminderService } from "../Services/reminder.service";
import invoiceService from "../Services/InvoiceService";
import * as paystackRouter from "./paystackRouter";
import { LOCAL_PROJECT_ID } from "./paystackRouter";

class WebhookHandler {
  /**
   * Process a raw webhook request from Stripe,
   * @param {Buffer} rawBody - The raw request body
   * @param {string} signature - Stripe signature header
   * idempotency check to prevent duplicate processing
   * route to handler based on event type
   * mark as processed to prevent duplicate processing
   */
  async handleWebhook(
    rawBody: Buffer,
    signature: string,
  ): Promise<WebhookResult> {
    logger.log("Webhook called.");

    // ─── Step 1: Verify signature ───
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(
        rawBody,
        signature,
        process.env.STRIPE_WEBHOOK_SECRET!,
      );
    } catch (err) {
      logger.error(
        `Webhook signature verification failed: ${(err as Error).message}`,
      );
      throw new Error("Invalid webhook signature");
    }

    // ─── Step 2: Idempotency check ───
    const alreadyProcessed = await this.isEventProcessed(event.id);
    if (alreadyProcessed) {
      logger.info(`Webhook event ${event.id} already processed, skipping`);
      return { status: "already_processed" };
    }

    // ─── Step 3: Route to handler ───
    logger.info(`Processing webhook: ${event.type} (${event.id})`);

    try {
      switch (event.type) {
        case "customer.subscription.updated": {
          const sub = event.data.object as Stripe.Subscription;
          await this.handleSubscriptionPlanChange(sub, event);
          break;
        }

        case "customer.subscription.deleted":
          await this.handleSubscriptionDeleted(
            event.data.object as Stripe.Subscription,
          );
          break;

        case "invoice.paid":
          await this.handleInvoicePaid(
            event.data.object as Stripe.Invoice,
            event,
          );
          break;

        case "invoice.payment_failed":
          {
            await this.handleInvoicePaymentFailed(
              event.data.object as Stripe.Invoice,
            );

            const invoice = event.data.object as Stripe.Invoice;
            await reminderService.handleFailedInvoice(invoice);
          }
          break;

        case "checkout.session.completed":
          await this.handleCheckoutCompleted(
            event.data.object as Stripe.Checkout.Session,
          );
          break;

        case "promotion_code.updated":
          await subscriptionService.syncPromoCodeAudit(
            event.data.object as Stripe.PromotionCode,
          );
          break;

        default:
          logger.debug(`Unhandled event type: ${event.type}`);
      }

      // ─── Step 4: Mark as processed ───
      await this.markEventProcessed(event.id, event.type);
      return { status: "processed", type: event.type };
    } catch (err) {
      logger.error(
        `Error processing webhook ${event.type} (${event.id}):`,
        err,
      );
      throw err;
    }
  }

  /**
   * Process a raw webhook request from Paystack
   * @param {Buffer} rawBody - The raw request body
   * @param {string} signature - Paystack signature header
   */
  async handlePaystackWebhook(
    rawBody: Buffer,
    signature: string,
  ): Promise<WebhookResult> {
    const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || "";
    if (!PAYSTACK_SECRET_KEY || !signature) {
      throw new Error("Invalid webhook signature");
    }

    // Bug #12 fix: validate the signature is a proper hex string before
    // attempting Buffer.from(..., "hex") and timingSafeEqual — an invalid
    // hex string would silently produce an empty/short buffer and give a
    // misleading error message.
    if (!signature || !/^[0-9a-f]+$/i.test(signature)) {
      logger.warn(
        "Paystack webhook: invalid or missing signature header format",
      );
      throw new Error("Invalid webhook signature");
    }

    const hash = crypto
      .createHmac("sha512", PAYSTACK_SECRET_KEY)
      .update(rawBody)
      .digest("hex");

    const expected = Buffer.from(hash, "hex");
    const received = Buffer.from(signature, "hex");
    if (
      expected.length !== received.length ||
      !crypto.timingSafeEqual(expected, received)
    ) {
      throw new Error("Invalid webhook signature");
    }

    const event = JSON.parse(rawBody.toString());

    // ─── Multi-project routing ───
    // The shared Paystack account fans every event to this one URL, so resolve
    // which project each event belongs to before doing anything with it.
    //
    // `subscription.expiring_cards` is an account-wide digest with no single
    // plan_code and can span projects; it stays local for now (per-entry routing
    // is a documented TODO), so we skip resolution for it.
    let projectId: string = LOCAL_PROJECT_ID;
    const stableId =
      event.data?.id ||
      event.data?.reference ||
      crypto.createHash("md5").update(rawBody).digest("hex");

    if (event.event !== "subscription.expiring_cards") {
      // A plan-lookup failure inside resolveProject throws → caught by the
      // outer try below → rethrown as 5xx so Paystack retries (transient).
      const resolution = await paystackRouter.resolveProject(event.data);

      if (resolution.projectId) {
        projectId = resolution.projectId;
      } else if (paystackRouter.FALLBACK_UNRESOLVED_TO_LOCAL) {
        logger.warn(
          `[Paystack] project unresolved for ${event.event} ` +
            `(via=${resolution.via}, plan_code=${resolution.planCode ?? "none"}); ` +
            `rollout fallback → ${paystackRouter.LOCAL_PROJECT_ID}`,
        );
        projectId = paystackRouter.LOCAL_PROJECT_ID;
      } else {
        // Dead-letter and ACK: retrying won't add routing info (§9).
        const deadId = `unresolved:${event.event}:${stableId}`;
        await this.recordPaystackWebhookFailure(
          deadId,
          event.event,
          "project_unresolved",
          event.data,
        );
        logger.warn(`[Paystack] dead-lettered unresolved event ${deadId}`);
        return { status: "dead_lettered", type: event.event };
      }
    }

    // Idempotency key is scoped per project so identical stable-ids from
    // different projects can't collide.
    const eventId = `${projectId}:${event.event}:${stableId}`;

    const alreadyProcessed = await this.isEventProcessed(eventId);
    if (alreadyProcessed) {
      logger.info(
        `Paystack webhook event ${eventId} already processed, skipping`,
      );
      return { status: "already_processed" };
    }

    // ─── Foreign project → forward to its service, then mark processed ───
    if (paystackRouter.isForeignProject(projectId)) {
      const forwarded = await paystackRouter.forwardToProject(projectId, rawBody);
      if (!forwarded) {
        // Downstream failed — do NOT mark processed; 5xx so Paystack retries.
        throw new Error(
          `Forward to project ${projectId} for ${event.event} failed`,
        );
      }
      await this.markEventProcessed(eventId, event.event);
      logger.info(`[Paystack] forwarded ${event.event} to ${projectId} (${eventId})`);
      return { status: "forwarded", type: event.event, project: projectId };
    }

    logger.info(
      `Processing Paystack webhook: ${event.event} (${eventId}) [project=${projectId}]`,
    );

    try {
      switch (event.event) {
        case "charge.success": {
          const result = await this.handlePaystackChargeSuccess(event.data);
          if (!result.activated) {
            // No subscription was written (e.g. missing metadata, unknown
            // user/plan). Record it for audit/retry before marking processed
            // so the skip isn't silently lost.
            await this.recordPaystackWebhookFailure(
              eventId,
              event.event,
              result.reason ?? "not_activated",
              event.data,
            );
          }
          break;
        }
        case "subscription.expiring_cards":
          await reminderService.handleExpiringCards(event.data);
          break;
        case "invoice.failed":
        case "invoice.payment_failed":
          await this.handlePaystackInvoiceFailed(event.data);
          break;
        case "subscription.not_renewing":
        case "subscription.disable":
          await this.handlePaystackSubscriptionDeleted(event.data);
          break;
        case "subscription.create":
          await this.handlePaystackSubscriptionCreate(event.data);
          break;
        default:
          logger.debug(`Unhandled Paystack event type: ${event.event}`);
      }

      await this.markEventProcessed(eventId, event.event);
      return { status: "processed", type: event.event };
    } catch (err) {
      logger.error(
        `Error processing Paystack webhook ${event.event} (${eventId}):`,
        err,
      );
      // Record the processing error for audit. The event is intentionally NOT
      // marked processed (we rethrow), so Paystack will retry transient failures.
      await this.recordPaystackWebhookFailure(
        eventId,
        event.event,
        "processing_error",
        event.data,
        (err as Error).message,
      ).catch((recordErr) =>
        logger.warn(
          `Failed to record Paystack webhook failure for ${eventId}:`,
          recordErr,
        ),
      );
      throw err;
    }
  }

  // ─────────────────────────────────────────────
  // Event Handlers
  // ─────────────────────────────────────────────

  /**
   * Handles plan-change signals from Stripe (upgrades, downgrades,
   * cancel_at_period_end toggles). Patches only plan/status fields on the
   * local subscription doc — period dates and payments are NOT touched here;
   * those are owned exclusively by handleInvoicePaid.
   * @param {Stripe.Subscription} sub - The updated Stripe subscription
   * @param {Stripe.Event} event - The originating Stripe event
   */
  private async handleSubscriptionPlanChange(
    sub: Stripe.Subscription,
    event: Stripe.Event,
  ): Promise<void> {
    // Resolve userId — prefer subscription metadata first (cheapest), then
    // fall back to a customer lookup, then an email lookup.
    let userId: string | null = sub.metadata?.user_id || null;

    if (!userId) {
      userId = await this.getUserIdFromCustomer(sub.customer as string);
    }

    if (!userId) {
      const email =
        sub.metadata?.email ||
        (await this.getEmailFromCustomer(sub.customer as string));
      if (email) {
        const userSnap = await collections.users
          .where("Email", "==", email)
          .limit(1)
          .get();
        if (!userSnap.empty) {
          // Local subscriptions are stored under the user's `Id` field, not the
          // Firestore doc id — use Id so the lookup below resolves the doc.
          userId =
            (userSnap.docs[0].data().Id as string | undefined) ??
            userSnap.docs[0].id;
        }
      }
    }

    if (!userId) {
      logger.warn(
        `customer.subscription.updated: cannot resolve user for customer ${sub.customer as string}, sub ${sub.id} — skipping`,
      );
      await this.recordWebhookFailure(event, sub, "user_not_found");
      return;
    }

    // Find the existing local subscription doc by Stripe subscription ID
    const subSnap = await collections
      .userSubscriptions(userId)
      .where("stripe_subscription_id", "==", sub.id)
      .limit(1)
      .get();

    if (subSnap.empty) {
      // No local doc yet — nothing to patch. invoice.paid will create it
      // when the first payment arrives.
      logger.warn(
        `customer.subscription.updated: no local doc for Stripe sub ${sub.id}, user ${userId} — skipping`,
      );
      return;
    }

    const subDoc = subSnap.docs[0];
    const planSlug =
      sub.metadata?.plan_slug ?? (subDoc.data().plan_slug as string);

    // Derive billing interval from the Stripe price object
    const rawInterval = sub.items.data[0]?.price?.recurring?.interval;
    const billingInterval: "year" | "day" | "month" =
      rawInterval === "year" ? "year" : rawInterval === "day" ? "day" : "month";

    const status = subscriptionService.mapStripeStatus(sub.status as any);

    // Preserve existing cancelled_at when cancel_at_period_end is still set;
    // clear it when the cancellation has been reversed.
    const cancelledAt = sub.cancel_at_period_end
      ? (subDoc.data().cancelled_at ?? Timestamp.now())
      : null;

    await subDoc.ref.update({
      plan_slug: planSlug,
      billing_interval: billingInterval,
      status,
      cancel_at_period_end: sub.cancel_at_period_end,
      cancelled_at: cancelledAt,
      stripe_customer_id: sub.customer as string,
      updated_at: Timestamp.now(),
    });

    await subscriptionService.recordSubscriptionHistory(userId, {
      subscription_doc_id: subDoc.id,
      provider: "stripe",
      event_type: "plan_changed",
      plan_slug: planSlug,
      status,
      billing_interval: billingInterval,
      provider_reference: sub.id,
      metadata: {
        stripe_customer_id: sub.customer as string,
        cancel_at_period_end: sub.cancel_at_period_end,
        stripe_event_id: event.id,
      },
    });

    await subscriptionService.invalidateEntitlementCache(userId);
    logger.info(
      `Plan change recorded: sub ${sub.id}, user ${userId}, plan ${planSlug}, status ${status}`,
    );
  }

  private async handleSubscriptionDeleted(
    stripeSubscription: Stripe.Subscription,
  ): Promise<void> {
    const userId = stripeSubscription.metadata.user_id;
    if (!userId) return;

    // Find and update the local subscription doc
    const snap = await collections
      .userSubscriptions(userId)
      .where("stripe_subscription_id", "==", stripeSubscription.id)
      .limit(1)
      .get();

    if (!snap.empty) {
      const subscriptionDoc = snap.docs[0];
      await subscriptionDoc.ref.update({
        status: "cancelled",
        updated_at: Timestamp.now(),
      });
      await subscriptionService.recordSubscriptionHistory(userId, {
        subscription_doc_id: subscriptionDoc.id,
        provider: "stripe",
        event_type: "deleted",
        plan_slug: subscriptionDoc.data().plan_slug ?? null,
        status: "cancelled",
        billing_interval: subscriptionDoc.data().billing_interval ?? null,
        provider_reference: stripeSubscription.id,
        metadata: {},
      });
    }

    await subscriptionService.invalidateEntitlementCache(userId);
    logger.info(
      `Subscription ${stripeSubscription.id} deleted for user ${userId}`,
    );
  }

  private async handleInvoicePaid(
    invoice: Stripe.Invoice,
    event: Stripe.Event,
  ): Promise<void> {
    const stripeSubscriptionId =
      this.getStripeSubscriptionIdFromInvoice(invoice);
    const context = await this.resolveInvoiceSubscriptionContext(invoice);
    if (!context.userId) {
      logger.warn(
        `Invoice ${invoice.id} paid but no user could be resolved for customer ${invoice.customer} or subscription ${stripeSubscriptionId}`,
      );
      await this.recordInvoiceWebhookFailure(event, invoice, "user_not_found");
      return;
    }

    const { userId, subscriptionDocId, planSlug, billingInterval } = context;

    // ─── Step 1: Sync subscription renewal from Stripe ───
    // invoice.paid is the authoritative anchor for renewals. Fetching the live
    // Stripe subscription guarantees that current_period_start/end are always
    // sourced from Stripe, not derived locally.
    if (stripeSubscriptionId) {
      try {
        const stripeSubscription =
          await stripe.subscriptions.retrieve(stripeSubscriptionId);
        const email = (invoice.customer_email as string | null) ?? null;
        await subscriptionService.syncSubscriptionFromStripe(
          stripeSubscription,
          email,
        );
      } catch (err) {
        // Non-fatal: a sync failure must not prevent the payment from being
        // recorded — the sub period may already be up-to-date from a prior event.
        logger.warn(
          `handleInvoicePaid: failed to sync subscription ${stripeSubscriptionId} for invoice ${invoice.id}:`,
          err,
        );
        await this.recordInvoiceWebhookFailure(
          event,
          invoice,
          "subscription_sync_failed",
        );
      }
    } else {
      logger.info(`error stripeSubscriptionId was not found.`);
    }

    // ─── Step 2: Record payment ───
    const paymentData: PaymentDoc = {
      user_id: userId,
      subscription_doc_id: subscriptionDocId,
      stripe_invoice_id: invoice.id,
      // Bug #3 fix: payments.data may be empty on zero-amount or trial invoices.
      stripe_payment_intent_id:
        (invoice.payments?.data?.[0]?.payment?.payment_intent as
          | string
          | null
          | undefined) ?? null,
      provider: "stripe",
      provider_reference: invoice.id,
      amount: invoice.amount_paid,
      currency: invoice.currency,
      status: "paid",
      description:
        invoice.description ??
        `Invoice for ${invoice.lines?.data?.[0]?.description ?? "subscription"}`,
      paid_at: Timestamp.fromMillis(
        (invoice.status_transitions?.paid_at ?? Math.floor(Date.now() / 1000)) *
          1000,
      ),
      created_at: Timestamp.now(),
    };

    // Use invoice ID as doc ID for natural deduplication
    await subscriptionService.recordPayment(userId, invoice.id!, paymentData);
    await subscriptionService.recordSubscriptionHistory(userId, {
      subscription_doc_id: subscriptionDocId,
      provider: "stripe",
      event_type: "renewed",
      plan_slug: planSlug,
      status: null,
      billing_interval: billingInterval as any,
      provider_reference: invoice.id,
      metadata: {
        amount: invoice.amount_paid,
        currency: invoice.currency,
        stripe_subscription_id: stripeSubscriptionId,
      },
    });

    logger.info(
      `Recorded renewal payment: ${invoice.id} for user ${userId}, amount ${invoice.amount_paid}`,
    );

    // ─── Step 3: Generate invoice (fire-and-forget) ───
    // Fetch user details for the invoice
    this.generateRenewalInvoice(
      userId,
      invoice,
      subscriptionDocId,
      planSlug,
      billingInterval,
    ).catch((err) =>
      logger.warn(
        `[WebhookHandler] Invoice generation failed for renewal ${invoice.id}:`,
        err,
      ),
    );
  }

  private async handleInvoicePaymentFailed(
    invoice: Stripe.Invoice,
  ): Promise<void> {
    const context = await this.resolveInvoiceSubscriptionContext(invoice);
    if (!context.userId) return;

    const { userId, subscriptionDocId } = context;

    // ─── Subscription lookup ───
    const paymentData: PaymentDoc = {
      user_id: userId,
      subscription_doc_id: subscriptionDocId,
      stripe_invoice_id: invoice.id,
      // Bug #3 fix: payments.data may be empty (see handleInvoicePaid).
      stripe_payment_intent_id:
        (invoice.payments?.data?.[0]?.payment?.payment_intent as
          | string
          | null
          | undefined) ?? null,
      provider: "stripe",
      provider_reference: invoice.id,
      amount: invoice.amount_due,
      currency: invoice.currency,
      status: "failed",
      description: `Payment failed: ${invoice.lines?.data?.[0]?.description ?? "subscription"}`,
      paid_at: null,
      created_at: Timestamp.now(),
    };

    await subscriptionService.recordPayment(userId, invoice.id!, paymentData);
    logger.warn(`Payment failed: ${invoice.id} for user ${userId}`);
  }

  private async handleCheckoutCompleted(
    session: Stripe.Checkout.Session,
  ): Promise<void> {
    await subscriptionService.syncCheckoutSessionPromoAudit(session);

    if (session.mode === "payment") {
      const email = session.metadata?.email;
      const planSlug = session.metadata?.plan_slug;
      const billingInterval =
        (session.metadata?.billing_interval as
          | "one_off"
          | "month"
          | "year"
          | "day"
          | undefined) ?? "one_off";

      if (session.payment_status === "paid" && email && planSlug) {
        await subscriptionService.activateDirectSubscription(
          planSlug,
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.id,
          "stripe",
          billingInterval,
          email,
          {
            amount: session.amount_total ?? undefined,
            currency: session.currency ?? "usd",
            paidAt: new Date(),
            status: "paid",
            description: `Stripe payment for ${planSlug}`,
            metadata: {
              checkout_session_id: session.id,
              payment_intent: session.payment_intent ?? null,
            },
          },
        );
      }
      return;
    }

    if (session.mode !== "subscription") return;
    logger.info(
      `Checkout completed: ${session.id}, subscription: ${session.subscription}`,
    );
    if (typeof session.subscription !== "string") return;

    const stripeSubscription = await stripe.subscriptions.retrieve(
      session.subscription,
    );
    const email =
      session.customer_details?.email ??
      session.metadata?.email ??
      (stripeSubscription.metadata?.email || null) ??
      (typeof session.customer_email === "string"
        ? session.customer_email
        : null);
    const result = await subscriptionService.syncSubscriptionFromStripe(
      stripeSubscription,
      email,
    );
    if (!result.synced) {
      await this.recordWebhookFailure(
        {
          id: session.id,
          type: "checkout.session.completed",
        } as Stripe.Event,
        stripeSubscription,
        result.reason ?? "unknown_sync_failure",
      );
      throw new Error(
        `Stripe checkout subscription sync skipped: ${result.reason ?? "unknown_sync_failure"}`,
      );
    }
  }

  /**
   * Handles a Paystack `charge.success` event. Returns a structured result so
   * the caller can distinguish a real activation from a no-op skip (e.g.
   * missing metadata) and record the skip for audit instead of silently
   * marking the event processed.
   */
  private async handlePaystackChargeSuccess(
    data: any,
  ): Promise<{ activated: boolean; reason?: string }> {
    const metadata = data.metadata || {};
    const email = metadata.email || data.customer?.email;
    let planSlug = metadata.plan_slug;
    let billingIntervalFromCheckout: BillingInterval | undefined;
    // Recovered from the plan_code on the payload via the catalog — reliable for
    // renewals, which carry neither plan_slug nor billing_interval in metadata.
    let billingIntervalFromPlanCode: BillingInterval | undefined;
    // Recovered from the existing sub on recurring charges. Renewal
    // charge.success payloads carry no billing_interval, so without this an
    // annual subscriber would be re-derived as monthly (see below).
    let billingIntervalFromExistingSub: BillingInterval | undefined;

    if (!planSlug && data.reference) {
      // Fallback 1: recover plan context from the pending checkout record
      // stored at initialization time, keyed by transaction reference. This is
      // the only source that can carry a "one_off" billing_interval.
      const checkoutSnap = await collections.paystackCheckouts
        .doc(data.reference)
        .get();
      if (checkoutSnap.exists) {
        const checkout = checkoutSnap.data() as PaystackCheckoutDoc;
        planSlug = planSlug ?? checkout.plan_slug;
        billingIntervalFromCheckout = checkout.billing_interval;
      }
    }

    if (!planSlug) {
      // Fallback 2: recover plan + interval from the plan_code on the payload
      // via the catalog. Reliable for renewals and independent of which
      // subscription is "most recent", so it resolves correctly even for users
      // who also hold a newer sub on another provider — unlike the existing-sub
      // scan below, which the plan_code path deliberately precedes.
      const planCode =
        data.plan?.plan_code ??
        data.plan_object?.plan_code ??
        (typeof data.plan === "string" ? data.plan : null);
      if (planCode) {
        const info = await subscriptionService.getPlanByPaystackCode(planCode);
        if (info) {
          planSlug = info.plan.slug;
          billingIntervalFromPlanCode = info.interval;
        }
      }
    }

    if (!planSlug && email) {
      // Fallback 3 (last resort): look up the user's most recent active
      // subscription by email. Only trusted when it is itself a Paystack sub.
      const userSnap = await collections.users
        .where("Email", "==", email)
        .limit(1)
        .get();
      if (!userSnap.empty) {
        // Subscriptions are keyed by the `Id` field, not the Firestore doc id.
        const userId = userSnap.docs[0].data().Id as string;
        const subSnap = await collections
          .userSubscriptions(userId)
          .where("status", "in", ["active", "past_due"])
          .orderBy("created_at", "desc")
          .limit(1)
          .get();
        if (!subSnap.empty) {
          const sub = subSnap.docs[0].data();
          if (sub.provider === "paystack") {
            planSlug = sub.plan_slug;
            billingIntervalFromExistingSub = sub.billing_interval ?? undefined;
          }
        }
      }
    }

    if (!email) {
      logger.warn(
        `Paystack charge.success missing email for ref ${data.reference}`,
      );
      return { activated: false, reason: "email_missing" };
    }

    if (!planSlug) {
      logger.warn(
        `Paystack charge.success missing planSlug for ref ${data.reference}`,
      );
      return { activated: false, reason: "plan_slug_missing" };
    }

    const mapPaystackInterval = (interval?: string): "month" | "year" => {
      const normalized = (interval ?? "").toLowerCase();
      return normalized === "yearly" ||
        normalized === "annually" ||
        normalized === "annual"
        ? "year"
        : "month";
    };

    // Precedence: explicit metadata (initial charge) → checkout record →
    // plan_code via catalog → existing subscription → the plan interval on the
    // payload. On renewals Paystack sends no billing_interval and `data.plan`
    // is the plan code string, so the interval is recovered from the catalog
    // (plan_code) — without this an annual sub would be mis-derived as monthly
    // and have its period truncated.
    const billingInterval =
      (metadata.billing_interval as "one_off" | "month" | "year" | undefined) ??
      billingIntervalFromCheckout ??
      billingIntervalFromPlanCode ??
      billingIntervalFromExistingSub ??
      mapPaystackInterval(data.plan_object?.interval ?? data.plan?.interval);

    // Resolve the Paystack subscription (SUB_) code. The first charge for a
    // subscription usually carries no code (it arrives on subscription.create),
    // so fall back to the (email, plan_slug) stash. activateDirectSubscription
    // prefers metadata.subscription_code over the transaction reference, so this
    // ensures the sub doc is keyed by SUB_ regardless of webhook ordering.
    let subscriptionCode: string | null =
      data.subscription?.subscription_code ?? data.subscription_code ?? null;
    if (!subscriptionCode) {
      subscriptionCode = await subscriptionService.readPaystackSubscriptionCode(
        email,
        planSlug,
      );
    }

    logger.info(`Paystack webhook charge.success processing for ${email}`);
    // A thrown activation error propagates to the caller, which records it and
    // rethrows so the event is retried (not marked processed).
    await subscriptionService.activateDirectSubscription(
      planSlug,
      data.reference,
      "paystack",
      billingInterval,
      email,
      {
        amount: data.amount,
        currency: data.currency,
        paidAt: data.paid_at ? new Date(data.paid_at) : new Date(),
        status: "paid",
        description: `Paystack payment for ${planSlug}`,
        metadata: {
          authorization_code: data.authorization?.authorization_code ?? null,
          customer_code: data.customer?.customer_code ?? null,
          gateway_response: data.gateway_response ?? null,
          subscription_code: subscriptionCode,
          event: "charge.success",
        },
      },
    );

    // Mark the pending checkout completed (best-effort; never blocks success).
    if (data.reference) {
      await collections.paystackCheckouts
        .doc(data.reference)
        .set({ status: "completed" }, { merge: true })
        .catch(() => undefined);
    }

    return { activated: true };
  }

  private async handlePaystackInvoiceFailed(data: any): Promise<void> {
    const email = data.customer?.email;
    if (!email) {
      await reminderService.handleFailedInvoice(data);
      return;
    }

    const userSnap = await collections.users
      .where("Email", "==", email)
      .limit(1)
      .get();

    if (!userSnap.empty) {
      // Subscription paths are keyed by the Users-collection `Id` field, not
      // the Firestore document id — these can differ on legacy docs.
      const userId = userSnap.docs[0].data().Id as string;
      const reference =
        data.reference || data.invoice_code || data.id?.toString() || "unknown";

      // ─── Subscription lookup ───
      const subscriptionCode =
        data.subscription?.subscription_code ?? data.subscription_code ?? null;
      let subscriptionDocId: string | null = null;

      if (subscriptionCode) {
        const subSnap = await collections
          .userSubscriptions(userId)
          .where("paystack_reference", "==", subscriptionCode)
          .limit(1)
          .get();
        if (!subSnap.empty) {
          subscriptionDocId = subSnap.docs[0].id;
        }
      }

      const paymentData: PaymentDoc = {
        user_id: userId,
        subscription_doc_id: subscriptionDocId,
        stripe_invoice_id: null,
        stripe_payment_intent_id: null,
        provider: "paystack",
        provider_reference: reference,
        amount: data.amount,
        currency: data.currency || "NGN",
        status: "failed",
        description: `Payment failed for Paystack reference ${reference}`,
        paid_at: null,
        created_at: Timestamp.now(),
      };

      await subscriptionService.recordPayment(userId, reference, paymentData);
      logger.warn(`Paystack payment failed: ${reference} for user ${userId}`);
    }

    await reminderService.handleFailedInvoice(data);
  }

  private async handlePaystackSubscriptionDeleted(data: any): Promise<void> {
    const email = data.customer?.email;
    const subscriptionCode = data.subscription_code;

    if (!email || !subscriptionCode) {
      await reminderService.handleNotRenewing(data);
      return;
    }

    const userSnap = await collections.users
      .where("Email", "==", email)
      .limit(1)
      .get();

    if (!userSnap.empty) {
      // Use the `Id` field (not the Firestore doc id) so the subscription
      // path matches the one used during activation.
      const userId = userSnap.docs[0].data().Id as string;

      const snap = await collections
        .userSubscriptions(userId)
        .where("paystack_reference", "==", subscriptionCode)
        .limit(1)
        .get();

      if (!snap.empty) {
        const subscriptionDoc = snap.docs[0];
        await subscriptionDoc.ref.update({
          status: "cancelled",
          updated_at: Timestamp.now(),
        });
        await subscriptionService.recordSubscriptionHistory(userId, {
          subscription_doc_id: subscriptionDoc.id,
          provider: "paystack",
          event_type: "deleted",
          plan_slug: subscriptionDoc.data().plan_slug ?? null,
          status: "cancelled",
          billing_interval: subscriptionDoc.data().billing_interval ?? null,
          provider_reference: subscriptionCode,
          metadata: {},
        });
      }

      await subscriptionService.invalidateEntitlementCache(userId);
      logger.info(
        `Paystack subscription ${subscriptionCode} deleted/not renewing for user ${userId}`,
      );
    }

    await reminderService.handleNotRenewing(data);
  }

  private async handlePaystackSubscriptionCreate(data: any): Promise<void> {
    const email = data.customer?.email;
    const subscriptionCode = data.subscription_code;

    if (!email || !subscriptionCode) {
      logger.warn(
        "Paystack subscription.create missing email or subscription_code",
      );
      return;
    }

    // Resolve the plan slug from the plan_code so we can (a) match the right
    // subscription when a user has several and (b) key the stash precisely.
    const planCode =
      data.plan?.plan_code ??
      data.plan_object?.plan_code ??
      (typeof data.plan === "string" ? data.plan : null);
    const planInfo = planCode
      ? await subscriptionService.getPlanByPaystackCode(planCode)
      : null;
    const planSlug = planInfo?.plan.slug ?? null;

    // Always stash the SUB_ code, keyed by (email, plan_slug). This makes the
    // subscription.create ↔ charge.success handoff order-independent: if this
    // event arrives before charge.success has created the sub doc, charge.success
    // will adopt the code from the stash instead of writing the transaction ref.
    await subscriptionService.stashPaystackSubscriptionCode(
      email,
      planSlug,
      subscriptionCode,
      data.customer?.customer_code ?? null,
    );

    const userSnap = await collections.users
      .where("Email", "==", email)
      .limit(1)
      .get();

    if (userSnap.empty) return;

    // Use the `Id` field (not the Firestore doc id) so the subscription
    // path matches the one used during activation.
    const userId = userSnap.docs[0].data().Id as string;

    // Reuse the existing (status in + created_at) index and match the plan in
    // memory — avoids a new composite index and picks the RIGHT subscription
    // when the user has more than one active.
    const subSnap = await collections
      .userSubscriptions(userId)
      .where("status", "in", ["active", "past_due"])
      .orderBy("created_at", "desc")
      .limit(10)
      .get();

    const target = subSnap.docs.find((d) => {
      const s = d.data();
      if (s.provider !== "paystack") return false;
      return planSlug ? s.plan_slug === planSlug : true;
    });

    // No local sub yet — charge.success will adopt the code from the stash.
    if (!target) return;

    // Only update if the reference is null or a transaction ref (not a SUB_ code).
    const currentRef = target.data().paystack_reference as string | undefined;
    if (!currentRef || !currentRef.startsWith("SUB_")) {
      await target.ref.update({
        paystack_reference: subscriptionCode,
        updated_at: Timestamp.now(),
      });
      logger.info(
        `Attached paystack_reference ${subscriptionCode} for user ${userId}`,
      );
    }
  }

  // ─────────────────────────────────────────────
  // Invoice Generation (Stripe renewals)
  // ─────────────────────────────────────────────

  /**
   * Generates an invoice for a Stripe renewal payment.
   * Called fire-and-forget from handleInvoicePaid.
   */
  private async generateRenewalInvoice(
    userId: string,
    invoice: Stripe.Invoice,
    subscriptionDocId: string | null,
    planSlug: string | null,
    billingInterval: string | null,
  ): Promise<void> {
    // Resolve user details
    const userSnap = await collections.users.doc(userId).get();
    const user = userSnap.exists ? userSnap.data() : null;

    const userName = user
      ? `${user.FirstName ?? ""} ${user.LastName ?? ""}`.trim()
      : "Customer";
    const userEmail =
      (invoice.customer_email as string | null) ??
      (user?.Email as string | null) ??
      "";

    // Resolve plan name
    let planName = planSlug ?? "Subscription";
    if (planSlug) {
      const plan = await subscriptionService.getPlanBySlug(planSlug);
      if (plan) planName = plan.name;
    }

    await invoiceService.generateInvoice({
      userId,
      userEmail,
      userName,
      paymentDocId: invoice.id!,
      subscriptionDocId,
      provider: "stripe",
      providerReference: invoice.id ?? null,
      planSlug: planSlug ?? "unknown",
      planName,
      billingInterval: (billingInterval as any) ?? null,
      amount: invoice.amount_paid,
      currency: invoice.currency,
      status: "paid",
      description:
        invoice.description ??
        `Invoice for ${invoice.lines?.data?.[0]?.description ?? "subscription"}`,
      paidAt: new Date(
        (invoice.status_transitions?.paid_at ?? Math.floor(Date.now() / 1000)) *
          1000,
      ),
    });

    logger.info(
      `[WebhookHandler] Invoice generated for Stripe renewal ${invoice.id}, user ${userId}`,
    );
  }

  // ─────────────────────────────────────────────
  // Idempotency (Firestore collection)
  // ─────────────────────────────────────────────

  private async isEventProcessed(eventId: string): Promise<boolean> {
    const doc = await collections.processedEvents.doc(eventId).get();
    return doc.exists;
  }

  private async markEventProcessed(
    eventId: string,
    eventType: string,
  ): Promise<void> {
    const data: ProcessedEventDoc = {
      event_type: eventType,
      processed_at: Timestamp.now(),
    };
    await collections.processedEvents.doc(eventId).set(data);
  }

  // ─────────────────────────────────────────────
  // Lookup Helpers
  // ─────────────────────────────────────────────

  /**
   * Reverse-lookup: Stripe customer ID → aicvjobs user ID.
   * @param {string} stripeCustomerId
   * Checks the users collection first (where we store stripeCustomerId),
   * then falls back to scanning subscriptions if needed.
   */
  private async recordWebhookFailure(
    event: Stripe.Event,
    stripeSubscription: Stripe.Subscription,
    reason: string,
  ): Promise<void> {
    const data: WebhookFailureDoc = {
      event_id: event.id,
      event_type: event.type,
      provider: "stripe",
      reason,
      stripe_subscription_id: stripeSubscription.id,
      stripe_customer_id: stripeSubscription.customer as string,
      metadata: {
        status: stripeSubscription.status,
        subscription_metadata: stripeSubscription.metadata ?? {},
      },
      created_at: Timestamp.now(),
    };

    await collections.webhookFailures.doc(event.id).set(data, { merge: true });
  }

  /**
   * Records a webhook processing failure for an invoice event.
   * Invoice-specific variant of recordWebhookFailure — used in handleInvoicePaid
   * where no Stripe.Subscription object is available.
   * @param {Stripe.Event} event - The originating Stripe event
   * @param {Stripe.Invoice} invoice - The invoice that triggered the failure
   * @param {string} reason - Machine-readable failure reason
   */
  private async recordInvoiceWebhookFailure(
    event: Stripe.Event,
    invoice: Stripe.Invoice,
    reason: string,
  ): Promise<void> {
    const data: WebhookFailureDoc = {
      event_id: event.id,
      event_type: event.type,
      provider: "stripe",
      reason,
      stripe_subscription_id: this.getStripeSubscriptionIdFromInvoice(invoice),
      stripe_customer_id: (invoice.customer as string | null) ?? null,
      metadata: {
        invoice_id: invoice.id,
        invoice_status: invoice.status,
        amount_due: invoice.amount_due,
        amount_paid: invoice.amount_paid,
        customer_email: invoice.customer_email ?? null,
      },
      created_at: Timestamp.now(),
    };

    await collections.webhookFailures.doc(event.id).set(data, { merge: true });
  }

  /**
   * Records a Paystack webhook processing failure or no-op skip in
   * WebhookFailures, keyed by the Paystack event id. Used so missing-metadata
   * skips and activation errors are auditable and retriable instead of silently
   * marked processed.
   * @param {string} eventId - The derived Paystack event id
   * @param {string} eventType - The Paystack event name (e.g. charge.success)
   * @param {string} reason - Machine-readable failure reason
   * @param {any} data - The Paystack event data payload
   * @param {string} [errorMessage] - Optional error message for processing errors
   */
  private async recordPaystackWebhookFailure(
    eventId: string,
    eventType: string,
    reason: string,
    data: any,
    errorMessage?: string,
  ): Promise<void> {
    const reference =
      data?.reference ??
      data?.subscription?.subscription_code ??
      data?.subscription_code ??
      data?.id?.toString() ??
      null;

    const failure: WebhookFailureDoc = {
      event_id: eventId,
      event_type: eventType,
      provider: "paystack",
      reason,
      paystack_reference: reference,
      metadata: {
        email: data?.customer?.email ?? data?.metadata?.email ?? null,
        plan_slug: data?.metadata?.plan_slug ?? null,
        paystack_customer_code: data?.customer?.customer_code ?? null,
        ...(errorMessage ? { error: errorMessage } : {}),
      },
      created_at: Timestamp.now(),
    };

    await collections.webhookFailures
      .doc(eventId)
      .set(failure, { merge: true });
  }

  private getStripeSubscriptionIdFromInvoice(
    invoice: Stripe.Invoice,
  ): string | null {
    const firstLineSubscription =
      invoice.parent.subscription_details.subscription;
    if (typeof firstLineSubscription === "string") {
      return firstLineSubscription;
    }

    const invoiceSubscription =
      invoice.lines.data[0].parent.subscription_item_details.subscription;
    if (typeof invoiceSubscription === "string") {
      return invoiceSubscription;
    }

    logger.info(`Couldn't find stripeSubscriptionId here`);

    return null;
  }

  private async resolveInvoiceSubscriptionContext(
    invoice: Stripe.Invoice,
  ): Promise<{
    userId: string | null;
    subscriptionDocId: string | null;
    planSlug: string | null;
    billingInterval: string | null;
  }> {
    const stripeSubscriptionId =
      this.getStripeSubscriptionIdFromInvoice(invoice);
    let userId = await this.getUserIdFromCustomer(invoice.customer as string);
    let subscriptionDocId: string | null = null;
    let planSlug: string | null = null;
    let billingInterval: string | null = null;

    if (userId && stripeSubscriptionId) {
      const subSnap = await collections
        .userSubscriptions(userId)
        .where("stripe_subscription_id", "==", stripeSubscriptionId)
        .limit(1)
        .get();

      if (!subSnap.empty) {
        const subDoc = subSnap.docs[0];
        const subData = subDoc.data();
        return {
          userId,
          subscriptionDocId: subDoc.id,
          planSlug: subData.plan_slug ?? null,
          billingInterval: subData.billing_interval ?? null,
        };
      }
    }

    if (stripeSubscriptionId) {
      const subSnap = await (db as any)
        .collectionGroup("Subscriptions")
        .where("stripe_subscription_id", "==", stripeSubscriptionId)
        .limit(1)
        .get();

      if (!subSnap.empty) {
        const subDoc = subSnap.docs[0];
        const subData = subDoc.data();
        userId =
          (subData.user_id as string | undefined) ??
          (subDoc.ref.parent.parent?.id as string | undefined) ??
          userId;
        subscriptionDocId = subDoc.id;
        planSlug = subData.plan_slug ?? null;
        billingInterval = subData.billing_interval ?? null;
      }
    }

    return {
      userId,
      subscriptionDocId,
      planSlug,
      billingInterval,
    };
  }

  private async getUserIdFromCustomer(
    stripeCustomerId: string,
  ): Promise<string | null> {
    // Primary path: query users collection
    const userSnap = await collections.users
      .where("stripe_customer_id", "==", stripeCustomerId)
      .limit(1)
      .get();

    if (!userSnap.empty) {
      return userSnap.docs[0].id;
    }

    // Fallback: this is expensive (collection group query) — should rarely hit
    logger.warn(
      `Customer ${stripeCustomerId} not found in users, checking subscriptions`,
    );
    return null;
  }
  /**
   * Retrieve the email address for a Stripe customer ID.
   * Used as a fallback when subscription metadata does not carry the email.
   * (Bug #4)
   */
  private async getEmailFromCustomer(
    stripeCustomerId: string,
  ): Promise<string | null> {
    try {
      const customer = await stripe.customers.retrieve(stripeCustomerId);
      // Deleted customers don't have an email field.
      if (customer.deleted) return null;
      return (customer as Stripe.Customer).email ?? null;
    } catch (err) {
      logger.warn(
        `Failed to retrieve Stripe customer ${stripeCustomerId} for email lookup:`,
        err,
      );
      return null;
    }
  }
}

export default new WebhookHandler();
