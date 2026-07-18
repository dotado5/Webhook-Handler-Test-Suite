/**
 * Test-boundary stub.
 *
 * In the parent application this initialises firebase-admin and exports the
 * Firestore handle. In this extracted suite it is always replaced by
 * `jest.mock("../config/firebase", …)` so no real Firestore connection is made.
 * The emulator race test (idempotencyRace.emulator.test.ts) lazy-requires the
 * real firebase-admin directly and does not use this module.
 */
export const db: any = {};
export const admin: any = {};
export const adminAuth: any = {};
