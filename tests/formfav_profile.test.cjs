// Breed, claiming prices and the horse's profile through the A–Z index (lib/formFavIndex.ts, lib/formFavProfile.ts):
// short races' cards are read once for the sires, a race shows what its runners last ran for, a horse its card's details.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_SECRET_KEY = 'test-only-placeholder';
process.env.NODE_ENV = 'test';
process.env.FORMFAV_API_KEY = 'fk_test_only_profile_key';
const { app } = require('../dist/app');
const auth = require('../dist/middleware/auth');
const formFav = require('../dist/lib/formFav');
const index = require('../dist/lib/formFavIndex');
const breed = require('../dist/lib/formFavBreed');
const sheets = require('../dist/lib/trackSheets');
const cad = require('../dist/lib/cadRate');
const history = require('../dist/lib/formFavHistory');
const { sheetPdf } = require('./support/sheetPdf.cjs');

// The real clock (the race route only takes days around today); New York days, like the index.
const nyDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const shift = (iso, n) => new Date(Date.parse(iso + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const TODAY = nyDate(new Date()), LAST_WEEK = shift(TODAY, -7), LONG_AGO = shift(TODAY, -14);

const SIRES = { 'Xs Nme': 'Quick Sire', 'Dash Two': 'Quick Sire', 'Appendix': 'Classic Sire', 'Dash Three': null };
// [date, track slug, race, raceClass, distance, final?, runners]
let races;
const CARD = {}; // more on a runner's card, by name
let calls, cardsDown;
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function fakeFormFav(url) {
  const u = new URL(url), p = Object.fromEntries(u.searchParams);
  calls.push(`${u.pathname}|${p.date}|${p.track ?? ''}|${p.race ?? ''}`);
  const here = races.filter(([date, slug]) => p.race_code === 'gallops' && date === p.date && (!p.track || slug === p.track));
  if (u.pathname === '/v1/form/meetings')
    return reply(200, { meetings: [...new Set(here.map((r) => r[1]))].map((slug) => ({ track: slug, slug, country: slug === 'woodbine' ? 'ca' : 'us', races: here.filter((r) => r[1] === slug).map((r) => ({ raceNumber: r[2], raceClass: r[3] })) })) });
  if (u.pathname === '/v1/results/meeting')
    return reply(200, { races: here.map(([date, , n, , distance, final, names]) => ({ raceNumber: n, raceName: null, distance, startTime: `${date}T20:00:00Z`, resultStatus: final ? 'final' : 'pending', placings: names.map((name, i) => ({ name, number: i + 1, position: final ? i + 1 : null })) })) });
  if (u.pathname === '/v1/form') {
    const r = here.find((x) => x[2] === Number(p.race));
    if (!r || cardsDown) return reply(cardsDown ? 500 : 404, {});
    return reply(200, { date: p.date, track: r[1], raceNumber: r[2], raceClass: r[3], distance: r[4], runners: r[6].map((name, i) => ({ number: i + 1, name, sex: 'Filly', age: 3, sire: SIRES[name] ?? null, dam: `${name}'s Dam`, ...CARD[name] })) });
  }
  return reply(404, {});
}

let server, origin, token;
before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  token = auth.createSession(auth.mockUser);
  breed.setSires({ 'Quick Sire': [60, 3], 'Classic Sire': [1, 40] });
});
after(() => {
  formFav.setFormFavFetch(null);
  breed.setSires(null);
  sheets.setSheetFetch(null);
  cad.setRateFetch(null);
  index.setIndexStore(undefined);
  index.resetIndex();
  auth.destroySession(token);
  return new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  calls = [];
  cardsDown = false;
  for (const k of Object.keys(CARD)) delete CARD[k];
  races = [
    [LONG_AGO, 'parx', 2, 'CLAIMING $12,500', '1207m', true, ['Priced Once', 'Router']],
    [LAST_WEEK, 'parx', 1, 'CLAIMING $10,000 – $8,000', '1207m', true, ['Priced Once', 'Router', 'Steady']],
    [LAST_WEEK, 'turf-paradise', 4, 'CLAIMING', '274m', true, ['Xs Nme', 'Dash Two', 'Dash Three']],
    [TODAY, 'parx', 5, 'CLAIMING $5,000', '1207m', false, ['Priced Once', 'Steady', 'New Here']],
    [TODAY, 'los-alamitos', 1, 'MAIDEN', '320m', false, ['Appendix', 'Xs Nme', 'Dash Two']],
  ];
  formFav.setFormFavFetch(async (url) => fakeFormFav(url)); // also empties the cache
  index.setIndexStore(null);
  index.resetIndex();
  sheets.setSheetFetch(null);
  cad.setRateFetch(null);
});
const json = async (path, status = 200) => {
  const r = await fetch(origin + '/api/stayblz-data/formfav' + path, { headers: { Authorization: 'Bearer ' + token } });
  const text = await r.text();
  assert.equal(r.status, status, path + ' → ' + text);
  return JSON.parse(text);
};
const cards = () => calls.filter((c) => c.startsWith('/v1/form|')).map((c) => c.split('|').slice(1).join(' ')).sort();
const breedOf = async (name) => {
  const h = (await json('/horses?q=' + encodeURIComponent(name))).records[0];
  return [h.breed, h.breedSure];
};

