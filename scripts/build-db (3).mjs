// Builds data/f1.json from the Jolpica F1 API (Ergast-compatible, 1950 → today).
// Usage: node scripts/build-db.mjs        (Node 20+, no dependencies)
// Env:   JOLPICA_BASE (default https://api.jolpi.ca/ergast/f1)
// Jolpica limits: 4 req/s burst, 500 req/h sustained. A full build is ~300 requests.
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = (process.env.JOLPICA_BASE || 'https://api.jolpi.ca/ergast/f1').replace(/\/$/, '');
const OUT = process.env.DB_OUT || fileURLToPath(new URL('../data/f1.json', import.meta.url));
const PAUSE_MS = Number(process.env.JOLPICA_PAUSE_MS ?? 300);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(path, offset = 0, tries = 10) {
  const url = `${BASE}/${path}${path.includes('?') ? '&' : '?'}limit=100&offset=${offset}`;
  let last = '';
  for (let i = 0; i < tries; i++) {
    await sleep(PAUSE_MS);
    let wait = Math.min(60000, 2000 * 2 ** i);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'grid-daily-db-builder' }, signal: AbortSignal.timeout(30000) });
      if (res.ok) return (await res.json()).MRData;
      last = `HTTP ${res.status}`;
      if (!(res.status === 429 || res.status >= 500)) { const e = new Error(`${res.status} for ${url}`); e.fatal = true; throw e; }
      const ra = Number(res.headers.get('retry-after'));
      if (ra > 0) wait = Math.min(120000, ra * 1000);
    } catch (e) {
      if (e.fatal) throw e;
      last = e.message || String(e);   // network error, timeout, bad JSON: retry like a 429
    }
    console.log(`  retry ${i + 1}/${tries} (${last}) in ${Math.round(wait / 1000)}s: ${url}`);
    await sleep(wait);
  }
  throw new Error(`Gave up on ${url} after ${tries} tries (${last})`);
}

// Walks every page of an endpoint and calls onPage(MRData) for each.
async function paginate(path, onPage) {
  let offset = 0, total = Infinity;
  while (offset < total) {
    const d = await get(path, offset);
    total = Number(d.total);
    await onPage(d);
    offset += 100;
  }
}

const drivers = {}, constructors = {}, circuits = {};

console.log('drivers…');
await paginate('drivers/', d => d.DriverTable.Drivers.forEach(x => {
  drivers[x.driverId] = {
    id: x.driverId, name: `${x.givenName} ${x.familyName}`, givenName: x.givenName, familyName: x.familyName,
    code: x.code || null, number: x.permanentNumber || null, nationality: x.nationality, dob: x.dateOfBirth || null,
    starts: 0, wins: 0, podiums: 0, poles: 0, titles: 0, firstSeason: null, lastSeason: null, teams: []
  };
}));

console.log('constructors…');
await paginate('constructors/', d => d.ConstructorTable.Constructors.forEach(x => {
  constructors[x.constructorId] = {
    id: x.constructorId, name: x.name, nationality: x.nationality,
    starts: 0, wins: 0, titles: 0, firstSeason: null, lastSeason: null
  };
}));

console.log('circuits…');
await paginate('circuits/', d => d.CircuitTable.Circuits.forEach(x => {
  circuits[x.circuitId] = {
    id: x.circuitId, name: x.circuitName, locality: x.Location.locality, country: x.Location.country,
    races: 0, firstSeason: null, lastSeason: null, winners: {}
  };
}));

// One pass over every race result row (~27k rows, ~270 requests). Rows of one race can span pages, so we
// aggregate per row and track race keys in sets.
// The standings endpoint needs a season (".../driverstandings/1/" alone is a 400), so ask season by season.
// Done before the long results walk so a problem here fails in seconds, not after 15 minutes.
console.log('champions…');
const champs = {};
for (let y = 1950; y <= new Date().getUTCFullYear(); y++) {
  const dd = await get(`${y}/driverstandings/1/`);
  const cc = y >= 1958 ? await get(`${y}/constructorstandings/1/`) : null;   // no constructors' title before 1958
  champs[y] = {
    d: dd.StandingsTable.StandingsLists[0]?.DriverStandings?.[0]?.Driver?.driverId,
    c: cc?.StandingsTable.StandingsLists[0]?.ConstructorStandings?.[0]?.Constructor?.constructorId
  };
}

