/**
 * Turns one FormFav body into the catalog document formfav_catalog_upsert stores.
 * Only fields present on the body are sent. Nothing here is invented, and the raw body
 * is archived separately (lib/formFavArchive.ts) so a field this mapping skips is still kept.
 */
const CODES = new Set(["gallops", "harness", "greyhounds"]);
const SLUG = /^[a-z0-9-]{2,100}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const RACE_SKIP = new Set([
  "runners", "placings", "predictions", "dividends", "date", "track", "slug", "country", "raceNumber", "raceName",
  "distance", "condition", "conditions", "raceConditions", "conditionBook", "weather", "raceClass", "abandoned",
  "startTime", "timezone", "prizeMoney", "numberOfRunners", "resultStatus", "claiming", "claimingPrice",
  "claimingPurse", "claimingAmount",
]);
const RUNNER_SKIP = new Set([
  "number", "name", "jockey", "trainer", "weight", "claim", "barrier", "age", "sex", "sire", "dam", "country",
  "careerPrizeMoney", "form", "last20Starts", "scratched", "position", "margin", "startingPrice", "runnerId", "workouts", "trials",
]);

export interface CatalogDoc {
  meetings: Record<string, unknown>[];
  races: Record<string, unknown>[];
  entries: Record<string, unknown>[];
  horses: Record<string, unknown>[];
  people: Record<string, unknown>[];
  predictions: Record<string, unknown>[];
  bias: Record<string, unknown>[];
  workouts: Record<string, unknown>[];
}

const fold = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
const horseKey = (name: string, code: string) => `${code}|${fold(name)}`;
const personKey = (name: string) => fold(name.replace(/\./g, " "));

function obj(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
}
function rows(value: unknown, max: number): Record<string, any>[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, max).map(obj).filter((row): row is Record<string, any> => !!row);
}
function text(value: unknown, max = 300): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}
function careerPrizeText(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return String(value).slice(0, 80);
  return text(value, 80);
}
function day(value: unknown): string | null {
  const found = text(value, 10);
  return found && DAY.test(found) ? found : null;
}
function whole(value: unknown, max: number): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) return null;
  return value;
}
function decimal(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}
function countryOf(value: unknown): string | null {
  const raw = text(value, 8)?.toLowerCase();
  if (!raw) return null;
  if (raw === "usa") return "us";
  if (raw === "can") return "ca";
  return /^[a-z]{2,8}$/.test(raw) ? raw : null;
}
function codeOf(value: unknown, fallback: string | null): string | null {
  const raw = text(value, 20)?.toLowerCase();
  if (raw === "r" || raw === "thoroughbred") return "gallops";
  if (raw === "h") return "harness";
  if (raw === "g" || raw === "greyhound") return "greyhounds";
  if (raw && CODES.has(raw)) return raw;
  return fallback;
}
function slugOf(...values: unknown[]): string | null {
  for (const value of values) {
    const found = text(value, 100)?.toLowerCase();
    if (found && SLUG.test(found)) return found;
  }
  return null;
}
function when(value: unknown): string | null {
  const found = text(value, 40);
  if (!found || !/^\d{4}-\d{2}-\d{2}T/.test(found) || Number.isNaN(Date.parse(found))) return null;
  return found;
}
function claimingOf(race: Record<string, any>): string | null {
  for (const key of ["claimingPrice", "claimingPurse", "claimingAmount", "claiming"]) {
    const value = race[key];
    if (typeof value === "number" && Number.isFinite(value)) return String(value).slice(0, 80);
    const written = text(value, 80);
    if (written) return written;
  }
  return null;
}
function conditionsOf(race: Record<string, any>): string | null {
  return text(race.conditions, 300) ?? text(race.raceConditions, 300) ?? text(race.conditionBook, 300);
}
function extras(source: Record<string, any>, skip: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) if (!skip.has(key)) out[key] = source[key];
  return out;
}
function empty(): CatalogDoc {
  return { meetings: [], races: [], entries: [], horses: [], people: [], predictions: [], bias: [], workouts: [] };
}
function any(doc: CatalogDoc) {
  return Object.values(doc).some((list) => list.length > 0);
}

