// Offline tests. Run: node test/run-tests.mjs
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
let passed = 0;
const ok = (name) => { passed++; console.log(`  ✓ ${name}`); };

// ============ 1. build-db against a mock Jolpica (Ergast format) ============
console.log('build-db.mjs');
const drivers = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'].map((id, i) => ({
  driverId: id, givenName: id[0].toUpperCase() + id.slice(1), familyName: 'Test' + i, nationality: i % 2 ? 'British' : 'German', dateOfBirth: `198${i}-01-01`, code: `T0${i}`
}));
const constructors = [{ constructorId: 'red', name: 'Red', nationality: 'Austrian' }, { constructorId: 'blue', name: 'Blue', nationality: 'British' }];
const circuits = [{ circuitId: 'c1', circuitName: 'Circuit One', Location: { locality: 'Onetown', country: 'Italy' } }, { circuitId: 'c2', circuitName: 'Two Park', Location: { locality: 'Twoville', country: 'UK' } }];
const races = [];
for (let r = 1; r <= 6; r++) races.push({ season: String(2000 + (r > 3 ? 1 : 0)), round: String(r > 3 ? r - 3 : r), Circuit: circuits[r % 2], rows: Array.from({ length: 20 }, (_, k) => ({ position: String(k + 1), grid: String(((k + r) % 20) + 1), Driver: { driverId: drivers[(k + r) % 6].driverId }, Constructor: { constructorId: constructors[(k + r) % 2].constructorId } })) });
const rows = races.flatMap(rc => rc.rows.map(row => ({ rc, row })));

const jol = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const limit = +u.searchParams.get('limit'), offset = +u.searchParams.get('offset');
  const p = u.pathname.replace('/ergast/f1/', '');
  const wrap = (tableKey, body, total) => res.end(JSON.stringify({ MRData: { total: String(total), [tableKey]: body } }));
  const page = a => a.slice(offset, offset + limit);
  if (p === 'drivers/') return wrap('DriverTable', { Drivers: page(drivers) }, drivers.length);
  if (p === 'constructors/') return wrap('ConstructorTable', { Constructors: page(constructors) }, constructors.length);
  if (p === 'circuits/') return wrap('CircuitTable', { Circuits: page(circuits) }, circuits.length);
  if (p === 'results/') {
    const slice = page(rows), grouped = [];
    for (const { rc, row } of slice) { let g = grouped.find(x => x.round === rc.round && x.season === rc.season); if (!g) grouped.push(g = { season: rc.season, round: rc.round, Circuit: { circuitId: rc.Circuit.circuitId }, Results: [] }); g.Results.push(row); }
    return wrap('RaceTable', { Races: grouped }, rows.length);
  }
  if (p === 'driverstandings/1/') return wrap('StandingsTable', { StandingsLists: [{ DriverStandings: [{ Driver: { driverId: 'alpha' } }] }, { DriverStandings: [{ Driver: { driverId: 'alpha' } }] }] }, 2);
  if (p === 'constructorstandings/1/') return wrap('StandingsTable', { StandingsLists: [{ ConstructorStandings: [{ Constructor: { constructorId: 'red' } }] }] }, 1);
  res.statusCode = 404; res.end('{}');
});
const jport = await listen(jol);
const tmp = mkdtempSync(join(tmpdir(), 'gd-'));
const dbOut = join(tmp, 'f1.json');
const r = await new Promise(resolve => {
  const ch = spawn('node', ['scripts/build-db.mjs'], { cwd: ROOT, env: { ...process.env, JOLPICA_BASE: `http://127.0.0.1:${jport}/ergast/f1`, DB_OUT: dbOut, JOLPICA_PAUSE_MS: '0' } });
  let out = ''; ch.stdout.on('data', d => out += d); ch.stderr.on('data', d => out += d);
  ch.on('close', status => resolve({ status, stdout: out, stderr: '' }));
});
jol.close();
assert.equal(r.status, 0, r.stderr + r.stdout);
const built = JSON.parse(readFileSync(dbOut, 'utf8'));
const expWins = {}, expStarts = {}, expPoles = {}, expPod = {};
rows.forEach(({ row }) => { const id = row.Driver.driverId; expStarts[id] = (expStarts[id] || 0) + 1; if (row.position === '1') expWins[id] = (expWins[id] || 0) + 1; if (+row.position <= 3) expPod[id] = (expPod[id] || 0) + 1; if (row.grid === '1') expPoles[id] = (expPoles[id] || 0) + 1; });
for (const d of drivers) {
  const b = built.drivers[d.driverId];
  assert.equal(b.starts, expStarts[d.driverId] || 0, `starts ${d.driverId}`); assert.equal(b.wins, expWins[d.driverId] || 0, `wins ${d.driverId}`);
  assert.equal(b.podiums, expPod[d.driverId] || 0, `podiums ${d.driverId}`); assert.equal(b.poles, expPoles[d.driverId] || 0, `poles ${d.driverId}`);
}
ok('driver starts/wins/podiums/poles match, including a race split across two pages');
assert.equal(built.meta.races, 6); assert.equal(built.drivers.alpha.titles, 2); assert.equal(built.constructors.red.titles, 1);
assert.equal(built.meta.lastSeason, 2001); assert.equal(built.meta.lastRound, 3);
ok('race count, champions and latest season/round');
assert.equal(built.constructors.red.starts, 6); assert.ok(Object.keys(built.circuits.c1.winners).length > 0); assert.ok(built.drivers.alpha.teams.length >= 1);
ok('constructor entries, circuit winners and driver teams');