test('breeds: only short races need their card, and it is read once', async () => {
  await index.refreshIndex();
  assert.deepEqual(cards(), [`${LAST_WEEK} turf-paradise 4`, `${TODAY} los-alamitos 1`].sort());
  assert.deepEqual(await breedOf('Xs Nme'), ['quarter_horse', true]);
  assert.deepEqual(await breedOf('Appendix'), ['quarter_horse', false], 'by a Thoroughbred, but running 350 yards with Quarter Horses');
  assert.deepEqual(await breedOf('Priced Once'), ['thoroughbred', true]);
  assert.deepEqual(await breedOf('Dash Three'), ['quarter_horse', false], 'no sire, a short race: likely');

  calls = [];
  formFav.setFormFavFetch(async (url) => fakeFormFav(url));
  await index.refreshIndex();
  assert.deepEqual(cards(), [], 'same names entered: nothing to read again');
  races.at(-1)[6].push('Late Entry');
  formFav.setFormFavFetch(async (url) => fakeFormFav(url));
  await index.refreshIndex();
  assert.deepEqual(cards(), [`${TODAY} los-alamitos 1`], 'a new name: that card again');
});

test('a card that never comes is asked for three times, and the breed goes by the distance', async () => {
  cardsDown = true;
  await index.refreshIndex();
  assert.deepEqual(await breedOf('Xs Nme'), ['quarter_horse', false]);
  for (let i = 0; i < 4; i++) await index.refreshIndex();
  const tried = cards().filter((c) => c === `${LAST_WEEK} turf-paradise 4`).length;
  assert.ok(tried >= 3 && tried <= 6, `${tried} calls (each try may be repeated once)`);
  calls = [];
  await index.refreshIndex();
  assert.deepEqual(cards(), [], 'given up');
});