function addPerson(doc: CatalogDoc, kind: "jockey" | "trainer", name: string | null, raceCode: string, lastDate: string | null, stats: Record<string, unknown> | null) {
  if (!name) return;
  const key = personKey(name);
  if (!key) return;
  doc.people.push({ kind, personKey: key, raceCode, name, lastDate, stats });
}

function addHorse(
  doc: CatalogDoc,
  code: string,
  name: string | null,
  lastDate: string | null,
  fields: { runnerId?: number | null; sex?: string | null; sire?: string | null; dam?: string | null; country?: string | null; careerPrize?: string | null },
  details: Record<string, unknown>,
) {
  if (!name) return;
  doc.horses.push({
    horseKey: horseKey(name, code),
    code,
    name,
    runnerId: fields.runnerId ?? null,
    sex: fields.sex ?? null,
    sire: fields.sire ?? null,
    dam: fields.dam ?? null,
    country: fields.country ?? null,
    careerPrize: fields.careerPrize ?? null,
    lastDate,
    details,
  });
}

function addWorkouts(doc: CatalogDoc, endpoint: string, code: string, name: string | null, raceDate: string | null, node: Record<string, any>) {
  if (!name) return;
  const key = horseKey(name, code);
  const lists = [node.workouts, node.trials, node.trialForm].filter(Array.isArray) as unknown[][];
  let index = 0;
  for (const list of lists) {
    for (const item of list.slice(0, 40)) {
      const row = obj(item);
      if (!row) continue;
      const workDate = day(row.date) ?? day(row.workDate) ?? raceDate;
      const track = text(row.track, 120) ?? text(row.venue, 120);
      const mark = text(row.time, 40) ?? text(row.timeText, 40) ?? String(index);
      doc.workouts.push({
        sourceEndpoint: endpoint,
        horseKey: key,
        name,
        workKey: `${workDate ?? "undated"}|${track ?? ""}|${mark}|${index}`,
        workDate,
        track,
        detail: row,
      });
      index += 1;
    }
  }
}

interface RaceWhere {
  code: string;
  raceDate: string;
  slug: string;
  country: string | null;
  timezone: string | null;
}

function addRunner(doc: CatalogDoc, where: RaceWhere, raceNumber: number, endpoint: string, runner: Record<string, any>, finish: boolean) {
  const name = text(runner.name, 120);
  if (!name) return;
  doc.entries.push({
    code: where.code,
    raceDate: where.raceDate,
    slug: where.slug,
    number: raceNumber,
    horseKey: horseKey(name, where.code),
    program: whole(runner.number, 99),
    name,
    jockey: text(runner.jockey, 120),
    trainer: text(runner.trainer, 120),
    barrier: whole(runner.barrier, 99),
    weight: decimal(runner.weight),
    claim: decimal(runner.claim),
    age: whole(runner.age, 40),
    sex: text(runner.sex, 40),
    sire: text(runner.sire, 120),
    dam: text(runner.dam, 120),
    scratched: flag(runner.scratched),
    position: finish ? whole(runner.position, 99) : null,
    margin: text(runner.margin, 40),
    startingPrice: decimal(runner.startingPrice),
    form: text(runner.form, 40),
    last20: text(runner.last20Starts, 80),
    details: extras(runner, RUNNER_SKIP),
  });
  addHorse(doc, where.code, name, where.raceDate, {
    runnerId: whole(runner.runnerId, 2_000_000_000),
    sex: text(runner.sex, 40),
    sire: text(runner.sire, 120),
    dam: text(runner.dam, 120),
    country: countryOf(runner.country),
    careerPrize: careerPrizeText(runner.careerPrizeMoney),
  }, {});
  addPerson(doc, "jockey", text(runner.jockey, 120), where.code, where.raceDate, null);
  addPerson(doc, "trainer", text(runner.trainer, 120), where.code, where.raceDate, null);
  addWorkouts(doc, endpoint, where.code, name, where.raceDate, runner);
}

