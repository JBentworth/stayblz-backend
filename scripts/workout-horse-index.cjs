/**
 * One-off backfill of the workout horse index.
 * Dry-run by default. Prints the stubs it would create and the Stayblz horses it would suggest.
 * Apply only with: node scripts/workout-horse-index.cjs --apply
 * Needs PGHOST, PGUSER, PGPASSWORD, PGDATABASE (and PGPORT, PGSSLMODE) or a local psql setup.
 */
const { execFileSync } = require("node:child_process");
process.env.SUPABASE_URL ||= "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY ||= "dry-run";
const { planWorkoutIndex, planClipLinks, compactKey } = require("../dist/lib/workoutIndexPlan");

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

const plan = planWorkoutIndex({
  names: links.map(([name, source, clipBreed]) => ({ name, source, clipBreed })),
  owners: owners.map(([id, name, breed]) => ({ id, name, breed })),
  stubs: stubs.map(([nameKey, breed]) => ({ nameKey, breed })),
});

const byBreed = {};
for (const row of plan.create) byBreed[row.breed] = (byBreed[row.breed] ?? 0) + 1;
console.log(apply ? "APPLY" : "DRY RUN");
console.log(`create ${plan.create.length} ${JSON.stringify(byBreed)}`);
console.log(`suggest ${plan.suggest.length}`);
console.log(`collapsed ${plan.collapsed.length}`);
for (const row of plan.collapsed) console.log(`collapsed\t${row.display}\t${row.alias}`);
console.log(`review ${plan.review.length}`);
for (const row of plan.review) console.log(`review\t${row.near}\t${row.name}`);
for (const row of plan.create) console.log(`create\t${row.breed}\t${row.name}`);
for (const row of plan.suggest) console.log(`suggest\t${row.breed}\t${row.name}\t${row.ownerHorseId}`);

const clipRows = rows(`
  select h.id::text, h.clip_id::text, h.horse_name, c.source, coalesce(c.breed, ''), coalesce(h.workout_index_horse_id::text, '')
  from workout_clip_horses h
  join workout_clips c on c.id = h.clip_id
`, true);
const stubRows = rows(`select id::text, name, name_key, breed from workout_index_horses where status = 'unclaimed'`, true);
const clipPlan = planClipLinks({
  links: clipRows.map(([id, clipId, name, source, clipBreed, linkedStubId]) => ({ id, clipId, name, source, clipBreed, linkedStubId })),
  stubs: stubRows.map(([id, name, nameKey, breed]) => ({ id, name, nameKey, breed })),
});
const pending = clipPlan.link.filter((row) => !row.already);
const clipIds = new Set(pending.map((row) => row.clipId));
const horseIds = new Set(pending.map((row) => row.stubId));
console.log(`link ${pending.length} rows ${clipIds.size} clips ${horseIds.size} horses`);
console.log(`link-already ${clipPlan.link.length - pending.length}`);
console.log(`link-review ${clipPlan.review.length}`);
console.log(`link-skipped ${clipPlan.skipped}`);
for (const row of clipPlan.review) console.log(`link-review\t${row.near}\t${row.name}`);

if (!apply) {
  console.log("No rows written. Re-run with --apply after the migration is on this database.");
  process.exit(0);
}

function q(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}
for (const row of plan.create) {
  const aliases = "{" + row.aliases.map((alias) => '"' + alias.replace(/"/g, "") + '"').join(",") + "}";
  sql(`insert into workout_index_horses (name, name_key, breed, aliases, source, status)
       values (${q(row.name.slice(0, 80))}, ${q(compactKey(row.name))}, ${q(row.breed)}, ${q(aliases)}::text[], 'workout_ingest', 'unclaimed')
       on conflict (name_key, breed) do nothing`);
}
for (const row of plan.review) {
  sql(`insert into workout_index_reviews (name, name_key, breed, near_name, near_key)
       values (${q(row.name.slice(0, 80))}, ${q(compactKey(row.name))}, ${q(row.breed)}, ${q(row.near)}, ${q(compactKey(row.near))})
       on conflict (name_key, breed) do nothing`);
}
for (const row of plan.suggest) {
  sql(`update workout_clip_horses h set match_status = 'suggested', owner_horse_id = ${q(row.ownerHorseId)}::uuid, confidence = 0.8, second_key = 'name'
       from workout_clips c
       where h.clip_id = c.id and h.match_status <> 'confirmed' and lower(h.horse_name) = lower(${q(row.name)})`);
}
for (const row of pending) {
  sql(`update workout_clip_horses set workout_index_horse_id = ${q(row.stubId)}::uuid
       where id = ${q(row.linkId)}::uuid and workout_index_horse_id is distinct from ${q(row.stubId)}::uuid`);
}
console.log("Applied.");
