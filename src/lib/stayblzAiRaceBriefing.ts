import type { User } from "../types";
import {
  foldHorseName,
  loadClaimSignals,
  loadStoredRace,
  namesOnCard,
  type GroundRace,
  type GroundRunner,
} from "./stayblzAiGrounding";
import {
  buildBloodstock,
  loadCatalogFamily,
  loadClaimHistory,
  loadConnections,
  loadFamilyHorses,
  loadRunnerHistories,
  loadSalesForNames,
  loadScoutBriefs,
  loadSireProfiles,
  type Bloodstock,
  type Connections,
  type RunnerHistory,
} from "./stayblzAiRaceGrounding";
import { loadModelTrackRecord, recordBriefingOutcome } from "./stayblzAiOutcomes";
import { searchPublicRaceContext } from "./stayblzAiSearch";
import { StayblzAiUnavailable, meterStayblzAiRun, runStayblzAi, stringList, usageSnapshot, type RunUsage } from "./stayblzAiEngine";
import {
  blackTypeFromHistory,
  breedingSection,
  cleanBriefingText,
  explainFormFigures,
  formatMoneyAmounts,
  spokenBlackType,
  connectionsSection,
  earningsFromHistory,
  finishedStarts,
  fitnessFromHistory,
  historySection,
  localPostTime,
  sitePostTime,
  orderWhyFromFacts,
  paceSetup,
  raceOverviewFromFacts,
  rankRunners,
  recordFromHistory,
  runnerBriefFromFacts,
  runnerConsiderations,
  salesTextFromHistory,
  spokenDistance,
  type Consideration,
} from "./stayblzAiRaceNotes";
import { formatUsRaceDistance } from "./usRaceDistance";

export const RACE_DISCLOSURE =
  "For entertainment and informational purposes only — not financial, legal, or wagering advice. Verify official track odds, scratches, and program changes before wagering.";
/** The model call stays well inside the website abort and the 25s API gateway. */
export const BRIEFING_MODEL_TIMEOUT_MS = 8_000;

export type BriefingTimings = {
  storedRaceMs: number;
  claimSignalsMs: number;
  storedFactsMs: number;
  webSearchMs: number;
  historiesMs: number;
  modelMs: number;
  assembleMs: number;
  outcomeMs: number;
  totalMs: number;
  webSearchSkipped: boolean;
  cacheHit: boolean;
};

let lastBriefingTimings: BriefingTimings | null = null;
export const BRIEFING_CACHE_MS = 5 * 60_000;
export const BRIEFING_TOTAL_TIMEOUT_MS = 10_000;
export const BRIEFING_FALLBACK_TIMEOUT_MS = 2_000;
export const BRIEFING_STORED_TIMEOUT_MS = 1_200;
/** Matches the `/api` request timer in `src/app.ts`. Briefing fallback must finish before this. */
export const BRIEFING_GATEWAY_TIMEOUT_MS = 25_000;
const briefingCache = new Map<string, { at: number; built: Record<string, any> }>();

export function getLastBriefingTimings() {
  return lastBriefingTimings;
}

export function clearBriefingCache() {
  briefingCache.clear();
}

function briefingCacheEnabled() {
  const flag = (process.env.STAYBLZ_AI_BRIEFING_CACHE ?? "").trim().toLowerCase();
  if (flag === "off") return false;
  if (flag === "on") return true;
  return process.env.NODE_ENV !== "test";
}

function storedFactsEnough(race: GroundRace | null) {
  const live = (race?.runners ?? []).filter((runner) => !runner.scratched);
  if (!live.length) return false;
  return live.every((runner) => !!(runner.form || runner.last20));
}

function cacheKey(_userId: string, input: { horseName: string | null; trackName: string; raceDate: string; raceNumber: number; mode: string; form: unknown }) {
  // Shared per race so a second viewer gets the cached briefing instead of waiting on the model again.
  return [input.trackName.trim().toLowerCase(), input.raceDate, input.raceNumber, input.mode].join("|");
}

type Row = Record<string, any>;

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function asRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

function mlValue(line: string | null) {
  if (!line) return null;
  const match = /^(\d{1,3})-(\d{1,2})$/.exec(line);
  if (!match) return null;
  const right = Number(match[2]);
  if (!right) return null;
  return Number(match[1]) / right;
}

function titleCaseTrack(name: string) {
  return name.replace(/\b([a-z])/g, (letter) => letter.toUpperCase());
}

function roleFor(rank: number, field: number) {
  if (rank === 1) return "Top Pick";
  if (rank === 2) return "Primary Threat";
  if (rank === 3) return "Third Choice";
  if (rank >= field - 1) return "Live Longshot";
  return "Contender";
}