function addRace(doc: CatalogDoc, where: RaceWhere, endpoint: string, race: Record<string, any>, runnersKey: "runners" | "placings" | null) {
  const number = whole(race.raceNumber, 99) ?? whole(race.number, 99);
  if (!number) return;
  doc.races.push({
    code: where.code,
    raceDate: where.raceDate,
    slug: where.slug,
    number,
    country: where.country,
    track: text(race.track, 120),
    name: text(race.raceName, 300) ?? text(race.name, 300),
    class: text(race.raceClass, 300),
    distance: text(race.distance, 40),
    condition: text(race.condition, 80),
    conditions: conditionsOf(race),
    weather: text(race.weather, 80),
    prizeMoney: text(race.prizeMoney, 80),
    claiming: claimingOf(race),
    timezone: where.timezone ?? text(race.timezone, 64),
    startTime: when(race.startTime),
    abandoned: flag(race.abandoned),
    status: text(race.resultStatus, 40) ?? text(race.status, 40),
    fieldSize: whole(race.numberOfRunners, 99),
    dividends: Array.isArray(race.dividends) ? race.dividends.slice(0, 40) : null,
    details: extras(race, RACE_SKIP),
  });
  if (!runnersKey) return;
  for (const runner of rows(race[runnersKey], 40)) addRunner(doc, where, number, endpoint, runner, runnersKey === "placings");
}

function locate(params: Record<string, string>, body: Record<string, any>, fallbackCode: string | null): RaceWhere | null {
  const code = codeOf(params.race_code, null) ?? codeOf(body.raceType, null) ?? codeOf(body.raceCode, fallbackCode);
  const raceDate = day(body.date) ?? day(params.date);
  const slug = slugOf(params.track, body.slug, body.track);
  if (!code || !raceDate || !slug) return null;
  return { code, raceDate, slug, country: countryOf(params.country) ?? countryOf(body.country), timezone: text(params.timezone, 64) ?? text(body.timezone, 64) };
}

function meetings(doc: CatalogDoc, params: Record<string, string>, body: Record<string, any>) {
  const code = codeOf(params.race_code, null) ?? codeOf(body.raceType, "gallops");
  const raceDate = day(body.date) ?? day(params.date);
  const timezone = text(params.timezone, 64) ?? "";
  if (!code || !raceDate) return;
  for (const meeting of rows(body.meetings, 300)) {
    const slug = slugOf(meeting.slug);
    if (!slug) continue;
    doc.meetings.push({
      code,
      raceDate,
      slug,
      timezone,
      country: countryOf(meeting.country),
      track: text(meeting.track, 120),
      abandoned: flag(meeting.abandoned),
    });
    const where: RaceWhere = { code, raceDate, slug, country: countryOf(meeting.country), timezone: timezone || null };
    for (const race of rows(meeting.races, 40)) addRace(doc, where, "/form/meetings", { ...race, track: meeting.track }, null);
  }
}

function oneRace(doc: CatalogDoc, params: Record<string, string>, body: Record<string, any>, endpoint: string, runnersKey: "runners" | "placings") {
  const where = locate(params, body, "gallops");
  if (!where) return;
  const race = { ...body, raceNumber: body.raceNumber ?? Number(params.race) };
  addRace(doc, where, endpoint, race, runnersKey);
}

function prediction(doc: CatalogDoc, params: Record<string, string>, body: Record<string, any>) {
  const where = locate(params, body, "gallops");
  const number = whole(Number(params.race), 99);
  if (!where || !number) return;
  const list = Array.isArray(body.predictions) ? body.predictions.slice(0, 40) : [];
  doc.predictions.push({
    code: where.code,
    raceDate: where.raceDate,
    slug: where.slug,
    number,
    confidence: text(body.confidence, 40),
    modelVersion: text(body.modelVersion, 80),
    predictedAt: when(body.predictedAt),
    runners: list,
  });
}

