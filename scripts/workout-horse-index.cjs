/**
 * One-off backfill of the workout horse index.
 * Dry-run by default. Prints the stubs it would create and the Stayblz horses it would suggest.
 * Apply only with: node scripts/workout-horse-index.cjs --apply
 * Needs PGHOST, PGUSER, PGPASSWORD, PGDATABASE (and PGPORT, PGSSLMODE) or a local psql setup.
 */
const { execFileSync } = require("node:child_process");
process.env.SUPABASE_URL ||= "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY ||= "dry-run";
const { planWorkoutIndex, indexBreed, splitHorseNames } = require("../dist/lib/workoutIndexPlan");
const { normalizeHorseName } = require("../dist/lib/workoutMatch");

const apply = process.argv.includes("--apply");

function sql(query, allowMissing = false) {
  try {
    return execFileSync("psql", ["-v", "ON_ERROR_STOP=1", "-X", "-q", "-t", "-A", "-c", query], {
      encoding: "utf8",
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    if (allowMissing) return "";
    throw error;
  }
}

function rows(query, allowMissing = false) {
  const text = sql(query, allowMissing);
  if (!text) return [];
  return text.split("\n").filter(Boolean).map((line) => line.split("|"));
}

const links = rows(`
  select h.horse_name, c.source, coalesce(c.breed, '')
  from workout_clip_horses h
  join workout_clips c on c.id = h.clip_id
  where btrim(h.horse_name) <> ''
`);
const owners = rows(`select id::text, name, coalesce(breed, '') from owner_horses`);
const stubs = rows(`select name_key, breed from workout_index_horses`, true);

const names = [];
for (const [horseName, source, breed] of links) {
  for (const name of splitHorseNames(horseName)) names.push({ name, breed: indexBreed(source, breed) });
}
const plan = planWorkoutIndex({
  names,
  owners: owners.map(([id, name, breed]) => ({ id, name, breed })),
  stubs: stubs.map(([nameKey, breed]) => ({ nameKey, breed })),
});

console.log(apply ? "APPLY" : "DRY RUN");
console.log(`create ${plan.create.length}`);
console.log(`suggest ${plan.suggest.length}`);
console.log(`collapsed ${plan.collapsed}`);
for (const row of plan.create) console.log(`create\t${row.breed}\t${row.name}`);
for (const row of plan.suggest) console.log(`suggest\t${row.breed}\t${row.name}\t${row.ownerHorseId}`);

if (!apply) {
  console.log("No rows written. Re-run with --apply after the migration is on this database.");
  process.exit(0);
}

function q(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}
for (const row of plan.create) {
  sql(`insert into workout_index_horses (name, name_key, breed, source, status)
       values (${q(row.name.slice(0, 80))}, ${q(normalizeHorseName(row.name))}, ${q(row.breed)}, 'workout_ingest', 'unclaimed')
       on conflict (name_key, breed) do nothing`);
}
for (const row of plan.suggest) {
  sql(`update workout_clip_horses h set match_status = 'suggested', owner_horse_id = ${q(row.ownerHorseId)}::uuid, confidence = 0.8, second_key = 'name'
       from workout_clips c
       where h.clip_id = c.id and h.match_status <> 'confirmed' and lower(h.horse_name) = lower(${q(row.name)})`);
}
console.log("Applied.");
