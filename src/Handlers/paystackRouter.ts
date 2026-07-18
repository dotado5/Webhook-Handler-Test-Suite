import crypto from "crypto";
import fetch from "node-fetch";
import { logger } from "firebase-functions/v2";
import type { PaystackPlan } from "../Controllers/Payment/PaystackPlans.controller";

/**
 * Multi-project Paystack webhook router.
 *
 * One shared Paystack business account fans every event to a single webhook URL,
 * so the target project cannot be read from the URL — it must be resolved from
 * the payload. Resolution order (Q2, cemented to two signals):
 *
 *   1. `data.metadata.project_id`  — set at transaction init; covers charge.success.
 *   2. `plan_code -> plan name -> project` — for account-level events (subscription/
 *      invoice) that carry no metadata. Because the DB `plan_code`s are null, we
 *      fetch the account's plans from Paystack, match the event's plan_code, and
 *      classify by the matched plan's NAME.
 *
 * If neither resolves, the caller dead-letters (no default-project guess once a
 * second project is live — see ROLLBACK_UNRESOLVED_TO_LOCAL below).
 */

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || "";

/**
 * Normalizes a project id for comparison. Project ids arrive from three
 * independent places — env vars, `metadata.project_id` on the payload, and the
 * constant below — so they are trimmed and lowercased at every entry point.
 * Without this, `PAYSTACK_PROJECT_2_ID="project_b"` would never match a payload
 * carrying `project_id: "project_b"` and the event would silently go unresolved.
 * @param {string | undefined | null} value - Raw id from env or payload.
 * @return {string} Trimmed, lowercased id ("" when absent).
 */
const normalizeProjectId = (value: string | undefined | null): string =>
  (value ?? "").trim().toLowerCase();

/** This deployment's own project. Its events are handled in-process. */
export const LOCAL_PROJECT_ID = "aicvjobs";

// Second project: "project_b". Identity + plan-name rule are set; only the
// forwarding target (ingest URL + router secret) stays a placeholder until
// project_b deploys its ingest endpoint. Until both are set, forwardToProject
// throws (caller 5xxs → Paystack retries) rather than dropping the event.
const PROJECT_2_ID =
  normalizeProjectId(process.env.PAYSTACK_PROJECT_2_ID) || "project_b";

const FOREIGN_PROJECTS: Record<
  string,
  { ingestUrl: string; sharedSecret: string }
> = {
  [PROJECT_2_ID]: {
    // PLACEHOLDER ① — project_b' webhook-ingest URL (its own endpoint that trusts
    // this router). e.g. https://project_b.example.com/webhooks/router
    ingestUrl: process.env.PAYSTACK_PROJECT_2_INGEST_URL || "",
    // PLACEHOLDER ② — shared secret used to sign router→project_b requests (SEC-8).
    // SEPARATE from the Paystack secret key; you generate it (e.g. openssl rand
    // -hex 32) and set the same value here and in project_b.
    sharedSecret: process.env.PAYSTACK_PROJECT_2_ROUTER_SECRET || "",
  },
};

/** Every project this router knows about (allowlist). */
const KNOWN_PROJECTS = new Set<string>([LOCAL_PROJECT_ID, PROJECT_2_ID]);

// ─────────────────────────────────────────────────────────────────────────────
// Plan-name → project classification rules.
// Plans live in ONE shared Paystack account with no project tag, so we tell them
// apart by NAME. Order matters: first match wins; no match → unresolved.
//   • aicvjobs plans are branded "aicvjobs" / "aicvjob".
//   • project_b (project 2) plans are branded "project_b".
// ─────────────────────────────────────────────────────────────────────────────
const PROJECT_PLAN_NAME_RULES: {
  project: string;
  match: (planName: string) => boolean;
}[] = [
  {
    project: LOCAL_PROJECT_ID,
    match: (name) => /aicvjobs?/i.test(name), // matches "aicvjob" and "aicvjobs"
  },
  {
    project: PROJECT_2_ID,
    // Overridable via env if the naming ever changes; defaults to the brand.
    match: (name) =>
      new RegExp(
        process.env.PAYSTACK_PROJECT_2_PLAN_NAME_PATTERN || "project_b",
        "i",
      ).test(name),
  },
];

