#!/usr/bin/env node
// Hits the public Stayblz API after a production deploy. Used by
// .github/workflows/post-deploy-smoke.yml. Never prints secrets.
const BASE = (process.env.SMOKE_BASE_URL || "https://api.stayblz-app.com").replace(/\/$/, "");
const WANT_VERSION = (process.env.SMOKE_VERSION || "").trim();
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS || 15000);

const CHECKS = [
  { path: "/api/health", kind: "health" },
  { path: "/api/status", kind: "json" },
  { path: "/api/public/racing/meetings", kind: "json" },
  { path: "/api/pay/processor", kind: "json" },
  { path: "/api/public/stallions", kind: "json" },
  { path: "/api/public/racing/search?q=star", kind: "json" },
];

async function get(path) {
  const url = BASE + path;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { url, status: response.status, body, text: text.slice(0, 200) };
  } catch (error) {
    return { url, status: 0, body: null, text: error instanceof Error ? error.message : "request failed" };
  } finally {
    clearTimeout(timer);
  }
}

function fail(failures, check, result, reason) {
  failures.push({
    path: check.path,
    status: result.status,
    reason,
  });
}

async function main() {
  const failures = [];
  for (const check of CHECKS) {
    const result = await get(check.path);
    if (result.status >= 500 || result.status === 0) {
      fail(failures, check, result, `HTTP ${result.status || "no response"}`);
      continue;
    }
    if (check.kind === "health") {
      if (result.status !== 200 || !result.body || result.body.ok !== true) {
        fail(failures, check, result, "health did not return ok:true");
        continue;
      }
      if (WANT_VERSION && result.body.version !== WANT_VERSION) {
        fail(failures, check, result, `health version ${result.body.version} != ${WANT_VERSION}`);
      }
      continue;
    }
    if (result.status < 200 || result.status >= 500) {
      fail(failures, check, result, `unexpected HTTP ${result.status}`);
    }
  }
  if (failures.length) {
    console.error(JSON.stringify({ ok: false, base: BASE, version: WANT_VERSION || null, failures }, null, 2));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, base: BASE, version: WANT_VERSION || null, checked: CHECKS.map((c) => c.path) }));
}

main();
