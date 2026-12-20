import { foldHorseName, type GroundRace, type GroundRunner } from "./stayblzAiGrounding";
import type { Bloodstock, Connections, RunnerHistory, StartFact } from "./stayblzAiRaceGrounding";

/**
 * Handicapping notes from stored Stayblz facts.
 * Missing facts are omitted, or named once when nothing else is on file.
 * Nothing here invents a figure, a trip, or a price.
 */

export type Consideration = {
  name: string;
  applied: boolean;
  note: string;
};

const STYLE: Record<string, string> = {
  L: "early speed",
  P: "on-pace presser",
  M: "midfield",
  B: "closer",
};

function styleLabel(code: string | null) {
  if (!code) return null;
  const trimmed = code.trim();
  if (!trimmed || /^(other|unknown|n\/a)$/i.test(trimmed)) return null;
  return STYLE[trimmed.toUpperCase()] ?? trimmed;
}

function usable(value: string | null | undefined) {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || /^(other|unknown|n\/a|none|null)$/i.test(trimmed)) return null;
  return trimmed;
}

export function countLabel(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function finishedStarts(starts: StartFact[] | undefined) {
  return (starts ?? []).filter((start) => start.finish != null && start.finish >= 1);
}

function record(wins: number | null, places: number | null, starts: number | null) {
  if (starts == null || starts <= 0) return null;
  return `${wins ?? 0} win${wins === 1 ? "" : "s"} and ${places ?? 0} in-the-money ${places === 1 ? "finish" : "finishes"} from ${countLabel(starts, "start")}`;
}

function lastFinish(form: string | null) {
  if (!form) return null;
  const chars = form.replace(/[^0-9xX]/g, "");
  return chars ? chars[chars.length - 1] : null;
}

function yardsFromDistance(distance: string | null) {
  if (!distance) return null;
  const meters = /^(\d+(?:\.\d+)?)\s*m$/i.exec(distance.trim());
  if (meters) return Math.round(Number(meters[1]) * 1.09361);
  const yards = /^(\d+(?:\.\d+)?)\s*(?:y|yd|yards?)$/i.exec(distance.trim());
  if (yards) return Math.round(Number(yards[1]));
  const furlongs = /^(\d+(?:\.\d+)?)\s*f(?:urlongs?)?$/i.exec(distance.trim());
  if (furlongs) return Math.round(Number(furlongs[1]) * 220);
  return null;
}

function quarterHorseDistance(distance: string | null) {
  const yards = yardsFromDistance(distance);
  if (yards == null) return null;
  const marks = [220, 330, 350, 400, 440, 870];
  const nearest = marks.reduce((best, mark) => (Math.abs(mark - yards) < Math.abs(best - yards) ? mark : best), marks[0]);
  return Math.abs(nearest - yards) <= 25 ? nearest : yards;
}

export function localPostTime(postTime: string | null, timezone: string | null) {
  if (!postTime) return null;
  const at = Date.parse(postTime);
  if (Number.isNaN(at)) return postTime;
  const zone = timezone && timezone.includes("/") ? timezone : "America/Denver";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(at));
}

function badgeNote(runner: GroundRunner, label: string) {
  const badge = runner.badgeDetails.find((item) => item.label.toLowerCase() === label.toLowerCase());
  if (!badge) return null;
  return badge.detail ? `${badge.label}: ${badge.detail}` : badge.label;
}

export function joinSentences(parts: Array<string | null | undefined>) {
  const cleaned: string[] = [];
  for (const part of parts) {
    const line = (part ?? "").trim().replace(/\s+/g, " ").replace(/[.\s]+$/g, "");
    if (!line) continue;
    if (cleaned.some((item) => item.toLowerCase() === line.toLowerCase())) continue;
    cleaned.push(line);
  }
  if (!cleaned.length) return "";
  return `${cleaned.join(". ")}.`;
}

export function cleanBriefingText(value: string) {
  return value
    .replace(/\bfinish\s+0\b/gi, "")
    .replace(/\b1 finishes\b/g, "1 finish")
    .replace(/\b(\d+) finishs\b/g, "$1 finishes")
    .replace(/\b1 stored finishes\b/g, "1 stored finish")
    .replace(/\b1 starts\b/g, "1 start")
    .replace(/(^|[\s,;:])other(?=[\s,.;:]|$)/g, "$1")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+,/g, ",")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function classLabels(race: GroundRace | null) {
  const labels: string[] = [];
  for (const value of [race?.raceName, race?.raceType, race?.conditions]) {
    const label = usable(value);
    if (!label) continue;
    if (labels.some((item) => item.toLowerCase() === label.toLowerCase())) continue;
    labels.push(label);
  }
  return labels;
}

