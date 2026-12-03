// The tracks' entry sheets (lib/trackSheets.ts): made-up sheets in the two layouts, matching by the horses, and how the
// sites are read (robots.txt, one request at a time, a refusal stops it). No network.
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
const s = require('../dist/lib/trackSheets');
const { sheetPdf } = require('./support/sheetPdf.cjs');

const horse = (n, name, price, more = []) => [[18, `${n} ${name}`], [90, '56'], ...more, ...(price ? [[125, price]] : []), [148, 'E288 Trainer, A Rider, B'], [282, '126']];
const LAUREL = sheetPdf([
  [[18, '1st RACE. (C4) LIFETIME CLAIMING $12,500-$10,000']],
  [[212, 'Maryland Bred $15,000']],
  [[18, 'PURSE $22,000 7 Furlongs']],
  [[18, 'FOR FILLIES AND MARES THREE YEARS OLD AND UPWARD WHICH HAVE NEVER']],
  [[18, 'WON TWO RACES. Geldings allowed nothing.']],
  horse(1, 'RED EXAMPLE', '$12,500'),
  horse(2, 'HAM AND EGGS', '$15,000', [[100, '(M)']]),
  horse(3, 'PLAIN JANE (M)', 'Waived'),
  [[18, '4'], [29, 'MT O'], [44, '-MUD LARK'], [92, '42'], [124, '$10,000'], [148, 'R296 Trainer, C Rider, D'], [282, '124']],
  horse('5a', 'TWIN ENTRY R39', '$12,500'),
  [[142, '5']],
  'right',
  [[319, '2nd RACE. (C2) OPT ALLOWANCE/CLAIMING $62,500-$50.000.']], // (sic)
  [[319, 'PURSE $49,000 1 Mile']],
  [[319, 'FOR THREE-YEAR-OLDS WHICH HAVE STARTED FOR A CLAIMING PRICE OF $20,000.']],
  [[319, '1 FOR SALE'], [390, '60'], [424, '$50,000'], [449, 'Trainer, A'], [582, '120']],
  [[319, '2 NOT FOR SALE'], [390, '61'], [449, 'Trainer, B'], [582, '120']],
  [[319, '3 THIRD ONE'], [390, '62'], [449, 'Trainer, C'], [582, '120']],
  [[319, '3rd RACE. (C8) ALLOWANCE']],
  [[319, 'PURSE $55,000 6 Furlongs']],
  [[319, 'FOR COLTS AND GELDINGS TWO YEARS OLD.']],
  [[319, '1 YOUNG ONE'], [390, '60'], [449, 'Trainer, A'], [582, '120']],
]);
const WOODBINE = sheetPdf([
  [[24, 'First Race Orig CO1']],
  [[85, 'Superfecta / $50,000 Guaranteed Pick 5 (Races 1-2-3)/ $1']],
  [[18, 'Purse $71,700. 6 Furlongs. Maiden Optional Claiming $40,000. For Maidens, Three, Four and']],
  [[18, 'Five Years Old.']],
  [[18, "1 That's Right"], [75, '56'], [117, 'Rider, J Trainer, N L $40,000 121']],
  [[18, '2 Hot Pan (GB)'], [75, '61'], [117, 'Rider, R Trainer, K L 123']],
  [[18, '3 Do It Once Campos, J Attard, S. C. L1 118']],
  [[18, '4 War Marsh Walcott, R De Paulo, M L $40,000 118']],
]);

test("a sheet's races: price, purse, sex, ages, and each horse's own price", () => {
  const [one, two, three] = s.parseSheet(LAUREL);
  assert.deepEqual({ ...one, horses: one.horses.map((h) => [h.name, h.price, !!h.waived]) }, {
    number: 1,
    claim: { min: 10000, max: 12500, kind: 'claiming' },
    purse: 22000,
    sex: 'Fillies & mares',
    ages: '3 & up',
    horses: [['RED EXAMPLE', 12500, false], ['HAM AND EGGS', 15000, false], ['PLAIN JANE', null, true], ['MUD LARK', 10000, false], ['TWIN ENTRY', 12500, false]],
  });
  assert.deepEqual([two.claim, two.sex, two.ages], [{ min: 50000, max: 62500, kind: 'optional' }, 'Open to all', '3-year-olds']);
  assert.deepEqual(two.horses.map((h) => h.price), [50000, null, null]);
  assert.deepEqual([three.claim, three.sex, three.ages, three.purse], [null, 'Colts & geldings', '2-year-olds', 55000]);
});

