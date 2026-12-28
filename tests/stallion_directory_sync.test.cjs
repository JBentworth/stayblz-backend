const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  compareDirectory,
  directoryHostBlocked,
  assertDirectoryFetchAllowed,
  horseKey,
} = require("../dist/lib/stallionDirectorySync");

test("BloodHorse and Stallion e-Search hosts are blocked", () => {
  assert.equal(directoryHostBlocked("https://www.bloodhorse.com/stallion-register/SearchResults"), true);
  assert.equal(directoryHostBlocked("https://stallionregister.bloodhorse.com/"), true);
  assert.equal(directoryHostBlocked("https://www.stallionesearch.com/stallions"), true);
  assert.equal(directoryHostBlocked("https://lazyeranch.com/stallions-listing/flying-cowboy-123/"), false);
  assert.throws(() => assertDirectoryFetchAllowed("https://www.bloodhorse.com/stallion-register"), /written permission/);
});

test("a permissioned roster is split into missing, update, claimed, and duplicate rows", () => {
  const listed = [
    { name: "Into Mischief", breed: "thoroughbred", foaled: 2005, unclaimed: true },
    { name: "Open Me a Corona", breed: "quarter_horse", foaled: 2010, unclaimed: false },
  ];
  const incoming = [
    { name: "Into Mischief (KY)", breed: "TB", foaled: 2005, sourceUrl: "https://www.spendthriftfarm.com/stallions/into-mischief/" },
    { name: "Open Me a Corona", breed: "quarter_horse", foaled: 2010 },
    { name: "Yaupon", breed: "thoroughbred", foaled: 2017 },
    { name: "Yaupon", breed: "thoroughbred", foaled: 2017 },
    { name: "Copied Horse", breed: "thoroughbred", foaled: 2018, sourceUrl: "https://www.bloodhorse.com/stallion-register/stallions/1/copied-horse" },
  ];
  const gap = compareDirectory(listed, incoming);
  assert.equal(gap.wouldUpdate, 1);
  assert.equal(gap.wouldSkipClaimed, 1);
  assert.equal(gap.wouldInsert, 1);
  assert.equal(gap.duplicates.length, 1);
  assert.equal(gap.blocked.length, 1);
  assert.equal(horseKey({ name: "Into Mischief (KY)", breed: "thoroughbred", foaled: 2005 }), horseKey(listed[0]));
});