function startLine(start: StartFact) {
  const finish = start.finish != null && start.finish >= 1 ? `finish ${start.finish}` : null;
  return [start.raceDate, usable(start.trackName), start.raceNumber != null ? `race ${start.raceNumber}` : null, finish, start.distance ? `at ${start.distance}` : null]
    .filter(Boolean)
    .join(" ");
}

export function runnerConsiderations(
  race: GroundRace | null,
  runner: GroundRunner,
  history: RunnerHistory | null,
  connections: Connections,
  bloodstock: Bloodstock,
): Consideration[] {
  const facts = runner.cardFacts;
  const qhYards = quarterHorseDistance(race?.distance ?? null);
  const recent = finishedStarts(history?.starts).slice(0, 6);
  const workouts = history?.workouts.slice(0, 3) ?? [];
  const last = lastFinish(runner.form);
  const freshened = badgeNote(runner, "Freshened");
  const course = badgeNote(runner, "Course & Distance");
  const lastWinner = badgeNote(runner, "Last Start Winner");
  const classes = classLabels(race);
  const items: Consideration[] = [
    {
      name: "Recent form",
      applied: !!(runner.form || runner.last20 || recent.length || lastWinner),
      note: joinSentences([
        runner.form ? `recent form ${runner.form}` : "",
        runner.last20 ? `last 20 ${runner.last20}` : "",
        lastWinner ?? "",
        recent.length ? recent.map(startLine).join("; ") : "",
      ]),
    },
    {
      name: "Speed",
      applied: facts?.earlySpeedIndex != null,
      note: facts?.earlySpeedIndex != null
        ? joinSentences([
            `early speed index ${facts.earlySpeedIndex}`,
            facts.settlingPosition != null ? `settling position ${facts.settlingPosition}` : "",
          ])
        : "",
    },
    {
      name: "Pace",
      applied: !!styleLabel(runner.runningStyle),
      note: styleLabel(runner.runningStyle)
        ? joinSentences([
            `${styleLabel(runner.runningStyle)} runner`,
            facts?.earlySpeedIndex != null ? `early speed index ${facts.earlySpeedIndex}` : "",
          ])
        : "",
    },
    {
      name: "Class",
      applied: !!(classes.length || race?.claimingPrice || runner.claimingPrice || facts?.classTrend || facts?.careerEarnings || facts?.currentRating || facts?.raceClassFit),
      note: joinSentences([
        classes[0] ?? "",
        race?.claimingPrice != null ? `claiming price ${race.claimingPrice}` : runner.claimingPrice != null ? `claiming price ${runner.claimingPrice}` : "",
        facts?.classTrend && usable(facts.classTrend) ? `class trend ${facts.classTrend}` : "",
        facts?.currentRating != null ? `current class rating ${facts.currentRating}` : "",
        facts?.raceClassFit && usable(facts.raceClassFit) ? `class fit ${facts.raceClassFit}` : "",
        facts?.careerEarnings ? `career earnings ${facts.careerEarnings}` : "",
      ]),
    },
    {
      name: "Distance and course",
      applied: !!(facts?.distanceStarts || facts?.courseDistanceStarts || facts?.trackStarts || course || race?.surface),
      note: joinSentences([
        record(facts?.distanceWins ?? null, facts?.distancePlaces ?? null, facts?.distanceStarts ?? null)
          ? `this distance: ${record(facts?.distanceWins ?? null, facts?.distancePlaces ?? null, facts?.distanceStarts ?? null)}`
          : "",
        record(facts?.trackWins ?? null, facts?.trackPlaces ?? null, facts?.trackStarts ?? null)
          ? `this track: ${record(facts?.trackWins ?? null, facts?.trackPlaces ?? null, facts?.trackStarts ?? null)}`
          : "",
        record(facts?.courseDistanceWins ?? null, facts?.courseDistancePlaces ?? null, facts?.courseDistanceStarts ?? null)
          ? `course and distance: ${record(facts?.courseDistanceWins ?? null, facts?.courseDistancePlaces ?? null, facts?.courseDistanceStarts ?? null)}`
          : "",
        course ?? "",
        race?.surface ? `surface ${race.surface}` : "",
      ]),
    },
    {
      name: "Conditions",
      applied: !!(race?.surface || race?.trackCondition || race?.trackBias),
      note: joinSentences([
        race?.surface ? `surface ${race.surface}` : "",
        race?.trackCondition ? `track condition ${race.trackCondition}` : "",
        race?.trackBias
          ? `track bias ${race.trackBias.biasStrength ?? "recorded"}${race.trackBias.sampleRaces ? ` from ${countLabel(race.trackBias.sampleRaces, "race")}` : ""}`
          : "",
      ]),
    },
    {
      name: "Post position and gate",
      applied: runner.postPosition != null,
      note: joinSentences([
        runner.postPosition != null ? `post ${runner.postPosition}` : "",
        race?.trackBias?.strongestBarrier != null ? `strongest recent barrier at this track is ${race.trackBias.strongestBarrier}` : "",
      ]),
    },
    {
      name: "Fitness",
      applied: !!(freshened || workouts.length || badgeNote(runner, "Race Fitness") || facts?.firstUpStarts),
      note: joinSentences([
        freshened ?? "",
        badgeNote(runner, "Race Fitness") ?? "",
        workouts.length ? workouts.map((work) => `${work.workDate} ${work.distance ?? ""} ${work.time ?? ""}`.trim()).join("; ") : "",
        facts?.firstUpStarts ? `first-up record ${facts.firstUpWins ?? 0} wins from ${countLabel(facts.firstUpStarts, "start")}` : "",
      ]),
    },
    {
      name: "Equipment and changes",
      applied: runner.weight != null,
      note: runner.weight != null ? `weight ${runner.weight}` : "",
    },
    {
      name: "Connections",
      applied: !!(runner.trainer || runner.jockey || connections.trainerSampleSize || connections.comboStarts),
      note: joinSentences([
        runner.trainer ? `trainer ${runner.trainer}` : "",
        connections.trainerSampleSize
          ? `trainer ${connections.trainerWinPct}% wins and ${connections.trainerItmPct}% in the money from ${countLabel(connections.trainerSampleSize, "finish", "finishes")}`
          : "",
        runner.jockey ? `jockey ${runner.jockey}` : "",
        connections.jockeySampleSize
          ? `jockey ${connections.jockeyWinPct}% wins and ${connections.jockeyItmPct}% in the money from ${countLabel(connections.jockeySampleSize, "finish", "finishes")}`
          : "",
        connections.comboNote && !/not on file/i.test(connections.comboNote) ? connections.comboNote : "",
        badgeNote(runner, "Strong Combo") ?? "",
        badgeNote(runner, "Trainer at Track") ?? "",
        badgeNote(runner, "Jockey at Track") ?? "",
      ]),
    },
    {
      name: "Pedigree and bloodstock",
      applied: !!(runner.sire || runner.dam || runner.damSire),
      note: joinSentences([
        runner.sire || runner.dam ? `${runner.sire ?? "sire unnamed"} x ${runner.dam ?? "dam unnamed"}` : "",
        runner.damSire || bloodstock.broodmareSire ? `dam sire ${runner.damSire ?? bloodstock.broodmareSire}` : "",
        bloodstock.sireStudFee && bloodstock.sireStudFee !== "Not on file" ? `stud fee ${bloodstock.sireStudFee}` : "",
        bloodstock.salesData && bloodstock.salesData !== "Not on file" ? `sales ${bloodstock.salesData}` : "",
        bloodstock.blackTypeFamily && bloodstock.blackTypeFamily !== "Not on file" ? `black-type family ${bloodstock.blackTypeFamily.replace(/\.\s*·/g, " ·").replace(/\.$/, "")}` : "",
      ]),
    },
    {
      name: "Market",
      applied: !!(runner.morningLine || facts?.oddsNote),
      note: joinSentences([
        runner.morningLine ? `morning line ${runner.morningLine}` : "",
        facts?.oddsNote ? `odds movement ${facts.oddsNote}` : "",
      ]),
    },
  ];
  if (qhYards != null && qhYards <= 900) {
    items.push({
      name: "Quarter-horse distance",
      applied: true,
      note: joinSentences([
        `today's trip is about ${qhYards} yards`,
        facts?.distanceStarts ? `distance record ${record(facts.distanceWins, facts.distancePlaces, facts.distanceStarts)}` : "",
      ]),
    });
  }
  if (last === "1" && !lastWinner) {
    const form = items.find((item) => item.name === "Recent form");
    if (form) form.note = joinSentences([form.note, "Last form figure is a win"]);
  }
  return items.map((item) => ({ ...item, note: cleanBriefingText(item.note) }));
}