test("Gulfstream's and Churchill's layout: across the page, the price on the far right or only on the horses", () => {
  const [one, two, three, four] = s.parseSheet(sheetPdf([
    [[18, '1st Race. (C7) Post 12:20PM'], [490, 'CLAIMING'], [524, '$17,500-$16,000']],
    [[18, 'Purse $28,000 (Includes $2,000 FOA) 1 Mile(Turf)']],
    [[18, 'For Fillies Three Years Old or Fillies and Mares Four Years Old and Upward Which Have Never Won Two Races.']],
    [[18, '1 FIRST ONE'], [62, '51'], [129, "(L) '23 F"], [174, '$17,500 0'], [241, '122 Rider, M Owner, D Trainer, D.']],
    [[18, "2 O'SECOND (FR)"], [78, '49'], [129, "(L) '22 M"], [174, '$16,000 0'], [241, '**115 Rider, J One Stable LLC and Another'], [480, 'Trainer, F.']],
    [[18, 'Stable (Some Owner)']],
    [[18, "3 THIRD '22 M (Waived) R9 122 Rider, J Owner Trainer, F"]],
    [[18, '2nd Race. (CX10) Post 12:50PM'], [490, 'MAIDEN'], [524, 'CLAIMING $12,500']],
    [[18, 'Purse $25,000 6 Furlongs']],
    [[18, 'For Maidens, Two Years Old.']],
    [[18, "1 SAME PRICE '24 C"], [208, '0'], [241, '120 Rider, M Owner Trainer, D.']],
    [[18, "2 FOR ALL '24 G"], [208, 'R86'], [241, '120 Rider, M Owner Trainer, D.']],
    [[18, '3rd Race. (C8) Post 1:20PM'], [490, 'STARTER'], [524, 'OPTIONAL CLAIMING']],
    [[18, 'Purse $27,000 1 Mile']],
    [[18, 'For Three Year Olds and Upward Which Have Started For A Claiming Price Of $8,000 Or Less or Claiming Price $12,500.']],
    [[18, "1 STARTER '21 G"], [208, 'R91'], [241, '121 Rider, M Owner Trainer, D.']],
    [[18, "2 FOR SALE '21 G"], [174, '$12,500 S96'], [241, '121 Rider, M Owner Trainer, D.']],
    [[18, '4th Race. (C8) Post 1:50PM'], [490, 'MAIDEN SPECIAL'], [544, 'WEIGHT']],
    [[18, 'Purse $27,000 1 Mile']],
    [[18, "1 NOT FOR SALE '21 G"], [241, '121 Rider, M Owner Trainer, D.']],
  ]));
  const horses = (r) => r.horses.map((h) => [h.name, h.waived ? 'waived' : h.price]);
  assert.deepEqual([one.claim, one.purse, one.sex, one.ages], [{ min: 16000, max: 17500, kind: 'claiming' }, 28000, 'Fillies & mares', '3 & up']);
  assert.deepEqual(horses(one), [['FIRST ONE', 17500], ["O'SECOND", 16000], ['THIRD', 'waived']]);
  assert.deepEqual([two.claim, horses(two)], [{ min: 12500, max: 12500, kind: 'claiming' }, [['SAME PRICE', 12500], ['FOR ALL', 12500]]]);
  assert.deepEqual([three.claim, horses(three)], [{ min: 12500, max: 12500, kind: 'optional' }, [['STARTER', null], ['FOR SALE', 12500]]]);
  assert.deepEqual([four.claim, horses(four)], [null, [['NOT FOR SALE', null]]]);
});

test("Woodbine's layout: numbers in words, and lines in one piece", () => {
  const [one] = s.parseSheet(WOODBINE);
  assert.deepEqual([one.number, one.claim, one.purse, one.sex, one.ages], [1, { min: 40000, max: 40000, kind: 'optional' }, 71700, 'Open to all', '3 to 5']);
  assert.deepEqual(one.horses.map((h) => [h.name, h.price]), [["That's Right", 40000], ['Hot Pan', null], ['Do It Once Campos', null], ['War Marsh Walcott', 40000]]);
});

