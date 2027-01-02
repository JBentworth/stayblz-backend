// Regression: transient 5xx came from the 16-slot PostgREST gate filling, fire-and-forget
// lookups keeping the live HTTP lane, unbounded page-load fan-out, split-rules mapping
// a busy read to 500, and /api/workspaces answering 401 while the refresh cookie was still good.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_BARN_ASSISTANT = "on";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { identity } = require("../dist/lib/identity");
const { supabase } = require("../dist/lib/supabase");
const { accountStore } = require("../dist/lib/accounts");
const { allLimited } = require("../dist/lib/limitConcurrency");
const { liveHttpRequest, runAsBackground, runAsHttp } = require("../dist/lib/dbGate");
const { enqueueHorseLookup } = require("../dist/lib/horseCareerStore");
const { clearRefreshGraceCache } = require("../dist/lib/sessionRefresh");
const { DatabaseBusyError } = require("../dist/lib/dbGate");

test("allLimited never runs more than the cap at once", async () => {
  let inflight = 0;
  let max = 0;
  const tasks = Array.from({ length: 8 }, (_, index) => async () => {
    inflight += 1;
    max = Math.max(max, inflight);
    await new Promise((resolve) => setTimeout(resolve, 15));
    inflight -= 1;
    return index;
  });
  const result = await allLimited(2, tasks);
  assert.deepEqual(result, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(max, 2);
});

test("fire-and-forget work started from a live request leaves the HTTP gate lane", async () => {
  let sawHttp = null;
  await runAsHttp(async () => {
    assert.equal(liveHttpRequest(), true);
    await new Promise((resolve, reject) => {
      void runAsBackground(async () => {
        sawHttp = liveHttpRequest();
        resolve();
      }).catch(reject);
    });
  });
  assert.equal(sawHttp, false);
});

test("a page-view lookup does not keep the live HTTP lane", async () => {
  let sawHttp = null;
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "horse_public_lookup_jobs" || table === "owner_horses") {
      sawHttp = liveHttpRequest();
    }
    return originalFrom(table);
  };
  try {
    await runAsHttp(async () => {
      await enqueueHorseLookup(
        { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "Lane Horse", foaled_year: 2018 },
        "page_view",
      );
      const started = Date.now();
      while (sawHttp === null && Date.now() - started < 1_000) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    assert.equal(sawHttp, false);
  } finally {
    supabase.from = originalFrom;
  }
});

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token, stableA;
const originalStore = { ...accountStore };

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Supreme Q Racing', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  token = auth.createSession({
    id: ann,
    username: "ann@example.test",
    displayName: "Ann Archer",
    role: "member",
    email: "ann@example.test",
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  Object.assign(accountStore, originalStore);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("GET /api/workspace/billing/split-rules maps a busy read to 503, not 500", async () => {
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "barn_charge_split_rules") throw new DatabaseBusyError();
    return originalFrom(table);
  };
  try {
    const response = await fetch(origin + "/api/workspace/billing/split-rules", {
      headers: { Authorization: "Bearer " + token, "X-Stayblz-Stable": stableA },
    });
    const body = await response.json();
    assert.equal(response.status, 503, JSON.stringify(body));
    assert.equal(body.code, "split_rules_unavailable");
  } finally {
    supabase.from = originalFrom;
  }
});

test("GET /api/workspace/billing/split-rules maps a connection failure to 503", async () => {
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "barn_charge_split_rules") {
      throw Object.assign(new Error("fetch failed: ECONNREFUSED"), { code: "PGRST000" });
    }
    return originalFrom(table);
  };
  try {
    const response = await fetch(origin + "/api/workspace/billing/split-rules", {
      headers: { Authorization: "Bearer " + token, "X-Stayblz-Stable": stableA },
    });
    const body = await response.json();
    assert.equal(response.status, 503, JSON.stringify(body));
    assert.equal(body.code, "split_rules_unavailable");
  } finally {
    supabase.from = originalFrom;
  }
});

test("GET /api/workspace/billing/split-rules keeps an unexpected error as 500", async () => {
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "barn_charge_split_rules") throw new Error("column barn_charge_split_rules.mode is invalid");
    return originalFrom(table);
  };
  try {
    const response = await fetch(origin + "/api/workspace/billing/split-rules", {
      headers: { Authorization: "Bearer " + token, "X-Stayblz-Stable": stableA },
    });
    const body = await response.json();
    assert.equal(response.status, 500, JSON.stringify(body));
    assert.equal(body.code, "split_rules_unavailable");
  } finally {
    supabase.from = originalFrom;
  }
});

