const { test } = require('node:test');
const assert = require('node:assert/strict');
const { raceConditions, claimPrice, raceType } = require('../dist/lib/formFavConditions');

// FormFav's own class texts (US/Canada, 2026-11-04 … 2026-12-05).
const of = (raceClass, field = [], raceName = null) => raceConditions({ raceClass, raceName }, field);
const horses = (...sexes) => sexes.map((sex, i) => ({ sex, age: 3 + (i % 3) }));

test('claiming prices: one price, a range either way round, a trailing comma', () => {
  assert.deepEqual(claimPrice('CLAIMING $5,000'), { min: 5000, max: 5000, kind: 'claiming' });
  assert.deepEqual(claimPrice('CLAIMING $10,000 – $8,000'), { min: 8000, max: 10000, kind: 'claiming' });
  assert.deepEqual(claimPrice('MAIDEN CLAIMING $25,000 - $20,000'), { min: 20000, max: 25000, kind: 'claiming' });
  assert.deepEqual(claimPrice('CLAIMING $16,000,'), { min: 16000, max: 16000, kind: 'claiming' });
  assert.deepEqual(claimPrice('ALLOWANCE OPTIONAL CLAIMING $62,500'), { min: 62500, max: 62500, kind: 'optional' });
});

test('no price: none listed, none to buy for, or a zero', () => {
  for (const text of ['CLAIMING', 'MAIDEN CLAIMING', '3YO+ CLM FM', 'ALLOWANCE $50,000', 'STARTER ALLOWANCE $5,000', 'CLAIMING $0', '', null, undefined])
    assert.equal(claimPrice(text), null, String(text));
});

test("a starter allowance's amount is who may enter, never a claiming price", () => {
  const c = of('STARTER ALLOWANCE $5,000');
  assert.deepEqual([c.type, c.claiming, c.claim, c.starterLimit], ['Starter allowance', null, null, { min: 5000, max: 5000 }]);
  assert.equal(of('CLAIMING $5,000').starterLimit, null);
});

test('the type in plain words, without the price, ages and sex', () => {
  assert.equal(raceType('MAIDEN CLAIMING $25,000 – $20,000'), 'Maiden claiming');
  assert.equal(raceType('CLAIMING $16,000,'), 'Claiming');
  assert.equal(raceType('3YO+ CLM FM'), 'Claiming');
  assert.equal(raceType('2YO MDN CLM F'), 'Maiden claiming');
  assert.equal(raceType('ALLOWANCE OPTIONAL CLAIMING'), 'Allowance optional claiming');
  assert.equal(raceType('G1'), 'Grade 1 stakes');
  assert.equal(raceType('2YO MDN CG'), 'Maiden');
  assert.equal(raceType('HANDICAP STAKES'), 'Handicap stakes');
  assert.equal(raceType("LET'S GIVE THANKS S. STAKES"), "Let's Give Thanks Stakes");
  assert.equal(raceType('FASIG-TIPTON GOLDEN ROD S. STAKES'), 'Fasig-Tipton Golden Rod Stakes');
  assert.equal(raceType(null, 'Breeders Stakes'), 'Breeders Stakes');
  assert.equal(raceType('', ''), null);
});

const harness = (raceClass, raceName = null) => raceConditions({ raceClass, raceName }, [], 'harness');
test('harness: a clear price in the class code, and no guess from the others', () => {
  const price = (text) => claimPrice(text, 'harness')?.max ?? null;
  assert.deepEqual(['15000CLNW2', 'FM20000CLM', '6000CL', '7500CLHC', '22500CLNW4'].map(price), [15000, 20000, 6000, 7500, 22500]);
  for (const text of ['WO1-4/22CL', '3-6YO30CLM', 'CLHDC10/15', '10-12.5?CL', 'NW2500L4', 'NW15000L5', 'MWO1-4CLM', 'G', '', null]) assert.equal(price(text), null, String(text));
  assert.equal(claimPrice('15000CLNW2'), null, 'only in harness racing');
});
test("harness: claiming and who it's for, from FormFav's race name", () => {
  const c = harness('G', 'Western Fair E&G Claiming Pace Ms');
  assert.deepEqual([c.type, c.claiming, c.claim, c.sex], ['Claiming pace', 'all', null, { label: 'Colts, horses & geldings', from: 'listed' }]);
  const fm = harness('FM20000CLM', 'Yonkers F&M Claiming Pace Ms');
  assert.deepEqual([fm.type, fm.claim.max, fm.priceFrom, fm.sex.label], ['Claiming pace', 20000, 'formfav', 'Fillies & mares']);
  assert.equal(harness('FM30000CLM').sex.label, 'Fillies & mares');
  assert.deepEqual([harness('NW1', 'Hoosier Park 2Yo C&G Pace Ms').sex.label, harness('NW1', 'Hoosier Park 2Yo C&G Pace Ms').ages.label], ['Colts & geldings', '2-year-olds']);
  assert.equal(harness('G', 'Mohawk H&G Pace Ms').sex.label, 'Horses & geldings');
  assert.deepEqual([harness('NW2500L4', 'Yonkers Pace Ms').claiming, harness('NW2500L4', 'Yonkers Pace Ms').sex], [null, null]);
  // Codes with more to say stay as FormFav writes them.
  assert.equal(raceType('NW2500L4', 'Pace', 'harness'), 'NW2500L4');
  assert.equal(raceType('15000CLNW2', 'Northfield Park Pace Ms', 'harness'), '15000CLNW2');
  assert.equal(raceType('15000CLM', null, 'harness'), '15000CLM');
  assert.equal(raceType(null, 'Pace', 'harness'), 'Pace');
});