function personStats(doc: CatalogDoc, kind: "jockey" | "trainer", endpoint: string, params: Record<string, string>, body: Record<string, any>) {
  if (endpoint.endsWith("/search")) {
    const code = codeOf(params.race_code, "") ?? "";
    for (const row of rows(body.results, 50)) addPerson(doc, kind, text(row.name, 120), code === null ? "" : code, null, null);
    return;
  }
  const name = text(kind === "jockey" ? body.jockeyName : body.trainerName, 120) ?? decodeTail(endpoint, `/stats/${kind}/`);
  const code = codeOf(params.race_code, null) ?? codeOf(body.raceType, "") ?? "";
  addPerson(doc, kind, name, code ?? "", null, body);
}

function runnerStats(doc: CatalogDoc, endpoint: string, params: Record<string, string>, body: Record<string, any>) {
  if (endpoint.endsWith("/search")) {
    const code = codeOf(params.race_code, "gallops") ?? "gallops";
    for (const row of rows(body.results, 50)) {
      addHorse(doc, code, text(row.name, 120), day(row.lastRaceDate), {
        runnerId: whole(row.runnerId, 2_000_000_000),
        sire: text(row.sire, 120),
        dam: text(row.dam, 120),
        country: countryOf(row.country),
      }, {});
    }
    return;
  }
  const runner = obj(body.runner) ?? {};
  const code = codeOf(params.race_code, "gallops") ?? "gallops";
  const name = text(runner.name, 120);
  addHorse(doc, code, name, day(runner.lastRaceDate), {
    runnerId: whole(runner.runnerId, 2_000_000_000) ?? whole(Number(endpoint.split("/").pop()), 2_000_000_000),
    sex: text(runner.sex, 40),
    sire: text(runner.sire, 120),
    dam: text(runner.dam, 120),
    country: countryOf(runner.country),
    careerPrize: careerPrizeText(runner.careerPrizeMoney),
  }, body);
  addWorkouts(doc, endpoint, code, name, day(runner.lastRaceDate), body);
  addWorkouts(doc, endpoint, code, name, day(runner.lastRaceDate), runner);
}

function bias(doc: CatalogDoc, endpoint: string, params: Record<string, string>, body: Record<string, any>) {
  const track = slugOf(decodeTail(endpoint, "/stats/track-bias/"), params.track, body.venue);
  if (!track) return;
  const code = codeOf(params.race_code, null) ?? codeOf(body.raceType, "") ?? "";
  doc.bias.push({
    track,
    raceCode: code ?? "",
    country: countryOf(params.country) ?? countryOf(body.country) ?? "",
    distance: text(params.distance, 40) ?? "",
    windowDays: whole(Number(params.window), 3650) ?? 0,
    report: body,
  });
}

function decodeTail(endpoint: string, prefix: string) {
  const tail = endpoint.slice(prefix.length);
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

function meetingResults(doc: CatalogDoc, params: Record<string, string>, body: Record<string, any>) {
  const where = locate(params, body, "gallops");
  if (!where) return;
  for (const race of rows(body.races, 40)) {
    addRace(doc, where, "/results/meeting", { ...race, track: text(body.track, 120) ?? race.track }, "placings");
  }
}

/** A catalog document for this response, or null when the body has no FormFav entities we store. */
export function catalogDocument(endpoint: string, params: Record<string, string>, body: unknown): CatalogDoc | null {
  const root = obj(body);
  if (!root) return null;
  const doc = empty();
  if (endpoint === "/form/meetings") meetings(doc, params, root);
  else if (endpoint === "/form") oneRace(doc, params, root, "/form", "runners");
  else if (endpoint === "/predictions") prediction(doc, params, root);
  else if (endpoint === "/results") oneRace(doc, params, root, "/results", "placings");
  else if (endpoint === "/results/meeting") meetingResults(doc, params, root);
  else if (endpoint.startsWith("/stats/jockey/")) personStats(doc, "jockey", endpoint, params, root);
  else if (endpoint.startsWith("/stats/trainer/")) personStats(doc, "trainer", endpoint, params, root);
  else if (endpoint.startsWith("/stats/runner/")) runnerStats(doc, endpoint, params, root);
  else if (endpoint.startsWith("/stats/track-bias/")) bias(doc, endpoint, params, root);
  return any(doc) ? doc : null;
}
