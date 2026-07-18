/**
 * Test-boundary stub.
 *
 * In the parent application this module constructs the real Stripe SDK client.
 * In this extracted suite it is always replaced by `jest.mock("../config/stripe", …)`
 * — the tests either inject a real `Stripe` instance's `constructEvent` (to
 * exercise signature verification) or mock the outbound SDK calls. This file
 * exists only so the import path resolves.
 */
const stripe: any = {};
export const stripeWebhookSecret = "";
export default stripe;