console.log('results (this is the long one)…');
const entered = {};   // constructorId -> Set(race keys)
const raceKeys = new Set();
const teamsOf = {};   // driverId -> Set(constructorId)
const raceLast = {};  // race key -> last row of the results table
const blank = () => ({ s: 0, w: 0, p: 0, pl: 0, dnf: 0, last: 0 });   // starts, wins, podiums, poles, retirements, last places
let lastSeason = 0, lastRound = 0, page = 0;
await paginate('results/', d => {
  if (++page % 20 === 0) console.log(`  page ${page}`);
  for (const race of d.RaceTable.Races) {
    const season = Number(race.season), round = Number(race.round), key = `${season}-${round}`;
    if (season > lastSeason || (season === lastSeason && round > lastRound)) { lastSeason = season; lastRound = round; }
    const c = circuits[race.Circuit.circuitId];
    if (c && !raceKeys.has(key)) {
      c.races++;
      c.firstSeason = Math.min(c.firstSeason ?? season, season); c.lastSeason = Math.max(c.lastSeason ?? 0, season);
      c.firstSeason = Math.min(c.firstSeason ?? season, season);
      c.lastSeason = Math.max(c.lastSeason ?? 0, season);
    }
    raceKeys.add(key);
    for (const r of race.Results) {
      const dr = drivers[r.Driver.driverId], co = constructors[r.Constructor.constructorId];
      if (!dr || !co) continue;
      const pos = Number(r.position);
      dr.starts++;
      if (pos === 1) { dr.wins++; co.wins++; if (c) c.winners[dr.id] = (c.winners[dr.id] || 0) + 1; }
      if (pos <= 3) dr.podiums++;
      if (Number(r.grid) === 1) dr.poles++;
      const ss = ((dr.seasons ??= {})[season] ??= blank());
      ss.s++; if (pos === 1) ss.w++; if (pos <= 3) ss.p++; if (Number(r.grid) === 1) ss.pl++; if (r.positionText === 'R') ss.dnf++;
      const L = (raceLast[key] ??= { pos: 0 });
      if (pos > L.pos) { L.pos = pos; L.id = dr.id; L.season = season; }
      dr.firstSeason = Math.min(dr.firstSeason ?? season, season);
      dr.lastSeason = Math.max(dr.lastSeason ?? 0, season);
      co.firstSeason = Math.min(co.firstSeason ?? season, season);
      co.lastSeason = Math.max(co.lastSeason ?? 0, season);
      (teamsOf[dr.id] ??= new Set()).add(co.id);
      (entered[co.id] ??= new Set()).add(key);
    }
  }
});
for (const [id, s] of Object.entries(teamsOf)) drivers[id].teams = [...s];
for (const L of Object.values(raceLast)) { const dr = drivers[L.id]; if (dr) ((dr.seasons ??= {})[L.season] ??= blank()).last++; }
for (const [id, s] of Object.entries(entered)) constructors[id].starts = s.size;

// A season's leader is only champion once the season is over. The latest season counts only when every round has a result.
const lastSeasonRounds = Number((await get(`${lastSeason}/`)).total);
const lastSeasonDone = lastRound >= lastSeasonRounds;
for (const [y, c] of Object.entries(champs)) {
  if (Number(y) > lastSeason || (Number(y) === lastSeason && !lastSeasonDone)) continue;
  if (c.d && drivers[c.d]) drivers[c.d].titles++;
  if (c.c && constructors[c.c]) constructors[c.c].titles++;
}

// Keep only entities that actually appear in results.
const keep = o => Object.fromEntries(Object.entries(o).filter(([, v]) => (v.starts ?? v.races) > 0));
const db = {
  meta: { builtAt: new Date().toISOString(), source: 'Jolpica F1 (api.jolpi.ca)', lastSeason, lastRound, races: raceKeys.size },
  drivers: keep(drivers), constructors: keep(constructors), circuits: keep(circuits)
};
mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
writeFileSync(OUT, JSON.stringify(db));
console.log(`Done: ${Object.keys(db.drivers).length} drivers, ${Object.keys(db.constructors).length} constructors, ${Object.keys(db.circuits).length} circuits, ${db.meta.races} races → ${OUT}`);
