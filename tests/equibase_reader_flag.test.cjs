// Background Equibase reader switch. Default keeps today's hourly retry.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_EQUIBASE_READER;
const { app } = require("../dist/app");
const features = require("../dist/lib/features");
const { lookupEquibaseProfile, setEquibaseFetch } = require("../dist/lib/equibaseProfile");
const { isPublicHorseProfileFresh } = require("../dist/lib/publicHorseProfile");

let server, origin;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  delete process.env.FEATURE_EQUIBASE_READER;
  setEquibaseFetch(null);
  if (server) await new Promise((resolve) => server.close(resolve));
});

function staleGallopsProfile() {
  return {
    name: "Hard to Politic",
    code: "gallops",
    sire: "Apollitical Jess",
    career: { year: "career", starts: 5, wins: 3, places: 1, shows: 0, earnings: null, bestFigure: null },
    sources: ["formfav"],
    pedigree: [{ name: "Apollitical Jess" }, { name: "Hardtoget" }, { name: "Foose" }, { name: "Jess Zoomin" }, { name: "Teller Queen" }, { name: "Mr Jess Perry" }],
    fetchedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    equibaseCheckedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    pqCheckedAt: new Date().toISOString(),
    fillVersion: 5,
    refreshing: false,
  };
}

test("Equibase reader stays on unless FEATURE_EQUIBASE_READER is exactly off", async () => {
  delete process.env.FEATURE_EQUIBASE_READER;
  assert.equal(features.equibaseReaderOn(), true);
  assert.equal(features.featureFlags().equibaseReader, true);
  process.env.FEATURE_EQUIBASE_READER = "off";
  assert.equal(features.equibaseReaderOn(), false);
  process.env.FEATURE_EQUIBASE_READER = "OFF";
  assert.equal(features.equibaseReaderOn(), true);
  process.env.FEATURE_EQUIBASE_READER = "on";
  assert.equal(features.equibaseReaderOn(), true);
  delete process.env.FEATURE_EQUIBASE_READER;
  const flags = await (await fetch(origin + "/api/features")).json();
  assert.equal(flags.equibaseReader, true);
});

test("disabled reader does not fetch Equibase and does not rebuild hourly for a missing Equibase source", async () => {
  const seen = [];
  setEquibaseFetch(async (url) => {
    seen.push(String(url));
    return new Response("Horse Profile", { status: 200 });
  });
  try {
    process.env.FEATURE_EQUIBASE_READER = "off";
    assert.equal(await lookupEquibaseProfile("Classic Legacy", "10740572"), null);
    assert.equal(seen.length, 0);
    assert.equal(isPublicHorseProfileFresh(staleGallopsProfile()), true);

    delete process.env.FEATURE_EQUIBASE_READER;
    assert.equal(isPublicHorseProfileFresh(staleGallopsProfile()), false);
    const profile = await lookupEquibaseProfile("Classic Legacy", "10740572");
    assert.equal(profile, null);
    assert.equal(seen.length > 0, true);
  } finally {
    delete process.env.FEATURE_EQUIBASE_READER;
    setEquibaseFetch(null);
  }
});
