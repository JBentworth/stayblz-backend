const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const b = require('../dist/lib/formFavBreed');

const metres = (yards) => Math.round(yards * 0.9144) + 'm';
const never = () => false;
before(() => b.setSires({ 'Quarter Sire': [60, 3], 'Thoroughbred Sire': [1, 40], 'New Sire': [1, 0], 'Both Ways': [10, 10], 'Two Short': [3, 0] }));
after(() => b.setSires(null));

test('over 1,010 yards is a Thoroughbred, whatever the sire', () => {
  assert.deepEqual(b.fieldBreeds('1207m', [{ name: 'A', sire: 'Quarter Sire' }], never), [{ breed: 'thoroughbred', by: 'runs' }]);
});

const q = (name) => ({ name, sire: 'Quarter Sire' });
const t = (name) => ({ name, sire: 'THOROUGHBRED SIRE (USA)' });
const who = (name) => ({ name, sire: null });
const last = (yards, runners, ranLong = never) => b.fieldBreeds(metres(yards), runners, ranLong).at(-1);

test('a Quarter Horse sire settles it at any short distance', () => {
  assert.deepEqual(last(440, [t('A'), t('B'), t('C'), q('D')]), { breed: 'quarter_horse', by: 'sire' });
  assert.deepEqual(last(1000, [t('A'), t('B'), t('C'), q('D')]), { breed: 'quarter_horse', by: 'sire' });
});

test('a Thoroughbred sire settles it only among Thoroughbreds', () => {
  // Mountaineer, 440 yards: the whole field is by Thoroughbreds.
  assert.deepEqual(last(440, [t('A'), t('B'), t('C'), t('D')]), { breed: 'thoroughbred', by: 'sire' });
  assert.deepEqual(last(1000, [q('A'), t('D')]), { breed: 'thoroughbred', by: 'sire' });
  // Zia Park, Apollitical Thunder (Mitole – Apollitical Dasher) against Quarter Horses: an Appendix Quarter Horse.
  assert.deepEqual(last(350, [q('A'), q('B'), q('C'), t('D')]), { breed: 'quarter_horse', by: 'likely' });
  assert.deepEqual(last(870, [q('A'), q('B'), q('C'), t('D')]), { breed: 'quarter_horse', by: 'likely' });
  // Los Alamitos, heats of a 400-yard futurity: half the field is by Thoroughbreds, the race is for Quarter Horses.
  assert.deepEqual(last(400, [q('A'), q('B'), t('C'), t('E'), t('D')]), { breed: 'quarter_horse', by: 'likely' });
  // Zia Park runs 870 yards with both.
  assert.deepEqual(last(870, [q('A'), q('B'), t('C'), t('E'), t('D')]), { breed: 'thoroughbred', by: 'likely' });
  assert.deepEqual(last(300, [who('A'), t('D')]), { breed: 'quarter_horse', by: 'likely' }, 'nothing known about the others');
  assert.deepEqual(last(350, [q('A'), q('B'), q('C'), t('D')], (n) => n === 'D'), { breed: 'thoroughbred', by: 'runs' });
});

test('a horse is no evidence about itself: one short runner of its sire is left out', () => {
  assert.equal(b.sireBreed('New Sire', 'short'), null);
  assert.equal(b.sireBreed('Two Short', 'short'), 'quarter_horse');
  assert.equal(b.sireBreed('Both Ways'), null);
  assert.equal(b.sireBreed('Nobody'), null);
  assert.equal(b.sireBreed(null), null);
});

test("without a known sire: another long start, then the field's breed, then the distance", () => {
  // Los Alamitos, 870 yards: the field is Thoroughbred, so the unknown one is too.
  assert.deepEqual(last(870, [t('A'), t('B'), t('C'), who('D')]), { breed: 'thoroughbred', by: 'field' });
  assert.deepEqual(last(400, [q('A'), q('B'), q('C'), who('D')]), { breed: 'quarter_horse', by: 'field' });
  assert.deepEqual(last(350, [who('D')], (n) => n === 'D'), { breed: 'thoroughbred', by: 'runs' });
  assert.deepEqual(last(350, [who('D')]), { breed: 'quarter_horse', by: 'likely' });
  assert.deepEqual(last(1000, [who('D')]), { breed: 'thoroughbred', by: 'likely' });
  assert.deepEqual(b.fieldBreeds(null, [who('D'), t('E')], never), [null, { breed: 'thoroughbred', by: 'sire' }]);
});

test("a race's breed: one, or mixed", () => {
  const race = (yards, runners) => b.raceBreed(b.fieldBreeds(metres(yards), runners, never));
  assert.equal(race(400, [q('A'), q('B'), t('C'), t('D'), t('E')]), 'quarter_horse');
  assert.equal(race(440, [t('A'), t('B'), t('C'), t('D')]), 'thoroughbred');
  assert.equal(race(870, [q('A'), q('B'), t('C'), t('D'), t('E')]), 'mixed');
});

test('one horse from its starts: the strongest answer; two horses with one name: the newest', () => {
  const runs = { breed: 'thoroughbred', by: 'runs' };
  const sire = { breed: 'quarter_horse', by: 'sire' };
  const far = { breed: 'quarter_horse', by: 'likely' };
  assert.deepEqual(b.horseBreed([far, runs]), runs);
  assert.deepEqual(b.horseBreed([far, sire]), sire);
  assert.deepEqual(b.horseBreed([sire, runs]), sire);
  assert.deepEqual(b.horseBreed([runs, sire]), runs);
  assert.deepEqual(b.horseBreed([{ breed: 'thoroughbred', by: 'likely' }, far]), far, 'as sure as each other: it ran a Quarter Horse race');
  assert.equal(b.horseBreed([null]), null);
  assert.equal(b.horseBreed([]), null);
});

test('an older horse: its distances and sire; nothing to go on = no breed', () => {
  assert.deepEqual(b.breedFromRecord('Quarter Sire', [metres(1320)]), { breed: 'thoroughbred', by: 'runs' });
  assert.deepEqual(b.breedFromRecord('Quarter Sire', []), { breed: 'quarter_horse', by: 'sire' });
  assert.deepEqual(b.breedFromRecord(null, [metres(350), metres(400), metres(1000)]), { breed: 'quarter_horse', by: 'likely' });
  assert.deepEqual(b.breedFromRecord('Thoroughbred Sire', []), { breed: 'thoroughbred', by: 'sire' });
  assert.deepEqual(b.breedFromRecord('Thoroughbred Sire', [metres(350)]), { breed: 'quarter_horse', by: 'likely' });
  assert.equal(b.breedFromRecord(null, [null, 'a mile']), null);
});

test('how the API shows it', () => {
  assert.deepEqual(b.breedView({ breed: 'quarter_horse', by: 'likely' }), { breed: 'quarter_horse', breedSure: false });
  assert.deepEqual(b.breedView({ breed: 'quarter_horse', by: 'sire' }), { breed: 'quarter_horse', breedSure: true });
  assert.deepEqual(b.breedView(null), { breed: null, breedSure: false });
});

test("the generated list knows Xs Nme's sire", () => {
  b.setSires(null);
  assert.equal(b.sireBreed('Apollitical Jess', 'short'), 'quarter_horse');
  assert.equal(b.sireBreed('Into Mischief', 'short'), 'thoroughbred');
});
