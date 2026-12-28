/**
 * Fill unknown Claim Game first-dam black type with Gemini Google Search.
 * Run by hand. Deploy does not run this script. PedigreeQuery is not called.
 *
 *   node scripts/fill-claim-game-dam-black-type.cjs
 *   MAX_LOOKUPS=50 DRY_RUN=false node scripts/fill-claim-game-dam-black-type.cjs
 */
"use strict";

function flag(name, fallback) {
  const raw = (process.env[name] ?? fallback).trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function whole(name, fallback, min, max) {
  const raw = Number((process.env[name] ?? String(fallback)).trim());
  if (!Number.isInteger(raw) || raw < min || raw > max) return fallback;
  return raw;
}

function money(name, fallback) {
  const raw = Number((process.env[name] ?? String(fallback)).trim());
  if (!Number.isFinite(raw) || raw <= 0 || raw > 100) return fallback;
  return raw;
}

async function main() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    console.error("SUPABASE_URL and SUPABASE_SECRET_KEY are required.");
    process.exit(1);
  }
  const dryRun = flag("DRY_RUN", "false");
  if (!dryRun && !(process.env.GEMINI_API_KEY ?? "").trim()) {
    console.error("GEMINI_API_KEY is required unless DRY_RUN is true.");
    process.exit(1);
  }
  const { fillClaimGameDamBlackType } = require("../dist/lib/claimGameDamBlackTypeFill");
  const result = await fillClaimGameDamBlackType({
    maxLookups: whole("MAX_LOOKUPS", 50, 1, 500),
    maxEstimatedCostUsd: money("MAX_ESTIMATED_COST_USD", 3),
    dryRun,
    log: console.log,
  });
  if (result.dryRun) console.log("dry run dams: " + result.planned.join("; "));
  if (result.stopped) console.log(result.stopped);
  console.log(
    "saved true " + result.savedTrue
    + "; saved false " + result.savedFalse
    + "; unknown " + result.leftUnknown
    + "; transient " + result.transient,
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "dam black type fill failed");
    process.exit(1);
  });
}