/**
 * ROLLOUT SAFETY FLAG. While only aicvjobs is live and the plan-name rules are
 * still being tuned, an unresolved event is far more likely to be a mis-tuned
 * aicvjobs event than a foreign one. With this ON, unresolved events are treated
 * as LOCAL (and logged) instead of dead-lettered, so nothing breaks during
 * rollout. TURN THIS OFF (set env to "false") once project 2 is live and the
 * plan-name rules are confirmed, so unresolved events dead-letter as designed.
 */
export const FALLBACK_UNRESOLVED_TO_LOCAL =
  (process.env.PAYSTACK_FALLBACK_UNRESOLVED_TO_LOCAL || "true").toLowerCase() !==
  "false";

export interface ProjectResolution {
  /** Resolved project id, or null if unresolved. */
  projectId: string | null;
  /** How it was resolved — for logging/metrics. */
  via: "metadata" | "plan_name" | "unresolved";
  /** The plan_code we looked at, if any (diagnostics). */
  planCode?: string | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Paystack plan cache (avoid hitting GET /plan on every webhook)
// ─────────────────────────────────────────────────────────────────────────────

let planCacheByCode: Map<string, PaystackPlan> | null = null;
let planCacheAt = 0;
const PLAN_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

async function fetchAllPlans(): Promise<Map<string, PaystackPlan>> {
  const response = await fetch("https://api.paystack.co/plan?perPage=200", {
    method: "GET",
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
  });
  const body = (await response.json()) as {
    status?: boolean;
    message?: string;
    data?: PaystackPlan[];
  };
  if (!response.ok || !body.status || !Array.isArray(body.data)) {
    throw new Error(body.message || "Failed to fetch Paystack plans for routing");
  }
  const map = new Map<string, PaystackPlan>();
  for (const plan of body.data) {
    if (plan?.plan_code) map.set(plan.plan_code, plan);
  }
  return map;
}

/**
 * Returns the Paystack plan for a plan_code, using a short-lived cache. On a
 * cache miss for a code we've not seen (e.g. a brand-new plan), forces one
 * refresh before giving up.
 * @param {string} planCode - The Paystack plan code (PLN_...).
 * @return {Promise<PaystackPlan | null>} The plan, or null if unknown.
 */
async function getPlanByCode(planCode: string): Promise<PaystackPlan | null> {
  const now = Date.now();
  if (!planCacheByCode || now - planCacheAt > PLAN_CACHE_TTL_MS) {
    planCacheByCode = await fetchAllPlans();
    planCacheAt = now;
  }
  let plan = planCacheByCode.get(planCode);
  if (!plan) {
    // Unknown code against a warm cache — refresh once in case it's new.
    planCacheByCode = await fetchAllPlans();
    planCacheAt = Date.now();
    plan = planCacheByCode.get(planCode);
  }
  return plan ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Payload extraction helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pulls `project_id` out of Paystack metadata regardless of shape: a plain
 * object, a JSON string, or a `custom_fields` entry.
 * @param {unknown} metadata - The raw `data.metadata` from the event.
 * @return {string | undefined} The project_id if present.
 */
function extractProjectIdFromMetadata(metadata: unknown): string | undefined {
  let meta: unknown = metadata;
  if (typeof meta === "string") {
    try {
      meta = JSON.parse(meta);
    } catch {
      return undefined;
    }
  }
  if (!meta || typeof meta !== "object") return undefined;
  const obj = meta as Record<string, unknown>;

  if (typeof obj.project_id === "string" && obj.project_id) return obj.project_id;

  // Paystack sometimes tucks custom values into custom_fields[].
  const customFields = obj.custom_fields;
  if (Array.isArray(customFields)) {
    for (const field of customFields) {
      if (
        field &&
        typeof field === "object" &&
        (field as any).variable_name === "project_id" &&
        typeof (field as any).value === "string"
      ) {
        return (field as any).value;
      }
    }
  }
  return undefined;
}

/**
 * Extracts a plan_code from the various event payload shapes we subscribe to.
 * @param {any} data - The parsed Paystack event `data` payload.
 * @return {string | null} The plan_code (PLN_...), or null if none present.
 */
export function extractPlanCode(data: any): string | null {
  if (!data) return null;
  const candidates = [
    data.plan?.plan_code,
    data.plan_object?.plan_code,
    typeof data.plan === "string" ? data.plan : undefined, // some events send the code as a string
    data.subscription?.plan?.plan_code,
    data.subscription?.plan_code,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.startsWith("PLN_")) return c;
  }
  return null;
}

function classifyProjectByPlanName(planName: string): string | null {
  // Normalize before matching so the rules never depend on how the plan was
  // capitalised on Paystack ("AICVJobs Pro" vs "aicvjobs Pro"). The rules keep
  // their /i flags too — this is belt-and-braces, not a substitute.
  const name = (planName ?? "").trim().toLowerCase();
  if (!name) return null;
  for (const rule of PROJECT_PLAN_NAME_RULES) {
    if (rule.project && rule.match(name)) return rule.project;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolution + forwarding (public API)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolves the target project for a verified Paystack event.
 * @param {any} data - The parsed Paystack event `data` payload.
 * @return {Promise<ProjectResolution>}
 */
export async function resolveProject(data: any): Promise<ProjectResolution> {
  // 1) Primary — metadata.project_id (transaction-scoped events).
  // Normalized before the allowlist check: the id is written by another
  // codebase, so its casing/whitespace is outside this project's control.
  const fromMeta = normalizeProjectId(extractProjectIdFromMetadata(data?.metadata));
  if (fromMeta && KNOWN_PROJECTS.has(fromMeta)) {
    return { projectId: fromMeta, via: "metadata" };
  }
  if (fromMeta) {
    // Present but not an allowlisted project — treat as unresolved, don't trust it.
    logger.warn(`[paystackRouter] metadata.project_id "${fromMeta}" not in allowlist`);
  }

  // 2) Fallback — plan_code -> plan name -> project.
  const planCode = extractPlanCode(data);
  if (planCode) {
    try {
      const plan = await getPlanByCode(planCode);
      if (plan?.name) {
        const project = classifyProjectByPlanName(plan.name);
        if (project) return { projectId: project, via: "plan_name", planCode };
        logger.warn(
          `[paystackRouter] plan "${plan.name}" (${planCode}) matched no project rule`,
        );
      } else {
        logger.warn(`[paystackRouter] plan_code ${planCode} not found on Paystack`);
      }
    } catch (err) {
      // A plan-fetch failure is transient — surface it so the caller can 5xx
      // and let Paystack retry, rather than silently dead-lettering.
      logger.error(`[paystackRouter] plan lookup failed for ${planCode}:`, err);
      throw err;
    }
    return { projectId: null, via: "unresolved", planCode };
  }

  return { projectId: null, via: "unresolved", planCode: null };
}

/**
 * True when the resolved project is a foreign (separate-service) project.
 * @param {string} projectId - The resolved project id.
 * @return {boolean} True if it is a known non-local project.
 */
export function isForeignProject(projectId: string): boolean {
  return projectId !== LOCAL_PROJECT_ID && KNOWN_PROJECTS.has(projectId);
}

/**
 * Forwards a verified webhook to a foreign project's ingest endpoint, signed with
 * the router↔project shared secret (SEC-8). Returns true on a 2xx from downstream.
 * @param {string} projectId - Target foreign project.
 * @param {Buffer} rawBody - The exact verified Paystack bytes.
 * @return {Promise<boolean>}
 */
export async function forwardToProject(
  projectId: string,
  rawBody: Buffer,
): Promise<boolean> {
  const target = FOREIGN_PROJECTS[projectId];
  if (!target || !target.ingestUrl || !target.sharedSecret) {
    // Misconfigured target — throw so the caller 5xxs and Paystack retries once
    // config is fixed, rather than dropping the event.
    throw new Error(
      `[paystackRouter] no forwarding config for project "${projectId}" ` +
        `(set PAYSTACK_PROJECT_2_INGEST_URL / PAYSTACK_PROJECT_2_ROUTER_SECRET)`,
    );
  }

  const signature = crypto
    .createHmac("sha512", target.sharedSecret)
    .update(rawBody)
    .digest("hex");

  const res = await fetch(target.ingestUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-router-signature": signature,
      "x-router-project": projectId,
    },
    body: rawBody,
  });

  if (!res.ok) {
    logger.warn(
      `[paystackRouter] forward to ${projectId} returned ${res.status}`,
    );
  }
  return res.ok;
}