test("GET /api/workspaces renews an expired access cookie when the refresh cookie is present", async () => {
  clearRefreshGraceCache();
  const member = {
    id: ann,
    email: "ann@example.test",
    email_confirmed_at: "2026-11-01T00:00:00Z",
    app_metadata: {},
    user_metadata: {},
  };
  const originalUser = identity.user;
  const originalClient = identity.client;
  identity.user = async (passed) =>
    passed === "new.pass.token"
      ? { data: { user: member }, error: null }
      : { data: { user: null }, error: { status: 401, name: "AuthApiError" } };
  identity.client = () => ({
    auth: {
      refreshSession: async () => ({
        data: {
          user: member,
          session: { access_token: "new.pass.token", refresh_token: "rotated-refresh-token", expires_in: 3600 },
        },
        error: null,
      }),
    },
  });
  accountStore.load = async (id) => ({
    id,
    email: "ann@example.test",
    first_name: "Ann",
    last_name: "Archer",
    country: "US",
    racing_role: "trainer",
    platform_role: "customer",
    acting_role: null,
    status: "active",
    status_reason: "",
    community_roles: [],
    organisation: "",
    city: "",
    bio: "",
    terms_version: "2026-11-10",
    terms_accepted_at: null,
    marketing_opt_in: false,
    updates_seen_at: null,
    updates_popup: true,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
  });
  try {
    const missing = await fetch(origin + "/api/workspaces");
    assert.equal(missing.status, 401);

    const renewed = await fetch(origin + "/api/workspaces", {
      headers: { Cookie: "stayblz_access=old.pass.token; stayblz_refresh=test-refresh-token" },
    });
    const body = await renewed.json();
    assert.equal(renewed.status, 200, JSON.stringify(body));
    assert.equal(Array.isArray(body.stables), true);
    assert.ok(renewed.headers.getSetCookie().some((cookie) => cookie.startsWith("stayblz_access=new.pass.token")));
    assert.ok(renewed.headers.getSetCookie().some((cookie) => cookie.startsWith("stayblz_refresh=") && cookie.includes("Path=/api") && !cookie.includes("Path=/api/auth")));
  } finally {
    identity.user = originalUser;
    identity.client = originalClient;
    Object.assign(accountStore, originalStore);
    clearRefreshGraceCache();
  }
});

test("concurrent refreshes with different tokens each keep their own session", async () => {
  clearRefreshGraceCache();
  const users = {
    "refresh-ann": {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      email: "ann-refresh@example.test",
      access: "access-ann-token",
      refresh: "rotated-ann-token",
    },
    "refresh-bea": {
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      email: "bea-refresh@example.test",
      access: "access-bea-token",
      refresh: "rotated-bea-token",
    },
  };
  const originalFetch = global.fetch;
  const originalLoad = accountStore.load;
  accountStore.load = async (id) => ({
    id,
    email: id.startsWith("aaaaaaaa") ? "ann-refresh@example.test" : "bea-refresh@example.test",
    first_name: "Test",
    last_name: "User",
    country: "US",
    racing_role: "trainer",
    platform_role: "customer",
    acting_role: null,
    status: "active",
    status_reason: "",
    community_roles: [],
    organisation: "",
    city: "",
    bio: "",
    terms_version: "2026-11-10",
    terms_accepted_at: null,
    marketing_opt_in: false,
    updates_seen_at: null,
    updates_popup: true,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
  });
  global.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/auth/v1/token") && url.includes("grant_type=refresh_token")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const user = users[body.refresh_token];
      if (!user) {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid Refresh Token" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      return new Response(
        JSON.stringify({
          access_token: user.access,
          refresh_token: user.refresh,
          expires_in: 3600,
          token_type: "bearer",
          user: {
            id: user.id,
            email: user.email,
            email_confirmed_at: "2026-11-01T00:00:00Z",
            app_metadata: {},
            user_metadata: {},
            aud: "authenticated",
            role: "authenticated",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return originalFetch(input, init);
  };
  try {
    const refresh = (token) =>
      fetch(origin + "/api/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: "stayblz_refresh=" + token },
        body: "{}",
      });
    const [annRes, beaRes] = await Promise.all([refresh("refresh-ann"), refresh("refresh-bea")]);
    const annBody = await annRes.json();
    const beaBody = await beaRes.json();
    assert.equal(annRes.status, 200, JSON.stringify(annBody));
    assert.equal(beaRes.status, 200, JSON.stringify(beaBody));
    assert.equal(annBody.user.id, users["refresh-ann"].id);
    assert.equal(beaBody.user.id, users["refresh-bea"].id);
    assert.ok(annRes.headers.getSetCookie().some((cookie) => cookie.startsWith("stayblz_access=access-ann-token")));
    assert.ok(beaRes.headers.getSetCookie().some((cookie) => cookie.startsWith("stayblz_access=access-bea-token")));
    assert.equal(annRes.headers.getSetCookie().some((cookie) => cookie.includes("access-bea-token")), false);
    assert.equal(beaRes.headers.getSetCookie().some((cookie) => cookie.includes("access-ann-token")), false);
  } finally {
    global.fetch = originalFetch;
    accountStore.load = originalLoad;
    clearRefreshGraceCache();
  }
});
