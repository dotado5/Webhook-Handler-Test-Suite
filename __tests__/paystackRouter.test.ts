/**
 * Unit tests for the multi-project Paystack router (§6).
 *
 * The router reads env at MODULE LOAD (project ids, forwarding config, fallback
 * flag), so each scenario loads a fresh copy via `isolateModules` with the env it
 * needs. `node-fetch` is mocked — no plan API or forwarding calls leave the process.
 */
import crypto from "crypto";

type FetchImpl = (...args: any[]) => Promise<any>;

const BASE_ENV = {
  PAYSTACK_SECRET_KEY: "sk_test_router",
};

/** Load a fresh router with the given env + a mocked node-fetch. */
function loadRouter(env: Record<string, string> = {}, fetchImpl?: FetchImpl) {
  const fetchMock = jest.fn(
    fetchImpl ?? (async () => ({ ok: true, status: 200, json: async () => ({}) })),
  );
  let mod: typeof import("../src/Handlers/paystackRouter");
  jest.isolateModules(() => {
    jest.doMock("node-fetch", () => ({ __esModule: true, default: fetchMock }));
    jest.doMock("firebase-functions/v2", () => ({
      logger: {
        warn: jest.fn(),
        error: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
        log: jest.fn(),
      },
    }));
    Object.assign(process.env, BASE_ENV, env);
    mod = require("../src/Handlers/paystackRouter");
  });
  return { mod: mod!, fetchMock };
}

/** A plan-list fetch response for GET /plan. */
const plansResponse = (plans: Array<{ plan_code: string; name: string }>) => ({
  ok: true,
  status: 200,
  json: async () => ({ status: true, data: plans }),
});

// Keep the optional env keys from leaking between isolateModules loads.
const OPTIONAL_KEYS = [
  "PAYSTACK_PROJECT_2_ID",
  "PAYSTACK_PROJECT_2_INGEST_URL",
  "PAYSTACK_PROJECT_2_ROUTER_SECRET",
  "PAYSTACK_PROJECT_2_PLAN_NAME_PATTERN",
  "PAYSTACK_FALLBACK_UNRESOLVED_TO_LOCAL",
];
beforeEach(() => {
  for (const k of OPTIONAL_KEYS) delete process.env[k];
});

// ─────────────────────────────────────────────
// §6.1 extractPlanCode
// ─────────────────────────────────────────────
describe("extractPlanCode", () => {
  const { mod } = loadRouter();
  const { extractPlanCode } = mod;

  it("reads data.plan.plan_code", () => {
    expect(extractPlanCode({ plan: { plan_code: "PLN_a" } })).toBe("PLN_a");
  });
  it("reads data.plan_object.plan_code", () => {
    expect(extractPlanCode({ plan_object: { plan_code: "PLN_b" } })).toBe("PLN_b");
  });
  it("reads data.plan as a bare code string", () => {
    expect(extractPlanCode({ plan: "PLN_c" })).toBe("PLN_c");
  });
  it("reads data.subscription.plan.plan_code", () => {
    expect(extractPlanCode({ subscription: { plan: { plan_code: "PLN_d" } } })).toBe("PLN_d");
  });
  it("ignores non-PLN_ strings", () => {
    expect(extractPlanCode({ plan: "monthly" })).toBeNull();
  });
  it("returns null for empty/absent data", () => {
    expect(extractPlanCode(null)).toBeNull();
    expect(extractPlanCode({})).toBeNull();
  });
});

// ─────────────────────────────────────────────
// §6.1 resolveProject — metadata path
// ─────────────────────────────────────────────
describe("resolveProject — via metadata", () => {
  it("resolves an allowlisted project_id from a plain metadata object", async () => {
    const { mod, fetchMock } = loadRouter();
    const res = await mod.resolveProject({ metadata: { project_id: "aicvjobs" } });
    expect(res).toEqual({ projectId: "aicvjobs", via: "metadata" });
    expect(fetchMock).not.toHaveBeenCalled(); // metadata short-circuits the plan API
  });

  it("resolves the foreign project (project_b) from metadata", async () => {
    const { mod } = loadRouter();
    const res = await mod.resolveProject({ metadata: { project_id: "project_b" } });
    expect(res).toEqual({ projectId: "project_b", via: "metadata" });
  });

  it("parses metadata delivered as a JSON string", async () => {
    const { mod } = loadRouter();
    const res = await mod.resolveProject({
      metadata: JSON.stringify({ project_id: "aicvjobs" }),
    });
    expect(res.projectId).toBe("aicvjobs");
  });

  it("reads project_id from a custom_fields entry", async () => {
    const { mod } = loadRouter();
    const res = await mod.resolveProject({
      metadata: {
        custom_fields: [
          { variable_name: "project_id", value: "project_b" },
        ],
      },
    });
    expect(res.projectId).toBe("project_b");
  });

  it("normalizes casing/whitespace before the allowlist check", async () => {
    const { mod } = loadRouter();
    const res = await mod.resolveProject({ metadata: { project_id: "  AICVJobs  " } });
    expect(res.projectId).toBe("aicvjobs");
  });

  it("treats a non-allowlisted project_id as unresolved (untrusted)", async () => {
    const { mod } = loadRouter();
    const res = await mod.resolveProject({ metadata: { project_id: "evilcorp" } });
    expect(res.projectId).toBeNull();
    expect(res.via).toBe("unresolved");
  });
});

