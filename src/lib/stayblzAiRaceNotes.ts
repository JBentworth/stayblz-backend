import { foldHorseName, type GroundRace, type GroundRunner } from "./stayblzAiGrounding";
import type { Bloodstock, Connections, RunnerHistory } from "./stayblzAiRaceGrounding";

/**
 * Handicapping notes from stored Stayblz facts. A missing fact is named as not on file.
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
  return STYLE[code.toUpperCase()] ?? code;
}

function record(wins: number | null, places: number | null, starts: number | null) {
  if (starts == null || starts <= 0) return null;
  return `${wins ?? 0} win${wins === 1 ? "" : "s"} and ${places ?? 0} in-the-money finishes from ${starts} starts`;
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

export function runnerConsiderations(
  race: GroundRace | null,
  runner: GroundRunner,
  history: RunnerHistory | null,
  connections: Connections,
  bloodstock: Bloodstock,
): Consideration[] {
  const facts = runner.cardFacts;
  const qhYards = quarterHorseDistance(race?.distance ?? null);
  const recent = history?.starts.slice(0, 6) ?? [];
  const workouts = history?.workouts.slice(0, 3) ?? [];
  const last = lastFinish(runner.form);
  const freshened = badgeNote(runner, "Freshened");
  const course = badgeNote(runner, "Course & Distance");
  const lastWinner = badgeNote(runner, "Last Start Winner");
  const items: Consideration[] = [
    {
      name: "Recent form",
      applied: !!(runner.form || runner.last20 || recent.length),
      note: [
        runner.form ? `recent form ${runner.form}` : "",
        runner.last20 ? `last 20 ${runner.last20}` : "",
        lastWinner ?? "",
        recent.length
          ? recent
              .map((start) => `${start.raceDate} ${start.trackName ?? "track not on file"} finish ${start.finish ?? "not on file"}${start.distance ? ` at ${start.distance}` : ""}`)
              .join("; ")
          : "beaten lengths, final times, and trip notes are not on file",
      ]
        .filter(Boolean)
        .join(". "),
    },
    {
      name: "Speed",
      applied: facts?.earlySpeedIndex != null,
      note:
        facts?.earlySpeedIndex != null
          ? `early speed index ${facts.earlySpeedIndex}${facts.settlingPosition != null ? `, settling position ${facts.settlingPosition}` : ""}`
          : "speed figures, speed index, and qualifying or trial times are not on file",
    },
    {
      name: "Pace",
      applied: !!runner.runningStyle,
      note: runner.runningStyle
        ? `${styleLabel(runner.runningStyle)} runner${facts?.earlySpeedIndex != null ? ` with early speed index ${facts.earlySpeedIndex}` : ""}`
        : "running style is not on file",
    },
    {
      name: "Class",
      applied: !!(race?.raceType || race?.conditions || race?.claimingPrice || runner.claimingPrice || facts?.classTrend || facts?.careerEarnings),
      note: [
        race?.raceType || race?.conditions || "",
        race?.claimingPrice != null ? `claiming price ${race.claimingPrice}` : runner.claimingPrice != null ? `claiming price ${runner.claimingPrice}` : "",
        facts?.classTrend ? `class trend ${facts.classTrend}` : "",
        facts?.currentRating != null ? `current class rating ${facts.currentRating}` : "",
        facts?.raceClassFit ? `class fit ${facts.raceClassFit}` : "",
        facts?.careerEarnings ? `career earnings ${facts.careerEarnings}` : "",
        facts?.overallStarts ? `money per start is not separately on file` : "",
      ]
        .filter(Boolean)
        .join(". ") || "class move, claiming change, and earnings per start are not on file",
    },
    {
      name: "Distance and course",
      applied: !!(facts?.distanceStarts || facts?.courseDistanceStarts || facts?.trackStarts || course),
      note: [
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
        race?.surface ? `surface ${race.surface}` : "surface record is not on file",
      ]
        .filter(Boolean)
        .join(". "),
    },
    {
      name: "Conditions",
      applied: !!(race?.surface || race?.trackCondition || race?.trackBias),
      note: [
        race?.surface ? `surface ${race.surface}` : "surface not on file",
        race?.trackCondition ? `track condition ${race.trackCondition}` : "track condition not on file",
        race?.trackBias
          ? `track bias ${race.trackBias.biasStrength ?? "not on file"}${race.trackBias.sampleRaces ? ` from ${race.trackBias.sampleRaces} races` : ""}`
          : "track bias is not on file",
      ].join(". "),
    },
    {
      name: "Post position and gate",
      applied: runner.postPosition != null,
      note: [
        runner.postPosition != null ? `post ${runner.postPosition}` : "post position not on file",
        race?.trackBias?.strongestBarrier != null ? `strongest recent barrier at this track is ${race.trackBias.strongestBarrier}` : "",
        "gate-break quality is not on file",
      ]
        .filter(Boolean)
        .join(". "),
    },
    {
      name: "Fitness",
      applied: !!(freshened || workouts.length || badgeNote(runner, "Race Fitness")),
      note: [
        freshened ?? "",
        badgeNote(runner, "Race Fitness") ?? "",
        workouts.length
          ? workouts.map((work) => `${work.workDate} ${work.distance ?? ""} ${work.time ?? "time not on file"}`.trim()).join("; ")
          : "recent workouts are not on file",
        facts?.firstUpStarts ? `first-up record ${facts.firstUpWins ?? 0} wins from ${facts.firstUpStarts} starts` : "",
      ]
        .filter(Boolean)
        .join(". "),
    },
    {
      name: "Equipment and changes",
      applied: runner.weight != null,
      note: [
        runner.weight != null ? `weight ${runner.weight}` : "weight not on file",
        "blinkers, equipment changes, and medication are not on file",
      ].join(". "),
    },
    {
      name: "Connections",
      applied: !!(runner.trainer || runner.jockey || connections.trainerSampleSize || connections.comboStarts),
      note: [
        runner.trainer ? `trainer ${runner.trainer}` : "trainer not on file",
        connections.trainerSampleSize ? `trainer ${connections.trainerWinPct}% wins and ${connections.trainerItmPct}% in the money from ${connections.trainerSampleSize} finishes` : "trainer percentages are not on file",
        runner.jockey ? `jockey ${runner.jockey}` : "jockey not on file",
        connections.jockeySampleSize ? `jockey ${connections.jockeyWinPct}% wins and ${connections.jockeyItmPct}% in the money from ${connections.jockeySampleSize} finishes` : "jockey percentages are not on file",
        connections.comboNote ?? "",
        badgeNote(runner, "Strong Combo") ?? "",
        badgeNote(runner, "Trainer at Track") ?? "",
        badgeNote(runner, "Jockey at Track") ?? "",
        "jockey or trainer change and barn form over the last 30 days are not on file",
      ]
        .filter(Boolean)
        .join(". "),
    },
    {
      name: "Pedigree and bloodstock",
      applied: !!(runner.sire || runner.dam || runner.damSire),
      note: [
        runner.sire || runner.dam ? `${runner.sire ?? "sire not on file"} x ${runner.dam ?? "dam not on file"}` : "sire and dam are not on file",
        runner.damSire || bloodstock.broodmareSire ? `dam sire ${runner.damSire ?? bloodstock.broodmareSire}` : "dam sire not on file",
        `stud fee ${bloodstock.sireStudFee}`,
        `sales ${bloodstock.salesData}`,
        `black-type family ${bloodstock.blackTypeFamily}`,
        "sire record at this distance and surface is not on file",
      ].join(". "),
    },
    {
      name: "Market",
      applied: !!(runner.morningLine || facts?.oddsNote),
      note: [
        runner.morningLine ? `morning line ${runner.morningLine}` : "morning line not on file",
        facts?.oddsNote ? `odds movement ${facts.oddsNote}` : "odds movement is not on file",
      ].join(". "),
    },
  ];
  if (qhYards != null && qhYards <= 900) {
    items.push({
      name: "Quarter-horse distance",
      applied: !!(facts?.distanceStarts || runner.form),
      note: [
        `today's trip is about ${qhYards} yards`,
        facts?.distanceStarts ? `distance record ${record(facts.distanceWins, facts.distancePlaces, facts.distanceStarts)}` : "220/330/350/400/440/870 yard aptitude is not separately on file",
        "trial versus final form is not on file",
        "gate break is not on file",
      ].join(". "),
    });
  }
  if (last === "1" && !lastWinner) {
    const form = items.find((item) => item.name === "Recent form");
    if (form) form.note = `${form.note}. Last form figure is a win`;
  }
  return items;
}

export function runnerBriefFromFacts(considerations: Consideration[]) {
  const used = considerations.filter((item) => item.applied).map((item) => `${item.name}: ${item.note}`);
  const missing = considerations.filter((item) => !item.applied).map((item) => item.name);
  const body = used.length ? used.join(" ") : "No handicapping facts are on file for this runner.";
  return missing.length ? `${body} Not on file: ${missing.join(", ")}.` : body;
}

export function orderWhyFromFacts(considerations: Consideration[]) {
  const preferred = ["Recent form", "Pace", "Distance and course", "Fitness", "Class", "Connections", "Pedigree and bloodstock", "Market"];
  const bits = preferred
    .map((name) => considerations.find((item) => item.name === name && item.applied))
    .filter((item): item is Consideration => !!item)
    .slice(0, 4)
    .map((item) => item.note);
  return bits.length ? bits.join(". ") + "." : "No ranking facts are on file for this runner.";
}

export function paceSetup(race: GroundRace | null) {
  const live = (race?.runners ?? []).filter((runner) => !runner.scratched);
  const styles = live.map((runner) => ({ name: runner.horseName, style: styleLabel(runner.runningStyle), code: runner.runningStyle }));
  const known = styles.filter((row) => row.style);
  if (!known.length) return "Running styles are not on file, so a pace scenario is not on file.";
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
  return lines.join(" ");
}

export function raceOverviewFromFacts(race: GroundRace | null, trackName: string, raceDate: string, raceNumber: number) {
  if (!race) return `${trackName} race ${raceNumber} on ${raceDate} is not on file yet.`;
  const post = localPostTime(race.postTime, race.timezone);
  const qh = quarterHorseDistance(race.distance);
  return [
    `${race.trackName} race ${race.raceNumber} on ${race.raceDate}`,
    race.raceName,
    race.raceType,
    race.distance ? `${race.distance}${qh && qh <= 900 ? ` (about ${qh} yards)` : ""}` : "distance not on file",
    race.surface ? `surface ${race.surface}` : "surface not on file",
    race.trackCondition ? `track condition ${race.trackCondition}` : "track condition not on file",
    race.purse != null ? `purse ${race.purse}` : "purse not on file",
    race.claimingPrice != null ? `claiming price ${race.claimingPrice}` : "",
    post ? `post ${post}` : "post time not on file",
    paceSetup(race),
  ]
    .filter(Boolean)
    .join(". ");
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
  const starts = history?.starts.slice(0, 6) ?? [];
  const works = history?.workouts.slice(0, 4) ?? [];
  return [
    runner.form ? `Form ${runner.form}` : "Form not on file",
    starts.length
      ? starts.map((start) => `${start.raceDate} ${start.trackName ?? "track not on file"} race ${start.raceNumber ?? "not on file"} finish ${start.finish ?? "not on file"}`).join("; ")
      : "last starts with finish, beaten lengths, and times are not on file",
    works.length ? works.map((work) => `${work.workDate} ${work.distance ?? ""} ${work.time ?? ""}`.trim()).join("; ") : "workouts not on file",
  ].join(". ");
}

export function connectionsSection(runner: GroundRunner, connections: Connections) {
  return [
    `${runner.horseName}: trainer ${connections.trainer ?? runner.trainer ?? "not on file"}`,
    connections.trainerSampleSize ? `${connections.trainerWinPct}% wins, ${connections.trainerItmPct}% in the money, ${connections.trainerSampleSize} finishes` : "trainer percentages not on file",
    `jockey ${connections.jockey ?? runner.jockey ?? "not on file"}`,
    connections.jockeySampleSize ? `${connections.jockeyWinPct}% wins, ${connections.jockeyItmPct}% in the money, ${connections.jockeySampleSize} finishes` : "jockey percentages not on file",
    connections.comboNote ?? "combo not on file",
  ].join(". ");
}

export function breedingSection(runner: GroundRunner, bloodstock: Bloodstock) {
  return `${runner.horseName}: ${bloodstock.sireName ?? runner.sire ?? "sire not on file"} x ${bloodstock.damName ?? runner.dam ?? "dam not on file"}; dam sire ${bloodstock.broodmareSire ?? runner.damSire ?? "not on file"}; stud fee ${bloodstock.sireStudFee}; sales ${bloodstock.salesData}; family ${bloodstock.blackTypeFamily}`;
}

export function findRunner(race: GroundRace | null, horseName: string) {
  return (race?.runners ?? []).find((runner) => foldHorseName(runner.horseName) === foldHorseName(horseName)) ?? null;
}
