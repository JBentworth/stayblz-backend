const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { parsePedigreeQueryHorse, pedigreeQueryMatches, lookupPedigreeQueryHorse, setPedigreeQueryFetch } = require("../dist/lib/pedigreeQueryHorse");
const { parseHorseProfile } = require("../dist/lib/sportingLifeHistory");
const { groundedFamilySummary, careerFromMergedStarts } = require("../dist/lib/publicHorseProfile");
const { usdCareerPrize, abrHorseUrl, siblingsFromAbrBio } = require("../dist/lib/horseProfileSources");
const { parseEquibaseProfile, equibaseHorseUrl, jinaReaderUrl, equibaseRefFromText, lookupEquibaseProfile, setEquibaseFetch, readerPageUseful } = require("../dist/lib/equibaseProfile");
const { parseHoriseStarts, horiseUrlAllowed, horiseHorseUrl } = require("../dist/lib/horiseHistory");

const pqHtml = `
<html><head><title>Classic Legacy Horse Pedigree</title></head><body>
<table>
<tr><td>CLASSIC LEGACY CLASSIC LEGACY</td></tr>
<tr><td>(USA) b. H, 2020 DP = 10-7-15-0-0 (32) DI = 3.27 CD = 0.84 - 29 Starts, 3 Wins, 9 Places, 4 Shows Career Earnings: $440,930</td></tr>
<tr><td>Breeder : W. Bruce Lunsford</td></tr>
<tr><td>State Bred : KY</td></tr>
<tr><td>Winnings : 29 Starts: 3 - 9 - 4, $440,930</td></tr>
<tr><td>At 3</td></tr>
<tr><td>3rd: Tampa Bay Derby(G3,8.5F,Tam)</td></tr>
<tr><td>Foaled February 5, 2020</td></tr>
<tr><td>( CLOSE )</td></tr>
<tr><td>INTO MISCHIEF (USA) b. 2005</td></tr>
<tr><td>DISTORTED LEGACY (USA) ch. 2007</td></tr>
<tr><td>HARLAN'S HOLIDAY (USA) b. 1999</td></tr>
<tr><td>LESLIE'S LADY (USA) b. 1996</td></tr>
<tr><td>DISTORTED HUMOR (USA) ch. 1993</td></tr>
</table>
</body></html>`;

test("PedigreeQuery parser keeps published identity, record, and pedigree", () => {
  const horse = parsePedigreeQueryHorse(pqHtml, "classic+legacy3");
  assert.equal(horse.name, "Classic Legacy");
  assert.equal(horse.foaled, "2020-02-05");
  assert.equal(horse.breeder, "W. Bruce Lunsford");
  assert.equal(horse.stateBred, "KY");
  assert.equal(horse.starts, 29);
  assert.equal(horse.wins, 3);
  assert.equal(horse.earnings, 440930);
  assert.equal(horse.sire, "INTO MISCHIEF");
  assert.equal(horse.dam, "DISTORTED LEGACY");
  assert.equal(horse.damSire, "DISTORTED HUMOR");
  assert.equal(pedigreeQueryMatches(horse, { name: "Classic Legacy", sire: "Into Mischief", dam: "Distorted Legacy" }), true);
  assert.equal(pedigreeQueryMatches(horse, { name: "Classic Legacy", sire: "MacHo Uno" }), false);
});