test("the track's own sheet wins over FormFav's text, and fills in what it lacks", () => {
  const sheet = { claim: { min: 28000, max: 35000, kind: 'optional' }, purse: 37000, sex: 'Open to all', ages: '3 & up' };
  const c = raceConditions({ raceClass: 'STARTER OPTIONAL CLAIMING $35,000 – $25,000' }, horses('Mare', 'Mare', 'Mare'), 'gallops', sheet);
  assert.deepEqual([c.claim.min, c.priceFrom, c.purse, c.ages.label, c.sex], [28000, 'track', { min: 37000, max: 37000 }, '3 & up', { label: 'Open to all', from: 'listed' }]);
  assert.equal(raceConditions({ raceClass: '3YO+ HCP FM' }, [], 'gallops', sheet).claiming, 'optional', 'FormFav has it as a handicap');
  const bare = raceConditions({ raceClass: 'CLAIMING $5,000' }, [], 'gallops', { claim: null, purse: 9000, sex: null, ages: null });
  assert.deepEqual([bare.claim.max, bare.priceFrom, bare.purse.max], [5000, 'formfav', 9000]);
});

test('claiming: every horse, only those entered for a price, or none', () => {
  assert.equal(of('CLAIMING').claiming, 'all');
  assert.equal(of('2YO MDN CLM F').claiming, 'all');
  assert.equal(of('ALLOWANCE OPTIONAL CLAIMING').claiming, 'optional');
  assert.equal(of('MAIDEN SPECIAL WEIGHT').claiming, null);
});

test('who it is for: listed, an all-female field, or only who is entered', () => {
  assert.deepEqual(of('3YO+ CLM FM').sex, { label: 'Fillies & mares', from: 'listed' });
  assert.deepEqual(of('2YO MDN CLM F').sex, { label: 'Fillies', from: 'listed' });
  assert.deepEqual(of('2YO CLM CG').sex, { label: 'Colts & geldings', from: 'listed' });
  assert.deepEqual(of('CLAIMING $5,000', horses('Filly', 'Mare', 'Mare')).sex, { label: 'Fillies & mares', from: 'entries' });
  // An all-male field can also be an open race, so this only says who runs.
  assert.deepEqual(of('CLAIMING', horses('Gelding', 'Colt', 'Gelding')).sex, { label: 'Colts & geldings entered', from: 'field' });
  assert.deepEqual(of('CLAIMING', horses('Gelding', 'Gelding', 'Gelding')).sex, { label: 'Geldings entered', from: 'field' });
  assert.deepEqual(of('CLAIMING', horses('Mare', 'Gelding', 'Horse')).sex, { label: 'Mixed field: 1 female, 2 male', from: 'field' });
  assert.equal(of('CLAIMING', horses('Mare', 'Mare')).sex, null, 'two horses say too little');
  assert.equal(of('CLAIMING', horses('Mare', 'Mare', null, 'Mare')).sex, null, "someone's sex is missing");
});

test('ages: listed, or those entered', () => {
  assert.deepEqual(of('3YO+ CLM FM').ages, { label: '3 & up', from: 'listed' });
  assert.deepEqual(of('2YO MDN CLM F').ages, { label: '2-year-olds', from: 'listed' });
  assert.deepEqual(of('CLAIMING', horses('Mare', 'Mare', 'Mare')).ages, { label: '3 to 5 entered', from: 'entries' });
  assert.deepEqual(of('CLAIMING', [{ age: 2 }, { age: 2 }, { age: 2 }]).ages, { label: '2-year-olds entered', from: 'entries' });
  assert.equal(of('CLAIMING', [{ age: 2 }, { age: 2 }, { age: null }]).ages, null);
});
