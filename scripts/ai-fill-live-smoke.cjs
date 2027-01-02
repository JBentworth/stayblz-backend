#!/usr/bin/env node
// Live golden-horse checks for Add Horse AI Fill and lookup-public.
// Used by Deploy to EC2 and the hourly AI Fill live workflow. Never prints secrets.

const BASE = (process.env.AI_FILL_SMOKE_BASE_URL || "https://stayblz-app.com").replace(/\/$/, "");
const TOKEN = (process.env.AI_FILL_SMOKE_TOKEN || "").trim();
const EMAIL = (process.env.AI_FILL_SMOKE_EMAIL || "").trim();
const PASSWORD = process.env.AI_FILL_SMOKE_PASSWORD || "";
const FILL_BUDGET_MS = Number(process.env.AI_FILL_SMOKE_FILL_BUDGET_MS || 20_000);
const LOOKUP_BUDGET_MS = Number(process.env.AI_FILL_SMOKE_LOOKUP_BUDGET_MS || 20_000);

const HORSES = [
  {
    name: "Bundle Doe",
    sire: "Hennesey",
    expect: { sire: "Hennessy", registrationNumber: "4847210", foaledYear: 2004, color: "Sorrel", sex: "mare" },
  },
  {
    name: "Dash For Cash",
    sire: "Rocket Wrangler",
    expect: { sire: "Rocket Wrangler" },
  },
  {
    name: "First Down Dash",
    sire: "Dash For Cash",
    expect: { sire: "Dash For Cash", breed: "Quarter Horse", color: "Sorrel", foaledYear: 1984 },
  },
];

function skip(reason) {
  console.log(JSON.stringify({ ok: true, skipped: true, reason }));
  process.exit(0);
}

function fold(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[''`´]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sexOf(value) {
  const raw = fold(value);
  if (raw === "m" || raw === "mare") return "mare";
  return raw;
}

function colorOf(value) {
  const raw = fold(value);
  if (raw === "sor" || raw === "sorrel") return "sorrel";
  return raw;
}

async function request(path, { method = "GET", token, body, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(BASE + path, {
      method,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text: text.slice(0, 500), ms: Date.now() - started };
  } catch (error) {
    return { status: 0, json: null, text: error instanceof Error ? error.message : "request failed", ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function signIn() {
  if (TOKEN) return TOKEN;
  const login = await request("/api/auth/login", {
    method: "POST",
    body: { username: EMAIL, password: PASSWORD, remember: false },
    timeoutMs: 15_000,
  });
  if (login.status !== 200 || !login.json?.token) {
    throw new Error(`AI Fill smoke login failed HTTP ${login.status}`);
  }
  return login.json.token;
}

function field(profile, key) {
  if (!profile || typeof profile !== "object") return null;
  if (key === "foaledYear") return profile.foaledYear ?? profile.foalYear ?? null;
  return profile[key] ?? null;
}

function checkHorse(kind, horse, result, budgetMs) {
  const failures = [];
  if (result.status !== 200) failures.push(`HTTP ${result.status}`);
  if (result.ms > budgetMs) failures.push(`latency ${result.ms}ms > ${budgetMs}ms`);
  const body = result.json || {};
  if (body.matched !== true) failures.push(`matched:${body.matched} status:${body.lookupStatus || body.code || "none"}`);
  if (body.transient === true) failures.push("transient failure");
  const profile = body.profile || body.profileFields || {};
  for (const [key, want] of Object.entries(horse.expect)) {
    const got = field(profile, key) ?? (key === "registrationNumber" ? body.registrationNumber : null) ?? (key === "sire" ? body.suggestions?.sire?.value : null);
    if (key === "sex" && sexOf(got) !== sexOf(want)) failures.push(`sex ${got} != ${want}`);
    else if (key === "color" && colorOf(got) !== colorOf(want)) failures.push(`color ${got} != ${want}`);
    else if (key === "sire" && fold(got) !== fold(want)) failures.push(`sire ${got} != ${want}`);
    else if (key !== "sex" && key !== "color" && key !== "sire" && String(got ?? "") !== String(want)) failures.push(`${key} ${got} != ${want}`);
  }
  return {
    kind,
    horse: horse.name,
    sire: horse.sire,
    ok: failures.length === 0,
    ms: result.ms,
    provider: body.provider || body.searchSource || null,
    providerFailures: body.providerFailures || null,
    failures,
    response: {
      matched: body.matched ?? null,
      transient: body.transient ?? null,
      code: body.code ?? body.lookupStatus ?? null,
      note: body.note ?? body.liveWebNote ?? null,
      sire: field(profile, "sire") ?? body.suggestions?.sire?.value ?? null,
      registrationNumber: field(profile, "registrationNumber") ?? body.registrationNumber ?? null,
    },
  };
}

async function main() {
  if (!TOKEN && !(EMAIL && PASSWORD)) {
    skip("AI_FILL_SMOKE_TOKEN or AI_FILL_SMOKE_EMAIL/AI_FILL_SMOKE_PASSWORD is not set");
  }
  const token = await signIn();
  const results = [];
  for (const horse of HORSES) {
    const fill = await request("/api/horses/ai-fill", {
      method: "POST",
      token,
      timeoutMs: FILL_BUDGET_MS + 2_000,
      body: { name: horse.name, sire: horse.sire, dam: "", unregistered: false, breed: "", foaledYear: null, returnTo: "/account/horses?edit=new" },
    });
    results.push(checkHorse("ai-fill", horse, fill, FILL_BUDGET_MS));
    const lookup = await request("/api/horses/lookup-public", {
      method: "POST",
      token,
      timeoutMs: LOOKUP_BUDGET_MS + 2_000,
      body: { name: horse.name, sire: horse.sire },
    });
    results.push(checkHorse("lookup-public", horse, lookup, LOOKUP_BUDGET_MS));
  }
  const failed = results.filter((row) => !row.ok);
  const report = { ok: failed.length === 0, base: BASE, results };
  if (failed.length) {
    console.error(JSON.stringify(report, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "smoke failed" }));
  process.exit(1);
});