test("Sporting Life profile keeps foaling, connections, and career totals", () => {
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        profile: {
          horse_reference: { id: 1074314 },
          name: "Classic Legacy",
          foaled: "2020-02-05",
          age: 6,
          colour: "b",
          sex: { type: "h" },
          owner: "Contreras Stable, Inc And Coach's Stable Llc",
          trainer: { name: "Cipriano Contreras" },
          sire: { name: "Into Mischief" },
          dam: { name: "Distorted Legacy" },
          damsire: { name: "Distorted Humor" },
          stats: { total: { runs: 29, wins: 3, seconds: 9, thirds: 4 } },
          previous_results: [
            {
              date: "2026-05-24",
              course_name: "Churchill Downs",
              race_name: "Race 2 - Claiming",
              race_id: 919421,
              position: 3,
              runner_count: 7,
              jockey_name: "Amir Mendoza",
              trainer_name: "Cipriano Contreras",
              odds: "10/3",
              distance: "1m",
              going: "Fast",
            },
          ],
        },
      },
    },
  })}</script>`;
  const profile = parseHorseProfile(html);
  assert.equal(profile.foaled, "2020-02-05");
  assert.equal(profile.owner, "Contreras Stable, Inc And Coach's Stable Llc");
  assert.equal(profile.damSire, "Distorted Humor");
  assert.equal(profile.careerStarts, 29);
  assert.equal(profile.starts[0].jockey, "Amir Mendoza");
});

test("Horise parser keeps a published start and does not invent a race number", () => {
  const starts = parseHoriseStarts(`
    <tr class="text-xs">
      <td><span class="font-bold text-gray-900">Ellis Park</span> <span>10-Jun-23</span> 1610m</td>
      <td><a href="/jockey/james-graham-90d12/"><span>J Graham</span></a></td>
      <td>3 (5)</td>
    </tr>`);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].date, "2023-06-10");
  assert.equal(starts[0].track, "Ellis Park");
  assert.equal(starts[0].finishPosition, 3);
  assert.equal(starts[0].fieldSize, 5);
});

test("PedigreeQuery lookup stops once sire and dam identify the horse", async () => {
  const seen = [];
  setPedigreeQueryFetch(async (url) => {
    seen.push(String(url));
    return new Response(pqHtml, { status: 200, headers: { "content-type": "text/html" } });
  });
  try {
    const horse = await lookupPedigreeQueryHorse({
      name: "Classic Legacy",
      sire: "Into Mischief",
      dam: "Distorted Legacy",
    });
    assert.equal(horse?.sire, "INTO MISCHIEF");
    assert.equal(seen.length, 1);
  } finally {
    setPedigreeQueryFetch(null);
  }
});

test("family summary uses only stored facts", () => {
  const summary = groundedFamilySummary({
    name: "Classic Legacy",
    code: "gallops",
    breed: "Thoroughbred",
    sex: "Horse",
    color: "Bay",
    foaled: "2020-02-05",
    foalYear: 2020,
    age: 6,
    stateBred: "KY",
    country: "USA",
    breeder: "W. Bruce Lunsford",
    owner: null,
    trainer: null,
    jockey: null,
    sire: "Into Mischief",
    dam: "Distorted Legacy",
    damSire: "Distorted Humor",
    career: { year: "career", starts: 29, wins: 3, places: 9, shows: 4, earnings: 440930, bestFigure: 108 },
    yearStats: [],
    surfaceSplits: [],
    distanceSplits: [],
    jockeys: [],
    workouts: [],
    sales: null,
    pedigree: [],
    family: {
      sire: { name: "Into Mischief", role: "sire", record: "6 starts, 3-3-0", earnings: 597080, blackType: [], studNote: null },
      dam: { name: "Distorted Legacy", role: "dam", record: "26 starts, 3-7-3", earnings: 421466, blackType: [], studNote: "Art Collector" },
      damsire: null,
      siblings: ["Art Collector"],
      inbreeding: "DI = 3.27 · CD = 0.84",
      dosage: "DP = 10-7-15-0-0 (32)",
      aptitude: "Most stored starts are on dirt.",
      summary: null,
    },
    sources: ["sporting_life", "pedigreequery"],
    fetchedAt: "2026-12-24T00:00:00.000Z",
    refreshing: false,
  });
  assert.match(summary, /Into Mischief/);
  assert.match(summary, /Distorted Legacy/);
  assert.match(summary, /Art Collector/);
  assert.doesNotMatch(summary, /448,030/);
});

test("merged career counts every finished start once", () => {
  const figures = careerFromMergedStarts([
    { raceDate: "2026-05-24", finishPosition: 3, rating: 111 },
    { raceDate: "2023-06-10", finishPosition: 3, rating: null },
    { raceDate: "2022-12-03", finishPosition: 1, rating: 83 },
    { raceDate: "2026-12-26", finishPosition: null, rating: null },
  ]);
  assert.equal(figures.career.starts, 3);
  assert.equal(figures.career.wins, 1);
  assert.equal(figures.career.places, 0);
  assert.equal(figures.career.shows, 2);
  assert.equal(figures.yearStats.find((row) => row.year === 2023).shows, 1);
});

test("career prize keeps a US dollar figure and drops another currency", () => {
  assert.equal(usdCareerPrize("$487,357.00"), 487357);
  assert.equal(usdCareerPrize("A$680,276"), null);
  assert.equal(usdCareerPrize("C$12,000"), null);
  assert.equal(usdCareerPrize("5 starts, $499,876"), null);
  assert.equal(abrHorseUrl("Classic Legacy"), "https://www.americasbestracing.net/horses/classic-legacy");
  assert.equal(abrHorseUrl("Classic Legacy/../../etc"), null);
  assert.deepEqual(
    siblingsFromAbrBio("<title>Classic Legacy</title><p>Classic Legacy is a half-sibling to 2023 Pegasus World Cup Invitational Stakes winner Art Collector.</p>", "Classic Legacy"),
    ["Art Collector"],
  );
});

test("Equibase profile keeps career earnings, breeder, sales, and workouts", () => {
  const page = `
    Horse Profile for Classic Legacy
    Classic Legacy (KY)
    ( Into Mischief - Distorted Legacy, by Distorted Humor )
    Breeder: W. Bruce Lunsford
    Career Statistics*
    Starts Firsts Seconds Thirds Earnings
    30 3 9 5 $448,030
    Oaklawn Park 12/17/2026 Dirt 4F 48.80 Breezing 20/81
    This horse has not been sold via public auction.
  `;
  const parsed = parseEquibaseProfile(page, "Classic Legacy", "10740572");
  assert.equal(parsed.earnings, 448030);
  assert.equal(parsed.starts, 30);
  assert.equal(parsed.shows, 5);
  assert.equal(parsed.breeder, "W. Bruce Lunsford");
  assert.equal(parsed.sales, "not sold via public auction");
  assert.equal(parsed.sire, "Into Mischief");
  assert.equal(parsed.workouts[0].time, "48.80");
  const markdown = `
    Horse Profile for Classic Legacy
    Classic Legacy (KY)
    ( Into Mischief - Distorted Legacy, by Distorted Humor )
    Breeder: W. Bruce Lunsford
    ##### Career Statistics*
    | Starts | Firsts | Seconds | Thirds | Earnings |
    | --- | --- | --- | --- | --- |
    | 30 | 3 | 9 | 5 | $448,030 |
    | Oaklawn Park | 12/17/2026 | Dirt | 4F | 48.80 | Breezing | 20/81 |
    This horse has not been sold via public auction.
  `;
  const fromReader = parseEquibaseProfile(markdown, "Classic Legacy", "10740572");
  assert.equal(fromReader.earnings, 448030);
  assert.equal(fromReader.breeder, "W. Bruce Lunsford");
  assert.equal(fromReader.workouts[0].track, "Oaklawn Park");
  const linked = `
    Title: Horse Profile for Classic Legacy
    ## Classic Legacy (KY)
    ##### ( [Into Mischief](https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=7436720&registry=T) - [Distorted Legacy](https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=8038921&registry=T), by [Distorted Humor](https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1396750&registry=T) )
    Breeder: W. Bruce Lunsford
    ##### Career Statistics*
    | Starts | Firsts | Seconds | Thirds | Earnings |
    | --- | --- | --- | --- | --- |
    | 30 | 3 | 9 | 5 | $448,030 |
    | [Oaklawn Park](https://www.equibase.com/profiles/Results.cfm?type=Track&trk=OP&cy=USA) | 12/17/2026 | Dirt | 4F | 48.80 | Breezing | [20/81](https://www.equibase.com/static/workout/OP121726USA-EQB.html) |
    This horse has not been sold via public auction.
  `;
  const fromLinks = parseEquibaseProfile(linked, "Classic Legacy", "10740572");
  assert.equal(fromLinks.starts, 30);
  assert.equal(fromLinks.wins, 3);
  assert.equal(fromLinks.places, 9);
  assert.equal(fromLinks.shows, 5);
  assert.equal(fromLinks.earnings, 448030);
  assert.equal(fromLinks.breeder, "W. Bruce Lunsford");
  assert.equal(fromLinks.sire, "Into Mischief");
  assert.equal(fromLinks.dam, "Distorted Legacy");
  assert.equal(fromLinks.damSire, "Distorted Humor");
  assert.equal(fromLinks.sireRefno, "7436720");
  assert.equal(fromLinks.damRefno, "8038921");
  assert.equal(fromLinks.damSireRefno, "1396750");
  assert.equal(fromLinks.workouts[0].track, "Oaklawn Park");
  assert.equal(fromLinks.workouts[0].time, "48.80");
  assert.equal(fromLinks.workouts[0].rank, "20/81");
  assert.equal(parseEquibaseProfile("Title: Pardon Our Interruption\n## Pardon Our Interruption", "Classic Legacy", "10740572"), null);
  assert.equal(readerPageUseful("Title: Pardon Our Interruption"), false);
  assert.equal(readerPageUseful(linked), true);
  assert.equal(equibaseHorseUrl("10740572"), "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=10740572&registry=T");
  assert.equal(equibaseHorseUrl("10740572&next=https://evil.example"), null);
  assert.equal(jinaReaderUrl("https://evil.example/profiles/Results.cfm?type=Horse&refno=1&registry=T"), null);
  assert.equal(
    equibaseRefFromText('href="http://www.equibase.com/profiles/Results.cfm?type=Horse&refno=10740572&registry=T"'),
    "10740572",
  );
});

test("Equibase reader asks for an uncached markdown profile and keeps Classic Legacy figures", async () => {
  const seen = [];
  setEquibaseFetch(async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {} });
    return new Response(
      `
      Title: Horse Profile for Classic Legacy
      Classic Legacy (KY)
      ( Into Mischief - Distorted Legacy, by Distorted Humor )
      Breeder: W. Bruce Lunsford
      Career Statistics*
      30 3 9 5 $448,030
      Oaklawn Park 12/17/2026 Dirt 4F 48.80 Breezing 20/81
      This horse has not been sold via public auction.
    `,
      { status: 200, headers: { "content-type": "text/plain" } },
    );
  });
  try {
    const profile = await lookupEquibaseProfile("Classic Legacy", "10740572");
    assert.equal(profile.earnings, 448030);
    assert.equal(profile.breeder, "W. Bruce Lunsford");
    assert.equal(profile.starts, 30);
    assert.equal(profile.workouts[0].track, "Oaklawn Park");
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /^https:\/\/r\.jina\.ai\/https:\/\/www\.equibase\.com\/profiles\/Results\.cfm\?/);
    assert.equal(seen[0].headers["X-No-Cache"], "true");
    assert.equal(seen[0].headers["X-Return-Format"], "markdown");
  } finally {
    setEquibaseFetch(null);
  }
});

test("Horise requests stay on a constructed www.horise.com horse page", () => {
  assert.equal(horiseHorseUrl("Classic Legacy"), "https://www.horise.com/horse/classic-legacy/");
  assert.equal(horiseUrlAllowed("https://www.horise.com/horse/classic-legacy/"), true);
  assert.equal(horiseUrlAllowed("https://evil.example/horse/classic-legacy/"), false);
  assert.equal(horiseUrlAllowed("https://www.horise.com/horse/classic-legacy/?next=https://evil.example"), false);
  assert.equal(horiseHorseUrl("Classic Legacy/../../etc"), "https://www.horise.com/horse/classic-legacy-etc/");
});
