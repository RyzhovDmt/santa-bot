// Imports a phrase pack into a game in the remote D1 database.
//
//   node scripts/import-phrases.js <pack.json> <GAME_CODE> [--dry-run] [--replace]
//
// --replace: first removes previously imported phrases (not the ones participants added) for keys in the pack.
//
// pack.json: { "phrases": { "<phrase key>": ["text", { "text": "...", "harsh": true }, ...] }, "softNames": ["Ира"] }
// Keys as in src/texts.js (join, draw, wish1..wish7, lastDay, gift1..gift7, reveal, interjections, addresses, catchphrases).
// harsh: mat or rough teasing — much rarer for participants in soft mode. softNames: first names that start in soft mode.
// first: only for "reveal" and "revealCredits" — the first reveal deals these, one per participant.
// Keep packs with private content outside the repository.
// Phrases are validated like in the bot, duplicates are skipped, the per-key limit is respected.
// Imported phrases have no author: only the organizer can delete them.

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHRASES, maxCustomPhrases, validatePhrase } from '../src/texts.js';

const [packPath, code, ...flags] = process.argv.slice(2);
if (!packPath || !code) {
  console.error('Usage: node scripts/import-phrases.js <pack.json> <GAME_CODE> [--dry-run] [--replace]');
  process.exit(1);
}
const dryRun = flags.includes('--dry-run');
const replace = flags.includes('--replace');

// Wrangler's JS entry is run with node directly: no shell, so SQL arguments aren't split on spaces.
const WRANGLER = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const wrangler = (args) => execFileSync(process.execPath, [WRANGLER, ...args], { encoding: 'utf8' });

const sqlCode = code.replaceAll("'", "''");

function query(sql) {
  const out = wrangler(['d1', 'execute', 'santa-bot', '--remote', '--json', '--command', sql]);
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
}

// Only the lists being imported: a response with every phrase of the game can hang.
function loadGame(keys) {
  const [row] = query(`SELECT data FROM games WHERE code = '${sqlCode}'`);
  if (!row) throw new Error(`Game ${code} not found`);
  const game = JSON.parse(row.data);
  game.phrases = Object.fromEntries(query(`SELECT key, data FROM game_phrases WHERE code = '${sqlCode}' AND key IN (${keys.map((k) => `'${k}'`).join(', ')})`).map((r) => [r.key, JSON.parse(r.data)]));
  return game;
}

const packFile = JSON.parse(readFileSync(packPath, 'utf8'));
const pack = packFile.phrases;
const game = loadGame(Object.keys(pack).filter((key) => PHRASES[key]));
game.phrases ??= {};
const report = [];
if (packFile.softNames) {
  game.softNames = packFile.softNames;
  report.push(`✔ softNames: ${packFile.softNames.join(', ')}`);
}
if (packFile.nicknames) {
  game.nicknames = packFile.nicknames;
  report.push(`✔ nicknames: ${Object.keys(packFile.nicknames).join(', ')}`);
}
if (packFile.honorifics) {
  game.honorifics = packFile.honorifics;
  report.push(`✔ honorifics: ${Object.entries(packFile.honorifics).map(([n, l]) => `${n}: ${l.join('/')}`).join('; ')}`);
}

for (const [key, texts] of Object.entries(pack)) {
  if (!PHRASES[key]) {
    report.push(`✘ ${key}: unknown key, skipped`);
    continue;
  }
  if (replace) game.phrases[key] = (game.phrases[key] ?? []).filter((p) => p.by !== 'import');
  const list = (game.phrases[key] ??= []);
  let added = 0;
  for (const entry of texts) {
    const text = (typeof entry === 'string' ? entry : entry.text).trim();
    const harsh = typeof entry === 'object' && entry.harsh === true;
    const noSoft = typeof entry === 'object' && entry.noSoft === true;
    const first = typeof entry === 'object' && entry.first === true;
    const error = validatePhrase(key, text);
    if (error) report.push(`✘ ${key}: "${text}" — ${error.split('\n')[0]}`);
    else if (list.some((p) => p.text === text)) continue;
    else if (list.length >= maxCustomPhrases(key)) report.push(`✘ ${key}: limit ${maxCustomPhrases(key)} reached, "${text}" skipped`);
    else {
      game.nextPhraseId = (game.nextPhraseId ?? 0) + 1;
      list.push({ id: game.nextPhraseId, text, by: 'import', ...(harsh && { harsh: true }), ...(noSoft && { noSoft: true }), ...(first && { first: true }) });
      added++;
    }
  }
  report.push(`✔ ${key}: +${added} (total ${list.length})`);
}

console.log(report.join('\n'));
if (dryRun) {
  console.log('\nDry run: nothing written.');
  process.exit(0);
}

// One statement per phrase list (game_phrases row): D1 rejects SQL statements over 100 KB.
const sqlFile = join(tmpdir(), `santa-import-${code}.sql`);
const quote = (value) => `'${JSON.stringify(value).replaceAll("'", "''")}'`;
const statements = [
  `UPDATE games SET data = json_set(data, '$.nextPhraseId', ${game.nextPhraseId ?? 0}${game.softNames ? `, '$.softNames', json(${quote(game.softNames)})` : ''}${game.honorifics ? `, '$.honorifics', json(${quote(game.honorifics)})` : ''}${game.nicknames ? `, '$.nicknames', json(${quote(game.nicknames)})` : ''}), updated_at = '${new Date().toISOString()}' WHERE code = '${sqlCode}';`,
  ...Object.entries(game.phrases).map(([key, list]) => `INSERT INTO game_phrases (code, key, data) VALUES ('${sqlCode}', '${key}', ${quote(list)}) ON CONFLICT (code, key) DO UPDATE SET data = excluded.data;`),
];
writeFileSync(sqlFile, `${statements.join('\n')}\n`);
try {
  wrangler(['d1', 'execute', 'santa-bot', '--remote', '--file', sqlFile, '--yes']);
  console.log(`\nImported into game ${code}.`);
} finally {
  rmSync(sqlFile, { force: true });
}
