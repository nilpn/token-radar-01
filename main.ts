// A working token-radar-01 entry (Node 22, standard library only).
//
// The program reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>), fits the value
// model in lib/model.ts on the snapshot's own live-token protocols, scores every pre-token protocol with
// it, writes the ranked board to /output/board.json, and copies this repository's dashboard/ and
// screenshots/ to /output. Last, it writes /output/dossier.json, the summary the judge reads, with the
// vendored make.fun library.
//
// The dashboard is a static page, no framework and no network: dashboard/index.html, dashboard/app.css
// and dashboard/app.js read data.js from the same directory, which this program writes from the board.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar, engine } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
// The page's data is written into the dashboard directory beside the page that reads it, so it reaches the
// browser and is excluded from the dossier's source text by extension: the judge reads the page's code
// whole, not a 345 KB data file that would cut it off.
const data = dataScript(radar);
writeFileSync(join(out, 'dashboard', 'data.js'), data);
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

// The run summary: the gate's own shape first, then the fit and what it means for the board.
const fit = engine.fit;
const m = radar.methodology;
const sgn = (n: number, digits = 3): string => `${n >= 0 ? '+' : ''}${n.toFixed(digits)}`;
const rows = [
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.live_size} live set aside)`,
  `token radar fit: ${fit.n} live-token peers (${fit.n_known_age} with a known age) fitted by ordinary least squares; R2 ${fit.r2.toFixed(3)}, 5-fold CV ${fit.cv_ratio.toFixed(2)}x, Spearman vs market cap ${m.spearman_vs_mcap.toFixed(3)}`,
  `token radar fit: log10(mcap/tvl) = ${sgn(fit.coefficients.intercept)} ${sgn(fit.coefficients.log_tvl)} x log10(tvl) ${sgn(fit.coefficients.growth, 4)} x growth ${sgn(fit.coefficients.log_age)} x ln(1+age) ${sgn(fit.coefficients.category)} x category(-1..+1)`,
  `token radar factors: growth x${Math.min(...board.map((r) => r.model.growth_multiplier)).toFixed(2)} to x${Math.max(...board.map((r) => r.model.growth_multiplier)).toFixed(2)}, maturity x${Math.min(...board.map((r) => r.model.maturity_multiplier)).toFixed(2)} to x${Math.max(...board.map((r) => r.model.maturity_multiplier)).toFixed(2)}, discount ${m.discount_basis}`,
  `token radar inputs: launch-odds prior ${(m.odds_prior * 100).toFixed(1)}% over ${radar.odds.cells.size} category x TVL-decade cells (smoothing ${m.odds_smoothing}), top-decade odds ${(radar.odds.top_decade_odds * 100).toFixed(1)}%; ${radar.screening.pre_token} pre-token, ${radar.screening.excluded} screened out (${Object.entries(radar.screening.by_reason).map(([k, v]) => `${k}: ${v}`).join(', ')})`,
  `token radar data: dashboard/data.js ${data.length} bytes (beside the page, out of the dossier's text by extension); wrote board.json, dashboard/ (4 files), screenshots/ (${shots.length} images) and dossier.json`,
];
process.stdout.write(`${rows.join('\n')}\n`);