export function runnerBriefFromFacts(considerations: Consideration[]) {
  const used = considerations.filter((item) => item.applied && item.note).map((item) => `${item.name}: ${item.note}`);
  if (used.length) return cleanBriefingText(used.join("\n"));
  return "Stored handicapping facts for this runner are limited.";
}

export function orderWhyFromFacts(considerations: Consideration[]) {
  const preferred = ["Recent form", "Pace", "Distance and course", "Fitness", "Class", "Connections", "Pedigree and bloodstock", "Market"];
  const bits = preferred
    .map((name) => considerations.find((item) => item.name === name && item.applied && item.note))
    .filter((item): item is Consideration => !!item)
    .slice(0, 4)
    .map((item) => item.note);
  return bits.length ? cleanBriefingText(joinSentences(bits)) : "Stored ranking facts for this runner are limited.";
}

export function paceSetup(race: GroundRace | null) {
  const live = (race?.runners ?? []).filter((runner) => !runner.scratched);
  const styles = live.map((runner) => ({ name: runner.horseName, style: styleLabel(runner.runningStyle), code: runner.runningStyle }));
  const known = styles.filter((row) => row.style);
  if (!known.length) return "Running styles are not on file.";
  const early = known.filter((row) => row.code === "L" || row.code === "P");
  const leaders = known.filter((row) => row.code === "L");
  const lines = [
    `${early.length} of ${live.length} runners show early speed or on-pace style.`,
    leaders.length ? `Likely leaders: ${leaders.map((row) => row.name).join(", ")}.` : "No runner is marked as a lone early leader.",
    known.map((row) => `${row.name} is ${/^[aeiou]/i.test(row.style ?? "") ? "an" : "a"} ${row.style}`).join(". ") + ".",
  ];
  if (race?.trackBias?.styleNotes.length) lines.push(`Track running-style results: ${race.trackBias.styleNotes.join("; ")}.`);
  if (early.length >= 3) lines.push("The pace figures to be contested, which can help a runner that settles off the speed.");
  else if (early.length <= 1) lines.push("With little early speed on file, a runner that can control the pace has the simpler trip.");
  else lines.push("The pace looks moderate from the running styles on file.");
  return cleanBriefingText(lines.join(" "));
}

