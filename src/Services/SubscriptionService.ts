/**
 * Test-boundary stub.
 *
 * The real SubscriptionService (provisioning, Firestore transactions, Stripe /
 * Paystack sync, notifications) lives in the parent application. Every test in
 * this suite replaces it with `jest.mock("../Services/SubscriptionService", …)`,
 * so only the shape of the exports matters here — `default` (the service) and
 * the named `collections` map.
 *
 * NOTE: idempotencyRace.emulator.test.ts is the one test that needs the *real*
 * service; it is skipped unless a Firestore emulator is configured and is not
 * expected to pass against this stub.
 */
export const collections: any = {};
const subscriptionService: any = {};
export default subscriptionService;
