// Generates daily/<YYYY-MM-DD>.json for GRID DAILY.
//
//   DB (data/f1.json)  ->  verified candidate questions (answers computed by code, never by the AI)
//                      ->  Claude picks, orders and phrases them, and writes the driver clues
//                      ->  validation (ids exist, no name leaks, numbers come from the facts)
//                      ->  daily/<date>.json   (falls back to plain templates if the AI fails)
//
// Env: ANTHROPIC_API_KEY, MODEL (default claude-sonnet-5-5), TZ_NAME (default Europe/Amsterdam),
//      DATE=YYYY-MM-DD (override), FORCE=1 (ignore the midnight window / existing file), NO_AI=1,
//      DB_PATH, OUT_DIR, ANTHROPIC_BASE.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TZ = process.env.TZ_NAME || 'Europe/Amsterdam';
const MODEL = process.env.MODEL || 'claude-sonnet-5-5';
const DB_PATH = process.env.DB_PATH || join(ROOT, 'data', 'f1.json');
const OUT_DIR = process.env.OUT_DIR || join(ROOT, 'daily');
const HISTORY_PATH = process.env.HISTORY_PATH || join(ROOT, 'data', 'history.json');
const API = (process.env.ANTHROPIC_BASE || 'https://api.anthropic.com').replace(/\/$/, '');

// ---------- helpers ----------
export const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

export function localNow(now = new Date(), tz = TZ) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