// ─────────────────────────────────────────────
// §6.1 resolveProject — plan-name path
// ─────────────────────────────────────────────
describe("resolveProject — via plan name", () => {
  it("classifies an aicvjobs-branded plan name to the local project", async () => {
    const { mod, fetchMock } = loadRouter(
      {},
      async () => plansResponse([{ plan_code: "PLN_x", name: "AICVJobs Pro Monthly" }]),
    );
    const res = await mod.resolveProject({ plan: { plan_code: "PLN_x" } });
    expect(res).toEqual({ projectId: "aicvjobs", via: "plan_name", planCode: "PLN_x" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("classifies a project_b-branded plan name to the foreign project", async () => {
    const { mod } = loadRouter(
      {},
      async () => plansResponse([{ plan_code: "PLN_q", name: "project_b Starter" }]),
    );
    const res = await mod.resolveProject({ plan: { plan_code: "PLN_q" } });
    expect(res.projectId).toBe("project_b");
    expect(res.via).toBe("plan_name");
  });

  it("returns unresolved when the plan name matches no rule", async () => {
    const { mod } = loadRouter(
      {},
      async () => plansResponse([{ plan_code: "PLN_u", name: "Generic Plan" }]),
    );
    const res = await mod.resolveProject({ plan: { plan_code: "PLN_u" } });
    expect(res.projectId).toBeNull();
    expect(res.via).toBe("unresolved");
    expect(res.planCode).toBe("PLN_u");
  });

  it("honours an overridden project-2 plan-name pattern", async () => {
    const { mod } = loadRouter(
      { PAYSTACK_PROJECT_2_PLAN_NAME_PATTERN: "acme" },
      async () => plansResponse([{ plan_code: "PLN_acme", name: "Acme Team" }]),
    );
    const res = await mod.resolveProject({ plan: { plan_code: "PLN_acme" } });
    expect(res.projectId).toBe("project_b"); // project id stays "project_b"; only the name rule changed
  });
});

// ─────────────────────────────────────────────
// §6.2 Plan cache
// ─────────────────────────────────────────────
describe("resolveProject — plan cache", () => {
  it("hits the cache on a second lookup of a known code (one fetch total)", async () => {
    const { mod, fetchMock } = loadRouter(
      {},
      async () => plansResponse([{ plan_code: "PLN_x", name: "AICVJobs Pro" }]),
    );
    await mod.resolveProject({ plan: { plan_code: "PLN_x" } });
    await mod.resolveProject({ plan: { plan_code: "PLN_x" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("forces exactly one refresh for an unknown code before giving up", async () => {
    const { mod, fetchMock } = loadRouter(
      {},
      async () => plansResponse([{ plan_code: "PLN_known", name: "AICVJobs Pro" }]),
    );
    const res = await mod.resolveProject({ plan: { plan_code: "PLN_missing" } });
    expect(res.projectId).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2); // initial fill + one forced refresh
  });

  it("propagates a plan-fetch failure (transient → caller 5xx)", async () => {
    const { mod } = loadRouter(
      {},
      async () => ({ ok: false, status: 500, json: async () => ({ status: false }) }),
    );
    await expect(
      mod.resolveProject({ plan: { plan_code: "PLN_x" } }),
    ).rejects.toThrow();
  });
});

// ─────────────────────────────────────────────
// §6.4 isForeignProject
// ─────────────────────────────────────────────
describe("isForeignProject", () => {
  it("is true for a known non-local project", () => {
    const { mod } = loadRouter();
    expect(mod.isForeignProject("project_b")).toBe(true);
  });
  it("is false for the local project", () => {
    const { mod } = loadRouter();
    expect(mod.isForeignProject("aicvjobs")).toBe(false);
  });
  it("is false for an unknown project", () => {
    const { mod } = loadRouter();
    expect(mod.isForeignProject("mystery")).toBe(false);
  });
});

// ─────────────────────────────────────────────
// §6.4 forwardToProject
// ─────────────────────────────────────────────
describe("forwardToProject", () => {
  const INGEST = "https://project_b.example.com/ingest";
  const ROUTER_SECRET = "router_shared_secret";

  it("forwards the exact bytes signed with the router secret and returns true on 2xx", async () => {
    const { mod, fetchMock } = loadRouter(
      {
        PAYSTACK_PROJECT_2_INGEST_URL: INGEST,
        PAYSTACK_PROJECT_2_ROUTER_SECRET: ROUTER_SECRET,
      },
      async () => ({ ok: true, status: 200 }),
    );
    const rawBody = Buffer.from(JSON.stringify({ event: "charge.success" }));
    const expectedSig = crypto
      .createHmac("sha512", ROUTER_SECRET)
      .update(rawBody)
      .digest("hex");

    const ok = await mod.forwardToProject("project_b", rawBody);

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(INGEST);
    expect(init.method).toBe("POST");
    expect(init.headers["x-router-signature"]).toBe(expectedSig);
    expect(init.headers["x-router-project"]).toBe("project_b");
    expect(init.body).toBe(rawBody);
  });

  it("returns false when downstream responds non-2xx", async () => {
    const { mod } = loadRouter(
      {
        PAYSTACK_PROJECT_2_INGEST_URL: INGEST,
        PAYSTACK_PROJECT_2_ROUTER_SECRET: ROUTER_SECRET,
      },
      async () => ({ ok: false, status: 503 }),
    );
    const ok = await mod.forwardToProject("project_b", Buffer.from("{}"));
    expect(ok).toBe(false);
  });

  it("throws when the foreign project is misconfigured (no ingest url/secret)", async () => {
    const { mod } = loadRouter(); // project 2 forwarding config left as placeholders
    await expect(
      mod.forwardToProject("project_b", Buffer.from("{}")),
    ).rejects.toThrow(/no forwarding config/);
  });
});
