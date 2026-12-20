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
import { StayblzAiUnavailable, runStayblzAi, stringList } from "./stayblzAiEngine";

export const RACE_DISCLOSURE =
  "For entertainment and informational purposes only — not financial, legal, or wagering advice. Verify official track odds, scratches, and program changes before wagering.";
/** The model call stays inside the website's 45 second abort, after stored facts are loaded. */
export const BRIEFING_MODEL_TIMEOUT_MS = 25_000;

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
  return ranked.slice(0, 6).map((runner, index) => ({
    rank: index + 1,
    programNumber: runner.program,
    horseName: runner.horseName,
    role: roleFor(index + 1, ranked.length),
    why: runner.morningLine
      ? `Morning line on file is ${runner.morningLine}.`
      : "No morning line is on file, so this order follows the stored card.",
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
        why: text(row?.why ?? row?.note, 280) ?? "Stored card facts only.",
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
      comboNote: "Trainer-jockey combo is not on file.",
      notes: ["Trainer and jockey percentages are not on file."],
    }
  );
}

function runnerBrief(modelRunners: unknown, runner: GroundRunner, history: RunnerHistory | null) {
  if (Array.isArray(modelRunners)) {
    for (const item of modelRunners) {
      const row = asRecord(item);
      if (foldHorseName(String(row?.horseName ?? row?.name ?? "")) !== foldHorseName(runner.horseName)) continue;
      const brief = text(row?.brief ?? row?.note, 400);
      if (brief) return brief;
    }
  }
  const bits = [
    runner.program ? `Program ${runner.program}` : "",
    runner.postPosition != null ? `post ${runner.postPosition}` : "",
    runner.jockey ? `jockey ${runner.jockey}` : "jockey not on file",
    runner.trainer ? `trainer ${runner.trainer}` : "trainer not on file",
    runner.morningLine ? `morning line ${runner.morningLine}` : "morning line not on file",
    history?.missing[0] ?? "",
  ].filter(Boolean);
  return bits.join(". ") + ".";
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
      bets.push({
        type,
        riskLevel: text(row?.riskLevel, 20) ?? "moderate",
        ticket,
        rationale,
      });
      if (bets.length >= 6) break;
    }
  }
  return bets.length ? bets : fallbackBets(order);
}