function rngFrom(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) { h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const shuffle = (arr, rnd) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const uniq = a => [...new Set(a)];
const fame = d => d.wins * 4 + d.podiums * 1.5 + d.starts * 0.3 + d.titles * 40 + 1;

// ---------- aliases ----------
const STOP = new Set(['circuit', 'de', 'di', 'del', 'della', 'da', 'do', 'autodromo', 'autodrom', 'nazionale', 'internazionale', 'international', 'grand', 'prix', 'park', 'racing', 'course', 'street', 'streets', 'of', 'the', 'la', 'le', 'el', 'gran', 'premio', 'speedway', 'motor', 'motorsport', 'road', 'raceway', 'circuito', 'autodromo', 'and', 'e', 'des', 'du', 'ring', 'track', 'racetrack', 'city', 'mini']);
const COUNTRY = { UK: ['United Kingdom', ['Great Britain', 'Britain', 'England', 'UK']], USA: ['United States', ['USA', 'US', 'America', 'United States of America']], UAE: ['United Arab Emirates', ['UAE', 'Abu Dhabi']], Korea: ['South Korea', ['Korea']], Netherlands: ['Netherlands', ['Holland', 'The Netherlands']] };
// "Team Lotus" -> "Lotus", "Brawn GP" -> "Brawn", "Brabham-Repco" -> "Brabham": players type the short team name.
function teamAutoAliases(name) {
  const stripped = name.replace(/\b(team|racing|f1|gp|grand prix|scuderia|motors?)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const first = name.split(/[-–]/)[0].trim();
  return [...new Set([stripped, first].filter(a => a && a.toLowerCase() !== name.toLowerCase()))];
}
const TEAM_ALIASES = {
  red_bull: ['Red Bull Racing', 'Oracle Red Bull Racing'], ferrari: ['Scuderia Ferrari'], mercedes: ['Mercedes-AMG', 'Mercedes Benz', 'Mercedes AMG'],
  alpine: ['Alpine F1', 'Alpine F1 Team'], rb: ['Racing Bulls', 'Visa Cash App RB'], aston_martin: ['Aston Martin F1'], haas: ['Haas F1 Team'],
  alphatauri: ['Alpha Tauri', 'Scuderia AlphaTauri'], toro_rosso: ['Scuderia Toro Rosso'], mclaren: ['McLaren Racing'], sauber: ['Kick Sauber', 'Stake', 'BMW Sauber']
};

function circuitAliases(c) {
  const toks = norm(c.name).split(' ').filter(t => t.length >= 3 && !STOP.has(t));
  return { all: uniq([c.name, c.locality, toks.join(' ')].filter(Boolean)), weak: uniq([...toks, ...norm(c.locality).split(' ').filter(t => t.length >= 3)]) };
}

// Weak aliases (single tokens, surnames) are only kept if they identify exactly one answer in the set.
// Points for a share of players naming an answer (must match the page): 0% -> 100, 5% -> 80, 50% -> 40, 100% -> 1.
export function ptsFor(p) { const A = [[0, 100], [5, 80], [50, 40], [100, 1]]; for (let i = 1; i < A.length; i++) if (p <= A[i][0]) { const [x0, y0] = A[i - 1], [x1, y1] = A[i]; return Math.round(y0 + (y1 - y0) * (p - x0) / (x1 - x0)); } return 1; }
const TIERS = [[0, 50, 60], [51, 70, 25], [71, 90, 8], [91, 100, 1]];   // common, uncommon, rare, legendary: [min points, max points, share used when one has to be filled]
const tierOf = pts => TIERS.findIndex(([lo, hi]) => pts >= lo && pts <= hi);
// Every question gets the least-known answer at 0% (100 points) and at least one answer in each tier.
function spreadTiers(out, fames) {
  const lowest = fames.indexOf(Math.min(...fames)); out[lowest].rarity = 0;
  for (let round = 0; round < 8; round++) {
    const counts = TIERS.map((_, k) => out.filter(e => tierOf(ptsFor(e.rarity)) === k).length);
    const missing = counts.findIndex(c => c === 0);
    if (missing < 0) break;
    const target = TIERS[missing][2];
    const donors = out.filter(e => counts[tierOf(ptsFor(e.rarity))] > 1 && e !== out[lowest]);
    if (!donors.length) break;
    donors.sort((a, b) => Math.abs(a.rarity - target) - Math.abs(b.rarity - target))[0].rarity = target;
  }
  return out;
}
function finalizeEntries(raw) {
  const counts = {};
  raw.forEach(e => uniq([...e.strong.map(norm), ...(e.weak || []).map(norm)]).forEach(a => { counts[a] = (counts[a] || 0) + 1; }));
  const maxFame = Math.max(...raw.map(e => e.fame));
  return spreadTiers(raw.map(e => ({
    name: e.name,
    aliases: uniq([...e.strong, ...(e.weak || []).filter(w => counts[norm(w)] === 1)]).filter(a => norm(a) !== norm(e.name)),
    rarity: Math.max(1, Math.min(95, Math.round(95 * Math.pow(e.fame / maxFame, 0.55))))
  })), raw.map(e => e.fame));
}
const lastYear = d => { const ys = Object.keys(d.seasons || {}).map(Number); return ys.length ? Math.max(...ys) : undefined; };
// The older, the more obscure: how well known something is fades smoothly with the year it was last seen (halves roughly every 8 years).
const REF_YEAR = new Date().getUTCFullYear();
const ageFactor = y => (y === undefined ? 1 : Math.max(0.01, Math.exp(-Math.max(0, REF_YEAR - y) / 12)));
const recency = d => ageFactor(lastYear(d));
const driverEntry = d => ({ name: d.name, strong: [d.name], weak: [d.familyName], fame: fame(d) * recency(d) });

// ---------- candidate catalogue (answers are computed from the DB, never by the AI) ----------
// Teams and circuits from long ago are far less known than recent ones with the same numbers (a 1976 one-race winner vs. a 2020 one).
const teamRecency = c => ageFactor(c.lastSeason);
const circuitRecency = c => ageFactor(c.lastSeason);
export function buildCatalog(db) {
  const D = Object.values(db.drivers), C = Object.values(db.constructors), K = Object.values(db.circuits);
  const cat = [];
  const add = (id, kind, text, must, rawEntries, extra = {}) => { if (rawEntries.length >= 8) cat.push({ id, kind, text, must, entries: finalizeEntries(rawEntries), ...extra }); };
  const drv = list => list.map(driverEntry);

  add('champions', 'drivers', 'Name a driver who has won the Formula 1 World Drivers’ Championship.', [['champion', 'title']], drv(D.filter(d => d.titles > 0)));
  add('winners', 'drivers', 'Name a driver who has won a Formula 1 Grand Prix.', [['won', 'win', 'victory']], drv(D.filter(d => d.wins > 0)));
  add('podium', 'drivers', 'Name a driver who has finished on a Formula 1 podium.', [['podium']], drv(D.filter(d => d.podiums > 0)));
  add('pole', 'drivers', 'Name a driver who has started a Formula 1 Grand Prix from pole position.', [['pole']], drv(D.filter(d => d.poles > 0)));
  const teamEntry = c => ({ name: c.name, strong: [c.name, ...(TEAM_ALIASES[c.id] || []), ...teamAutoAliases(c.name)], weak: [], fame: (c.wins * 3 + c.titles * 30 + 1) * teamRecency(c) });
  add('constructors', 'teams', 'Name a team that has won a Formula 1 Constructors’ Championship.', [['team', 'constructor'], ['champion', 'title']], C.filter(c => c.titles > 0).map(teamEntry));
  add('team_winners', 'teams', 'Name a team that has won at least one Formula 1 Grand Prix.', [['team', 'constructor'], ['won', 'win', 'victor']], C.filter(c => c.wins > 0).map(teamEntry));
  add('circuits', 'circuits', 'Name a circuit that has hosted a Formula 1 Grand Prix.', [['circuit', 'track']],
    K.map(c => { const a = circuitAliases(c); return { name: c.name, strong: a.all, weak: a.weak, fame: c.races * circuitRecency(c) }; }));
  const byCountry = {};
  K.forEach(c => { (byCountry[c.country] ??= []).push(c); });
  add('countries', 'countries', 'Name a country that has hosted a Formula 1 Grand Prix.', [['countr', 'nation']],
    Object.entries(byCountry).map(([k, list]) => { const [display, al] = COUNTRY[k] || [k, []]; return { name: display, strong: uniq([display, k, ...al]), weak: [], fame: list.reduce((s, c) => s + c.races, 0) * Math.max(...list.map(circuitRecency)) }; }));

  // Easier on purpose: only the best-known teams, and only circuits with a long history.
  const wellKnown = new Set(C.slice().sort((a, b) => b.wins - a.wins).slice(0, 5).map(c => c.id));
  for (const t of C.filter(c => wellKnown.has(c.id) && c.starts >= 300)) {
    const raced = D.filter(d => d.teams.includes(t.id));
    add(`team_${t.id}`, 'drivers', `Name a driver who has raced for ${t.name} in Formula 1.`, [[norm(t.name)], ['raced', 'drove', 'driven', 'race']], drv(raced));
  }
  for (const c of K.filter(c => c.races >= 40 && Object.keys(c.winners).length >= 10)) {
    const ws = Object.keys(c.winners).map(id => db.drivers[id]).filter(Boolean);
    add(`circuit_${c.id}`, 'drivers', `Name a driver who has won a Formula 1 Grand Prix at ${c.name}.`, [[norm(c.locality), norm(c.name)], ['won', 'win', 'victory']], drv(ws));
  }
  const nats = {};
  D.filter(d => d.wins > 0).forEach(d => { (nats[d.nationality] ??= []).push(d); });
  const an = n => (/^[AEIOU]/i.test(n) ? 'an' : 'a');
  const slug = n => norm(n).replace(/ /g, '_');
  for (const [n, list] of Object.entries(nats)) add(`nat_${slug(n)}`, 'drivers', `Name ${an(n)} ${n} driver who has won a Formula 1 Grand Prix.`, [[norm(n)], ['won', 'win', 'victory']], drv(list));

  // thresholds, "never won", and combinations with nationalities and the best-known teams
  for (const n of [10, 25, 50]) add(`wins_${n}`, 'drivers', `Name a driver who has won at least ${n} Formula 1 Grands Prix.`, [[String(n)], ['won', 'win', 'victor']], drv(D.filter(d => d.wins >= n)));
  add('podiums_50', 'drivers', 'Name a driver who has finished on the podium at least 50 times in Formula 1.', [['50'], ['podium']], drv(D.filter(d => d.podiums >= 50)));
  add('pole_nowin', 'drivers', 'Name a driver who has started from pole position but never won a Formula 1 Grand Prix.', [['pole'], ['never', 'without', 'not']], drv(D.filter(d => d.poles > 0 && d.wins === 0)));
  add('podium_nowin', 'drivers', 'Name a driver who has finished on a podium but never won a Formula 1 Grand Prix.', [['podium'], ['never', 'without', 'not']], drv(D.filter(d => d.podiums > 0 && d.wins === 0)));
  const natGroups = (pred) => { const m = {}; D.filter(pred).forEach(d => { (m[d.nationality] ??= []).push(d); }); return Object.entries(m); };
  for (const [n, list] of natGroups(d => d.podiums > 0)) add(`natpod_${slug(n)}`, 'drivers', `Name ${an(n)} ${n} driver who has finished on a Formula 1 podium.`, [[norm(n)], ['podium']], drv(list));
  for (const [n, list] of natGroups(d => d.poles > 0)) add(`natpole_${slug(n)}`, 'drivers', `Name ${an(n)} ${n} driver who has started a Grand Prix from pole position.`, [[norm(n)], ['pole']], drv(list));
  const wk = C.filter(c => wellKnown.has(c.id) && c.starts >= 300);
  for (const tm of wk) {
    add(`winraced_${tm.id}`, 'drivers', `Name a driver who has won a Formula 1 Grand Prix and raced for ${tm.name}.`, [[norm(tm.name)], ['won', 'win', 'victor']], drv(D.filter(d => d.wins > 0 && d.teams.includes(tm.id))));
    for (const [n] of natGroups(d => d.teams.includes(tm.id))) add(`natteam_${slug(n)}_${tm.id}`, 'drivers', `Name ${an(n)} ${n} driver who has raced for ${tm.name} in Formula 1.`, [[norm(n)], [norm(tm.name)]], drv(D.filter(d => d.nationality === n && d.teams.includes(tm.id))));
  }
  for (let i = 0; i < wk.length; i++) for (let j = i + 1; j < wk.length; j++) {
    const a = wk[i], b = wk[j];
    add(`both_${a.id}_${b.id}`, 'drivers', `Name a driver who has raced for both ${a.name} and ${b.name} in Formula 1.`, [[norm(a.name)], [norm(b.name)]], drv(D.filter(d => d.teams.includes(a.id) && d.teams.includes(b.id))));
  }

  // season-based questions need the per-season statistics from the newer database build; older builds simply skip them
  if (D.some(d => d.seasons)) {
    const S = d => Object.entries(d.seasons || {}).map(([y, v]) => ({ y: +y, ...v }));
    const maxIn = (d, key) => Math.max(0, ...S(d).map(v => v[key]));
    const streak = (d, key) => { let best = 0, cur = 0, prev = -9; for (const y of S(d).filter(v => v[key] > 0).map(v => v.y).sort((a, b) => a - b)) { cur = y === prev + 1 ? cur + 1 : 1; best = Math.max(best, cur); prev = y; } return best; };
    const STATS = { w: ['won a Grand Prix', 'won', ['won', 'win', 'victor']], p: ['finished on a podium', 'podium', ['podium']], pl: ['started a Grand Prix from pole position', 'pole', ['pole']] };
    for (let dec = 1950; dec <= 2020; dec += 10) for (const [key, [text, , kw]] of Object.entries(STATS)) {
      add(`dec_${key}_${dec}`, 'drivers', `Name a driver who ${text} in the ${dec}s.`, [[`${dec}s`], kw], drv(D.filter(d => S(d).some(v => v.y >= dec && v.y < dec + 10 && v[key] > 0))));
    }
    add('last_place', 'drivers', 'Name a driver who has finished in last place in a Formula 1 Grand Prix result.', [['last']], drv(D.filter(d => S(d).some(v => v.last > 0))));
    const SEASON = [['w', 'wins', [5, 8], ['won', 'win', 'victor']], ['p', 'podiums', [8, 12], ['podium']], ['pl', 'pole positions', [5, 8], ['pole']], ['dnf', 'retirements', [5, 8], ['retire', 'dnf', 'did not finish']]];
    for (const [key, label, ns, kw] of SEASON) for (const n of ns) {
      const text = key === 'w' ? `Name a driver who has won at least ${n} Grands Prix in a single Formula 1 season.` : key === 'p' ? `Name a driver who has finished on the podium at least ${n} times in a single Formula 1 season.` : key === 'pl' ? `Name a driver who has taken at least ${n} pole positions in a single Formula 1 season.` : `Name a driver who has retired from at least ${n} Grands Prix in a single Formula 1 season.`;
      add(`season_${key}_${n}`, 'drivers', text, [[String(n)], ['season'], kw], drv(D.filter(d => maxIn(d, key) >= n)));
    }
    const CONSEC = [['w', 'won a Grand Prix', [3, 5]], ['p', 'finished on a podium', [5, 8]], ['pl', 'started a Grand Prix from pole position', [3, 5]]];
    for (const [key, text, ns] of CONSEC) for (const n of ns) add(`streak_${key}_${n}`, 'drivers', `Name a driver who ${text} in at least ${n} consecutive Formula 1 seasons.`, [[String(n)], ['consecutive'], STATS[key][2]], drv(D.filter(d => streak(d, key) >= n)));
  }
  return cat;
}

const PAIR_STATS = {
  drivers: [
    ['wins', 'Who has more career Grand Prix wins?', 'wins', ['win', 'won', 'victor']],
    ['podiums', 'Who has more career podium finishes?', 'podiums', ['podium']],
    ['poles', 'Who has started more Grands Prix from pole position?', 'pole starts', ['pole']],
    ['starts', 'Who has started more Grands Prix?', 'starts', ['start', 'enter', 'race']],
    ['titles', 'Who has won more Drivers’ World Championships?', 'titles', ['champion', 'title']]
  ],
  teams: [
    ['wins', 'Which team has won more Grands Prix?', 'wins', ['win', 'won', 'victor']],
    ['titles', 'Which team has won more Constructors’ Championships?', 'titles', ['champion', 'title']],
    ['starts', 'Which team has entered more Grands Prix?', 'entries', ['start', 'enter', 'race']]
  ]
};

export function buildPairs(db, rnd, count = 14) {
  const wellKnown = d => (lastYear(d) ?? 2026) >= 1980 || d.titles >= 2;   // no obscure drivers from the early days
  const topD = Object.values(db.drivers).filter(wellKnown).sort((a, b) => fame(b) - fame(a)).slice(0, 45);
  const topC = Object.values(db.constructors).sort((a, b) => b.wins + b.titles * 5 - (a.wins + a.titles * 5)).slice(0, 14);
  const pairs = [], seen = new Set();
  for (const maxRatio of [1.25, 1.4, 1.7, 2.5]) {   // close calls first; the limit only loosens when there are too few pairs
  for (let guard = 0; pairs.length < count && guard < 4000; guard++) {
    const kind = rnd() < 0.75 ? 'drivers' : 'teams';
    const pool = kind === 'drivers' ? topD : topC;
    const [stat, q, unit, must] = PAIR_STATS[kind][Math.floor(rnd() * PAIR_STATS[kind].length)];
    const a = pool[Math.floor(rnd() * pool.length)], b = pool[Math.floor(rnd() * pool.length)];
    if (a === b || !a[stat] || !b[stat] || a[stat] === b[stat] || Math.min(a[stat], b[stat]) < (stat === 'titles' ? 2 : 8)) continue;
    const ratio = Math.max(a[stat], b[stat]) / Math.min(a[stat], b[stat]);
    if (ratio > maxRatio) continue;
    const key = `${stat}:${[a.id, b.id].sort().join(':')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const short = x => (kind === 'drivers' ? x.familyName : x.name);
    const [first, second] = rnd() < 0.5 ? [a, b] : [b, a];
    pairs.push({
      key, q, must: [must], ratio: +ratio.toFixed(2), a: first.name, b: second.name,
      winner: first[stat] > second[stat] ? 'a' : 'b',
      detail: `${short(first)} ${first[stat]} – ${short(second)} ${second[stat]} (${unit}).`
    });
  }
  }
  return pairs;
}

export function driverCandidates(db, rnd, recent) {
  const pool = Object.values(db.drivers).filter(d => (d.wins > 0 || d.podiums >= 3 || d.starts >= 100) && !recent.has(d.id))
    .sort((a, b) => fame(b) - fame(a));
  const third = Math.floor(pool.length / 3);
  const pick = (arr, n) => shuffle(arr, rnd).slice(0, n);
  return [...pick(pool.slice(0, third), 2), ...pick(pool.slice(third, 2 * third), 2), ...pick(pool.slice(2 * third), 2)];
}

export function driverFacts(d, db) {
  const decade = d.dob ? `${Math.floor(Number(d.dob.slice(0, 4)) / 10) * 10}s` : null;
  const wonAt = Object.values(db.circuits).filter(c => c.winners[d.id]).sort((a, b) => b.winners[d.id] - a.winners[d.id]).slice(0, 3).map(c => c.name);
  return {
    driverId: d.id, name: d.name, nationality: d.nationality, bornDecade: decade, debutSeason: d.firstSeason,
    finalSeason: d.lastSeason >= db.meta.lastSeason ? 'still racing' : d.lastSeason,
    grandPrixStarts: d.starts, wins: d.wins, podiums: d.podiums, poleStarts: d.poles, worldTitles: d.titles,
    teams: d.teams.map(t => db.constructors[t]?.name).filter(Boolean).slice(0, 6),
    carNumber: d.number, winsAtCircuits: wonAt
  };
}

function fallbackClues(f) {
  return [
    f.bornDecade ? `I was born in the ${f.bornDecade}.` : `I made my Formula 1 debut in ${f.debutSeason}.`,
    `I made my Formula 1 debut in ${f.debutSeason}${f.finalSeason === 'still racing' ? ' and I am still racing.' : ` and raced until ${f.finalSeason}.`}`,
    f.wins ? `I won ${f.wins} Grand Prix and stood on the podium ${f.podiums} times.` : `I stood on the podium ${f.podiums} times.`,
    `I drove for ${f.teams.slice(0, 3).join(', ')}${f.teams.length > 3 ? ' and more' : ''}.`,
    `I am ${/^[AEIOU]/i.test(f.nationality) ? 'an' : 'a'} ${f.nationality} driver${f.worldTitles ? ` and I won ${f.worldTitles} World Championship${f.worldTitles > 1 ? 's' : ''}` : ''}.`
  ];
}

// ---------- AI ----------
const SYSTEM = 'You are the puzzle editor for GRID DAILY, a daily Formula 1 trivia game. You never invent facts: you only use the candidates and facts supplied in the user message. You reply with one JSON object and nothing else (no markdown fences).';

function buildPrompt(date, c) {
  return `Build today's edition (${date}) from these verified candidates.

RULES
- theme: a punchy headline of at most 6 words for today's edition. No emojis, no claims about real-world events.
- driver: pick ONE driverId from driverCandidates that makes the best fair puzzle. Write exactly 5 first-person clues ("I …"), hardest first, easiest last. Use ONLY the facts for that driver. Any number you write must appear in the facts (a decade like "1980s" is fine if bornDecade says so). Never write the driver's given name, family name or nickname. Max 140 characters per clue.
- longshots: pick exactly 6 DIFFERENT candidateIds from lsCandidates, mixing kinds (drivers, teams, circuits, countries), easiest first. You may rephrase "question" but the meaning must stay identical (same category, same team/circuit/nationality). Keep it under 120 characters and start with "Name a" or "Name an".
- nameten: pick ONE candidateId from tenCandidates that is not among your longshots. Same rephrasing rule.
- higher: pick exactly 5 pairIds from pairCandidates, easiest first (ratio closest to 1 is hardest), mixing stats. You may rephrase "question" without changing its meaning.

CANDIDATES
${JSON.stringify(c)}

OUTPUT SCHEMA
{"theme":"…","driver":{"driverId":"…","clues":["…","…","…","…","…"]},"longshots":[{"candidateId":"…","question":"…"}],"nameten":{"candidateId":"…","question":"…"},"higher":[{"pairId":"…","question":"…"}]}`;
}

async function callClaude(messages) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set');
  for (let i = 0; i < 4; i++) {
    const res = await fetch(`${API}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 3000, system: SYSTEM, messages })
    });
    if (res.ok) {
      const j = await res.json();
      const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
      const s = text.indexOf('{'), e = text.lastIndexOf('}');
      if (s < 0 || e < 0) throw new Error('No JSON in model reply');
      return { raw: text, json: JSON.parse(text.slice(s, e + 1)) };
    }
    if (res.status === 429 || res.status >= 500) { await new Promise(r => setTimeout(r, 3000 * 2 ** i)); continue; }
    throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  throw new Error('Anthropic API unavailable after retries');
}