// ============ 2. generator against a synthetic DB and a mock Claude API ============
console.log('generate-daily.mjs');
process.env.OUT_DIR = tmp; process.env.HISTORY_PATH = join(tmp, 'history.json'); process.env.DB_PATH = dbOut;
const gen = await import('../scripts/generate-daily.mjs');

// seeded synthetic DB
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const given = ['Alex', 'Ben', 'Carlos', 'Dmitri', 'Emil', 'Felix', 'Giorgio', 'Hugo', 'Ivan', 'Jules', 'Kurt', 'Luca', 'Marco', 'Nico', 'Oscar', 'Pedro', 'Rene', 'Sven', 'Tom', 'Uwe'];
const fam = ['Arden', 'Bellini', 'Castro', 'Dvorak', 'Eriksen', 'Fontana', 'Gruber', 'Hansen', 'Ibarra', 'Jansen', 'Keller', 'Lund', 'Moretti', 'Novak', 'Olsen', 'Perrin', 'Quinn', 'Rossi', 'Sato', 'Tanaka', 'Weber', 'Zeller'];
const nats = ['British', 'German', 'Italian', 'French', 'Brazilian'];
const db = { meta: { lastSeason: 2026, lastRound: 20, source: 'synthetic' }, drivers: {}, constructors: {}, circuits: {} };
['ferrari', 'mclaren', 'red_bull', 'williams', 'mercedes', 'alpine'].forEach((id, i) => { db.constructors[id] = { id, name: ['Ferrari', 'McLaren', 'Red Bull', 'Williams', 'Mercedes', 'Alpine F1 Team'][i], nationality: 'x', starts: 500 + i * 20, wins: 80 - i * 10, titles: i < 4 ? 8 - i * 2 : 0 }; });
const ckeys = ['monza', 'silverstone', 'monaco', 'spa', 'suzuka', 'interlagos', 'hungaroring', 'catalunya', 'albert_park', 'red_bull_ring'];
const cnames = ['Autodromo Nazionale di Monza', 'Silverstone Circuit', 'Circuit de Monaco', 'Circuit de Spa-Francorchamps', 'Suzuka Circuit', 'Autódromo José Carlos Pace', 'Hungaroring', 'Circuit de Barcelona-Catalunya', 'Albert Park Grand Prix Circuit', 'Red Bull Ring'];
const loc = ['Monza', 'Silverstone', 'Monte-Carlo', 'Spa', 'Suzuka', 'São Paulo', 'Budapest', 'Montmeló', 'Melbourne', 'Spielberg'];
const ctry = ['Italy', 'UK', 'Monaco', 'Belgium', 'Japan', 'Brazil', 'Hungary', 'Spain', 'Australia', 'Austria'];
ckeys.forEach((id, i) => { db.circuits[id] = { id, name: cnames[i], locality: loc[i], country: ctry[i], races: 30 + i * 3, firstSeason: 1950, lastSeason: 2026, winners: {} }; });
let n = 0;
for (const g of given) for (const f of fam.slice(0, 8)) {
  if (n >= 170) break;
  const id = `${g}_${f}`.toLowerCase(), wins = rnd() < 0.35 ? Math.floor(rnd() * 60) + 1 : 0, starts = 20 + Math.floor(rnd() * 330);
  db.drivers[id] = { id, name: `${g} ${f}`, givenName: g, familyName: f, code: f.slice(0, 3).toUpperCase(), number: null, nationality: nats[n % 5], dob: `19${60 + (n % 40)}-03-04`, starts, wins, podiums: wins + Math.floor(rnd() * 20), poles: Math.floor(wins / 2), titles: wins > 40 ? 1 + Math.floor(rnd() * 5) : 0, firstSeason: 1980 + (n % 40), lastSeason: n % 7 === 0 ? 2026 : 1995 + (n % 25), teams: Object.keys(db.constructors).filter(() => rnd() < 0.4).concat('williams') };
  for (let k = 0; k < wins; k++) { const c = ckeys[Math.floor(rnd() * 10)]; db.circuits[c].winners[id] = (db.circuits[c].winners[id] || 0) + 1; }
  n++;
}
// two drivers sharing a surname, to test alias uniqueness
db.drivers.damon_hill = { ...db.drivers[Object.keys(db.drivers)[0]], id: 'damon_hill', name: 'Damon Hill', givenName: 'Damon', familyName: 'Hill', wins: 22, podiums: 42, titles: 1, starts: 115 };
db.drivers.graham_hill = { ...db.drivers.damon_hill, id: 'graham_hill', name: 'Graham Hill', givenName: 'Graham', familyName: 'Hill', wins: 14, titles: 2, starts: 176 };