function overviewText(race: GroundRace | null, trackName: string, raceDate: string, raceNumber: number, model: unknown) {
  const given = text(model, 500);
  if (given) return given;
  if (!race) return `${trackName} race ${raceNumber} on ${raceDate} is not on file yet.`;
  return [
    `${race.trackName} race ${race.raceNumber} on ${race.raceDate}`,
    race.raceName,
    race.distance,
    race.surface,
    race.conditions,
    race.purse != null ? `purse ${race.purse}` : "purse not on file",
    race.claimingPrice != null ? `claiming price ${race.claimingPrice}` : "",
    race.postTime ? `post ${race.postTime}` : "",
  ]
    .filter(Boolean)
    .join(". ") + ".";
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
}) {
  const storedRace = await loadStoredRace(input.trackName, input.raceDate, input.raceNumber);
  const claimSignals = await loadClaimSignals(input.trackName, input.raceDate, input.raceNumber);
  const horseNames = (storedRace?.runners ?? []).map((runner) => runner.horseName);
  const parentNames = (storedRace?.runners ?? []).flatMap((runner) => [runner.sire, runner.dam].filter((name): name is string => !!name));
  const sireNames = (storedRace?.runners ?? []).map((runner) => runner.sire).filter((name): name is string => !!name);
  const damNames = (storedRace?.runners ?? []).map((runner) => runner.dam).filter((name): name is string => !!name);
  const [claimHistory, scoutBriefs, sales, sireProfiles, catalogFamily, connections, publicNotes, trackRecord, damHorses] = await Promise.all([
    loadClaimHistory(horseNames),
    loadScoutBriefs(input.trackName, input.raceDate, input.raceNumber),
    loadSalesForNames(horseNames, parentNames),
    loadSireProfiles(sireNames),
    loadCatalogFamily(horseNames),
    loadConnections(storedRace),
    searchPublicRaceContext({
      trackName: input.trackName,
      raceDate: input.raceDate,
      raceNumber: input.raceNumber,
      horseNames,
    }),
    loadModelTrackRecord().catch(() => null),
    loadFamilyHorses(damNames),
  ]);
  const sireFees = new Map<string, number>();
  for (const [key, profile] of sireProfiles) {
    if (profile.feeDollars != null) sireFees.set(key, profile.feeDollars);
  }
  const secondDamNames = [...damHorses.values()].map((horse) => horse.dam).filter((name): name is string => !!name);
  const [histories, familyHorses] = await Promise.all([
    loadRunnerHistories(storedRace, claimHistory, sales, sireFees),
    loadFamilyHorses([...damNames, ...secondDamNames]),
  ]);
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
  const pastPerformancesOnFile = !!(storedRace?.pastPerformancesOnFile || (Array.isArray(input.recordsOnFile) && input.recordsOnFile.length) || input.form || histories.some((row) => row.starts.length));
  const morningLineOnFile = !!storedRace?.morningLineOnFile;
  const { json, usage } = await runStayblzAi(
    user,
    "race_briefing",
    [
      `Write a comprehensive ${input.mode === "pre_race" ? "pre-race" : "post-race"} handicapping and horse-history briefing.`,
      "Use only storedFacts, publicNotes, and calibration.",
      "If a fact is missing, say it is not on file. Do not invent earnings, sale prices, percentages, workouts, or results.",
      "JSON: { headline: string, briefing: string, summary: string, raceOverview: string, projectedOrder: [{ rank: number, programNumber: string, horseName: string, role: string, why: string }], runners: [{ horseName: string, brief: string }], betStructures: [{ type: string, riskLevel: string, ticket: string, rationale: string }], angles: string[], keyContenders: [{ horseName: string, note: string }], paceScenario: string, valueAngles: string[], watchouts: string[], notChecked: string[] }.",
      "projectedOrder may name only horses on storedRace. betStructures must follow that order.",
      "bloodstockFacts are the only stud fees, sale prices, and dam records you may repeat. If a bloodstock field is Not on file, do not invent a replacement.",
      trackRecord ? `Calibration from graded Stayblz briefings: ${trackRecord.summary}` : "No graded Stayblz race briefings are on file yet.",
    ].join(" "),
    {
      horseName: input.horseName,
      trackName: input.trackName,
      raceDate: input.raceDate,
      raceNumber: input.raceNumber,
      mode: input.mode,
      form: input.form,
      storedRace,
      claimSignals,
      claimHistory,
      scoutBriefs,
      salesHistory: sales,
      runnerHistories: histories,
      bloodstockFacts: [...bloodstockByHorse.entries()].map(([horseName, bloodstock]) => ({ horseName, ...bloodstock })),
      connections: [...connections.values()],
      publicNotes: publicNotes.notes,
      publicCitations: publicNotes.citations,
      calibration: trackRecord,
      horseOnFile: input.horseOnFile,
      recordsOnFile: input.recordsOnFile,
    },
    { timeoutMs: BRIEFING_MODEL_TIMEOUT_MS },
  );
  const headline = text(json.headline, 160) ?? "";
  const briefing = text(json.briefing ?? json.summary, 2000) ?? "";
  if (!headline || !briefing) throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
  const summary = text(json.summary, 2000) ?? briefing;
  const projectedOrder = parseOrder(json.projectedOrder, storedRace);
  const runners = (storedRace?.runners ?? []).map((runner) => {
    const history = historyFor(histories, runner.horseName);
    return {
      programNumber: runner.program,
      postPosition: runner.postPosition,
      horseName: runner.horseName,
      age: runner.age,
      sex: runner.sex,
      sire: runner.sire,
      dam: runner.dam,
      jockey: runner.jockey,
      trainer: runner.trainer,
      morningLine: runner.morningLine,
      form: runner.form,
      tags: runner.tags,
      scratched: runner.scratched,
      brief: runnerBrief(json.runners, runner, history),
      history: {
        facts: history?.facts ?? [],
        sales: history?.sales ?? [],
        starts: history?.starts ?? [],
        workouts: history?.workouts ?? [],
        sireStudFee: history?.sireStudFee ?? null,
        missing: history?.missing ?? ["history not on file"],
      },
      connections: connectionsFor(connections, runner.horseName),
      bloodstock: bloodstockByHorse.get(foldHorseName(runner.horseName)) ?? {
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
    };
  });
  const betStructures = parseBets(json.betStructures, projectedOrder);
  const raceOverview = overviewText(storedRace, input.trackName, input.raceDate, input.raceNumber, json.raceOverview);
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
  const paceScenario =
    pastPerformancesOnFile && typeof json.paceScenario === "string" && json.paceScenario.trim()
      ? json.paceScenario.trim().slice(0, 400)
      : "Past performances are not on file yet, so a pace scenario is not on file.";
  const valueAngles = stringList(json.valueAngles).length ? stringList(json.valueAngles) : stringList(json.angles);
  const sections = [
    { label: "Race overview", body: raceOverview },
    { label: "Projected order", body: projectedOrder.map((row) => `${row.rank}. ${row.horseName} (${row.role}): ${row.why}`).join("\n") },
    { label: "Runners", body: runners.map((row) => `${row.horseName}: ${row.brief}`).join("\n") },
    { label: "Bloodstock", body: runners.map((row) => `${row.horseName}: sire ${row.bloodstock.sireName ?? "not on file"}; stud fee ${row.bloodstock.sireStudFee}; dam ${row.bloodstock.damName ?? "not on file"}; sales ${row.bloodstock.salesData}`).join("\n") },
    { label: "Bet structures", body: betStructures.map((row) => `${row.type}: ${row.ticket}. ${row.rationale}`).join("\n") },
    { label: "Disclosure", body: RACE_DISCLOSURE },
  ];
  if (trackRecord) sections.splice(4, 0, { label: "Model track record", body: trackRecord.summary });
  const markdown = markdownFrom({ headline, summary, raceOverview, projectedOrder, runners, betStructures, disclosure: RACE_DISCLOSURE });
  await recordBriefingOutcome({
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
  return {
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
    sections,
    modelTrackRecord: trackRecord,
    angles: stringList(json.angles).length ? stringList(json.angles) : valueAngles,
    keyContenders,
    paceScenario,
    valueAngles,
    storedRace,
    pastPerformancesOnFile,
    morningLineOnFile,
    publicSearchUsed: publicNotes.used,
    modelWatchouts: json.watchouts,
    modelNotChecked: json.notChecked,
  };
}