test('anything else gives no races', () => {
  assert.deepEqual(s.parseSheet(Buffer.from('%PDF-1.3\nstream\nnothing\nendstream')), []);
  assert.deepEqual(s.parseSheet(sheetPdf([[[18, 'ALL HORSES MUST BE ON THE GROUNDS BY 11:00 AM.']]])), []);
});

test('robots.txt: the rules for everyone, up to the first wildcard', () => {
  const r = s.robotsRules('User-agent: Bad\nUser-agent: Worse\nDisallow: /\n\nUser-agent: *\nDisallow: /wp-admin/ # no\nDisallow: /category/*/*\nDisallow: */feed\nDisallow: /?s=\nDisallow:\nCrawl-delay: 10\n\nUser-agent: Googlebot\nDisallow: /secret');
  assert.deepEqual(r, { blocked: ['/wp-admin/', '/category/'], delay: 10 });
});

test("a listing page: this track's own PDFs, by the date in the file name", () => {
  const links = (slug, html) => Object.fromEntries(s.listedSheets(slug, html, TODAY));
  assert.deepEqual(links('laurel-park', '<a href="/ftp/LRL-USA/ON/ON%20-%2012-04-2026.pdf">x</a> <a href="/menu.pdf">y</a> <a href="https://elsewhere.com/ON - 12-05-2026.pdf">z</a>'), { '2026-12-04': 'https://laurelpark.com/ftp/LRL-USA/ON/ON%20-%2012-04-2026.pdf' });
  assert.deepEqual(links('remington-park', "{ url : 'https://www.remingtonpark.com/wp-content/uploads/2026/08/12-4-2026-Overnight.pdf' }"), { '2026-12-04': 'https://www.remingtonpark.com/wp-content/uploads/2026/08/12-4-2026-Overnight.pdf' });
  assert.deepEqual(links('woodbine', '{"Href":"\\/wp-content\\/pdfs\\/Overnight Sheet 12-05-26.pdf"}'), { '2026-12-05': 'https://woodbine.com/wp-content/pdfs/Overnight%20Sheet%2012-05-26.pdf' });
  // No year: the weekday settles it (Nov 12 was a Sunday in 2023, Dec 4 is a Friday in 2026).
  assert.deepEqual(links('gulfstream-park', '"/assets/a/Sunday_December_6_Overnight.pdf" "/assets/b/Friday__Dec._4_Overnight.pdf" "/assets/c/Sunday__Nov._12_Overnight.pdf" "/assets/d/Friday_Smarch_4_Overnight.pdf" "/assets/e/Thursday__Dec._7_PPS.pdf"'), {
    '2026-12-06': 'https://www.gulfstreampark.com/assets/a/Sunday_December_6_Overnight.pdf',
    '2026-12-04': 'https://www.gulfstreampark.com/assets/b/Friday__Dec._4_Overnight.pdf',
  });
  const cd = (f) => `https://www.kentuckyderby.com/wp-content/uploads/sites/3/2026/11/${f}.pdf`;
  const named = { '2026-11-04': 'Overnight-11-4-26', '2026-11-26': 'Overnight-Online-11-26-26', '2026-11-14': 'Overnight-1-11-14-26', '2026-11-15': 'Overnight-11-15-26-1' };
  assert.deepEqual(links('churchill-downs', Object.values(named).map((f) => `<a href="${cd(f)}">`).join('') + '<a href="https://www.churchilldowns.com/Overnight-11-5-26.pdf">'), Object.fromEntries(Object.entries(named).map(([d, f]) => [d, cd(f)])));
});

// ── reading them ──
const TODAY = '2026-12-04';
const days = new Map([['laurel-park', ['2026-11-20', TODAY]], ['parx', [TODAY]]]);
let calls, answer, agents;
const web = async (url, init) => {
  calls.push(url);
  agents.add(init.headers['User-Agent']);
  const a = answer(url);
  return new Response(a.body, { status: a.status ?? 200 });
};
const site = (over = {}) => (url) => {
  const path = new URL(url).pathname;
  for (const [k, v] of Object.entries(over)) if (path.includes(k)) return v;
  if (path === '/robots.txt') return { body: 'User-agent: *\nDisallow: /wp-admin/' };
  if (path.endsWith('.pdf')) return { body: LAUREL };
  return { body: `<a href="/ON/ON%20-%2012-04-2026.pdf"></a><a href="/ON/ON%20-%2012-06-2026.pdf"></a>` };
};
const store = () => { const kept = new Map(); return { kept, get: async (k) => kept.get(k) ?? null, put: async (k, v) => void kept.set(k, v) }; };
beforeEach(() => {
  calls = [];
  agents = new Set();
  answer = site();
  delete process.env.TRACK_SHEETS;
  s.setSheetFetch(web);
});
after(() => s.setSheetFetch(null));
const FIELD = ['Red Example (Ny)', 'Ham and Eggs', 'Plain Jane', 'Mud Lark', 'Twin Entry'];