test('days saved before sires were kept get them after a restart; days saved since keep them', async () => {
  const saved = new Map();
  index.setIndexStore({ get: async (k) => saved.get(k) ?? null, put: async (k, body) => void saved.set(k, body) });
  await index.refreshIndex();
  const key = `gallops/${LAST_WEEK}`;
  assert.match(saved.get(key), /"sire":"Quick Sire"/);

  const restart = async () => {
    calls = [];
    formFav.setFormFavFetch(async (url) => fakeFormFav(url));
    index.resetIndex();
    await index.refreshIndex();
    return cards().filter((c) => c.startsWith(LAST_WEEK));
  };
  assert.deepEqual(await restart(), []);
  saved.set(key, saved.get(key).replace(/,"sire":("[^"]*"|null)/g, ''));
  assert.deepEqual(await restart(), [`${LAST_WEEK} turf-paradise 4`]);
  assert.deepEqual(await breedOf('Dash Two'), ['quarter_horse', true]);
});

test('a race: what each runner last ran for, and a lower price than last time', async () => {
  await index.refreshIndex();
  const body = await json(`/race?date=${TODAY}&track=parx&race=5`);
  assert.deepEqual(body.conditions.claim, { min: 5000, max: 5000, kind: 'claiming' });
  assert.equal(body.breed, 'thoroughbred');
  const [priced, steady, fresh] = body.form.runners;
  assert.deepEqual(priced.lastClaim, { min: 8000, max: 10000, kind: 'claiming', date: LAST_WEEK, track: 'parx' }, 'the newest one before today');
  assert.equal(priced.drop.price, true);
  assert.equal(steady.drop.price, true);
  assert.deepEqual([fresh.lastClaim, fresh.drop.price], [null, false]);
  // Last time it was $10,000 – $8,000: $8,000 today may be what it ran for then.
  const entry = races.find((r) => r[0] === TODAY && r[1] === 'parx');
  entry[3] = 'CLAIMING $8,000';
  formFav.setFormFavFetch(async (url) => fakeFormFav(url));
  assert.equal((await json(`/race?date=${TODAY}&track=parx&race=5`)).form.runners[0].drop.price, false);
  // No price listed today: nothing to compare with, but the last price still shows.
  entry[3] = 'CLAIMING';
  formFav.setFormFavFetch(async (url) => fakeFormFav(url));
  const unpriced = await json(`/race?date=${TODAY}&track=parx&race=5`);
  assert.deepEqual([unpriced.conditions.claiming, unpriced.conditions.claim], ['all', null]);
  assert.equal(unpriced.form.runners[0].lastClaim.max, 10000);
  assert.equal(unpriced.form.runners[0].drop.price, false);
  assert.equal((await json(`/race?date=${TODAY}&track=los-alamitos&race=1`)).breed, 'quarter_horse');
});

test("a horse: breed, card details, its record, and each start's type and price", async () => {
  CARD['Xs Nme'] = { careerPrizeMoney: '$709.00', stats: { overall: { starts: 0 } } };
  CARD['Priced Once'] = { careerPrizeMoney: '$24,500', stats: { overall: { starts: 9, wins: 2, seconds: 1, thirds: 3 } } };
  await index.refreshIndex();
  const xs = await json('/horse?name=xs%20nme&code=gallops');
  assert.deepEqual([xs.breed, xs.breedSure], ['quarter_horse', true]);
  assert.deepEqual(xs.profile, { date: TODAY, track: 'los-alamitos', sex: 'Filly', age: 3, sire: 'Quick Sire', dam: "Xs Nme's Dam", earnings: 709, record: null, incomplete: true });
  const priced = await json('/horse?name=Priced%20Once&code=gallops');
  assert.deepEqual(priced.profile.record, { starts: 9, wins: 2, seconds: 1, thirds: 3 });
  assert.equal(priced.profile.incomplete, false);
  assert.deepEqual(priced.history.map((s) => [s.raceType, s.claim?.max ?? null]), [['Claiming', 5000], ['Claiming', 10000], ['Claiming', 12500]]);
  // FormFav can't give the card: the horse still opens, without it.
  cardsDown = true;
  formFav.setFormFavFetch(async (url) => fakeFormFav(url));
  const without = await json('/horse?name=Priced%20Once&code=gallops');
  assert.deepEqual([without.profile, without.breed, without.history.length], [null, 'thoroughbred', 3]);
});

// ── prices from a track's entry sheet, and Canadian dollars ──
const us = (iso) => `${iso.slice(5, 7)}-${iso.slice(8)}-${iso.slice(0, 4)}`;
/** Laurel's site with these sheets: { date: [[heading, purse, for whom, [[name, price], …]], …] }. */
const laurel = (byDate) => async (url) => {
  const path = decodeURIComponent(new URL(url).pathname);
  if (path === '/robots.txt') return new Response('', { status: 404 });
  const date = Object.keys(byDate).find((d) => path.includes(us(d)));
  if (!date) return new Response(url.includes('laurelpark') ? Object.keys(byDate).map((d) => `<a href="/ON/ON%20-%20${us(d)}.pdf"></a>`).join('') : '');
  return new Response(sheetPdf(byDate[date].flatMap(([head, purse, who, runners], i) => [
    [[18, `${i + 1}${['st', 'nd', 'rd'][i]} RACE. (C1) ${head}`]], [[18, `PURSE ${purse} 6 Furlongs`]], [[18, who]],
    ...runners.map(([name, price], k) => [[18, `${k + 1} ${name.toUpperCase()}`], [90, '50'], ...(price ? [[125, price]] : []), [282, '120']]),
  ])));
};

test("a track's sheet: each horse's own price today and last time, waived, sex, ages and purse", async () => {
  races = [
    [LAST_WEEK, 'laurel-park', 3, 'CLAIMING', '1207m', true, ['Own Price', 'Cheaper One', 'Not For Sale', 'Other']],
    [TODAY, 'laurel-park', 1, 'CLAIMING', '1207m', false, ['Own Price', 'Cheaper One', 'Not For Sale', 'Held Back']],
    [TODAY, 'parx', 5, 'CLAIMING', '1207m', false, ['Other', 'New Here', 'Someone']],
  ];
  sheets.setSheetFetch(laurel({
    [LAST_WEEK]: [['OPTIONAL CLAIMING $25,000-$16,000', '$40,000', 'FOR THREE YEAR OLDS AND UPWARD.', [['Own Price', '$16,000'], ['Cheaper One', '$25,000'], ['Not For Sale', null], ['Other', '$25,000']]]],
    [TODAY]: [['CLAIMING $16,000-$12,500', '$22,000', 'FOR FILLIES AND MARES THREE YEARS OLD AND UPWARD.', [['Own Price', '$16,000'], ['Cheaper One', '$12,500'], ['Not For Sale', '$12,500'], ['Held Back', 'Waived']]]],
  }));
  await index.refreshIndex();
  await index.sheetsSettled();
  const body = await json(`/race?date=${TODAY}&track=laurel-park&race=1`);
  assert.deepEqual(body.conditions.claim, { min: 12500, max: 16000, kind: 'claiming' });
  assert.deepEqual([body.conditions.priceFrom, body.conditions.purse, body.conditions.sex.label, body.conditions.ages.label], ['track', { min: 22000, max: 22000 }, 'Fillies & mares', '3 & up']);
  const [own, cheaper, notForSale, held] = body.form.runners;
  assert.deepEqual([own.claimPrice.max, own.lastClaim.max, own.drop.price], [16000, 16000, false], 'the same price as last time');
  assert.deepEqual([cheaper.claimPrice.max, cheaper.lastClaim.max, cheaper.drop.price], [12500, 25000, true]);
  assert.deepEqual([notForSale.claimPrice.max, notForSale.lastClaim], [12500, null], "last time it ran in the race without a price");
  assert.deepEqual([held.claimPrice, held.claimWaived], [null, true]);
  // A track without a sheet: what we know is still the last price.
  const parx = await json(`/race?date=${TODAY}&track=parx&race=5`);
  assert.deepEqual([parx.conditions.claim, parx.conditions.priceFrom, parx.form.runners[0].claimPrice, parx.form.runners[0].lastClaim.max], [null, null, null, 25000]);
  assert.equal((await json('/horse?name=Cheaper%20One&code=gallops')).history[0].claim.max, 12500);
  // The race history keeps the price in the class text.
  const day = index.finishedDays().find((d) => d.date === LAST_WEEK && d.code === 'gallops');
  assert.deepEqual(history.dayPayload(day).map((r) => r.class), ['CLAIMING $25,000 – $16,000']);
});

test('a Canadian track: US dollars everywhere, with the Canadian amount', async () => {
  cad.setRateFetch(async () => new Response(JSON.stringify({ observations: [{ d: LONG_AGO, FXCADUSD: { v: '0.7' } }, { d: TODAY, FXCADUSD: { v: '0.71' } }] })));
  races = [
    [LONG_AGO, 'woodbine', 2, 'CLAIMING $10,000', '1207m', true, ['Snowbird', 'Homebody', 'Third']],
    [TODAY, 'woodbine', 5, 'CLAIMING $10,000', '1207m', false, ['Snowbird', 'Homebody', 'Third']],
  ];
  await index.refreshIndex();
  const body = await json(`/race?date=${TODAY}&track=woodbine&race=5&country=ca`);
  assert.deepEqual(body.conditions.claim, { min: 7100, max: 7100, kind: 'claiming', original: { min: 10000, max: 10000 } });
  const [snowbird] = body.form.runners;
  assert.deepEqual([snowbird.lastClaim.max, snowbird.lastClaim.original.max, snowbird.drop.price], [7000, 10000, false]);
  assert.deepEqual((await json('/horse?name=Snowbird&code=gallops')).history.map((s) => s.claim.max), [7100, 7000]);
  cad.setRateFetch(async () => new Response('', { status: 500 }));
  assert.deepEqual((await json(`/race?date=${TODAY}&track=woodbine&race=5&country=ca`)).conditions.claim, { min: 10000, max: 10000, kind: 'claiming', currency: 'CAD' });
});

test('days saved without a class get it from lib/formFavPastClasses.ts', () => {
  const day = (slug, raceClass) => JSON.stringify({ v: 1, date: '2026-11-07', code: 'gallops', complete: true, meetings: [{ track: slug, slug, country: 'ca', races: [{ number: 1, raceClass, runners: [] }] }] });
  const read = (slug, raceClass) => index.parseSaved(day(slug, raceClass), '2026-11-07', 'gallops').meetings[0].races[0].raceClass;
  assert.equal(read('woodbine', null), 'CLAIMING $5,000 – $4,500');
  assert.equal(read('woodbine', 'STAKES'), 'STAKES', 'what was saved stays');
  assert.equal(read('nowhere', null), null);
});