export function validateAI(ai, ctx) {
  const errs = [];
  const { drivers, ls, ten, pairs, factsById, db } = ctx;
  const okQ = (q, must, max = 140) => typeof q === 'string' && q.length >= 12 && q.length <= max && must.every(alts => alts.some(a => norm(q).includes(a)));
  if (typeof ai.theme !== 'string' || !ai.theme || ai.theme.length > 60) errs.push('theme missing or too long');

  const f = factsById[ai.driver?.driverId];
  if (!f) errs.push('driver.driverId is not one of driverCandidates');
  else {
    const clues = ai.driver.clues;
    if (!Array.isArray(clues) || clues.length !== 5 || clues.some(c => typeof c !== 'string' || !c || c.length > 160)) errs.push('driver.clues must be 5 strings of at most 160 characters');
    else {
      const d = db.drivers[f.driverId];
      const banned = uniq([...norm(d.givenName).split(' '), ...norm(d.familyName).split(' ')]).filter(t => t.length >= 3);
      const blob = JSON.stringify(f);
      const years = (blob.match(/\b(19|20)\d\d\b/g) || []).map(Number);
      clues.forEach((c, i) => {
        const n = norm(c);
        banned.forEach(t => { if (new RegExp(`\\b${t}`).test(n)) errs.push(`clue ${i + 1} contains the driver's name (${t})`); });
        (c.match(/\d+/g) || []).forEach(num => {
          const decade = Number(num) % 10 === 0 && num.length === 4 && years.some(y => Math.floor(y / 10) * 10 === Number(num));
          if (!new RegExp(`(^|\\D)${num}(\\D|$)`).test(blob) && !decade) errs.push(`clue ${i + 1} uses the number ${num}, which is not in the facts`);
        });
      });
    }
  }
  const seen = new Set();
  if (!Array.isArray(ai.longshots) || ai.longshots.length !== 6) errs.push('longshots must have exactly 6 items');
  else ai.longshots.forEach((x, i) => {
    const c = ls[x.candidateId];
    if (!c) errs.push(`longshots[${i}].candidateId is unknown`);
    else {
      if (seen.has(c.id)) errs.push(`longshots[${i}] repeats ${c.id}`); seen.add(c.id);
      if (!okQ(x.question, c.must, 120) || !/^Name an? /.test(x.question || '')) errs.push(`longshots[${i}].question changes or loses the meaning of ${c.id} (or is not "Name a…")`);
    }
  });
  const t = ten[ai.nameten?.candidateId];
  if (!t) errs.push('nameten.candidateId is unknown');
  else {
    if (seen.has(t.id)) errs.push('nameten repeats a longshots candidate');
    if (!okQ(ai.nameten.question, t.must, 120) || !/^Name an? /.test(ai.nameten.question || '')) errs.push(`nameten.question changes or loses the meaning of ${t.id}`);
  }
  if (!Array.isArray(ai.higher) || ai.higher.length !== 5) errs.push('higher must have exactly 5 items');
  else {
    const ids = new Set();
    ai.higher.forEach((x, i) => {
      const p = pairs[x.pairId];
      if (!p) errs.push(`higher[${i}].pairId is unknown`);
      else {
        if (ids.has(x.pairId)) errs.push(`higher[${i}] repeats a pair`); ids.add(x.pairId);
        if (!okQ(x.question, p.must, 120) || !/\?$/.test(x.question || '')) errs.push(`higher[${i}].question changes the meaning of ${x.pairId} (or has no “?”)`);
      }
    });
  }
  return errs;
}

