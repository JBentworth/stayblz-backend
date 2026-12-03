// Canadian race money in US dollars (lib/cadRate.ts): the rate of the race's day, never Canadian dollars shown as US ones.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
const { setRateFetch, ensureRates, cadRate, inUsd, isLower } = require('../dist/lib/cadRate');

const BANK = [['2026-12-02', '0.7025'], ['2026-12-01', '0.7010'], ['2026-11-27', '0.7000'], ['2026-11-26', 'n/a'], ['2026-11-25', '71']];
const bank = (rows = BANK) => new Response(JSON.stringify({ observations: rows.map(([d, v]) => ({ d, FXCADUSD: { v } })) }));
let calls;
beforeEach(() => {
  calls = [];
  setRateFetch(async (url) => (calls.push(url), bank()));
});
after(() => setRateFetch(null));
const price = (min, max = min, kind = 'claiming') => ({ min, max, kind });

test('one call, kept; the rate of the day, or the last one before it', async () => {
  await ensureRates();
  await ensureRates();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^https:\/\/www\.bankofcanada\.ca\/valet\/observations\/FXCADUSD\/json\?start_date=\d{4}-\d{2}-\d{2}$/);
  assert.equal(cadRate('2026-12-01'), 0.701);
  assert.equal(cadRate('2026-11-29'), 0.7, 'a Sunday: Friday');
  assert.equal(cadRate('2026-12-05'), 0.7025, 'still to come: the newest');
});

test('a Canadian price in US dollars, with the original; a US price as it is', async () => {
  await ensureRates();
  assert.deepEqual(inUsd(price(4500, 5000), 'ca', '2026-12-02'), { min: 3161, max: 3513, kind: 'claiming', original: { min: 4500, max: 5000 } });
  assert.deepEqual(inUsd(price(5000), 'us', '2026-12-02'), price(5000));
  const once = inUsd(price(5000), 'ca', '2026-12-02');
  assert.deepEqual(inUsd(once, 'ca', '2026-12-02'), once, 'never converted twice');
  assert.equal(inUsd(null, 'ca', '2026-12-02'), null);
});

test('no rate: Canadian dollars, marked as such; the last known rates stay when the bank is down', async () => {
  setRateFetch(async () => new Response('down', { status: 500 }));
  await ensureRates();
  assert.deepEqual(inUsd(price(5000), 'ca', '2026-12-02'), { ...price(5000), currency: 'CAD' });
  setRateFetch(async () => { throw new Error('offline'); });
  await ensureRates();
  assert.equal(cadRate('2026-12-02'), null);
  setRateFetch(async () => bank([['2026-12-02', '7.1'], ['bad', '0.7']]));
  await ensureRates();
  assert.equal(cadRate('2026-12-02'), null, "a number that can't be this rate isn't used");
});

test('a slow bank holds up a page for a moment only', async () => {
  setRateFetch(() => new Promise(() => {}));
  const from = Date.now();
  await ensureRates(50);
  assert.ok(Date.now() - from < 1000);
});

test('a lower price: in Canadian dollars at home, in US dollars across the border when clearly lower', async () => {
  await ensureRates();
  const ca = (min, max, date = '2026-12-02') => inUsd(price(min, max), 'ca', date);
  assert.equal(isLower(price(5000), price(8000, 10000)), true);
  assert.equal(isLower(price(8000), price(8000, 10000)), false, 'it may have run for $8,000 then');
  assert.equal(isLower(ca(10000), ca(10000, 10000, '2026-11-27')), false, 'the same CA$10,000 at another rate');
  assert.equal(isLower(ca(9500), ca(10000, 10000, '2026-11-27')), true);
  assert.equal(isLower(ca(10000), price(7500)), false, '$7,025 against $7,500: 6%, could be the exchange rate');
  assert.equal(isLower(ca(10000), price(8000)), true);
  assert.equal(isLower(price(5000), ca(10000)), true);
  const unknown = { ...price(1000), currency: 'CAD' };
  assert.equal(isLower(unknown, price(8000)), false, "can't be compared");
  assert.equal(isLower(unknown, { ...price(2000), currency: 'CAD' }), true);
});