test('only sheets for racing days we have, once each, and kept', async () => {
  const kept = store();
  assert.equal(await s.readSheets(days, TODAY, kept), 1);
  assert.deepEqual(calls.map((u) => new URL(u).pathname), ['/robots.txt', '/horsemen/overnights/', '/ON/ON%20-%2012-04-2026.pdf']);
  assert.deepEqual([...agents], ['racing-entries/1.0']);
  assert.equal(await s.readSheets(days, TODAY, kept), 0);
  assert.equal(calls.length, 3, 'nothing left to ask for');
  assert.deepEqual([...kept.kept.keys()], [`sheets/laurel-park/${TODAY}`]);
  assert.doesNotMatch([...kept.kept.values()][0], /NEVER|Trainer|Furlongs/i, 'facts only');

  // After a restart: from the store, without asking the track.
  s.setSheetFetch(web);
  calls = [];
  await s.loadSheets(days, kept);
  assert.equal(await s.readSheets(days, TODAY, kept), 0);
  assert.deepEqual(calls, []);
  assert.equal(s.sheetRaceOf('laurel-park', TODAY, FIELD).race.number, 1);
});

test('a race is matched by its horses, wherever it is on the card; a different field says nothing', async () => {
  await s.readSheets(days, TODAY, null);
  const m = s.sheetRaceOf('laurel-park', TODAY, FIELD);
  assert.deepEqual([m.horse('Red Example (Ny)').price, m.horse('Plain Jane').waived, m.horse('Late Entry')], [12500, true, null]);
  assert.equal(s.sheetRaceOf('laurel-park', TODAY, [...FIELD.slice(0, 4), 'Late Entry']).race.number, 1, '4 of 5');
  assert.equal(s.sheetRaceOf('laurel-park', TODAY, [...FIELD.slice(0, 3), 'Late Entry']), null, '3 of 4 is too few');
  assert.equal(s.sheetRaceOf('laurel-park', TODAY, ['Red Example', 'Mud Lark']), null, 'two horses say too little');
  assert.equal(s.sheetRaceOf('laurel-park', '2026-12-05', FIELD), null, 'another day');
  assert.equal(s.sheetRaceOf('parx', TODAY, FIELD), null);
});

for (const [what, over] of [
  ['refuses the list', { overnights: { status: 403, body: 'no' } }],
  ['asks us to slow down', { '.pdf': { status: 429, body: 'slow' } }],
  ['answers with a check instead of the PDF', { '.pdf': { body: '<html>Are you human?</html>' } }],
  ["says no in robots.txt", { 'robots.txt': { body: 'User-agent: *\nDisallow: /horsemen/' } }],
])
  test(`a track that ${what} is left alone`, async () => {
    answer = site(over);
    assert.equal(await s.readSheets(days, TODAY, null), 0);
    const asked = calls.length;
    answer = site();
    assert.equal(await s.readSheets(days, TODAY, null), 0);
    assert.equal(calls.length, asked, 'not asked again');
  });

test('TRACK_SHEETS: off, or only some tracks', async () => {
  process.env.TRACK_SHEETS = 'off';
  assert.deepEqual(s.sheetTracks(), []);
  assert.equal(await s.readSheets(days, TODAY, null), 0);
  assert.deepEqual(calls, []);
  process.env.TRACK_SHEETS = 'woodbine, equibase';
  assert.deepEqual(s.sheetTracks(), ['woodbine']);
  delete process.env.TRACK_SHEETS;
  s.setSheetFetch(null);
  assert.deepEqual(s.sheetTracks(), [], 'never on by itself outside production');
});