// ---------- main ----------
function loadHistory() {
  try { return JSON.parse(readFileSync(HISTORY_PATH, 'utf8')); } catch { return { launchDate: null, days: {} }; }
}

export async function generate({ date, db, history, useAI = true, log = console.log }) {
  const rnd = rngFrom(date);
  // Questions are not repeated within a window of days. A small catalogue cannot sustain 30 days, so the window shrinks when too few fresh questions are left.
  const tryBuild = windowDays => {
    const recentDates = windowDays ? Object.keys(history.days).sort().slice(-windowDays) : [];
    const recent = { drivers: new Set(), ids: new Set(), pairs: new Set() };
    recentDates.forEach(d => { const h = history.days[d]; recent.drivers.add(h.driver); [...h.ls, h.ten].forEach(x => recent.ids.add(x)); h.pairs.forEach(x => recent.pairs.add(x)); });

    const catalog = buildCatalog(db).filter(c => !recent.ids.has(c.id));
    const lsPool = shuffle(catalog.filter(c => c.entries.length >= 8), rnd);
    const lsList = [];
    for (const kind of ['drivers', 'teams', 'circuits', 'countries']) lsList.push(...lsPool.filter(c => c.kind === kind).slice(0, kind === 'drivers' ? 5 : 2));
    const ls = Object.fromEntries(lsList.map(c => [c.id, c]));
    const ten = Object.fromEntries(shuffle(catalog.filter(c => c.kind === 'drivers' && c.entries.length >= 15 && c.entries.length <= 130 && !ls[c.id]), rnd).slice(0, 6).map(c => [c.id, c]));
    const pairList = buildPairs(db, rnd).filter(p => !recent.pairs.has(p.key));
    const pairs = Object.fromEntries(pairList.map((p, i) => [`h${i + 1}`, p]));
    const dCands = driverCandidates(db, rnd, recent.drivers);
    const factsById = Object.fromEntries(dCands.map(d => [d.id, driverFacts(d, db)]));
    return { recent, ls, ten, pairs, dCands, factsById, lsList, ok: Object.keys(ten).length >= 1 && Object.keys(ls).length >= 6 && Object.keys(pairs).length >= 5 && dCands.length >= 1 };
  };
  let built;
  for (const w of [30, 14, 7, 3, 1, 0]) { built = tryBuild(w); if (built.ok) { if (w < 30) log(`No-repeat window shortened to ${w} days (not enough fresh questions).`); break; } }
  if (!built.ok) throw new Error('Database too small to build candidates');
  const { recent, ls, ten, pairs, dCands, factsById, lsList } = built;

  const view = {
    driverCandidates: Object.values(factsById),
    lsCandidates: lsList.map(c => ({ candidateId: c.id, kind: c.kind, question: c.text, answers: c.entries.length, examples: c.entries.slice().sort((a, b) => b.rarity - a.rarity).slice(0, 3).map(e => e.name) })),
    tenCandidates: Object.values(ten).map(c => ({ candidateId: c.id, question: c.text, answers: c.entries.length })),
    pairCandidates: Object.entries(pairs).map(([id, p]) => ({ pairId: id, question: p.q, a: p.a, b: p.b, ratio: p.ratio }))
  };

  let ai = null, generatedBy = 'fallback';
  if (useAI) {
    const messages = [{ role: 'user', content: buildPrompt(date, view) }];
    for (let attempt = 1; attempt <= 3 && !ai; attempt++) {
      try {
        const r = await callClaude(messages);
        const errs = validateAI(r.json, { drivers: dCands, ls, ten, pairs, factsById, db });
        if (!errs.length) { ai = r.json; generatedBy = MODEL; break; }
        log(`attempt ${attempt}: ${errs.length} validation error(s): ${errs.slice(0, 4).join('; ')}`);
        messages.push({ role: 'assistant', content: r.raw }, { role: 'user', content: `Fix these problems and return the full JSON again:\n- ${errs.join('\n- ')}` });
      } catch (e) { log(`attempt ${attempt} failed: ${e.message}`); if (/not set/.test(e.message)) break; }
    }
    if (!ai) log('AI output unusable, using template fallback.');
  }

  let driverId, clues, lsSel, tenSel, higherSel, theme;
  if (ai) {
    driverId = ai.driver.driverId; clues = ai.driver.clues; theme = ai.theme;
    lsSel = ai.longshots.map(x => ({ c: ls[x.candidateId], q: x.question }));
    tenSel = { c: ten[ai.nameten.candidateId], q: ai.nameten.question };
    higherSel = ai.higher.map(x => ({ id: x.pairId, p: pairs[x.pairId], q: x.question }));
  } else {
    driverId = dCands[0].id; clues = fallbackClues(factsById[driverId]); theme = 'Lights out';
    const byKind = (k, n) => lsList.filter(c => c.kind === k).slice(0, n);
    const chosen = [...byKind('drivers', 3), ...byKind('teams', 1), ...byKind('circuits', 1), ...byKind('countries', 1)];
    lsSel = [...chosen, ...lsList.filter(c => !chosen.includes(c))].slice(0, 6).map(c => ({ c, q: c.text }));
    const t0 = Object.values(ten)[0]; tenSel = { c: t0, q: t0.text };
    higherSel = Object.entries(pairs).sort((a, b) => b[1].ratio - a[1].ratio).slice(0, 5).map(([id, p]) => ({ id, p, q: p.q }));
  }

  const dd = db.drivers[driverId];
  const launch = history.launchDate || date;
  const edition = Math.round((Date.parse(date) - Date.parse(launch)) / 86400000) + 1;
  const puzzle = {
    version: 1, date, edition, theme, generatedBy,
    dataAsOf: { season: db.meta.lastSeason, round: db.meta.lastRound, source: db.meta.source },
    driver: { answer: { name: dd.name, aliases: Object.values(db.drivers).filter(x => norm(x.familyName) === norm(dd.familyName)).length === 1 ? [dd.familyName] : [] }, clues },
    longshots: lsSel.map(({ c, q }) => ({ id: c.id, q, answers: c.entries })),
    nameten: { id: tenSel.c.id, q: tenSel.q, need: 10, answers: tenSel.c.entries.map(({ name, aliases, rarity }) => ({ name, aliases, rarity })) },
    higher: higherSel.map(({ p, q }) => ({ q, a: p.a, b: p.b, winner: p.winner, detail: p.detail }))
  };
  const record = { driver: driverId, ls: lsSel.map(x => x.c.id), ten: tenSel.c.id, pairs: higherSel.map(x => x.p.key) };
  return { puzzle, record };
}

async function main() {
  const now = localNow();
  const date = process.env.DATE || now.date;
  if (!process.env.FORCE && !process.env.DATE && now.hour > 2) { console.log(`It is ${now.hour}:xx in ${TZ}; outside the 00:00–02:59 window. Nothing to do.`); return; }
  const file = join(OUT_DIR, `${date}.json`);
  if (!process.env.FORCE && existsSync(file)) { console.log(`${file} already exists. Nothing to do.`); return; }
  const db = JSON.parse(readFileSync(DB_PATH, 'utf8'));
  const history = loadHistory();
  const { puzzle, record } = await generate({ date, db, history, useAI: !process.env.NO_AI });
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify(puzzle, null, 1));
  writeFileSync(join(OUT_DIR, 'latest.json'), JSON.stringify(puzzle, null, 1));
  history.launchDate ||= date;
  history.days[date] = record;
  writeFileSync(HISTORY_PATH, JSON.stringify(history));
  console.log(`Wrote ${file} (${puzzle.generatedBy}, edition ${puzzle.edition}): "${puzzle.theme}"`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e); process.exit(1); });