const catalog = gen.buildCatalog(db);
assert.ok(catalog.length > 8); assert.ok(catalog.every(c => c.entries.every(e => e.rarity >= 1 && e.rarity <= 35)));
ok(`catalogue built (${catalog.length} candidate questions, rarity within 1–35)`);
const champs = catalog.find(c => c.id === 'champions');
assert.ok(champs.entries.find(e => e.name === 'Damon Hill') && !champs.entries.find(e => e.name === 'Damon Hill').aliases.includes('Hill'));
ok('shared surname “Hill” is not accepted as a lone alias');
const circ = catalog.find(c => c.id === 'circuits');
const spa = circ.entries.find(e => e.name.includes('Spa')), mon = circ.entries.find(e => e.name.includes('Monaco')), sp = circ.entries.find(e => e.name.includes('Paulo') || e.name.includes('Pace'));
const accepts = (e, s) => [e.name, ...e.aliases].some(a => gen.norm(a) === gen.norm(s));
assert.ok(accepts(spa, 'Spa') && accepts(spa, 'spa-francorchamps') && accepts(mon, 'Monaco') && accepts(mon, 'Monte Carlo') && accepts(sp, 'Sao Paulo') && accepts(circ.entries[0], 'Monza'));
ok('circuit aliases: Spa, Monaco, Monte-Carlo, São Paulo, Monza');
const countries = catalog.find(c => c.id === 'countries').entries;
assert.ok(accepts(countries.find(e => e.name === 'United Kingdom'), 'UK') && accepts(countries.find(e => e.name === 'United Kingdom'), 'Great Britain'));
ok('country aliases: UK / Great Britain');

