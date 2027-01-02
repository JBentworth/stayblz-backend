#!/usr/bin/env node
// Live golden-horse checks for Add Horse AI Fill and lookup-public.
// Used by Deploy to EC2 and the hourly AI Fill live workflow. Never prints secrets.

const BASE = (process.env.AI_FILL_SMOKE_BASE_URL || "https://stayblz-app.com").replace(/\/$/, "");
const TOKEN = (process.env.AI_FILL_SMOKE_TOKEN || "").trim();
const EMAIL = (process.env.AI_FILL_SMOKE_EMAIL || "").trim();
const PASSWORD = process.env.AI_FILL_SMOKE_PASSWORD || "";
const FILL_BUDGET_MS = Number(process.env.AI_FILL_SMOKE_FILL_BUDGET_MS || 12_000);
const LOOKUP_BUDGET_MS = Number(process.env.AI_FILL_SMOKE_LOOKUP_BUDGET_MS || 12_000);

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

function setCookieList(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const raw = typeof headers.get === "function" ? headers.get("set-cookie") : headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function cookieValue(setCookies, name) {
  for (const row of setCookies) {
    const first = String(row).split(";")[0];
    const eq = first.indexOf("=");
    if (eq < 1) continue;
    if (first.slice(0, eq).trim() !== name) continue;
    const value = first.slice(eq + 1).trim();
    if (!value) continue;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

function responseShape(json) {
  if (json == null) return { type: json === null ? "null" : "missing" };
  if (Array.isArray(json)) return { type: "array", length: json.length };
  if (typeof json !== "object") return { type: typeof json };
  const keys = Object.keys(json).sort();
  const shape = { type: "object", keys };
  if (json.user && typeof json.user === "object") shape.userKeys = Object.keys(json.user).sort();
  if (typeof json.error === "string") shape.error = json.error.slice(0, 160);
  if (typeof json.code === "string") shape.code = json.code;
  shape.hasToken = typeof json.token === "string" && json.token.length > 0;
  shape.hasAccessToken = typeof json.access_token === "string" && json.access_token.length > 0;
  return shape;
}

function cookieJar(setCookies, jar = {}) {
  for (const row of setCookies) {
    const first = String(row).split(";")[0];
    const eq = first.indexOf("=");
    if (eq < 1) continue;
    const name = first.slice(0, eq).trim();
    if (!name) continue;
    const value = first.slice(eq + 1).trim();
    if (!value || /(?:^|;)\s*max-age=0(?:;|$)/i.test(String(row))) {
      delete jar[name];
      continue;
    }
    jar[name] = value;
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function signedInUser(json) {
  return json && typeof json === "object" && json.user && typeof json.user === "object" ? json.user : null;
}

function loginSession(status, json, setCookies) {
  const jar = cookieJar(setCookies);
  const token = (typeof json?.token === "string" && json.token) || (typeof json?.access_token === "string" && json.access_token) || null;
  const user = signedInUser(json);
  return {
    ok: status === 200 && (!!user || !!token) && (!!jar.stayblz_access || !!token),
    token,
    jar,
    user,
    shape: {
      status,
      cookies: Object.keys(jar).sort(),
      body: responseShape(json),
    },
  };
}

async function request(path, { method = "GET", token, jar, body, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  const cookies = cookieHeader(jar || {});
  try {
    const response = await fetch(BASE + path, {
      method,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(cookies ? { Cookie: cookies } : {}),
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
    return {
      status: response.status,
      json,
      text: text.slice(0, 500),
      cookies: setCookieList(response.headers),
      ms: Date.now() - started,
    };
  } catch (error) {
    return { status: 0, json: null, text: error instanceof Error ? error.message : "request failed", cookies: [], ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function signIn() {
  if (TOKEN) return { token: TOKEN, jar: {} };
  const login = await request("/api/auth/login", {
    method: "POST",
    body: { username: EMAIL, password: PASSWORD, remember: false },
    timeoutMs: 15_000,
  });
  const session = loginSession(login.status, login.json, login.cookies);
  if (!session.ok) {
    throw new Error(`AI Fill smoke login failed HTTP ${login.status} shape ${JSON.stringify(session.shape)}`);
  }
  const me = await request("/api/auth/me", {
    method: "GET",
    token: session.token,
    jar: session.jar,
    timeoutMs: 15_000,
  });
  cookieJar(me.cookies, session.jar);
  if (!signedInUser(me.json)) {
    throw new Error(`AI Fill smoke session check failed HTTP ${me.status} shape ${JSON.stringify({ status: me.status, body: responseShape(me.json) })}`);
  }
  return session;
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
  const session = await signIn();
  const results = [];
  for (const horse of HORSES) {
    const fill = await request("/api/horses/ai-fill", {
      method: "POST",
      token: session.token,
      jar: session.jar,
      timeoutMs: FILL_BUDGET_MS + 2_000,
      body: { name: horse.name, sire: horse.sire, dam: "", unregistered: false, breed: "", foaledYear: null, returnTo: "/account/horses?edit=new" },
    });
    results.push(checkHorse("ai-fill", horse, fill, FILL_BUDGET_MS));
    const lookup = await request("/api/horses/lookup-public", {
      method: "POST",
      token: session.token,
      jar: session.jar,
      timeoutMs: LOOKUP_BUDGET_MS + 2_000,
      body: { name: horse.name, sire: horse.sire },
    });
    results.push(checkHorse("lookup-public", horse, lookup, LOOKUP_BUDGET_MS));
  }
  const nameOnly = await request("/api/horses/ai-fill", {
    method: "POST",
    token: session.token,
    jar: session.jar,
    timeoutMs: FILL_BUDGET_MS + 2_000,
    body: { name: "Bundle Doe", dam: "", unregistered: false, breed: "", foaledYear: null, returnTo: "/account/horses?edit=new" },
  });
  results.push(checkHorse("ai-fill-name-only", HORSES[0], nameOnly, FILL_BUDGET_MS));
  for (const horse of [
    { name: "Dash For Cash", expect: { sire: "Rocket Wrangler", dam: "Find A Buyer", damSire: "Moon Deck", sex: "stallion", foaledYear: 1973, color: "Sorrel" } },
    { name: "First Down Dash", expect: { sire: "Dash For Cash", dam: "First Prize Rose", damSire: "Gallant Jet", sex: "stallion", foaledYear: 1984, color: "Sorrel", breed: "Quarter Horse" } },
  ]) {
    const fill = await request("/api/horses/ai-fill", {
      method: "POST",
      token: session.token,
      jar: session.jar,
      timeoutMs: FILL_BUDGET_MS + 2_000,
      body: { name: horse.name, dam: "", unregistered: false, breed: "", foaledYear: null, returnTo: "/account/horses?edit=new" },
    });
    const checked = checkHorse("ai-fill-name-only", horse, fill, FILL_BUDGET_MS);
    const profile = fill.json?.profile || fill.json?.profileFields || {};
    if (!profile.registrationNumber && !fill.json?.registrationNumber) {
      checked.failures.push("registrationNumber missing");
      checked.ok = false;
    }
    results.push(checked);
  }
  const failed = results.filter((row) => !row.ok);
  const report = { ok: failed.length === 0, base: BASE, results };
  if (failed.length) {
    console.error(JSON.stringify(report, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : "smoke failed" }));
    process.exit(1);
  });
}

module.exports = { cookieHeader, cookieJar, cookieValue, loginSession, responseShape, setCookieList, signedInUser };