export function raceOverviewFromFacts(race: GroundRace | null, trackName: string, raceDate: string, raceNumber: number) {
  if (!race) return `${trackName} race ${raceNumber} on ${raceDate} is not on file yet.`;
  const post = localPostTime(race.postTime, race.timezone);
  const qh = quarterHorseDistance(race.distance);
  const classes = classLabels(race);
  return cleanBriefingText(
    joinSentences([
      `${race.trackName} race ${race.raceNumber} on ${race.raceDate}`,
      ...classes,
      race.distance ? `${race.distance}${qh && qh <= 900 ? ` (about ${qh} yards)` : ""}` : "",
      race.surface ? `surface ${race.surface}` : "",
      race.trackCondition ? `track condition ${race.trackCondition}` : "",
      race.purse != null ? `purse ${race.purse}` : "",
      race.claimingPrice != null ? `claiming price ${race.claimingPrice}` : "",
      post ? `post ${post}` : "",
      paceSetup(race),
    ]),
  );
}

export function rankRunners(race: GroundRace | null) {
  const live = (race?.runners ?? []).filter((runner) => !runner.scratched);
  return [...live].sort((a, b) => score(b) - score(a) || (a.postPosition ?? 99) - (b.postPosition ?? 99));
}

function score(runner: GroundRunner) {
  let value = 0;
  const last = lastFinish(runner.form);
  if (last === "1") value += 8;
  else if (last === "2" || last === "3") value += 4;
  if (runner.tags.includes("Last Start Winner")) value += 5;
  if (runner.tags.includes("Course & Distance")) value += 3;
  if (runner.cardFacts?.courseDistanceWins) value += runner.cardFacts.courseDistanceWins * 2;
  if (runner.runningStyle === "L" || runner.runningStyle === "P") value += 2;
  if (runner.morningLine) {
    const match = /^(\d{1,3})-(\d{1,2})$/.exec(runner.morningLine);
    if (match && Number(match[2])) value += Math.max(0, 6 - Number(match[1]) / Number(match[2]));
  }
  return value;
}

