import { foldHorseName, type GroundRace, type GroundRunner } from "./stayblzAiGrounding";
import type { Bloodstock, Connections, RunnerHistory, StartFact } from "./stayblzAiRaceGrounding";
import { formatUsRaceDistance, isNorthAmericanRace, rewriteMeterDistances, type UsDistanceContext } from "./usRaceDistance";
import { trackTimezone } from "./trackTimezone";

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

function styleArticle(style: string) {
  return /^[aeiou]/i.test(style) || /^(8|11|18)\b/.test(style) ? "an" : "a";
}

function styleEndsInNoun(style: string) {
  return /\b(closer|leader|presser|stalker|sprinter|router)$/i.test(style.trim());
}

function styleSentence(style: string, horseName?: string | null) {
  if (/^midfield$/i.test(style.trim())) return horseName ? `${horseName} runs in midfield` : "Runs in midfield";
  const noun = styleEndsInNoun(style) ? "" : " runner";
  return horseName ? `${horseName} is ${styleArticle(style)} ${style}${noun}` : `This is ${styleArticle(style)} ${style}${noun}`;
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

function recordSentence(scope: string, wins: number | null, places: number | null, starts: number | null) {
  if (starts == null || starts <= 0) return "";
  if (starts === 1) {
    if ((wins ?? 0) === 0 && (places ?? 0) === 0) return `No wins from 1 start ${scope}`;
    if ((wins ?? 0) === 0) return `No wins and ${countLabel(places ?? 0, "in-the-money finish", "in-the-money finishes")} from 1 start ${scope}`;
    return `${countLabel(wins ?? 0, "win")} from 1 start ${scope}`;
  }
  const summary = record(wins, places, starts);
  return summary ? `${scope[0].toUpperCase()}${scope.slice(1)} the record is ${summary}` : "";
}

function plausibleKg(weight: number) {
  return weight >= 40 && weight <= 70;
}

export function labeledWeight(runner: GroundRunner, race: GroundRace | null): { weight: number; unit: "lb" | "kg"; label: string } | null {
  const weight = runner.weight;
  if (weight == null) return null;
  const northAmerica = isNorthAmericanRace(distanceContext(race));
  const kilograms = runner.weightUnit === "kg" || (runner.weightUnit == null && plausibleKg(weight));
  if (kilograms && northAmerica) {
    const pounds = Math.round(weight * 2.2046226218);
    return { weight: pounds, unit: "lb", label: `${pounds} lb` };
  }
  if (kilograms) return { weight, unit: "kg", label: `${weight} kg` };
  const unit = runner.weightUnit === "kg" ? "kg" : northAmerica || runner.weightUnit === "lb" ? "lb" : "kg";
  return { weight, unit, label: `${weight} ${unit}` };
}

function carriedWeight(runner: GroundRunner, race: GroundRace | null) {
  const labeled = labeledWeight(runner, race);
  return labeled ? `Carries ${labeled.label}.` : "";
}

function trackBiasSentence(race: GroundRace | null) {
  const bias = race?.trackBias;
  if (!bias) return "";
  const raw = (bias.biasStrength ?? "").trim();
  if (/^none$/i.test(raw)) {
    return bias.sampleRaces ? `No track bias in ${bias.sampleRaces} recent races` : "No track bias";
  }
  return `Track bias is ${raw || "recorded"}${bias.sampleRaces ? ` from ${countLabel(bias.sampleRaces, "race")}` : ""}`;
}

function money(value: number) {
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
}

function distanceContext(race: GroundRace | null): UsDistanceContext {
  return { breed: race?.breed ?? null, country: race?.country ?? null, timezone: race?.timezone ?? null };
}

export function spokenDistance(distance: string | null, race: GroundRace | null = null) {
  const raw = usable(distance);
  if (!raw) return null;
  return formatUsRaceDistance(raw, distanceContext(race)) ?? raw;
}

function surfacePhrase(surface: string | null) {
  const value = usable(surface);
  if (!value) return null;
  return `${value.charAt(0).toUpperCase()}${value.slice(1).toLowerCase()} surface`;
}

function rateArticle(value: number) {
  const whole = Math.trunc(Math.abs(value));
  return whole === 8 || whole === 11 || whole === 18 || (whole >= 80 && whole <= 89) ? "an" : "a";
}

function connectionRate(role: "Trainer" | "Jockey", name: string | null, winPct: number | null, itmPct: number | null, sample: number | null) {
  if (!sample || winPct == null || itmPct == null) return name ? `${role} ${name}` : "";
  const who = name ? `${role} ${name}` : role;
  return `${who} has ${rateArticle(winPct)} ${winPct}% win rate and ${rateArticle(itmPct)} ${itmPct}% in-the-money rate from ${countLabel(sample, "start")}`;
}

function titleTrack(name: string | null | undefined) {
  const raw = usable(name ?? null);
  if (!raw) return "";
  return raw.replace(/\b([a-z])/g, (letter) => letter.toUpperCase());
}

function finishWordFromDigit(digit: string) {
  if (digit === "0") return "10th or worse";
  if (digit.toLowerCase() === "x") return "(break)";
  const finish = Number(digit);
  if (!Number.isInteger(finish) || finish < 1) return digit;
  if (finish === 1) return "1st";
  if (finish === 2) return "2nd";
  if (finish === 3) return "3rd";
  return `${finish}th`;
}

function formFigures(form: string) {
  return form.replace(/[^0-9xX]/g, "").toUpperCase();
}

/** FormFav form is oldest first. Digits are finishes, 0 is 10th or worse, X is a break. */
export function explainFormFigures(form: string) {
  const figures = formFigures(form);
  if (!figures) return form;
  return `Recent finishes (oldest first): ${[...figures].map(finishWordFromDigit).join(", ")}.`;
}

function last20AddsFigures(form: string | null, last20: string | null) {
  const longer = usable(last20);
  if (!longer) return null;
  const recent = usable(form);
  const longFigures = formFigures(longer);
  const recentFigures = recent ? formFigures(recent) : "";
  if (!longFigures) return null;
  if (recentFigures && (longFigures === recentFigures || longFigures.endsWith(recentFigures) || longFigures.includes(recentFigures))) return null;
  return longFigures.slice(-8);
}

function recentFormNote(form: string | null, last20: string | null) {
  const recent = usable(form);
  const extra = last20AddsFigures(form, last20);
  return joinSentences([
    recent ? explainFormFigures(recent) : "",
    extra ? `Earlier finishes (oldest first): ${[...extra].map(finishWordFromDigit).join(", ")}.` : "",
  ]);
}

function finishWord(finish: number) {
  if (finish === 1) return "first";
  if (finish === 2) return "second";
  if (finish === 3) return "third";
  return `${finish}th`;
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

export function localPostTime(postTime: string | null, timezone: string | null, trackName?: string | null) {
  if (!postTime) return null;
  const at = Date.parse(postTime);
  if (Number.isNaN(at)) return postTime;
  const zone = timezone && timezone.includes("/") ? timezone : trackName ? trackTimezone(trackName) : "America/Denver";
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

/** Same America/Denver clock the race page header uses. */
export function sitePostTime(postTime: string | null) {
  return localPostTime(postTime, "America/Denver", null);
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

export function formatMoneyAmounts(value: string) {
  return value.replace(/\$\d[\d,]*(?:\.\d+)?/g, (match) => {
    const amount = Number(match.replace(/[$,]/g, ""));
    if (!Number.isFinite(amount)) return match;
    return amount.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    });
  });
}

export function spokenBlackType(value: string) {
  const parts = value
    .split(/\s*[·;]\s*/)
    .map((part) => part.replace(/\s+on file\.?/gi, "").replace(/\.$/, "").trim())
    .filter(Boolean);
  const sentences = parts.map((part) => {
    if (/^dam\b/i.test(part)) return `The dam is ${part.replace(/^dam\s+/i, "").toLowerCase()}`;
    if (/^family\b/i.test(part)) return `The family includes a ${part.replace(/^family\s+/i, "").toLowerCase()}`;
    if (/stakes placed/i.test(part)) return "This horse has a stakes-placed record";
    if (/stakes winner|stakes horse/i.test(part)) return `This horse is a ${part.toLowerCase()}`;
    return part;
  });
  return joinSentences(sentences);
}

export function cleanBriefingText(value: string, race: GroundRace | null = null) {
  return rewriteMeterDistances(formatMoneyAmounts(value), distanceContext(race))
    .replace(/\bfinish\s+0\b/gi, "")
    .replace(/\b1 finishes\b/g, "1 finish")
    .replace(/\b(\d+) finishs\b/g, "$1 finishes")
    .replace(/\b1 stored finishes\b/g, "1 stored finish")
    .replace(/\b1 starts\b/g, "1 start")
    .replace(/(^|[\s,;:])other(?=[\s,.;:]|$)/g, "$1")
    .replace(/\band,\s+finished\b/gi, "and finished")
    .replace(/\b1 stored starts\b/g, "1 stored start")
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

function startLine(start: StartFact, race: GroundRace | null = null) {
  if (start.finish == null || start.finish < 1) return "";
  const distance = spokenDistance(start.distance, race);
  return [
    `Finished ${finishWord(start.finish)}`,
    usable(start.trackName) ? `at ${titleTrack(start.trackName)}` : "",
    start.raceNumber != null ? `race ${start.raceNumber}` : "",
    `on ${start.raceDate}`,
    distance ? `at ${distance}` : "",
  ]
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
        recentFormNote(runner.form, runner.last20),
        lastWinner ?? "",
        recent.length ? recent.map((start) => startLine(start, race)).filter(Boolean).join(". ") : "",
      ]),
    },
    {
      name: "Speed",
      applied: facts?.earlySpeedIndex != null,
      note: facts?.earlySpeedIndex != null
        ? joinSentences([
            `Early speed index is ${facts.earlySpeedIndex}`,
            facts.settlingPosition != null ? `Settling position is ${facts.settlingPosition}` : "",
          ])
        : "",
    },
    {
      name: "Pace",
      applied: !!styleLabel(runner.runningStyle),
      note: styleLabel(runner.runningStyle)
        ? joinSentences([
            styleSentence(styleLabel(runner.runningStyle) ?? ""),
          ])
        : "",
    },
    {
      name: "Class",
      applied: !!(classes.length || race?.claimingPrice || runner.claimingPrice || facts?.classTrend || facts?.careerEarnings || facts?.currentRating || facts?.raceClassFit),
      note: joinSentences([
        facts?.classTrend && usable(facts.classTrend) ? `Class trend is ${facts.classTrend}` : "",
        facts?.currentRating != null ? `Current class rating is ${facts.currentRating}` : "",
        facts?.raceClassFit && usable(facts.raceClassFit) ? `Class fit is ${facts.raceClassFit}` : "",
        facts?.careerEarnings ? `Career earnings are ${formatMoneyAmounts(facts.careerEarnings)}` : "",
      ]),
    },
    {
      name: "Distance and course",
      applied: !!(facts?.distanceStarts || facts?.courseDistanceStarts || facts?.trackStarts || course),
      note: joinSentences([
        recordSentence("at this distance", facts?.distanceWins ?? null, facts?.distancePlaces ?? null, facts?.distanceStarts ?? null),
        recordSentence("at this track", facts?.trackWins ?? null, facts?.trackPlaces ?? null, facts?.trackStarts ?? null),
        recordSentence("at this course and distance", facts?.courseDistanceWins ?? null, facts?.courseDistancePlaces ?? null, facts?.courseDistanceStarts ?? null),
        course ?? "",
      ]),
    },
    {
      name: "Conditions",
      applied: !!(race?.surface || race?.trackCondition || race?.trackBias),
      note: joinSentences([
        surfacePhrase(race?.surface ?? null) ?? "",
        race?.trackCondition ? `Track condition is ${race.trackCondition}` : "",
        trackBiasSentence(race),
      ]),
    },
    {
      name: "Post position and gate",
      applied: runner.postPosition != null,
      note: joinSentences([
        runner.postPosition != null ? `Post position ${runner.postPosition}` : "",
        race?.trackBias?.strongestBarrier != null ? `The strongest recent barrier at this track is ${race.trackBias.strongestBarrier}` : "",
      ]),
    },
    {
      name: "Fitness",
      applied: !!(freshened || workouts.length || badgeNote(runner, "Race Fitness") || facts?.firstUpStarts),
      note: joinSentences([
        freshened ?? "",
        badgeNote(runner, "Race Fitness") ?? "",
        workouts.length ? workouts.map((work) => `${work.workDate} ${spokenDistance(work.distance, race) ?? ""} ${work.time ?? ""}`.trim()).join("; ") : "",
        facts?.firstUpStarts
          ? facts.firstUpStarts === 1 && !(facts.firstUpWins ?? 0)
            ? "No first-up wins from 1 start"
            : `First-up record is ${countLabel(facts.firstUpWins ?? 0, "win")} from ${countLabel(facts.firstUpStarts, "start")}`
          : "",
      ]),
    },
    {
      name: "Equipment and changes",
      applied: runner.weight != null,
      note: runner.weight != null ? carriedWeight(runner, race) : "",
    },
    {
      name: "Connections",
      applied: !!(runner.trainer || runner.jockey || connections.trainerSampleSize || connections.comboStarts),
      note: joinSentences([
        connectionRate("Trainer", runner.trainer, connections.trainerWinPct, connections.trainerItmPct, connections.trainerSampleSize),
        connectionRate("Jockey", runner.jockey, connections.jockeyWinPct, connections.jockeyItmPct, connections.jockeySampleSize),
        connections.comboNote && !/not on file/i.test(connections.comboNote)
          ? connections.comboNote.replace(/^No stored finishes for this trainer-jockey combo\.?$/i, "This trainer and jockey have no stored finishes together")
          : "",
        badgeNote(runner, "Strong Combo") ?? "",
        badgeNote(runner, "Trainer at Track") ?? "",
        badgeNote(runner, "Jockey at Track") ?? "",
      ]),
    },
    {
      name: "Pedigree and bloodstock",
      applied: !!(runner.sire || runner.dam || runner.damSire),
      note: joinSentences([
        runner.sire && runner.dam ? `${runner.sire} x ${runner.dam}` : runner.sire ? `Sire is ${runner.sire}` : runner.dam ? `Dam is ${runner.dam}` : "",
        runner.damSire || bloodstock.broodmareSire ? `Dam sire is ${runner.damSire ?? bloodstock.broodmareSire}` : "",
        bloodstock.sireStudFee && bloodstock.sireStudFee !== "Not on file" ? `Stud fee is ${formatMoneyAmounts(bloodstock.sireStudFee)}` : "",
        bloodstock.salesData && bloodstock.salesData !== "Not on file" ? `Sales: ${formatMoneyAmounts(bloodstock.salesData)}` : "",
        bloodstock.blackTypeFamily && bloodstock.blackTypeFamily !== "Not on file" ? spokenBlackType(bloodstock.blackTypeFamily) : "",
      ]),
    },
    {
      name: "Market",
      applied: !!(runner.morningLine || facts?.oddsNote),
      note: joinSentences([
        runner.morningLine ? `Morning line is ${runner.morningLine}` : "",
        facts?.oddsNote ? `Odds movement is ${facts.oddsNote}` : "",
      ]),
    },
  ];
  if (qhYards != null && qhYards <= 900) {
    items.push({
      name: "Quarter-horse distance",
      applied: true,
      note: joinSentences([`Today's trip is about ${qhYards} yards`]),
    });
  }
  if (last === "1" && !lastWinner) {
    const form = items.find((item) => item.name === "Recent form");
    if (form) form.note = joinSentences([form.note, "Last form figure is a win"]);
  }
  return items.map((item) => ({ ...item, note: cleanBriefingText(item.note, race) }));
}