function fallbackOrder(race: GroundRace | null) {
  const live = (race?.runners ?? []).filter((runner) => !runner.scratched);
  const ranked = [...live].sort((a, b) => {
    const left = mlValue(a.morningLine);
    const right = mlValue(b.morningLine);
    if (left != null && right != null && left !== right) return left - right;
    if (left != null && right == null) return -1;
    if (left == null && right != null) return 1;
    return (a.postPosition ?? 99) - (b.postPosition ?? 99);
  });
  const factRanked = rankRunners(race);
  const order = (factRanked.length ? factRanked : ranked).slice(0, 6);
  return order.map((runner, index) => ({
    rank: index + 1,
    programNumber: runner.program,
    horseName: runner.horseName,
    role: roleFor(index + 1, order.length),
    why: runner.form || runner.tags.length || runner.sire
      ? `${runner.form ? explainFormFigures(runner.form) : ""}${runner.sire && runner.dam ? ` ${runner.sire} x ${runner.dam}.` : ""}`.trim()
      : runner.morningLine
        ? `Morning line is ${runner.morningLine}.`
        : "",
  }));
}

function parseOrder(raw: unknown, race: GroundRace | null) {
  const onCard = namesOnCard(race);
  const byName = new Map((race?.runners ?? []).map((runner) => [foldHorseName(runner.horseName), runner]));
  const seen = new Set<string>();
  const order = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const row = asRecord(item);
      const name = text(row?.horseName ?? row?.name, 80);
      if (!name || (onCard.size && !onCard.has(foldHorseName(name))) || seen.has(foldHorseName(name))) continue;
      const runner = byName.get(foldHorseName(name));
      if (runner?.scratched) continue;
      seen.add(foldHorseName(name));
      order.push({
        rank: order.length + 1,
        programNumber: text(row?.programNumber ?? runner?.program, 8),
        horseName: runner?.horseName ?? name,
        role: text(row?.role, 40) ?? roleFor(order.length + 1, onCard.size || 6),
        why: text(row?.why ?? row?.note, 280) ?? "",
      });
      if (order.length >= 8) break;
    }
  }
  return order.length ? order : fallbackOrder(race);
}

function historyFor(histories: RunnerHistory[], horseName: string) {
  return histories.find((row) => foldHorseName(row.horseName) === foldHorseName(horseName)) ?? null;
}

function connectionsFor(map: Map<string, Connections>, horseName: string): Connections {
  return (
    map.get(foldHorseName(horseName)) ?? {
      trainer: null,
      trainerWinPct: null,
      trainerItmPct: null,
      trainerSampleSize: null,
      trainerTrackWinPct: null,
      trainerTrackSampleSize: null,
      jockey: null,
      jockeyWinPct: null,
      jockeyItmPct: null,
      jockeySampleSize: null,
      jockeyTrackWinPct: null,
      jockeyTrackSampleSize: null,
      comboStarts: null,
      comboWins: null,
      comboNote: null,
      notes: [],
    }
  );
}

function thinModelText(value: string | null) {
  if (!value) return true;
  return /stored sample|stored finishes|stored card|win rate from stored/i.test(value);
}

function fallbackBets(order: { programNumber: string | null; horseName: string }[]) {
  const first = order[0];
  const second = order[1];
  const third = order[2];
  if (!first) return [];
  const tickets = [
    {
      type: "Win / Place Key",
      riskLevel: "moderate",
      ticket: first.programNumber ? `${first.programNumber} ${first.horseName}` : first.horseName,
      rationale: `${first.horseName} is the top stored contender in this briefing.`,
    },
  ];
  if (second) {
    tickets.push({
      type: "Exacta Box",
      riskLevel: "higher",
      ticket: [first, second].map((row) => row.programNumber ?? row.horseName).join("-"),
      rationale: `Uses the top two projected finishers: ${first.horseName} and ${second.horseName}.`,
    });
  }
  if (second && third) {
    tickets.push({
      type: "Trifecta Part-Wheel",
      riskLevel: "higher",
      ticket: `${first.programNumber ?? first.horseName} with ${second.programNumber ?? second.horseName} and ${third.programNumber ?? third.horseName}`,
      rationale: `Keys ${first.horseName} over ${second.horseName} and ${third.horseName} from the projected order.`,
    });
  }
  return tickets;
}

