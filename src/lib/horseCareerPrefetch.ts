/**
 * Fill stored career starts and FormFav career totals before a horse page opens.
 * The page request then reads the database instead of waiting on Sporting Life or FormFav.
 */
import { supabase } from "./supabase";
import { horseKey } from "./formFavIndex";
import { ensureCareerHistory } from "./sportingLifeHistory";
import { loadHorsePageDetail } from "./horsePageDetail";
import { warmPublicHorseProfile } from "./publicHorseProfile";
import { horsePageHistory1223On } from "./features";
import { yieldLoop } from "./yieldLoop";

const PASS_MS = 10 * 60_000;
const HORSE_CAP = 24;
const GAP_MS = 400;

type Target = { code: "gallops" | "harness"; name: string };

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

function codeOf(value: unknown): "gallops" | "harness" | null {
  return value === "harness" ? "harness" : value === "gallops" ? "gallops" : null;
}

function add(targets: Map<string, Target>, code: unknown, name: unknown) {
  const raceCode = codeOf(code) ?? "gallops";
  const horseName = typeof name === "string" ? fold(name) : "";
  if (horseName.length < 2 || horseName.length > 100) return;
  targets.set(horseKey(horseName, raceCode), { code: raceCode, name: horseName });
}

async function upcomingTargets(targets: Map<string, Target>) {
  const today = new Date().toISOString().slice(0, 10);
  const until = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const { data } = await supabase
    .from("formfav_entries")
    .select("code,horse_name,race_date")
    .gte("race_date", today)
    .lte("race_date", until)
    .limit(400);
  for (const row of data ?? []) add(targets, row.code, row.horse_name);
}

async function recentTargets(targets: Map<string, Target>) {
  const { data } = await supabase.from("stayblz_horses").select("code,horse_name").order("last_seen_at", { ascending: false }).limit(40);
  for (const row of data ?? []) add(targets, row.code, row.horse_name);
}

async function claimTargets(targets: Map<string, Target>) {
  const { data } = await supabase.from("claim_game_value_entries").select("horse_name").limit(40);
  for (const row of data ?? []) add(targets, "gallops", row.horse_name);
}

async function prefetchOne(target: Target) {
  const key = horseKey(target.name, target.code);
  await yieldLoop();
  await ensureCareerHistory({
    horseKey: key,
    horseName: target.name,
    hints: { name: target.name },
    waitMs: 20_000,
  }).catch(() => null);
  await yieldLoop();
  if (horsePageHistory1223On()) {
    await loadHorsePageDetail(target.code, target.name, 8_000).catch(() => null);
    await yieldLoop();
  }
  await warmPublicHorseProfile(target.code, target.name, { name: target.name }).catch(() => null);
}

export async function prefetchHorseCareers() {
  const targets = new Map<string, Target>();
  await Promise.all([upcomingTargets(targets), recentTargets(targets), claimTargets(targets)]);
  let n = 0;
  for (const target of targets.values()) {
    if (n >= HORSE_CAP) break;
    n += 1;
    await prefetchOne(target);
    await new Promise((resolve) => setTimeout(resolve, GAP_MS));
  }
  return n;
}

export function startHorseCareerPrefetch() {
  if (process.env.NODE_ENV === "test") return false;
  if ((process.env.HORSE_CAREER_PREFETCH ?? "on").trim().toLowerCase() === "off") return false;
  const run = () => {
    void import("./bootQueue.js")
      .then(({ enqueueWarmJob }) =>
        enqueueWarmJob("horse-career", () =>
          prefetchHorseCareers().then(() => undefined).catch((error) => {
            console.warn("[horse-career] prefetch failed", error instanceof Error ? error.message : error);
          }),
        ),
      )
      .catch(() => undefined);
  };
  setTimeout(run, 15_000).unref?.();
  setInterval(run, PASS_MS).unref?.();
  return true;
}