function endSentence(sentence: string) {
  const trimmed = sentence.trim();
  if (!trimmed) return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function noteSentences(note: string) {
  const pieces: string[] = [];
  for (const line of note.split(/\n+/)) {
    const guarded = line
      .replace(/\b(Jr|Sr|St|Mr|Mrs|Ms|Dr)\./gi, (match) => match.replace(".", "\u0000"))
      .replace(/\b([A-Z])\.(?=\s)/g, "$1\u0000");
    for (const part of guarded.split(/(?<=[.!?])\s+/)) {
      const sentence = endSentence(part.replace(/\u0000/g, "."));
      if (sentence) pieces.push(sentence);
    }
  }
  return pieces;
}

function weakReason(sentence: string) {
  return /^No wins from 1 start\b/i.test(sentence) || /^No first-up wins from 1 start\b/i.test(sentence) || /^No track bias\b/i.test(sentence);
}

function factKey(sentence: string) {
  return sentence.toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim();
}

export function runnerBriefFromFacts(considerations: Consideration[]) {
  const seen = new Set<string>();
  const used: string[] = [];
  for (const item of considerations) {
    if (!item.applied || !item.note) continue;
    for (const sentence of noteSentences(item.note)) {
      const key = factKey(sentence);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      used.push(sentence);
    }
  }
  if (used.length) return cleanBriefingText(used.join(" "));
  return "";
}

export function orderWhyFromFacts(considerations: Consideration[]) {
  const preferred = ["Recent form", "Pace", "Distance and course", "Market", "Fitness", "Class"];
  const bits: string[] = [];
  const fallback: string[] = [];
  const seen = new Set<string>();
  const take = (sentence: string, into: string[]) => {
    const key = factKey(sentence);
    if (!key || seen.has(key)) return;
    seen.add(key);
    into.push(sentence);
  };
  for (const name of preferred) {
    const item = considerations.find((row) => row.name === name && row.applied && row.note);
    if (!item) continue;
    const sentences = noteSentences(item.note);
    const strong = sentences.find((sentence) => !weakReason(sentence));
    if (strong) take(strong, bits);
    for (const sentence of sentences) {
      if (sentence !== strong) take(sentence, fallback);
    }
    if (bits.length >= 3) break;
  }
  if (bits.length < 2) {
    for (const sentence of fallback) {
      if (bits.length >= 3) break;
      bits.push(sentence);
    }
  }
  return bits.length ? cleanBriefingText(bits.slice(0, 3).join(" ")) : "";
}

export function paceSetup(race: GroundRace | null) {
  const live = (race?.runners ?? []).filter((runner) => !runner.scratched);
  const styles = live.map((runner) => ({ name: runner.horseName, style: styleLabel(runner.runningStyle), code: runner.runningStyle }));
  const known = styles.filter((row) => row.style);
  if (!known.length) return "";
  const early = known.filter((row) => row.code === "L" || row.code === "P");
  const leaders = known.filter((row) => row.code === "L");
  const lines = [
    `${early.length} of ${live.length} runners show early speed or on-pace style.`,
    leaders.length ? `Likely leaders: ${leaders.map((row) => row.name).join(", ")}.` : "No runner is marked as a lone early leader.",
    known.map((row) => styleSentence(row.style ?? "", row.name)).join(". ") + ".",
  ];
  if (race?.trackBias?.styleNotes.length) lines.push(`Track running-style results: ${race.trackBias.styleNotes.join("; ")}.`);
  if (early.length >= 3) lines.push("The pace figures to be contested, which can help a runner that settles off the speed.");
  else if (early.length <= 1) lines.push("With little early speed on file, a runner that can control the pace has the simpler trip.");
  else lines.push("The pace looks moderate from the running styles on file.");
  return cleanBriefingText(lines.join(" "));
}

export function raceOverviewFromFacts(race: GroundRace | null, trackName: string, raceDate: string, raceNumber: number) {
  if (!race) return `${titleTrack(trackName) || trackName} race ${raceNumber} on ${raceDate} is not on file yet.`;
  const post = sitePostTime(race.postTime);
  const qh = quarterHorseDistance(race.distance);
  const classes = classLabels(race);
  const distance = spokenDistance(race.distance, race);
  const surface = usable(race.surface);
  const className = classes[0] ?? null;
  const opening = [
    `${titleTrack(race.trackName) || race.trackName} race ${race.raceNumber} on ${race.raceDate}`,
    className ? `is ${/^[aeiou]/i.test(className) ? "an" : "a"} ${className}` : "",
    distance ? `at ${distance}` : "",
    surface ? `on ${surface}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const sentences = [
    opening,
    race.trackCondition ? `The track condition is ${race.trackCondition}` : "",
    race.purse != null ? `The purse is ${money(race.purse)}` : "",
    race.claimingPrice != null ? `The claiming price is ${money(race.claimingPrice)}` : "",
    post ? `Post time is ${post}` : "",
    qh && qh <= 900 && distance && !/yard/i.test(distance) ? `That trip is about ${qh} yards` : "",
    paceSetup(race),
  ];
  return cleanBriefingText(joinSentences(sentences), race);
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
      runner.form ? explainFormFigures(runner.form) : "",
      starts.length ? starts.map((start) => startLine(start)).filter(Boolean).join(". ") : "",
      works.length ? works.map((work) => `${work.workDate} ${spokenDistance(work.distance) ?? ""} ${work.time ?? ""}`.trim()).join("; ") : "",
    ]),
  );
}

export function connectionsSection(runner: GroundRunner, connections: Connections) {
  return cleanBriefingText(
    joinSentences([
      runner.horseName,
      connectionRate("Trainer", connections.trainer ?? runner.trainer, connections.trainerWinPct, connections.trainerItmPct, connections.trainerSampleSize),
      connectionRate("Jockey", connections.jockey ?? runner.jockey, connections.jockeyWinPct, connections.jockeyItmPct, connections.jockeySampleSize),
      connections.comboNote && !/not on file/i.test(connections.comboNote)
        ? connections.comboNote.replace(/^No stored finishes for this trainer-jockey combo\.?$/i, "This trainer and jockey have no stored finishes together")
        : "",
    ]),
  );
}

export function breedingSection(runner: GroundRunner, bloodstock: Bloodstock) {
  return cleanBriefingText(
    joinSentences([
      bloodstock.sireName || runner.sire || bloodstock.damName || runner.dam
        ? `${bloodstock.sireName ?? runner.sire ?? ""}${bloodstock.sireName || runner.sire ? " x " : ""}${bloodstock.damName ?? runner.dam ?? ""}`.replace(/^ x | x $/g, "")
        : "",
      bloodstock.broodmareSire || runner.damSire ? `Dam sire is ${bloodstock.broodmareSire ?? runner.damSire}` : "",
      bloodstock.sireStudFee && bloodstock.sireStudFee !== "Not on file" ? `Stud fee is ${formatMoneyAmounts(bloodstock.sireStudFee)}` : "",
      bloodstock.salesData && bloodstock.salesData !== "Not on file" ? `Sales: ${formatMoneyAmounts(bloodstock.salesData)}` : "",
      bloodstock.blackTypeFamily && bloodstock.blackTypeFamily !== "Not on file" ? spokenBlackType(bloodstock.blackTypeFamily) : "",
    ]),
  );
}

function emptyStoredRecord(value: string) {
  return /^(?:record\s*)?0+\s*(?:sts?|starts?)?\b/i.test(value.trim()) || /^0-0-0\b/.test(value.trim());
}

export function recordFromHistory(history: RunnerHistory | null) {
  const starts = finishedStarts(history?.starts);
  const wins = starts.filter((start) => start.finish === 1).length;
  const seconds = starts.filter((start) => start.finish === 2).length;
  const thirds = starts.filter((start) => start.finish === 3).length;
  const fromStarts = starts.length ? `${countLabel(starts.length, "stored start")}, ${wins}-${seconds}-${thirds}` : null;
  const stored = history?.facts.find((fact) => /record/i.test(fact.label))?.value ?? null;
  if (fromStarts && (!stored || emptyStoredRecord(stored))) return fromStarts;
  if (stored) return stored;
  return fromStarts;
}

export function earningsFromHistory(history: RunnerHistory | null) {
  return history?.facts.find((fact) => /earnings/i.test(fact.label))?.value ?? null;
}

export function blackTypeFromHistory(history: RunnerHistory | null) {
  const value = history?.facts.find((fact) => /black type/i.test(fact.label))?.value ?? null;
  return value ? spokenBlackType(value) : null;
}

export function salesTextFromHistory(history: RunnerHistory | null) {
  if (!history?.sales.length) return null;
  return history.sales
    .map((sale) => [sale.saleName, sale.saleDate, sale.price != null ? formatMoneyAmounts(`$${sale.price}`) : null, sale.buyer].filter(Boolean).join(" · "))
    .filter(Boolean)
    .join("; ");
}

export function fitnessFromHistory(runner: GroundRunner, history: RunnerHistory | null) {
  const freshened = runner.badgeDetails.find((item) => /freshened|fitness/i.test(item.label));
  const works = history?.workouts.slice(0, 3) ?? [];
  return (
    joinSentences([
      freshened ? (freshened.detail ? `${freshened.label}: ${freshened.detail}` : freshened.label) : "",
      works.length ? works.map((work) => `${work.workDate} ${spokenDistance(work.distance) ?? ""} ${work.time ?? ""}`.trim()).join("; ") : "",
    ]) || null
  );
}

export function findRunner(race: GroundRace | null, horseName: string) {
  return (race?.runners ?? []).find((runner) => foldHorseName(runner.horseName) === foldHorseName(horseName)) ?? null;
}
