const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const path = require("path");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const {
  PAGE,
  SOURCES,
  backfill,
  readAll,
} = require("../scripts/backfill-claim-game-black-type.cjs");

const root = path.join(__dirname, "..");
let helpers;

before(() => {
  helpers = require("../dist/lib/claimGameBlackType");
});

function chain(handler) {
  const state = { table: "", columns: "", order: "", from: 0, to: 0 };
  const query = {
    select(columns) {
      state.columns = columns;
      return query;
    },
    order(column) {
      state.order = column;
      return query;
    },
    range(from, to) {
      state.from = from;
      state.to = to;
      return Promise.resolve(handler(state));
    },
    upsert(rows, options) {
      return Promise.resolve(handler({ ...state, upsert: rows, options }));
    },
  };
  return {
    from(table) {
      state.table = table;
      return query;
    },
  };
}

function pagedTable(rows, cap) {
  return (state) => {
    const ordered = rows.slice().sort((left, right) => String(left[state.order]).localeCompare(String(right[state.order])));
    const requested = ordered.slice(state.from, state.to + 1);
    return { data: requested.slice(0, cap), error: null };
  };
}

test("source reads page past the 1000-row cap with a stable order", async () => {
  const rows = Array.from({ length: 2500 }, (_, index) => ({
    id: String(index).padStart(4, "0"),
    horse_name: "Horse " + index,
  }));
  const seen = [];
  const supabase = chain((state) => {
    seen.push({ table: state.table, order: state.order, from: state.from, to: state.to });
    return pagedTable(rows, 1000)(state);
  });
  const found = await readAll(supabase, SOURCES[0], () => {});
  assert.equal(found.length, 2500);
  assert.equal(found[0].id, "0000");
  assert.equal(found[2499].id, "2499");
  assert.ok(seen.length >= 3);
  assert.equal(seen[0].order, "id");
  assert.equal(seen[0].from, 0);
  assert.equal(seen[0].to, PAGE - 1);
  assert.equal(seen[1].from, 1000);
});

test("a lower response cap still reads every source row", async () => {
  const rows = Array.from({ length: 1200 }, (_, index) => ({
    id: String(index).padStart(4, "0"),
    horse_name: "Horse " + index,
  }));
  const supabase = chain(pagedTable(rows, 500));
  const found = await readAll(supabase, SOURCES[0], () => {});
  assert.equal(found.length, 1200);
  assert.equal(found[1199].id, "1199");
});

test("a missing optional table is skipped with a logged line", async () => {
  const lines = [];
  const supabase = chain(() => ({
    data: null,
    error: { code: "PGRST205", message: "Could not find the table 'public.claim_game_pedigree_cache' in the schema cache" },
  }));
  const found = await readAll(supabase, SOURCES[1], (line) => lines.push(line));
  assert.deepEqual(found, []);
  assert.deepEqual(lines, ["Skipping missing table: claim_game_pedigree_cache"]);
});

test("a source read error fails loudly and does not write", async () => {
  const writes = [];
  const supabase = {
    from(table) {
      return {
        select() { return this; },
        order() { return this; },
        range() {
          if (table === "claim_game_value_entries") {
            return Promise.resolve({ data: null, error: { code: "42501", message: "permission denied for table claim_game_value_entries" } });
          }
          return Promise.resolve({ data: [], error: null });
        },
        upsert(rows) {
          writes.push(rows);
          return Promise.resolve({ error: null });
        },
      };
    },
  };
  await assert.rejects(
    () => backfill(supabase, helpers, () => {}),
    (error) => {
      assert.match(error.message, /Could not read claim_game_value_entries/);
      assert.match(error.message, /permission denied/);
      return true;
    },
  );
  assert.equal(writes.length, 0);
});

test("the backfill writes every paged horse and can run twice", async () => {
  const values = Array.from({ length: 1001 }, (_, index) => ({
    id: String(index).padStart(4, "0"),
    horse_name: "Value Horse " + index,
    own_black_type_confirmed: true,
    own_black_type_text: "At 3: 1st Test S.",
    first_dam: { dam_black_type_confirmed: false, dam_black_type_text: null },
  }));
  const hips = [{
    id: "hip-1",
    horse_name: "Catalog Horse",
    family_black_type: ["Won the Test Stakes"],
    dam_produce: { progeny: [{ horse: "Catalog Horse", stakes: ["Acorn S. [G1]"] }] },
  }];
  const stored = new Map();
  const supabase = {
    from(table) {
      const query = {
        select() { return query; },
        order() { return query; },
        range(from, to) {
          if (table === "claim_game_value_entries") return Promise.resolve(pagedTable(values, 1000)({ order: "id", from, to }));
          if (table === "claim_game_pedigree_cache") {
            return Promise.resolve({ data: null, error: { code: "42P01", message: "relation \"claim_game_pedigree_cache\" does not exist" } });
          }
          if (table === "auction_hips") return Promise.resolve(pagedTable(hips, 1000)({ order: "id", from, to }));
          return Promise.resolve({ data: [], error: null });
        },
        upsert(rows) {
          for (const row of rows) stored.set(row.horse_key, row);
          return Promise.resolve({ error: null });
        },
      };
      return query;
    },
  };
  const lines = [];
  const first = await backfill(supabase, helpers, (line) => lines.push(line));
  assert.equal(first, 1002);
  assert.equal(stored.size, 1002);
  assert.equal(stored.get("value horse 1000").own_stakes_winner, true);
  assert.equal(stored.get("catalog horse").dam_stakes_winner, true);
  assert.ok(lines.includes("Skipping missing table: claim_game_pedigree_cache"));
  const second = await backfill(supabase, helpers, () => {});
  assert.equal(second, 1002);
  assert.equal(stored.size, 1002);
});

test("the backfill command refuses missing Supabase settings and does not print a secret", () => {
  const secret = "k".repeat(16);
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/backfill-claim-game-black-type.cjs"),
  ], {
    encoding: "utf8",
    env: { ...process.env, SUPABASE_URL: "", SUPABASE_SECRET_KEY: secret },
  });
  assert.notEqual(result.status, 0);
  const output = (result.stdout || "") + (result.stderr || "");
  assert.match(output, /SUPABASE_URL and SUPABASE_SECRET_KEY are required/);
  assert.equal(output.includes(secret), false);
});