function parseBets(raw: unknown, order: { programNumber: string | null; horseName: string }[]) {
  const bets = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const row = asRecord(item);
      const type = text(row?.type, 40);
      const ticket = text(row?.ticket, 80);
      const rationale = text(row?.rationale ?? row?.why, 240);
      if (!type || !ticket || !rationale) continue;
      const straight = /^\d{1,2}(?:-\d{1,2})+$/.test(ticket.trim()) ? ticket.trim().split("-") : null;
      const plain = /^(trifecta|superfecta)$/i.test(type.trim());
      const labeled =
        plain && straight?.length === 4 && /^trifecta$/i.test(type.trim())
          ? "Superfecta"
          : plain && straight?.length === 3 && /^superfecta$/i.test(type.trim())
            ? "Trifecta"
            : type;
      bets.push({
        type: labeled,
        riskLevel: text(row?.riskLevel, 20) ?? "moderate",
        ticket,
        rationale,
      });
      if (bets.length >= 6) break;
    }
  }
  return bets.length ? bets : fallbackBets(order);
}

function overviewText(race: GroundRace | null, trackName: string, raceDate: string, raceNumber: number) {
  return raceOverviewFromFacts(race, trackName, raceDate, raceNumber);
}

function briefingDistance(race: GroundRace | null) {
  if (!race?.distance) return race?.distance ?? null;
  return formatUsRaceDistance(race.distance, { breed: race.breed, country: race.country, timezone: race.timezone }) ?? race.distance;
}

function raceForPrompt(race: GroundRace | null) {
  if (!race) return null;
  return {
    ...race,
    distance: briefingDistance(race),
    postTime: sitePostTime(race.postTime) ?? race.postTime,
  };
}

function historiesForPrompt(histories: RunnerHistory[], race: GroundRace | null) {
  return histories.map((history) => ({
    ...history,
    starts: history.starts.map((start) => ({ ...start, distance: spokenDistance(start.distance, race) })),
    workouts: history.workouts.map((work) => ({ ...work, distance: spokenDistance(work.distance, race) })),
  }));
}