export function historySection(runner: GroundRunner, history: RunnerHistory | null) {
  const starts = finishedStarts(history?.starts).slice(0, 6);
  const works = history?.workouts.slice(0, 4) ?? [];
  return cleanBriefingText(
    joinSentences([
      runner.form ? `Form ${runner.form}` : "",
      starts.length ? starts.map(startLine).join("; ") : "",
      works.length ? works.map((work) => `${work.workDate} ${work.distance ?? ""} ${work.time ?? ""}`.trim()).join("; ") : "",
    ]) || "Stored race history for this runner is limited.",
  );
}

export function connectionsSection(runner: GroundRunner, connections: Connections) {
  return cleanBriefingText(
    joinSentences([
      `${runner.horseName}: trainer ${connections.trainer ?? runner.trainer ?? "unnamed"}`,
      connections.trainerSampleSize
        ? `${connections.trainerWinPct}% wins, ${connections.trainerItmPct}% in the money, ${countLabel(connections.trainerSampleSize, "finish", "finishes")}`
        : "",
      `jockey ${connections.jockey ?? runner.jockey ?? "unnamed"}`,
      connections.jockeySampleSize
        ? `${connections.jockeyWinPct}% wins, ${connections.jockeyItmPct}% in the money, ${countLabel(connections.jockeySampleSize, "finish", "finishes")}`
        : "",
      connections.comboNote && !/not on file/i.test(connections.comboNote) ? connections.comboNote : "",
    ]),
  );
}

export function breedingSection(runner: GroundRunner, bloodstock: Bloodstock) {
  return cleanBriefingText(
    joinSentences([
      `${runner.horseName}: ${bloodstock.sireName ?? runner.sire ?? "sire unnamed"} x ${bloodstock.damName ?? runner.dam ?? "dam unnamed"}`,
      bloodstock.broodmareSire || runner.damSire ? `dam sire ${bloodstock.broodmareSire ?? runner.damSire}` : "",
      bloodstock.sireStudFee && bloodstock.sireStudFee !== "Not on file" ? `stud fee ${bloodstock.sireStudFee}` : "",
      bloodstock.salesData && bloodstock.salesData !== "Not on file" ? `sales ${bloodstock.salesData}` : "",
      bloodstock.blackTypeFamily && bloodstock.blackTypeFamily !== "Not on file" ? `family ${bloodstock.blackTypeFamily.replace(/\.\s*·/g, " ·").replace(/\.$/, "")}` : "",
    ]),
  );
}

export function recordFromHistory(history: RunnerHistory | null) {
  const stored = history?.facts.find((fact) => /record/i.test(fact.label))?.value ?? null;
  if (stored) return stored;
  const starts = finishedStarts(history?.starts);
  if (!starts.length) return null;
  const wins = starts.filter((start) => start.finish === 1).length;
  const seconds = starts.filter((start) => start.finish === 2).length;
  const thirds = starts.filter((start) => start.finish === 3).length;
  return `${countLabel(starts.length, "stored start")}, ${wins}-${seconds}-${thirds}`;
}

export function earningsFromHistory(history: RunnerHistory | null) {
  return history?.facts.find((fact) => /earnings/i.test(fact.label))?.value ?? null;
}

export function blackTypeFromHistory(history: RunnerHistory | null) {
  return history?.facts.find((fact) => /black type/i.test(fact.label))?.value ?? null;
}

export function salesTextFromHistory(history: RunnerHistory | null) {
  if (!history?.sales.length) return null;
  return history.sales
    .map((sale) => [sale.saleName, sale.saleDate, sale.price != null ? `$${sale.price}` : null, sale.buyer].filter(Boolean).join(" · "))
    .filter(Boolean)
    .join("; ");
}

export function fitnessFromHistory(runner: GroundRunner, history: RunnerHistory | null) {
  const freshened = runner.badgeDetails.find((item) => /freshened|fitness/i.test(item.label));
  const works = history?.workouts.slice(0, 3) ?? [];
  return (
    joinSentences([
      freshened ? (freshened.detail ? `${freshened.label}: ${freshened.detail}` : freshened.label) : "",
      works.length ? works.map((work) => `${work.workDate} ${work.distance ?? ""} ${work.time ?? ""}`.trim()).join("; ") : "",
    ]) || null
  );
}

export function findRunner(race: GroundRace | null, horseName: string) {
  return (race?.runners ?? []).find((runner) => foldHorseName(runner.horseName) === foldHorseName(horseName)) ?? null;
}