// mock Claude: returns a leaky answer first, then a valid one built from the prompt
let calls = 0;
const mock = http.createServer((req, res) => {
  let body = ''; req.on('data', c => body += c); req.on('end', () => {
    const b = JSON.parse(body); calls++;
    const prompt = b.messages[0].content; const view = JSON.parse(prompt.slice(prompt.indexOf('CANDIDATES\n') + 11, prompt.indexOf('\n\nOUTPUT SCHEMA')));
    const d = view.driverCandidates[0];
    const leak = calls === 1;
    const clues = [`I was born in the ${d.bornDecade}.`, `I debuted in ${d.debutSeason}.`, `I won ${d.wins} races.`, `I drove for ${d.teams[0]}.`, leak ? `People call me ${d.name.split(' ')[1]}.` : `I am ${d.nationality}.`];
    const ls = view.lsCandidates.slice(0, 6).map(c => ({ candidateId: c.candidateId, question: c.question }));
    const ten = view.tenCandidates.find(t => !ls.some(l => l.candidateId === t.candidateId));
    const out = { theme: 'Monza meets the mid-pack', driver: { driverId: d.driverId, clues }, longshots: ls, nameten: { candidateId: ten.candidateId, question: ten.question }, higher: view.pairCandidates.slice(0, 5).map(p => ({ pairId: p.pairId, question: p.question })) };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(out) }] }));
  });
});
const mport = await listen(mock);
process.env.ANTHROPIC_API_KEY = 'test'; process.env.ANTHROPIC_BASE = `http://127.0.0.1:${mport}`;
const gen2 = await import('../scripts/generate-daily.mjs?ai');
const logs = [];
const { puzzle, record } = await gen2.generate({ date: '2026-12-01', db, history: { launchDate: null, days: {} }, log: m => logs.push(m) });
mock.close();
assert.equal(calls, 2); assert.ok(logs.some(l => /contains the driver's name/.test(l)));
assert.notEqual(puzzle.generatedBy, 'fallback');
ok('AI reply with a name leak was rejected and corrected on retry');
assert.equal(puzzle.driver.clues.length, 5); assert.equal(puzzle.longshots.length, 6); assert.equal(puzzle.higher.length, 5); assert.equal(puzzle.edition, 1);
assert.ok(puzzle.nameten.answers.length >= 15); assert.ok(!puzzle.longshots.some(l => l.id === puzzle.nameten.id));
ok('puzzle shape: 5 clues, 6 long shots, Name Ten pool ≥ 15, 5 comparisons, no overlap');
for (const h of puzzle.higher) { assert.ok(['a', 'b'].includes(h.winner)); const nums = [...h.detail.matchAll(/(\d+)/g)].map(m => +m[1]); assert.ok(nums.length === 2); const [first, second] = nums; assert.equal(h.winner === 'a' ? first > second : second > first, true, h.detail); }
assert.ok(puzzle.higher.some(h => h.winner === 'b'));
ok('every comparison’s winner agrees with the numbers in its detail line; winners are not always side A');

// fallback path (no AI)
const fb = (await gen.generate({ date: '2026-12-02', db, history: { launchDate: '2026-12-01', days: { '2026-12-01': record } }, useAI: false })).puzzle;
assert.equal(fb.generatedBy, 'fallback'); assert.equal(fb.edition, 2); assert.equal(fb.driver.clues.length, 5);
assert.notEqual(fb.driver.answer.name, puzzle.driver.answer.name);
ok('fallback works without AI; edition number increments; yesterday’s driver is not repeated');

// midnight window
assert.equal(gen.localNow(new Date('2026-11-30T23:05:00Z')).date, '2026-12-01'); assert.equal(gen.localNow(new Date('2026-11-30T23:05:00Z')).hour, 0);
assert.equal(gen.localNow(new Date('2026-07-14T22:05:00Z')).hour, 0); assert.equal(gen.localNow(new Date('2026-07-14T23:05:00Z')).hour, 1);
ok('Europe/Amsterdam midnight = 23:05 UTC in winter, 22:05 UTC in summer');

console.log(`\n${passed} checks passed`);
process.exit(0);