function markdownFrom(body: {
  headline: string;
  summary: string;
  raceOverview: string;
  projectedOrder: { rank: number; programNumber: string | null; horseName: string; role: string; why: string }[];
  runners: { programNumber: string | null; horseName: string; brief: string }[];
  betStructures: { type: string; ticket: string; rationale: string }[];
  disclosure: string;
}) {
  const lines = [
    `# ${body.headline}`,
    "",
    body.summary,
    "",
    "## Race overview",
    body.raceOverview,
    "",
    "## Projected order",
    ...body.projectedOrder.map((row) => `${row.rank}. ${row.programNumber ? `#${row.programNumber} ` : ""}${row.horseName} — ${row.role}. ${row.why}`),
    "",
    "## Runners",
    ...body.runners.map((row) => `- ${row.programNumber ? `#${row.programNumber} ` : ""}${row.horseName}: ${row.brief}`),
    "",
    "## Bet structures",
    ...body.betStructures.map((row) => `- ${row.type}: ${row.ticket}. ${row.rationale}`),
    "",
    body.disclosure,
  ];
  return lines.join("\n");
}

export async function buildRaceBriefing(user: User, input: {
  horseName: string | null;
  trackName: string;
  raceDate: string;
  raceNumber: number;
  mode: "pre_race" | "post_race";
  form: Record<string, string | number | boolean | null> | null;
  horseOnFile: unknown;
  recordsOnFile: unknown;
  factsOnly?: boolean;
  storedRace?: Awaited<ReturnType<typeof loadStoredRace>>;
}) {
  const started = Date.now();
  const key = `${cacheKey(user.id, input)}|${input.factsOnly ? "facts" : "full"}`;
  if (briefingCacheEnabled()) {
    const cached = briefingCache.get(key);
    if (cached && Date.now() - cached.at < BRIEFING_CACHE_MS) {
      const usage = await usageSnapshot(user, "race_briefing");
      lastBriefingTimings = {
        storedRaceMs: 0,
        claimSignalsMs: 0,
        storedFactsMs: 0,
        webSearchMs: 0,
        historiesMs: 0,
        modelMs: 0,
        assembleMs: 0,
        outcomeMs: 0,
        totalMs: Date.now() - started,
        webSearchSkipped: true,
        cacheHit: true,
      };
      return { ...cached.built, usage, cached: true } as typeof built;
    }
  }
  const storedStarted = Date.now();
  const [storedRace, claimSignals] = await Promise.all([
    input.storedRace !== undefined ? Promise.resolve(input.storedRace) : loadStoredRace(input.trackName, input.raceDate, input.raceNumber),
    loadClaimSignals(input.trackName, input.raceDate, input.raceNumber),
  ]);
  const storedRaceMs = Date.now() - storedStarted;
  const claimSignalsMs = storedRaceMs;
  const horseNames = (storedRace?.runners ?? []).map((runner) => runner.horseName);
  const parentNames = (storedRace?.runners ?? []).flatMap((runner) => [runner.sire, runner.dam].filter((name): name is string => !!name));
  const sireNames = (storedRace?.runners ?? []).map((runner) => runner.sire).filter((name): name is string => !!name);
  const damNames = (storedRace?.runners ?? []).map((runner) => runner.dam).filter((name): name is string => !!name);
  const factsStarted = Date.now();
  let webSearchMs = 0;
  const skipSearch = !!input.factsOnly || storedFactsEnough(storedRace);
  const [claimHistory, scoutBriefs, sales, sireProfiles, catalogFamily, connections, publicNotes, trackRecord, damHorses] = await Promise.all([
    loadClaimHistory(horseNames),
    loadScoutBriefs(input.trackName, input.raceDate, input.raceNumber),
    loadSalesForNames(horseNames, parentNames),
    loadSireProfiles(sireNames),
    loadCatalogFamily(horseNames),
    loadConnections(storedRace),
    (async () => {
      const searchStarted = Date.now();
      const notes = skipSearch
        ? { used: false, notes: null, citations: [], bloodstock: {} }
        : await searchPublicRaceContext({
            trackName: input.trackName,
            raceDate: input.raceDate,
            raceNumber: input.raceNumber,
            horseNames,
          });
      webSearchMs = Date.now() - searchStarted;
      return notes;
    })(),
    loadModelTrackRecord().catch(() => null),
    loadFamilyHorses(damNames),
  ]);
  const storedFactsMs = Date.now() - factsStarted;
  const sireFees = new Map<string, number>();
  for (const [key, profile] of sireProfiles) {
    if (profile.feeDollars != null) sireFees.set(key, profile.feeDollars);
  }
  const secondDamNames = [...damHorses.values()].map((horse) => horse.dam).filter((name): name is string => !!name);
  const historiesStarted = Date.now();
  const [histories, familyHorses] = await Promise.all([
    loadRunnerHistories(storedRace, claimHistory, sales, sireFees),
    loadFamilyHorses([...damNames, ...secondDamNames]),
  ]);
  const historiesMs = Date.now() - historiesStarted;
  const bloodstockByHorse = new Map<string, Bloodstock>();
  for (const runner of storedRace?.runners ?? []) {
    const web = publicNotes.used && publicNotes.citations.length ? publicNotes.bloodstock[runner.horseName.trim().toLowerCase()] ?? null : null;
    bloodstockByHorse.set(
      foldHorseName(runner.horseName),
      buildBloodstock({
        runner,
        claimRows: claimHistory,
        sales,
        catalog: catalogFamily,
        sireProfiles,
        familyHorses,
        publicBloodstock: web,
      }),
    );
  }
  const pastPerformancesOnFile = !!(storedRace?.pastPerformancesOnFile || (Array.isArray(input.recordsOnFile) && input.recordsOnFile.length) || input.form || histories.some((row) => finishedStarts(row.starts).length));
  const morningLineOnFile = !!storedRace?.morningLineOnFile;
  const modelFacts = {
    horseName: input.horseName,
    trackName: input.trackName,
    raceDate: input.raceDate,
    raceNumber: input.raceNumber,
    mode: input.mode,
    form: input.form,
    storedRace: raceForPrompt(storedRace),
    claimSignals,
    claimHistory,
    scoutBriefs,
    salesHistory: sales,
    runnerHistories: historiesForPrompt(histories, storedRace),
    bloodstockFacts: [...bloodstockByHorse.entries()].map(([horseName, bloodstock]) => ({ horseName, ...bloodstock })),
    connections: [...connections.values()],
    publicNotes: publicNotes.notes,
    publicCitations: publicNotes.citations,
    calibration: trackRecord,
    horseOnFile: input.horseOnFile,
    recordsOnFile: input.recordsOnFile,
  };
  let json: Record<string, unknown> = {};
  let usage: RunUsage | null = null;
  let pendingMeter: { inputTokens: number; outputTokens: number; model: string } | null = null;
  let fallback = false;
  const modelStarted = Date.now();
  if (input.factsOnly) {
    fallback = true;
    usage = await usageSnapshot(user, "race_briefing");
  } else try {
    const modeled = await runStayblzAi(
      user,
      "race_briefing",
      [
        `Write a comprehensive ${input.mode === "pre_race" ? "pre-race" : "post-race"} handicapping and horse-history briefing.`,
        "Use only storedFacts, publicNotes, and calibration.",
        "If a fact is missing, leave it out. Do not invent earnings, sale prices, percentages, workouts, or results.",
        "Do not describe an unrun race as finish 0. Do not repeat a class name. Write short sentences.",
        "Write race distances in furlongs or miles. For a Quarter Horse sprint, write yards. Never write meters or a raw meter value such as 1308m.",
        "Write money with a dollar sign and commas. Write post times on the America/Denver clock, never as a raw UTC clock.",
        "JSON: { headline: string, briefing: string, summary: string, raceOverview: string, projectedOrder: [{ rank: number, programNumber: string, horseName: string, role: string, why: string }], runners: [{ horseName: string, brief: string }], betStructures: [{ type: string, riskLevel: string, ticket: string, rationale: string }], angles: string[], keyContenders: [{ horseName: string, note: string }], paceScenario: string, valueAngles: string[], watchouts: string[], notChecked: string[] }.",
        "projectedOrder may name only horses on storedRace. betStructures must follow that order.",
        "bloodstockFacts are the only stud fees, sale prices, and dam records you may repeat. If a bloodstock field is Not on file, do not invent a replacement.",
        "Weigh form, pace, class, distance, course, fitness, connections, pedigree, and market only from the facts given. Do not rank a horse from trainer or jockey win rate alone.",
        trackRecord ? `Calibration from graded Stayblz briefings: ${trackRecord.summary}` : "No graded Stayblz race briefings are on file yet.",
      ].join(" "),
      modelFacts,
      { timeoutMs: BRIEFING_MODEL_TIMEOUT_MS, meter: false },
    );
    json = modeled.json;
    pendingMeter = { inputTokens: modeled.tokens.inputTokens, outputTokens: modeled.tokens.outputTokens, model: modeled.model };
  } catch (error) {
    if (!(error instanceof StayblzAiUnavailable) || (error.code !== "ai_unavailable" && error.code !== "ai_not_configured")) throw error;
    fallback = true;
    usage = await usageSnapshot(user, "race_briefing");
  }
  const modelMs = Date.now() - modelStarted;
  const assembleStarted = Date.now();
  const factHeadline = `${titleCaseTrack(storedRace?.trackName ?? input.trackName)} race ${input.raceNumber}`;
  const factSummary = storedRace
    ? `${factHeadline} on ${input.raceDate}. This briefing uses the stored race facts.`
    : `${factHeadline} on ${input.raceDate} is not on file yet.`;
  const modelHeadline = cleanBriefingText(text(json.headline, 160) ?? "", storedRace);
  const modelBriefing = cleanBriefingText(text(json.briefing ?? json.summary, 2000) ?? "", storedRace);
  if (!fallback && (!modelHeadline || !modelBriefing)) {
    fallback = true;
    pendingMeter = null;
    usage = await usageSnapshot(user, "race_briefing");
  } else if (!fallback && pendingMeter) {
    usage = await meterStayblzAiRun(user, "race_briefing", pendingMeter, pendingMeter.model);
  }
  if (!usage) usage = await usageSnapshot(user, "race_briefing");
  const headline = fallback
    ? `${factHeadline} — stored-fact briefing`
    : modelHeadline;
  const briefing = fallback
    ? input.factsOnly
      ? "This view uses the stored race facts. The full briefing can follow."
      : "Stayblz AI could not finish writing this briefing, so it shows the stored race facts."
    : modelBriefing;
  const summary = fallback
    ? briefing
    : cleanBriefingText(text(json.summary, 2000) ?? briefing, storedRace);
  const modelOrder = parseOrder(json.projectedOrder, storedRace);
  const factOrder = rankRunners(storedRace).slice(0, 6).map((runner, index) => ({
    rank: index + 1,
    programNumber: runner.program,
    horseName: runner.horseName,
    role: roleFor(index + 1, Math.min(6, rankRunners(storedRace).length || 6)),
    why: "",
  }));
  const projectedBase = modelOrder.some((row) => thinModelText(row.why)) || !modelOrder.length ? factOrder : modelOrder;
  const runners = (storedRace?.runners ?? []).map((runner) => {
    const history = historyFor(histories, runner.horseName);
    const connectionsRow = connectionsFor(connections, runner.horseName);
    const bloodstock = bloodstockByHorse.get(foldHorseName(runner.horseName)) ?? {
      sireName: runner.sire,
      sireStudFee: "Not on file",
      damName: runner.dam,
      broodmareSire: runner.damSire,
      salesData: "Not on file",
      blackTypeFamily: "Not on file",
      highEarningFamily: "Not on file",
      firstDamHistory: "Not on file",
      secondDamHistory: "Not on file",
    };
    const considerations = runnerConsiderations(storedRace, runner, history, connectionsRow, bloodstock);
    const brief = runnerBriefFromFacts(considerations);
    const record = recordFromHistory(history);
    const starts = finishedStarts(history?.starts);
    return {
      programNumber: runner.program,
      postPosition: runner.postPosition,
      horseName: runner.horseName,
      age: runner.age,
      sex: runner.sex,
      sire: runner.sire,
      dam: runner.dam,
      damSire: runner.damSire,
      weight: runner.weight,
      runningStyle: runner.runningStyle,
      jockey: runner.jockey,
      trainer: runner.trainer,
      morningLine: runner.morningLine,
      form: runner.form,
      last20: runner.last20,
      tags: runner.tags,
      badgeDetails: runner.badgeDetails,
      considerations,
      scratched: runner.scratched,
      brief,
      formRead: brief,
      record,
      history: {
        record,
        earnings: earningsFromHistory(history),
        blackType: blackTypeFromHistory(history),
        sales: history?.sales ?? [],
        salesText: salesTextFromHistory(history),
        classDrop: considerations.find((item) => item.name === "Class" && item.applied)?.note ?? null,
        fitness: fitnessFromHistory(runner, history),
        facts: history?.facts ?? [],
        starts,
        workouts: history?.workouts ?? [],
        sireStudFee: history?.sireStudFee ?? null,
        missing: [],
      },
      connections: {
        ...connectionsRow,
        notes: connectionsRow.notes.filter((note) => !/not on file/i.test(note)),
      },
      bloodstock: {
        ...bloodstock,
        sireStudFee: bloodstock.sireStudFee && bloodstock.sireStudFee !== "Not on file" ? formatMoneyAmounts(bloodstock.sireStudFee) : bloodstock.sireStudFee,
        salesData: bloodstock.salesData && bloodstock.salesData !== "Not on file" ? formatMoneyAmounts(bloodstock.salesData) : bloodstock.salesData,
        blackTypeFamily: bloodstock.blackTypeFamily && bloodstock.blackTypeFamily !== "Not on file" ? spokenBlackType(bloodstock.blackTypeFamily) : bloodstock.blackTypeFamily,
        highEarningFamily: bloodstock.highEarningFamily && bloodstock.highEarningFamily !== "Not on file" ? formatMoneyAmounts(bloodstock.highEarningFamily) : bloodstock.highEarningFamily,
        firstDamHistory: bloodstock.firstDamHistory && bloodstock.firstDamHistory !== "Not on file" ? formatMoneyAmounts(bloodstock.firstDamHistory) : bloodstock.firstDamHistory,
      },
    };
  });
  const considerationsByHorse = new Map(runners.map((runner) => [foldHorseName(runner.horseName), runner.considerations as Consideration[]]));
  const projectedOrder = projectedBase.map((row) => ({
    ...row,
    why: orderWhyFromFacts(considerationsByHorse.get(foldHorseName(row.horseName)) ?? []),
  }));
  const betStructures = parseBets(fallback ? [] : json.betStructures, projectedOrder);
  const raceOverview = overviewText(storedRace, input.trackName, input.raceDate, input.raceNumber);
  const notes = new Map<string, string>();
  if (Array.isArray(json.keyContenders)) {
    for (const item of json.keyContenders) {
      const row = asRecord(item);
      const name = text(row?.horseName ?? row?.name, 80);
      if (!name || (namesOnCard(storedRace).size && !namesOnCard(storedRace).has(foldHorseName(name)))) continue;
      notes.set(foldHorseName(name), text(row?.note ?? row?.reasoning, 240) ?? "");
    }
  }
  const keyContenders = (storedRace?.runners ?? [])
    .filter((runner) => !runner.scratched)
    .slice(0, 8)
    .map((runner) => ({
      horseName: runner.horseName,
      postPosition: runner.postPosition,
      jockey: runner.jockey,
      trainer: runner.trainer,
      morningLine: runner.morningLine,
      note: notes.get(foldHorseName(runner.horseName)) || projectedOrder.find((row) => foldHorseName(row.horseName) === foldHorseName(runner.horseName))?.why || null,
    }));
  const paceScenario = paceSetup(storedRace);
  const valueAngles = fallback ? [] : stringList(json.valueAngles).length ? stringList(json.valueAngles) : stringList(json.angles);
  const sections = [
    { label: "Race overview", body: raceOverview },
    { label: "Pace setup", body: paceScenario },
    { label: "Projected order", body: projectedOrder.slice(0, 4).map((row) => `${row.rank}. ${row.horseName} (${row.role}): ${row.why}`).join("\n") },
    { label: "Runners", body: runners.map((row) => `${row.horseName}: ${row.brief}`).join("\n") },
    { label: "Horse history", body: runners.map((row) => {
      const card = storedRace?.runners.find((item) => item.horseName === row.horseName);
      const history = card ? historySection(card, historyFor(histories, row.horseName)) : "";
      return history ? `${row.horseName}: ${history}` : "";
    }).filter(Boolean).join("\n") },
    { label: "Trainer and jockey", body: runners.map((row) => {
      const card = storedRace?.runners.find((item) => item.horseName === row.horseName);
      return card ? connectionsSection(card, row.connections) : "";
    }).filter(Boolean).join("\n") },
    { label: "Breeding and family", body: runners.map((row) => {
      const card = storedRace?.runners.find((item) => item.horseName === row.horseName);
      const breeding = card ? breedingSection(card, row.bloodstock) : "";
      return breeding ? `${row.horseName}: ${breeding}` : "";
    }).filter(Boolean).join("\n") },
    { label: "Bet structures", body: betStructures.map((row) => `${row.type}: ${row.ticket}. ${row.rationale}`).join("\n") },
    { label: "Disclosure", body: RACE_DISCLOSURE },
  ];
  if (trackRecord) sections.splice(4, 0, { label: "Model track record", body: trackRecord.summary });
  const markdown = cleanBriefingText(markdownFrom({ headline, summary, raceOverview, projectedOrder, runners, betStructures, disclosure: RACE_DISCLOSURE }), storedRace);
  const assembleMs = Date.now() - assembleStarted;
  const outcomeStarted = Date.now();
  if (!input.factsOnly) await recordBriefingOutcome({
    userId: user.id,
    trackName: storedRace?.trackName ?? input.trackName,
    raceDate: input.raceDate,
    raceNumber: input.raceNumber,
    surface: storedRace?.surface ?? null,
    distance: storedRace?.distance ?? null,
    classText: storedRace?.conditions ?? storedRace?.raceType ?? null,
    projectedOrder: projectedOrder.map((row) => ({ rank: row.rank, programNumber: row.programNumber, horseName: row.horseName })),
    keyAngles: valueAngles,
  });
  lastBriefingTimings = {
    storedRaceMs,
    claimSignalsMs,
    storedFactsMs,
    webSearchMs,
    historiesMs,
    modelMs,
    assembleMs,
    outcomeMs: Date.now() - outcomeStarted,
    totalMs: Date.now() - started,
    webSearchSkipped: skipSearch,
    cacheHit: false,
  };
  const built = {
    usage,
    headline,
    briefing,
    summary,
    markdown,
    raceOverview,
    projectedOrder,
    runners,
    betStructures,
    disclosure: RACE_DISCLOSURE,
    sections: sections.map((section) => ({ ...section, body: cleanBriefingText(section.body, storedRace) })),
    modelTrackRecord: trackRecord,
    angles: fallback ? valueAngles : stringList(json.angles).length ? stringList(json.angles) : valueAngles,
    keyContenders,
    paceScenario,
    valueAngles,
    storedRace: storedRace ? { ...storedRace, distance: briefingDistance(storedRace) } : storedRace,
    postTimeLocal: sitePostTime(storedRace?.postTime ?? null),
    pastPerformancesOnFile,
    morningLineOnFile,
    publicSearchUsed: publicNotes.used,
    modelWatchouts: fallback ? [] : json.watchouts,
    modelNotChecked: fallback ? [] : json.notChecked,
    fallback,
    source: fallback ? "stored_facts" : "model",
    fallbackNote: fallback
      ? input.factsOnly
        ? "This view uses the stored race facts. The full briefing can follow."
        : "Stayblz AI could not finish writing this briefing, so it shows the stored race facts."
      : null,
    factsOnly: !!input.factsOnly,
    cached: false,
  };
  if (briefingCacheEnabled()) {
    const { usage: _usage, ...cached } = built;
    briefingCache.set(key, { at: Date.now(), built: cached });
  }
  return built;
}

export async function buildStoredRaceBriefing(user: User, input: {
  horseName: string | null;
  trackName: string;
  raceDate: string;
  raceNumber: number;
  mode: "pre_race" | "post_race";
}) {
  const started = Date.now();
  const storedRace = await loadStoredRace(input.trackName, input.raceDate, input.raceNumber);
  const usage = await usageSnapshot(user, "race_briefing");
  const factHeadline = `${titleCaseTrack(storedRace?.trackName ?? input.trackName)} race ${input.raceNumber}`;
  const storedFacts = storedRace
    ? [
        `${storedRace.trackName} race ${storedRace.raceNumber}${storedRace.raceName ? ` (${storedRace.raceName})` : ""}`,
        storedRace.conditions ? `Conditions: ${storedRace.conditions}` : "",
        storedRace.runners.length ? `Entries: ${storedRace.runners.map((runner) => runner.horseName).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join(". ")
    : "";
  const briefing = storedRace
    ? `${storedFacts}. This view uses the stored race facts. The full briefing can follow.`
    : "Live briefing unavailable, and this race card is not on file yet.";
  const projectedOrder = fallbackOrder(storedRace);
  const runners = (storedRace?.runners ?? []).map((runner) => ({
    programNumber: runner.program,
    postPosition: runner.postPosition,
    horseName: runner.horseName,
    age: runner.age,
    sex: runner.sex,
    sire: runner.sire,
    dam: runner.dam,
    damSire: runner.damSire,
    weight: runner.weight,
    runningStyle: runner.runningStyle,
    jockey: runner.jockey,
    trainer: runner.trainer,
    morningLine: runner.morningLine,
    form: runner.form,
    last20: runner.last20,
    tags: runner.tags,
    badgeDetails: runner.badgeDetails,
    considerations: [],
    scratched: runner.scratched,
    brief: runner.form || runner.morningLine || "Stored entry on file.",
    formRead: runner.form || "",
    record: null,
    history: { record: null, earnings: null, blackType: null, sales: [], salesText: "", classDrop: null, fitness: null, facts: [], starts: [], workouts: [], sireStudFee: null, missing: [] },
    connections: connectionsFor(new Map(), runner.horseName),
    bloodstock: {
      sireName: runner.sire,
      sireStudFee: "Not on file",
      damName: runner.dam,
      broodmareSire: runner.damSire,
      salesData: "Not on file",
      blackTypeFamily: "Not on file",
      highEarningFamily: "Not on file",
      firstDamHistory: "Not on file",
      secondDamHistory: "Not on file",
    },
  }));
  const betStructures = fallbackBets(projectedOrder);
  const raceOverview = overviewText(storedRace, input.trackName, input.raceDate, input.raceNumber);
  const keyContenders = (storedRace?.runners ?? [])
    .filter((runner) => !runner.scratched)
    .slice(0, 8)
    .map((runner) => ({
      horseName: runner.horseName,
      postPosition: runner.postPosition,
      jockey: runner.jockey,
      trainer: runner.trainer,
      morningLine: runner.morningLine,
      note: projectedOrder.find((row) => foldHorseName(row.horseName) === foldHorseName(runner.horseName))?.why || null,
    }));
  const paceScenario = paceSetup(storedRace);
  const sections = [
    { label: "Race overview", body: raceOverview },
    { label: "Pace setup", body: paceScenario },
    { label: "Projected order", body: projectedOrder.slice(0, 4).map((row) => `${row.rank}. ${row.horseName} (${row.role}): ${row.why}`).join("\n") },
    { label: "Runners", body: runners.map((row) => `${row.horseName}: ${row.brief}`).join("\n") },
    { label: "Disclosure", body: RACE_DISCLOSURE },
  ];
  lastBriefingTimings = {
    storedRaceMs: Date.now() - started,
    claimSignalsMs: 0,
    storedFactsMs: 0,
    webSearchMs: 0,
    historiesMs: 0,
    modelMs: 0,
    assembleMs: 0,
    outcomeMs: 0,
    totalMs: Date.now() - started,
    webSearchSkipped: true,
    cacheHit: false,
  };
  return {
    usage,
    headline: `${factHeadline} — stored-fact briefing`,
    briefing,
    summary: briefing,
    markdown: markdownFrom({ headline: `${factHeadline} — stored-fact briefing`, summary: briefing, raceOverview, projectedOrder, runners, betStructures, disclosure: RACE_DISCLOSURE }),
    raceOverview,
    projectedOrder,
    runners,
    betStructures,
    disclosure: RACE_DISCLOSURE,
    sections,
    modelTrackRecord: null,
    angles: [],
    keyContenders,
    paceScenario,
    valueAngles: [],
    storedRace: storedRace ? { ...storedRace, distance: briefingDistance(storedRace) } : storedRace,
    postTimeLocal: sitePostTime(storedRace?.postTime ?? null),
    pastPerformancesOnFile: !!(storedRace?.pastPerformancesOnFile),
    morningLineOnFile: !!storedRace?.morningLineOnFile,
    publicSearchUsed: false,
    modelWatchouts: [],
    modelNotChecked: [],
    fallback: true,
    source: "stored_facts",
    fallbackNote: briefing,
    factsOnly: true,
    cached: false,
    degraded: true,
  };
}
