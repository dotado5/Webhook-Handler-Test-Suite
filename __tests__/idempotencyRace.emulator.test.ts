/**
 * §5.2 — Concurrent-duplicate race test against REAL Firestore transaction
 * semantics. This is the test the requirements doc insists must run against the
 * Firebase Emulator (not mocks): the "only one side effect" guarantee for a
 * duplicate charge.success comes from the `db.runTransaction` +
 * payment-doc-exists check inside `activateDirectSubscription`, NOT from the
 * (non-atomic) ProcessedEvents check.
 *
 * Guarded: only runs when FIRESTORE_EMULATOR_HOST is set. All heavy modules are
 * lazy-required INSIDE the test so the file loads cleanly (no admin.initializeApp)
 * when the emulator is absent and the suite is skipped.
 *
 * To run:
 *   firebase emulators:exec --only firestore "npx jest idempotencyRace.emulator"
 * or, with an emulator already up:
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx jest idempotencyRace.emulator
 */

const emulatorUp = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const describeIfEmulator = emulatorUp ? describe : describe.skip;

describeIfEmulator("§5.2 concurrent duplicate charge.success (emulator)", () => {
  // Lazy handles resolved in beforeAll so nothing loads at import time.
  let db: any;
  let subscriptionService: any;
  let plans: any;
  const EMAIL = "race@example.com";
  const USER_ID = "race_user";
  const PLAN_SLUG = "pro_monthly";

  beforeAll(async () => {
    const admin = require("firebase-admin");
    if (!admin.apps.length) {
      admin.initializeApp({ projectId: "demo-webhook-test" });
    }
    db = admin.firestore();
    ({ default: subscriptionService } = require("../src/Services/SubscriptionService"));
    const svc = require("../src/Services/SubscriptionService");
    plans = svc.collections.plans;

    // Seed a user + plan the activation path needs.
    await db.collection("Users").doc(USER_ID).set({
      Id: USER_ID,
      Email: EMAIL,
      FirstName: "Race",
      LastName: "Case",
    });
    await plans.doc(PLAN_SLUG).set({
      slug: PLAN_SLUG,
      name: "Pro Monthly",
      is_active: true,
      price: { priceInNaira: 5000, priceInDollars: 5, priceInEuros: 5, priceInOtherAfricanCountries: 5 },
    });
  });

  it("applies exactly one activation when two identical deliveries race", async () => {
    const reference = "race_ref_1";
    const details = {
      amount: 5000,
      currency: "NGN",
      paidAt: new Date(),
      status: "paid" as const,
      metadata: { event: "charge.success" },
    };

    // Fire both deliveries concurrently — same reference.
    await Promise.all([
      subscriptionService.activateDirectSubscription(
        PLAN_SLUG, reference, "paystack", "month", EMAIL, details,
      ),
      subscriptionService.activateDirectSubscription(
        PLAN_SLUG, reference, "paystack", "month", EMAIL, details,
      ),
    ]);

    // Exactly one payment doc (keyed by reference) and one active subscription.
    const paymentSnap = await db
      .collection(`Users/${USER_ID}/Payments`)
      .where("provider_reference", "==", reference)
      .get();
    expect(paymentSnap.size).toBe(1);

    const subSnap = await db
      .collection(`Users/${USER_ID}/Subscriptions`)
      .where("status", "==", "active")
      .get();
    expect(subSnap.size).toBe(1);
  });
});
