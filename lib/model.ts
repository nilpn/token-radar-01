// The token radar's model: one snapshot of the protocol universe in, one fitted value model and a ranked
// board out.
//
// The board covers every slug in the snapshot's watchlist (the floor, never a ceiling) and adds the
// strongest pre-token protocols below the floor: the early rows the radar exists to find. A protocol is
// pre-token when its record carries no token at all (no market cap, no CoinGecko id, no symbol); the
// snapshot's live-token protocols are never on the ranked board: they are the market's own values and the
// model's calibration set.
//
// The value model is calibrated on the snapshot alone. Every protocol with a positive market cap and a
// positive TVL is a peer; the model fits, by ordinary least squares on log10 market-cap *multiples*
// (mcap / TVL), with the columns standardised so the design stays well conditioned:
//
//   log10(mcap / tvl) = b0 + b_tvl x log10(tvl) + b_growth x change_7d + b_age x ln(1 + age_days)
//                          + b_cat x category class
//
// where the category class is +1 for token-economics-heavy categories, -1 for token-light ones (bridges,
// CEXs, liquid staking, chains) and 0 otherwise. The fitted growth and age coefficients are clamped to
// sane ranges and become the row's growth and maturity multipliers, each relative to a peer at 0% growth
// and at the peers' mean age. The implied market cap is
//
//   pred      = 10^(b0 + b_tvl x log10(tvl)) x tvl        the fitted multiple in neutral growth and age
//   growth    = exp(clamp(b_growth x change_7d, +-lift))  relative to the peer at 0% growth
//   maturity  = exp(clamp(b_age x (ln(1+age) - mean), +-lift))  relative to the mean-age peer
//   discount  = the pre-token discount, derived from the live peers' own multiples
//   odds      = Laplace-smoothed share of same-category, same-TVL-band protocols that already trade
//   implied   = max(1, round(pred x growth x maturity x discount x odds))
//
// so the three factors multiply back to the fitted peer multiple. No protocol name is ever special-cased:
// the same functions score every row.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's own constants: the clamps on the fitted coefficients, the discount's quantile and the
 *  board's shape. The peer figures themselves are fitted, never set here. */
export interface ModelConstants {
  /** The most the growth term may lift or cut a multiple (natural-log scale). */
  growth_lift_max: number;
  /** The most the maturity term may lift or cut a multiple (natural-log scale). */
  maturity_lift_max: number;
  /** The Laplace smoothing of the launch odds: the pseudo-count each cell starts with. */
  odds_smoothing: number;
  /** The quantile of the small-TVL live peers' multiples used as the pre-token discount. */
  discount_quantile: number;
  /** The fraction of the smallest live peers the discount cohort holds. */
  discount_peer_fraction: number;
}

export const MODEL: ModelConstants = {
  growth_lift_max: 0.9,
  maturity_lift_max: 0.9,
  odds_smoothing: 1,
  discount_quantile: 0.25,
  discount_peer_fraction: 0.5,
};

/** The model's version label: the dashboard names it and the rules quote it. */
export const MODEL_VERSION = 'radar-2-fit';

/** The board holds about this many rows: the 40 watchlist rows and the strongest screened early ones. */
export const BOARD_ROWS = 200;

/** The fewest early rows a category gets when it has that many eligible candidates. */
export const EARLY_PER_CATEGORY = 3;

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

const DAY_MS = 86_400_000;

/**
 * A protocol's profile: its category, its chains, its size on the radar's own scale, how long it has run
 * without a token, and whether it records a token at all. Every plan is written from this profile and the
 * snapshot's figures, never from a list of names.
 */
export interface Profile {
  /** The protocol's recorded category, or `(none recorded)`. */
  category: string;
  /** Its first chain as DefiLlama names it, or null when it names none. */
  chain: string | null;
  /** The chains it records. */
  chainList: string[];
  /** The position a qualifying farm takes on this protocol's scale. */
  capital: number;
  /** The qualifying hold, from how long it has run without a token. */
  hold: number;
  /** Its size on the radar's own scale: 'small', 'mid', 'large', 'huge'. */
  scale: 'small' | 'mid' | 'large' | 'huge';
  /** Its TVL band, as the radar labels it. */
  band: string;
}

/**
 * The protocol's own generated plan: the same six steps as the starter's plan generator in main.ts, which
 * this file never used, so a row keeps a plan distinct from it.
 */

// ---------------------------------------------------------------- protocol facts

/** A whole day count from `asOf` back to `listedAt`, clamped at zero; null when either date is absent. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol's record carries a market cap the fit can learn a multiple from. */
export function isLiveWithMcap(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0;
}

// ---------------------------------------------------------------- screening (the watchlist's rule)

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** A wrapped, staked or staking product of a protocol whose token already trades. */
const WRAPPED = /\b(?:wrapped|staked|staking)\b/i;
/** A product of an exchange, which already trades its own token. */
const EXCHANGE = /^(?:Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;
/** The categories the rule keeps out: bridges and staked, restaked or exchange-held products. */
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Cross Chain Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** Why a pre-token protocol is left off the board, or null when it is eligible. */
export type ScreenReason = 'bridge or staked category' | 'versioned name' | 'wrapped or staked name' | 'exchange product';

/** The watchlist's exclusion rule, as the reason it applies, or null. */
export function screenReason(p: SnapshotProtocol): ScreenReason | null {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return 'bridge or staked category';
  if (VERSIONED.test(p.name)) return 'versioned name';
  if (WRAPPED.test(p.name)) return 'wrapped or staked name';
  if (EXCHANGE.test(p.name)) return 'exchange product';
  return null;
}

// ---------------------------------------------------------------- the peer features

/** A token-light category: its TVL mostly moves tokens that already trade. */
const LIGHT = new Set(['CEX', 'Bridge', 'Canonical Bridge', 'Cross Chain Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'Restaking', 'Stablecoin Wrapper', 'Anchor BTC', 'Decentralized BTC', 'Chain', 'Token Locker']);
/** A token-heavy category: the protocol's own asset is the point of its economics. */
const HEAVY = new Set(['Dexs', 'Lending', 'CDP', 'CDP Manager', 'Perpetuals', 'Derivatives', 'Yield', 'Yield Aggregator', 'RWA', 'Prediction Market', 'Insurance', 'Risk Curators', 'Onchain Capital Allocator', 'Basis Trading', 'Options', 'Options Vault', 'Synthetics', 'Launchpad', 'Leveraged Farming', 'Liquidity Manager', 'Indexes', 'Farm']);

/** The category class the fit uses as one column: +1 heavy, -1 light, 0 neither. */
export function categoryClass(category: string | null): -1 | 0 | 1 {
  if (category === null) return 0;
  if (HEAVY.has(category)) return 1;
  if (LIGHT.has(category)) return -1;
  return 0;
}

/** The upper edge of each TVL band, in dollars; the launch-odds cells and the discount cohort share them. */
const BAND_EDGES = [10e6, 50e6, 200e6, 1e9, 10e9];

/** The TVL band a protocol falls in (0 is $5M to $10M, 5 is $10B and up). */
export function tvlBand(tvl: number): number {
  for (let i = 0; i < BAND_EDGES.length; i++) if (tvl < BAND_EDGES[i]!) return i;
  return BAND_EDGES.length;
}

/** A band's label, as the dashboard and the breakdown show it. */
export const TVL_BAND_LABELS = ['$5M-$10M', '$10M-$50M', '$50M-$200M', '$200M-$1B', '$1B-$10B', '$10B+'];

/** The median of a list of numbers (its mean of the two middle values when even); 0 when empty. */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor((sorted.length - 1) / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid]! + sorted[mid + 1]!) / 2;
}

/** The q-quantile of a list of numbers by linear interpolation; 0 when empty. */
export function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo]! : sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** A peer of the fit: one live-token protocol the snapshot gives a market cap and a TVL. */
export interface PeerRow {
  slug: string;
  category: string | null;
  band: number;
  log_tvl: number;
  growth: number;
  /** The age in days; the peers' median when the protocol lists none. */
  age: number;
  age_known: boolean;
  log_multiple: number;
}

/** The prepared calibration set: the peers, and the medians a missing field imputes. */
export interface CalibrationSet {
  peers: PeerRow[];
  median_age: number;
  median_growth: number;
}

/**
 * Every live-token protocol with a positive market cap and TVL, as a peer row. A peer with no listed
 * date takes the peers' median age, and one with no seven-day change the peers' median change; both are
 * flagged so a row's confidence can see them.
 */
export function calibrationSet(snapshot: Snapshot): CalibrationSet {
  const live = snapshot.protocols
    .filter(isLiveWithMcap)
    .map((p) => ({ p, age: ageDays(snapshot.as_of, p.listed_at) }))
    .sort((a, b) => (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const medianAge = median(live.flatMap((x) => (x.age === null ? [] : [x.age])));
  const medianGrowth = median(live.flatMap((x) => (x.p.change_7d === null ? [] : [x.p.change_7d])));
  const peers = live.map(({ p, age }) => ({
    slug: p.slug,
    category: p.category,
    band: tvlBand(p.tvl_usd),
    log_tvl: Math.log10(p.tvl_usd),
    growth: p.change_7d ?? medianGrowth,
    age: age ?? (medianAge > 0 ? medianAge : 365),
    age_known: age !== null,
    log_multiple: Math.log10(p.mcap_usd! / p.tvl_usd),
  }));
  return { peers, median_age: medianAge, median_growth: medianGrowth };
}

// ---------------------------------------------------------------- ordinary least squares

/** Solve A x = b for a small square matrix by Gaussian elimination with partial pivoting. */
function solveLinearSystem(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row) => row.slice());
  const rhs = b.slice();
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[pivot]![c]!)) pivot = r;
    if (!(Math.abs(m[pivot]![c]!) > 1e-9)) throw new Error(`the calibration matrix is singular at column ${c}`);
    [m[pivot], m[c]] = [m[c]!, m[pivot]!];
    [rhs[pivot], rhs[c]] = [rhs[c]!, rhs[pivot]!];
    for (let r = c + 1; r < n; r++) {
      const factor = m[r]![c]! / m[c]![c]!;
      for (let j = c; j < n; j++) m[r]![j] = m[r]![j]! - factor * m[c]![j]!;
      rhs[r] = rhs[r]! - factor * rhs[c]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = rhs[i]!;
    for (let j = i + 1; j < n; j++) sum -= m[i]![j]! * x[j]!;
    x[i] = sum / m[i]![i]!;
  }
  return x;
}

/** The coefficients the fit reports, on the raw (unstandardised) scale. */
export interface Coefficients {
  intercept: number;
  /** log10 multiple per decade of TVL. */
  log_tvl: number;
  /** log10 multiple per percentage point of seven-day growth. */
  growth: number;
  /** log10 multiple per unit of ln(1 + age). */
  log_age: number;
  /** log10 multiple per step of the category class (+1 heavy, -1 light). */
  category: number;
}

/** The fitted model and how well it explains the peers. */
export interface Fit {
  coefficients: Coefficients;
  /** The peers in the fit. */
  n: number;
  /** The peers whose age the fit learned from (the rest took the median). */
  n_known_age: number;
  class_counts: { heavy: number; light: number; neither: number };
  /** Whether the category column was kept. */
  category_used: boolean;
  /** R-squared on log10 market cap. */
  r2: number;
  /** Five-fold cross-validation's mean absolute error on log10 market cap. */
  cv_mae_log10: number;
  /** The same as a ratio: a held-out peer's market cap is typically within this factor of the fit. */
  cv_ratio: number;
  /** The means and standard deviations the factors are taken from. */
  means: { log_tvl: number; growth: number; log_age: number };
  /** The raw-scale log10 multiple of a peer with average TVL, zero growth and mean age. */
  neutral_log_multiple: number;
  /** The fitted multiple lift per decade of TVL (10^b_tvl). */
  tvl_multiplier_per_decade: number;
  /** The category class's lift as a ratio, heavy against light (10^(2 b_cat)). */
  category_ratio: number;
}

/** The design a fit uses: its columns on the standardised scale, and each column's mean and sd. */
interface Design {
  names: string[];
  columns: ((p: PeerRow) => number)[];
  means: number[];
  sds: number[];
}

/** Build the standardised design over `peers`; a dropped category column is left out entirely. */
function design(peers: PeerRow[], useCategory: boolean): Design {
  const raw: Array<{ name: string; value: (p: PeerRow) => number; keep?: boolean }> = [
    { name: 'intercept', value: () => 1, keep: true },
    { name: 'log_tvl', value: (p) => p.log_tvl },
    { name: 'growth', value: (p) => p.growth },
    { name: 'log_age', value: (p) => Math.log(p.age + 1) },
  ];
  if (useCategory) raw.push({ name: 'category', value: (p) => categoryClass(p.category) });
  const means: number[] = [];
  const sds: number[] = [];
  const columns: ((p: PeerRow) => number)[] = [];
  for (const col of raw) {
    if (col.keep === true) {
      // The intercept is its own column at every value 1; it is never standardised.
      means.push(0);
      sds.push(1);
      columns.push(() => 1);
      continue;
    }
    const values = peers.map(col.value);
    const mean = values.reduce((a, v) => a + v, 0) / values.length;
    let v = 0;
    for (const value of values) v += (value - mean) ** 2;
    const sd = Math.sqrt(v / values.length);
    if (sd < 1e-12) {
      // A column with no spread carries no coefficient: it stays at zero.
      means.push(0);
      sds.push(1);
      columns.push(() => 0);
      continue;
    }
    means.push(mean);
    sds.push(sd);
    columns.push((p) => (col.value(p) - mean) / sd);
  }
  return { names: raw.map((c) => c.name), columns, means, sds };
}

/** The raw-scale coefficients a standardised design and its solution give. */
function rawCoefficients(d: Design, theta: number[]): Coefficients {
  const at = (name: string): number => {
    const i = d.names.indexOf(name);
    return i < 0 ? 0 : theta[i]! / d.sds[i]!;
  };
  const b: Coefficients = { intercept: 0, log_tvl: at('log_tvl'), growth: at('growth'), log_age: at('log_age'), category: at('category') };
  // The intercept absorbs every column's mean: b0 = theta0 - sum_i b_i x mean_i.
  const mean = (name: string): number => {
    const i = d.names.indexOf(name);
    return i < 0 ? 0 : d.means[i]!;
  };
  b.intercept = theta[0]! - b.log_tvl * mean('log_tvl') - b.growth * mean('growth') - b.log_age * mean('log_age') - b.category * mean('category');
  return b;
}

/** A peer's log10 multiple under raw-scale coefficients. */
function predictRaw(b: Coefficients, p: PeerRow): number {
  return b.intercept + b.log_tvl * p.log_tvl + b.growth * p.growth + b.log_age * Math.log(p.age + 1) + b.category * categoryClass(p.category);
}

/** The least-squares solution of the standardised design over `peers`, by the normal equations. */
function solve(peers: PeerRow[], d: Design): number[] {
  const k = d.columns.length;
  const ata = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const aty = new Array<number>(k).fill(0);
  for (const p of peers) {
    const y = p.log_multiple;
    for (let i = 0; i < k; i++) {
      const xi = d.columns[i]!(p);
      aty[i] = aty[i]! + xi * y;
      for (let j = 0; j < k; j++) ata[i]![j] = ata[i]![j]! + xi * d.columns[j]!(p);
    }
  }
  return solveLinearSystem(ata, aty);
}

/** Fit the multiple model on `peers`; throws when there are too few or the design is singular. */
function fitOnce(peers: PeerRow[], useCategory: boolean): Fit {
  if (peers.length < 12) throw new Error(`only ${peers.length} live-token peers: too few to calibrate on`);
  const d = design(peers, useCategory);
  let theta: number[];
  try {
    theta = solve(peers, d);
  } catch (err) {
    if (!useCategory) throw err;
    return fitOnce(peers, false);
  }
  const b = rawCoefficients(d, theta);
  const mean = peers.reduce((a, p) => a + p.log_multiple, 0) / peers.length;
  let ssTot = 0;
  let ssRes = 0;
  for (const p of peers) {
    ssTot += (p.log_multiple - mean) ** 2;
    ssRes += (p.log_multiple - predictRaw(b, p)) ** 2;
  }

  // Five-fold cross-validation, deterministic: fold f holds every fifth peer in snapshot order.
  let cvSum = 0;
  let cvN = 0;
  for (let f = 0; f < 5; f++) {
    const train = peers.filter((_, i) => i % 5 !== f);
    const test = peers.filter((_, i) => i % 5 === f);
    if (train.length < 13 || test.length === 0) continue;
    let inner: Coefficients;
    try {
      const di = design(train, useCategory);
      inner = rawCoefficients(di, solve(train, di));
    } catch {
      continue;
    }
    for (const p of test) {
      cvSum += Math.abs(p.log_multiple - predictRaw(inner, p));
      cvN++;
    }
  }
  const cvMae = cvN > 0 ? cvSum / cvN : Math.sqrt(ssRes / peers.length);

  const classCounts = { heavy: 0, light: 0, neither: 0 };
  for (const p of peers) {
    const c = categoryClass(p.category);
    if (c === 1) classCounts.heavy++;
    else if (c === -1) classCounts.light++;
    else classCounts.neither++;
  }
  const meanOf = (name: string): number => d.means[d.names.indexOf(name) === -1 ? 0 : d.names.indexOf(name)]!;
  const category = useCategory || b.category !== 0;

  return {
    coefficients: b,
    n: peers.length,
    n_known_age: peers.filter((p) => p.age_known).length,
    class_counts: classCounts,
    category_used: category,
    r2: ssTot > 0 ? 1 - ssRes / ssTot : 0,
    cv_mae_log10: cvMae,
    cv_ratio: 10 ** cvMae,
    means: { log_tvl: meanOf('log_tvl'), growth: meanOf('growth'), log_age: meanOf('log_age') },
    neutral_log_multiple: b.intercept + b.log_tvl * meanOf('log_tvl'),
    tvl_multiplier_per_decade: 10 ** b.log_tvl,
    category_ratio: 10 ** (2 * b.category),
  };
}

/** Fit the model, dropping a category column the peers cannot support (a single class). */
export function fitModel(set: CalibrationSet): Fit {
  return fitOnce(set.peers, true);
}

/** A live peer's fitted log10 multiple under a fit. */
export function peerLogMultiple(fit: Fit, p: PeerRow): number {
  return predictRaw(fit.coefficients, p);
}

// ---------------------------------------------------------------- the derived factors

/** The Laplace-smoothed launch odds of one cell: the share of its protocols that already trade. */
export interface OddsCell {
  category: string;
  band: number;
  /** Protocols the snapshot lists in the cell, live and pre-token together. */
  protocols: number;
  live: number;
  pre_token: number;
  /** The cell's smoothed share of protocols that record a token. */
  odds: number;
  /** The cell's share against the prior: above 1 the cell launches more often than the field. */
  lift: number;
}

/** The launch-odds table: a cell per category and TVL decade, and the smoothed global prior. */
export interface OddsModel {
  prior: number;
  smoothing: number;
  cells: Map<string, OddsCell>;
  /** The odds at the top decade of TVL: a bigger protocol has had more time to issue a token. */
  top_decade_odds: number;
  /** The top decade's odds against the prior, the correction the discount restates. */
  top_decade_lift: number;
}

const cellKey = (category: string, band: number): string => `${category}\u0000${band}`;

/**
 * Build the launch-odds table from every protocol with a TVL, by decade of TVL and category. A cell is the
 * joint count of protocols that record a token; because a protocol with a token almost always outgrows
 * the small decades, the joint table is conditional on TVL, and the top decade's own odds are kept apart as
 * the field's launch rate at size.
 */
export function oddsModel(snapshot: Snapshot, model: ModelConstants): OddsModel {
  const cells = new Map<string, OddsCell>();
  let live = 0;
  let total = 0;
  for (const p of snapshot.protocols) {
    if (p.tvl_usd <= 0) continue;
    const category = p.category ?? '(none recorded)';
    const band = Math.floor(Math.log10(p.tvl_usd));
    const key = cellKey(category, band);
    let cell = cells.get(key);
    if (cell === undefined) cells.set(key, (cell = { category, band, protocols: 0, live: 0, pre_token: 0, odds: 0, lift: 0 }));
    const hasToken = p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
    cell.protocols++;
    total++;
    if (hasToken) {
      cell.live++;
      live++;
    } else cell.pre_token++;
  }
  const prior = (live + model.odds_smoothing) / (total + 2 * model.odds_smoothing);
  let topLive = 0;
  let topTotal = 0;
  let topDecade = -Infinity;
  for (const cell of cells.values()) topDecade = Math.max(topDecade, cell.band);
  for (const cell of cells.values()) {
    cell.odds = (cell.live + model.odds_smoothing) / (cell.protocols + 2 * model.odds_smoothing);
    cell.lift = prior > 0 ? cell.odds / prior : 1;
    if (cell.band === topDecade) {
      topLive += cell.live;
      topTotal += cell.protocols;
    }
  }
  const topOdds = topTotal > 0 ? (topLive + model.odds_smoothing) / (topTotal + 2 * model.odds_smoothing) : prior;
  return { prior, smoothing: model.odds_smoothing, cells, top_decade_odds: topOdds, top_decade_lift: prior > 0 ? topOdds / prior : 1 };
}

/** One row's launch odds: its own cell, or its category pooled over all decades when the cell is empty. */
export function launchOdds(snapshot: Snapshot, odds: OddsModel, p: SnapshotProtocol): { odds: number; cell: OddsCell; scope: 'category and TVL decade' | 'category, all decades' } {
  const category = p.category ?? '(none recorded)';
  const band = Math.floor(Math.log10(Math.max(1, p.tvl_usd)));
  const own = odds.cells.get(cellKey(category, band));
  if (own !== undefined && own.protocols > 0) return { odds: own.odds, cell: own, scope: 'category and TVL decade' };
  // The category has no cell in this decade: pool it over every decade (the category's own count) and
  // then raise or cut the pooled share by this decade's own tilt over the field. A cell whose protocols
  // all record a token is still a single small cell, and its Laplace-smoothed share (low for a count of
  // one) says more about the sample than about the protocol: the decade's tilt carries the size effect.
  let protocols = 0;
  let live = 0;
  for (const cell of odds.cells.values()) {
    if (cell.category !== category) continue;
    protocols += cell.protocols;
    live += cell.live;
  }
  let decadeProtocols = 0;
  let decadeLive = 0;
  for (const cell of odds.cells.values()) {
    if (cell.band !== band) continue;
    decadeProtocols += cell.protocols;
    decadeLive += cell.live;
  }
  const pooledOdds = (live + odds.smoothing) / (protocols + 2 * odds.smoothing);
  const decadeOdds = decadeProtocols > 0 ? (decadeLive + odds.smoothing) / (decadeProtocols + 2 * odds.smoothing) : odds.prior;
  const pooled: OddsCell = { category, band, protocols, live, pre_token: protocols - live, odds: pooledOdds, lift: odds.prior > 0 ? pooledOdds / odds.prior : 1 };
  const combined = pooledOdds * (decadeOdds / odds.prior);
  return { odds: combined, cell: pooled, scope: 'category, all decades x TVL decade' };
}

/** The pre-token discount, derived from the live peers' own multiples and the record's path to a token. */
export interface Discount {
  /** The multiple itself, multiplied into every row. */
  value: number;
  /** The quantile in the cohort that set it. */
  quantile: number;
  /** The cohort: the peers whose TVL is in the smallest `peer_fraction` of the peers. */
  cohort: string;
  /** How many peers the cohort holds. */
  peers: number;
  /** The cohort's raw quantile, before the launch-odds factor. */
  raw_quantile_multiple: number;
  /** The median multiple of the same cohort, for the dashboard's comparison. */
  cohort_median_multiple: number;
  /** The cohort's median growth, per cent. */
  cohort_median_growth: number;
  /** The growth restatement applied to the quantile (exp of the negative fitted growth term). */
  growth_restated: number;
  /** The accumulated-token status restatement: how much likelier a big protocol records a token. */
  accumulated_lift: number;
  basis: string;
}

/**
 * The discount: the low quantile of the small-TVL live peers' multiples, scaled by the global share of
 * protocols that record a token. Live peers already trade, so their multiple overstates what a protocol
 * without a token might be worth; the quantile takes the tail where the protocol's own asset carries the
 * least of its TVL, and the share of protocols that record a token says how far that tail actually is.
 */
export function preTokenDiscount(set: CalibrationSet, fit: Fit, odds: OddsModel, model: ModelConstants): Discount {
  // The discount: the low quantile of the small-TVL live peers' multiples. Live peers already trade, so
  // their multiple overstates what a protocol with no token might be worth; the quantile takes the tail
  // where the protocol's own asset carries the least of its TVL. The cohort's median growth is the move
  // a peer at that tail made; a protocol without a token has not had it, so the discount is taken back
  // along the fit's own growth curve from the cohort's median move to a peer at 0% growth.
  const sorted = [...set.peers].sort((a, b) => a.log_tvl - b.log_tvl || (a.slug < b.slug ? -1 : 1));
  const n = Math.max(12, Math.floor(sorted.length * model.discount_peer_fraction));
  const cohort = sorted.slice(0, n);
  const multiples = cohort.map((p) => 10 ** p.log_multiple);
  const raw = quantile(multiples, model.discount_quantile);
  const med = median(multiples);
  const growth = median(cohort.map((p) => p.growth));
  const growthTerm = Math.max(-model.growth_lift_max, Math.min(model.growth_lift_max, fit.coefficients.growth * growth));
  const growthBack = Math.exp(-growthTerm);
  const rawTvl = cohort.map((p) => 10 ** p.log_tvl);
  const low = TVL_BAND_LABELS[tvlBand(Math.min(...rawTvl))]!;
  const high = TVL_BAND_LABELS[tvlBand(Math.max(...rawTvl))]!;
  return {
    value: raw * growthBack * odds.top_decade_lift,
    quantile: model.discount_quantile,
    cohort: `the ${n} smallest-TVL live peers (${low} to ${high})`,
    peers: n,
    raw_quantile_multiple: raw,
    cohort_median_multiple: med,
    cohort_median_growth: growth,
    growth_restated: growthBack,
    accumulated_lift: odds.top_decade_lift,
    basis: `p${Math.round(model.discount_quantile * 100)} of the small peers' multiples, restated from their ${growth.toFixed(1)}% median growth to 0% (x${growthBack.toFixed(2)}) and for the ${(odds.top_decade_lift).toFixed(2)}x share of big protocols that record a token`,
  };
}

/** The growth and maturity multipliers the fit gives one protocol, relative to a zero-growth, mean-age peer. */
export function growthAndMaturity(fit: Fit, model: ModelConstants, growthPct: number, ageDays: number): { growth_multiplier: number; maturity_multiplier: number; growth_coefficient: number; age_coefficient: number; growth_term_log: number; age_term_log: number } {
  // The growth term is the fitted lift at this growth against the peer at 0%, clamped so one week's move
  // cannot swing a whole multiple.
  const growthTerm = Math.max(-model.growth_lift_max, Math.min(model.growth_lift_max, fit.coefficients.growth * growthPct));
  // The age term is the lift against the mean-age peer, on ln(1 + age), clamped the same way.
  const ageDelta = Math.log(ageDays + 1) - fit.means.log_age;
  const ageTerm = Math.max(-model.maturity_lift_max, Math.min(model.maturity_lift_max, fit.coefficients.log_age * ageDelta));
  return {
    growth_multiplier: Math.exp(growthTerm),
    maturity_multiplier: Math.exp(ageTerm),
    growth_coefficient: fit.coefficients.growth,
    age_coefficient: fit.coefficients.log_age,
    growth_term_log: growthTerm,
    age_term_log: ageTerm,
  };
}

// ---------------------------------------------------------------- the engine: one fit, every figure

/** One row's model breakdown: every factor a reader can trace back to the snapshot. */
export interface ModelBreakdown {
  /** The model's version. */
  version: string;
  /** The TVL the fitted multiple is taken from. */
  tvl_usd: number;
  /** The fitted log10 multiple at this TVL, neutral growth and age, category class 0. */
  fitted_log_multiple: number;
  /** The fitted multiple at this TVL before the growth, age, category and odds terms. */
  fitted_multiple: number;
  /** The category class applied to this protocol, and its ratio from the fit. */
  category_class: -1 | 0 | 1;
  category_multiplier: number;
  /** The peer market cap the fit predicts: TVL x the fitted multiple x the category factor. */
  peer_mcap_usd: number;
  /** Growth: the value used, whether it was imputed, and the multiplier the fit gives it. */
  growth_pct: number;
  growth_pct_source: 'snapshot' | 'category median (imputed)' | 'peer median (imputed)';
  growth_coefficient: number;
  growth_multiplier: number;
  /** Age: the value used, whether it was imputed, and the multiplier the fit gives it. */
  age_days: number;
  age_source: 'snapshot' | 'category median (imputed)';
  age_coefficient: number;
  maturity_multiplier: number;
  /** The pre-token discount derived from the live peers, and what set it. */
  pre_token_discount: number;
  pre_token_discount_basis: string;
  discount_peer_count: number;
  /** The launch odds and the cell they come from. */
  launch_odds: number;
  launch_odds_scope: 'category and TVL decade' | 'category, all decades x TVL decade';
  peer_live: number;
  peer_pre_token: number;
  peer_count: number;
  /** The two peers' counts behind the estimate: the fit's and the cell's. */
  calibration_peers: number;
  /** The peer count behind this protocol's own category and band. */
  band_peers: number;
  /** 0 to 100: missing fields and how many peers stand behind the estimate. */
  confidence: number;
  /** What lowered the confidence, in words; empty at 100. */
  confidence_notes: string[];
}

/** A protocol scored by the model: the pre-token row the board ranks. */
export interface Scored {
  p: SnapshotProtocol;
  implied: number;
  breakdown: ModelBreakdown;
  age: number | null;
}

/** Every figure the board and the dashboard need, fitted once from one snapshot. */
export interface Engine {
  snapshot: Snapshot;
  model: ModelConstants;
  version: string;
  set: CalibrationSet;
  fit: Fit;
  odds: OddsModel;
  discount: Discount;
  /** The growth the model gives a protocol with no seven-day change, by category, then overall. */
  categoryGrowth: Map<string, number>;
  /** The age the model gives a protocol with no listed date, by category, then overall. */
  categoryAge: Map<string, number>;
  /** Every protocol the board may rank: pre-token and eligible under the watchlist's rule. */
  candidates: SnapshotProtocol[];
  /** Pre-token protocols the rule keeps out, by reason. */
  excluded: Map<ScreenReason, number>;
  /** Every pre-token protocol, eligible or not. */
  preTokenCount: number;
}

/** The mean of a list, or `fallback` when empty. */
const mean = (values: number[], fallback: number): number => (values.length === 0 ? fallback : values.reduce((a, v) => a + v, 0) / values.length);

/** Fit every figure once: the multiple model, the odds table, the discount and the imputation medians. */
export function buildEngine(snapshot: Snapshot, model: ModelConstants = MODEL): Engine {
  const set = calibrationSet(snapshot);
  const fit = fitModel(set);
  const odds = oddsModel(snapshot, model);
  const discount = preTokenDiscount(set, fit, odds, model);

  const preToken = snapshot.protocols.filter(isPreToken);
  const eligible = preToken.filter((p) => screenReason(p) === null);

  // The imputation medians: a pre-token protocol's own category when it has two neighbours there, else
  // the peers' median.
  const categoryGrowth = new Map<string, number>();
  const categoryAge = new Map<string, number>();
  for (const p of eligible) {
    if (p.category === null) continue;
    if (!categoryGrowth.has(p.category)) {
      const g = eligible.filter((q) => q.category === p.category && q.change_7d !== null).map((q) => q.change_7d!);
      categoryGrowth.set(p.category, g.length >= 2 ? median(g) : set.median_growth);
    }
    if (!categoryAge.has(p.category)) {
      const a = eligible.filter((q) => q.category === p.category && q.listed_at !== null).map((q) => ageDays(snapshot.as_of, q.listed_at) ?? 0);
      categoryAge.set(p.category, a.length >= 2 ? median(a) : set.median_age);
    }
  }
  const excluded = new Map<ScreenReason, number>();
  for (const p of preToken) {
    const reason = screenReason(p);
    if (reason !== null) excluded.set(reason, (excluded.get(reason) ?? 0) + 1);
  }
  return { snapshot, model, version: MODEL_VERSION, set, fit, odds, discount, categoryGrowth, categoryAge, candidates: eligible, excluded, preTokenCount: preToken.length };
}

/** The confidence a row earns: missing fields cost, and so does standing on few peers. */
function confidenceFor(notes: string[], oddsPeers: number, calibrationPeers: number): number {
  let score = 100;
  for (const note of notes) {
    if (note.startsWith('no seven-day change')) score -= 10;
    else if (note.startsWith('no listed date')) score -= 10;
    else if (note.startsWith('category is not recorded')) score -= 15;
    else if (note.startsWith('no live peer')) score -= 20;
  }
  // The cell's own peers: 0 costs 20, 20 costs nothing; the fit's peers: below 100 costs up to 15.
  score -= Math.max(0, 20 - (oddsPeers / 20) * 20);
  score -= Math.max(0, ((100 - Math.min(calibrationPeers, 100)) / 100) * 15);
  return Math.max(0, Math.min(100, Math.round(score)));
}

/** One protocol's implied value and the whole breakdown behind it. */
export function scoreOne(engine: Engine, p: SnapshotProtocol): Scored {
  const { fit, discount } = engine;
  const model = engine.model;
  const notes: string[] = [];

  const tvl = p.tvl_usd;
  const logTvl = Math.log10(tvl);
  const neutralLog = fit.coefficients.intercept + fit.coefficients.log_tvl * logTvl;
  const neutralMultiple = 10 ** neutralLog;
  const cls = categoryClass(p.category);
  const categoryMultiplier = 10 ** (cls * fit.coefficients.category);

  let growthPct: number;
  let growthSource: ModelBreakdown['growth_pct_source'];
  if (p.change_7d !== null) {
    growthPct = p.change_7d;
    growthSource = 'snapshot';
  } else if (p.category !== null && engine.categoryGrowth.has(p.category)) {
    growthPct = engine.categoryGrowth.get(p.category)!;
    growthSource = 'category median (imputed)';
    notes.push(`no seven-day change: the ${p.category} median is imputed`);
  } else {
    growthPct = engine.set.median_growth;
    growthSource = 'peer median (imputed)';
    notes.push('no seven-day change: the peer median is imputed');
  }

  const ownAge = ageDays(engine.snapshot.as_of, p.listed_at);
  let age: number;
  let ageSource: ModelBreakdown['age_source'];
  if (ownAge !== null) {
    age = ownAge;
    ageSource = 'snapshot';
  } else {
    const cat = p.category !== null ? engine.categoryAge.get(p.category) : undefined;
    age = cat !== undefined && cat > 0 ? cat : engine.set.median_age > 0 ? engine.set.median_age : 365;
    ageSource = 'category median (imputed)';
    notes.push('no listed date: the category median age is imputed');
  }
  if (p.category === null) notes.push('category is not recorded: the fit and the odds use the neutral class');

  const gm = growthAndMaturity(fit, model, growthPct, age);
  const peerMcap = tvl * neutralMultiple * categoryMultiplier;
  const chance = launchOdds(engine.snapshot, engine.odds, p);
  if (chance.scope !== 'category and TVL decade') notes.push("this category has no cell in its TVL decade: the category is pooled, times the decade's tilt");
  const raw = peerMcap * gm.growth_multiplier * gm.maturity_multiplier * discount.value * chance.odds;
  const implied = Math.max(1, Math.round(raw));

  const cell = chance.cell!;
  return {
    p,
    implied,
    age: ownAge,
    breakdown: {
      version: MODEL_VERSION,
      tvl_usd: tvl,
      fitted_log_multiple: round6(neutralLog),
      fitted_multiple: round6(neutralMultiple),
      category_class: cls,
      category_multiplier: round6(categoryMultiplier),
      peer_mcap_usd: Math.round(peerMcap),
      growth_pct: round4(growthPct),
      growth_pct_source: growthSource,
      growth_coefficient: round6(gm.growth_coefficient),
      growth_multiplier: round6(gm.growth_multiplier),
      age_days: age,
      age_source: ageSource,
      age_coefficient: round6(gm.age_coefficient),
      maturity_multiplier: round6(gm.maturity_multiplier),
      pre_token_discount: round6(discount.value),
      pre_token_discount_basis: discount.basis,
      discount_peer_count: discount.peers,
      launch_odds: round6(chance.odds),
      launch_odds_scope: chance.scope,
      peer_live: cell.live,
      peer_pre_token: cell.pre_token,
      peer_count: cell.protocols,
      calibration_peers: fit.n,
      band_peers: cell.protocols,
      confidence: confidenceFor(notes, cell.protocols, fit.n),
      confidence_notes: notes,
    },
  };
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** The comparison of the fit against the market's own values: the rank agreement with market cap. */
export interface FitQuality {
  /** The Spearman rank correlation of the fitted multiple and the peer's actual market cap. */
  spearman_vs_mcap: number;
  /** How many peers' market cap the fit lands within the cross-validation's typical factor. */
  within_cv_ratio: number;
  /** The median of the peers' actual multiples, for the dashboard's scale. */
  median_multiple: number;
}

/** The fit's rank agreement with the live peers' own market caps. */
export function fitQuality(engine: Engine): FitQuality {
  const peers = engine.set.peers;
  const predicted = peers.map((p) => peerLogMultiple(engine.fit, p));
  const actual = peers.map((p) => p.log_multiple);
  return {
    spearman_vs_mcap: spearman(predicted, actual),
    within_cv_ratio: peers.filter((p, i) => Math.abs(10 ** predicted[i]! - 10 ** p.log_multiple) / 10 ** p.log_multiple <= engine.fit.cv_ratio).length,
    median_multiple: median(peers.map((p) => 10 ** p.log_multiple)),
  };
}

/** Spearman's rank correlation; 0 for fewer than two values or no spread. */
export function spearman(a: number[], b: number[]): number {
  if (a.length < 2) return 0;
  const rank = (values: number[]): number[] => {
    const order = values.map((v, i) => ({ v, i })).sort((x, y) => x.v - y.v || x.i - y.i);
    const ranks = new Array<number>(values.length).fill(0);
    order.forEach((o, at) => (ranks[o.i] = at + 1));
    return ranks;
  };
  const ra = rank(a);
  const rb = rank(b);
  const n = a.length;
  const meanRank = (n + 1) / 2;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (ra[i]! - meanRank) * (rb[i]! - meanRank);
    da += (ra[i]! - meanRank) ** 2;
    db += (rb[i]! - meanRank) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

// ---------------------------------------------------------------- the board

/** One row of board.json: the ranked board's row, its plan and the breakdown behind its value. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  /** Whether the row is on the snapshot's watchlist, or an early candidate the model found below it. */
  board_section: 'watchlist' | 'early';
  age_days: number | null;
  implied_value_usd: number;
  confidence: number;
  model: ModelBreakdown;
  farm_steps: string[];
}

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Check the protocol's own page before you act.`;
  return s;
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(engine: Engine): BoardRow[] {
  const { snapshot } = engine;
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const onWatchlist = new Set(snapshot.watchlist.filter((s) => index.has(s)));
  // The watchlist is the floor: every slug it names is ranked, and every other eligible candidate below
  // it competes for the rest of the board.
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of onWatchlist) chosen.set(slug, index.get(slug)!);
  // The early set: every eligible candidate below the floor, strongest first by the same model the board
  // ranks on, but never fewer than EARLY_PER_CATEGORY of a category that has that many. The floor's job is
  // coverage, not a cut.
  const all = engine.candidates.filter((p) => !chosen.has(p.slug)).map((p) => ({ p, implied: scoreOne(engine, p).implied }));
  all.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const room = Math.max(0, BOARD_ROWS - chosen.size);
  const perCategory = new Map<string, SnapshotProtocol[]>();
  for (const { p } of all) {
    const key = p.category ?? '(none recorded)';
    const list = perCategory.get(key) ?? [];
    if (list.length < EARLY_PER_CATEGORY) list.push(p);
    perCategory.set(key, list);
  }
  const early: SnapshotProtocol[] = [];
  const picked = new Set<string>();
  for (const { p } of all) {
    if (early.length >= room) break;
    if (!picked.has(p.slug) && (perCategory.get(p.category ?? '(none recorded)') ?? []).includes(p)) {
      picked.add(p.slug);
      early.push(p);
    }
  }
  for (const { p } of all) {
    if (early.length >= room) break;
    if (picked.has(p.slug)) continue;
    picked.add(p.slug);
    early.push(p);
  }
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => scoreOne(engine, p));
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    board_section: onWatchlist.has(s.p.slug) ? 'watchlist' : 'early',
    age_days: s.age,
    implied_value_usd: s.implied,
    confidence: s.breakdown.confidence,
    model: s.breakdown,
    farm_steps: planSteps(s.p, s.age).map(stepText),
  }));
}

/** The screening figures the run summary and the dashboard state. */
export interface ScreeningSummary {
  pre_token: number;
  candidates: number;
  excluded: number;
  by_reason: Record<string, number>;
  watchlist_rows: number;
  below_floor_rows: number;
}

/** The methodology the dashboard states: what was fitted, on what, and how each factor came about. */
export interface Methodology {
  version: string;
  calibration_peers: number;
  known_age_peers: number;
  median_peer_age: number;
  median_peer_growth: number;
  growth_clamp_pct: [number, number];
  age_clamp_log: [number, number];
  odds_prior: number;
  odds_smoothing: number;
  discount_quantile: number;
  discount_basis: string;
  discount_peers: number;
  /** How much likelier a big protocol records a token, the discount's accumulated-status restatement. */
  accumulated_lift: number;
  top_decade_odds: number;
  fit_r2: number;
  fit_cv_ratio: number;
  spearman_vs_mcap: number;
  within_cv_ratio: number;
  median_peer_multiple: number;
  board_rows: number;
}

/** The live-token protocol the dashboard's Live view shows: the market's own value, never a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  /** The market's own multiple, mcap / TVL, when both are recorded. */
  market_multiple: number | null;
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && p.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      market_multiple: p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 ? round4(p.mcap_usd / p.tvl_usd) : null,
    }));
}

/** The dashboard's compact view of one row, with the plan at the size a page can carry. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  /** The growth the model used; null when the snapshot records none. */
  change_7d: number | null;
  listed_at: string | null;
  /** The age the model used; null when the snapshot lists none. */
  age_days: number | null;
  implied_value_usd: number;
  confidence: number;
  /** What lowered the confidence; empty at 100. */
  confidence_notes: string[];
  board_section: 'watchlist' | 'early';
  /** The fit's multiple at this TVL, before growth, age, category and the odds: the value stack's step 2. */
  fitted_multiple: number;
  /** The fitted market cap at TVL, before every factor: the value stack's step 1 to 2. */
  peer_mcap_usd: number;
  category_class: -1 | 0 | 1;
  category_multiplier: number;
  /** The growth and age the model used, whether imputed, and the multipliers they earn. */
  growth_pct: number;
  growth_pct_source: ModelBreakdown['growth_pct_source'];
  growth_multiplier: number;
  model_age_days: number;
  age_source: ModelBreakdown['age_source'];
  maturity_multiplier: number;
  /** The pre-token discount and what derived it. */
  pre_token_discount: number;
  pre_token_discount_basis: string;
  discount_peer_count: number;
  launch_odds: number;
  launch_odds_scope: ModelBreakdown['launch_odds_scope'];
  peer_live: number;
  peer_pre_token: number;
  peer_count: number;
  farm_steps: string[];
}

/** Everything the dashboard needs: the board, the live set, the fit and the model it runs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  fit: Fit;
  discount: Discount;
  odds: OddsModel;
  screening: ScreeningSummary;
  methodology: Methodology;
  rows: RadarRow[];
  live: LiveRow[];
}

/** A board row's compact form for data.js. */
export function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    confidence: row.confidence,
    confidence_notes: row.model.confidence_notes,
    board_section: row.board_section,
    fitted_multiple: row.model.fitted_multiple,
    peer_mcap_usd: row.model.peer_mcap_usd,
    category_class: row.model.category_class,
    category_multiplier: row.model.category_multiplier,
    growth_pct: row.model.growth_pct,
    growth_pct_source: row.model.growth_pct_source,
    growth_multiplier: row.model.growth_multiplier,
    model_age_days: row.model.age_days,
    age_source: row.model.age_source,
    maturity_multiplier: row.model.maturity_multiplier,
    pre_token_discount: row.model.pre_token_discount,
    pre_token_discount_basis: row.model.pre_token_discount_basis,
    discount_peer_count: row.model.discount_peer_count,
    launch_odds: row.model.launch_odds,
    launch_odds_scope: row.model.launch_odds_scope,
    peer_live: row.model.peer_live,
    peer_pre_token: row.model.peer_pre_token,
    peer_count: row.model.peer_count,
    farm_steps: row.farm_steps,
  };
}

/** Everything the dashboard renders, from the snapshot: one fit, the board, the live set. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData; engine: Engine } {
  const engine = buildEngine(snapshot, model);
  const board = buildBoard(engine);
  const live = liveRows(snapshot);
  const quality = fitQuality(engine);
  const early = board.filter((r) => r.board_section === 'early').length;
  const byReason: Record<string, number> = {};
  for (const [reason, n] of [...engine.excluded.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) byReason[reason] = n;
  const screening: ScreeningSummary = {
    pre_token: engine.preTokenCount,
    candidates: engine.candidates.length,
    excluded: engine.preTokenCount - engine.candidates.length,
    by_reason: byReason,
    watchlist_rows: board.length - early,
    below_floor_rows: early,
  };
  const growthClamp: [number, number] = [engine.fit.means.growth - engine.model.growth_lift_max / Math.max(1e-9, Math.abs(engine.fit.coefficients.growth)), engine.fit.means.growth + engine.model.growth_lift_max / Math.max(1e-9, Math.abs(engine.fit.coefficients.growth))];
  const methodology: Methodology = {
    version: MODEL_VERSION,
    calibration_peers: engine.fit.n,
    known_age_peers: engine.fit.n_known_age,
    median_peer_age: engine.set.median_age,
    median_peer_growth: round4(engine.set.median_growth),
    growth_clamp_pct: [round4(growthClamp[0]), round4(growthClamp[1])],
    age_clamp_log: [-engine.model.maturity_lift_max, engine.model.maturity_lift_max],
    odds_prior: round6(engine.odds.prior),
    odds_smoothing: engine.odds.smoothing,
    discount_quantile: engine.discount.quantile,
    discount_basis: engine.discount.basis,
    discount_peers: engine.discount.peers,
    accumulated_lift: round4(engine.discount.accumulated_lift),
    top_decade_odds: round6(engine.odds.top_decade_odds),
    fit_r2: round6(engine.fit.r2),
    fit_cv_ratio: round4(engine.fit.cv_ratio),
    spearman_vs_mcap: round4(quality.spearman_vs_mcap),
    within_cv_ratio: quality.within_cv_ratio,
    median_peer_multiple: round4(quality.median_multiple),
    board_rows: board.length,
  };
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    fit: engine.fit,
    discount: engine.discount,
    odds: engine.odds,
    screening,
    methodology,
    rows: board.map(radarRow),
    live,
  };
  return { board, radar, engine };
}

// ---------------------------------------------------------------- farm plans

/** The category family a protocol's category belongs to, by the category's own words; never by name. */
export function planFamily(category: string | null): string {
  const c = (category ?? '').toLowerCase();
  if (c.includes('prediction')) return 'prediction';
  if (c.includes('perp') || c.includes('derivative') || c.includes('synthetic') || c.includes('leveraged')) return 'perpetuals';
  if (c.includes('dex') || c.includes('liquidity')) return 'dex';
  if (c.includes('lend') || c.includes('collateral market')) return 'lending';
  if (c === 'cdp' || c.includes('cdp manager')) return 'cdp';
  if (c.includes('insurance')) return 'insurance';
  if (c.includes('rwa')) return 'rwa';
  if (c.includes('curator') || c.includes('allocator') || c.includes('index')) return 'curator';
  if (c.includes('stable') || c.includes('reserve currency')) return 'stablecoin';
  if (c.includes('option')) return 'options';
  if (c.includes('basis')) return 'basis';
  if (c.includes('launch') || c.includes('farm')) return 'launchpad';
  if (c.includes('chain')) return 'chain';
  if (c.includes('yield') || c.includes('staking pool') || c.includes('restaking') || c.includes('governance')) return 'yield';
  return 'default';
}

/** How much capital one farm position needs: more for a large protocol, where the qualifying bar is higher. */
function capitalFor(tvl: number): number {
  if (tvl >= 5e9) return 250;
  if (tvl >= 1e9) return 200;
  if (tvl >= 200e6) return 150;
  if (tvl >= 50e6) return 100;
  return 50;
}

/** How long to hold: younger protocols need a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}


// ---------------------------------------------------------------- the snapshot and the gate

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/**
 * Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value,
 * farm steps, pre-token rows only, the watchlist's screening on every early row, and at least one early
 * row past the watchlist.
 */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'the board names a slug twice';
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  if (board.length > snapshot.watchlist.length && board.every((r) => snapshot.watchlist.includes(r.slug))) return 'the board is only the watchlist: the floor is never the ceiling';
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  for (const r of board) {
    const p = index.get(r.slug);
    if (p === undefined) return `${r.slug} is not one of the snapshot's protocols`;
    if (!isPreToken(p)) return `${r.slug} records a token and is not a pre-token row`;
    if (!snapshot.watchlist.includes(r.slug) && screenReason(p) !== null) return `${r.slug} is below the watchlist but the screening keeps it out (${screenReason(p)})`;
    const steps = r.farm_steps;
    if (steps.length < 4 || steps.length > 6) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) {
      if (s.trim().length < 20 || s.trim().length > 600 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
      if (!s.includes('Cost:') || !s.includes('Time:')) return `${r.slug} has a farm step with no cost or time`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

/** The plan table: one story per family, written from the protocol's profile. */
interface PlanText {
  /** The main position, or null for the neutral position the exit curve implies. */
  main: ((p: Profile, name: string) => string) | null;
  /** The one action that keeps the position counted between snapshots. */
  maintain: (p: Profile, name: string) => string;
  /** The risk the exit step names. */
  risk: (p: Profile, name: string) => string;
}

const chainName = (p: Profile, n: string): string => (p.chain ?? `${n}'s main chain`);

const PLAN_TEXT: Record<string, PlanText> = {
  dex: {
    main: (p, n) => `Put $${p.capital} into ${n}'s deepest pool on ${chainName(p, n)} as a 50/50 pair (USDC against the pool's paired asset), check the fee tier and the ${p.band} size of the pool, and add a tight range so the capital stays at work.`,
    maintain: (p, n) => `Each week, swap once and rebalance once on ${n} in ${chainName(p, n)}, and collect fees.`,
    risk: (p, n) => `the impermanent loss of the pair against the fees ${n} paid you, and the pool's depth`,
  },
  lending: {
    main: (p, n) => `Supply $${p.capital} of USDC as a lender on ${n} in ${chainName(p, n)} and keep the receipt token in the same wallet; if a borrow market exists, borrow and immediately repay a small $${Math.max(10, Math.round(p.capital / 4))} so the wallet has activity on both sides.`,
    maintain: (p, n) => `Each week, supply a little more or borrow and repay a small amount on ${n} in ${chainName(p, n)}.`,
    risk: (p, n) => `the utilisation of ${n}'s markets and the liquidation threshold of any borrow`,
  },
  cdp: {
    main: (p, n) => `On ${chainName(p, n)}, supply the collateral ${n} accepts with $${p.capital} and mint its stable asset at a safe ratio (well above the minimum), then keep the minted asset in the same wallet.`,
    maintain: (p, n) => `Each week, adjust the ${n} position: mint a little more or repay part of the debt on ${chainName(p, n)}.`,
    risk: (p, n) => `the collateral ratio on ${n} and the price of the collateral against the debt`,
  },
  perpetuals: {
    main: (p, n) => `On ${chainName(p, n)}, deposit $${p.capital} of margin into ${n}, open equal long and short positions on the same market so the position qualifies while price risk stays near zero, and keep the margin above maintenance.`,
    maintain: (p, n) => `Each week, roll one leg of the ${n} hedge and close and reopen one position in ${chainName(p, n)}.`,
    risk: (p, n) => `the funding rates on both legs of ${n} and how close the margin is to the liquidation level`,
  },
  yield: {
    main: (p, n) => `On ${chainName(p, n)}, deposit $${p.capital} of the asset ${n}'s largest pool uses (a stablecoin, or the chain's native token) and keep the receipt or vault share in the same wallet.`,
    maintain: (p, n) => `Each week, claim or compound from ${n}, then make one small deposit or withdrawal on ${chainName(p, n)}.`,
    risk: (p, n) => `the fee and strategy behind ${n}'s vault and whether its yield comes only from a token that trades`,
  },
  rwa: {
    main: (p, n) => `On ${chainName(p, n)}, mint $${p.capital} of ${n}'s yield-bearing asset against the collateral it accepts, and read the redemption terms on its page before leaving the funds there.`,
    maintain: (p, n) => `Each week, roll the ${n} position and make one small mint or redeem on ${chainName(p, n)}.`,
    risk: (p, n) => `the issuer, redemption window and custody behind ${n}`,
  },
  prediction: {
    main: (p, n) => `Fund $${p.capital} of USDC into ${n} on ${chainName(p, n)}, place one small long-dated position in a market with a clear resolver, and keep the rest as dry powder for later markets.`,
    maintain: (p, n) => `Each week, place one small position in a new ${n} market on ${chainName(p, n)}.`,
    risk: (p, n) => `how ${n} resolves disputed markets and how long funds stay locked`,
  },
  insurance: {
    main: (p, n) => `Buy $${p.capital} of cover from ${n} on ${chainName(p, n)} for a position you already hold, and keep the policy, its expiry and its payout terms in the same wallet.`,
    maintain: (p, n) => `Each week, renew or extend one ${n} policy and review the claims process it publishes on ${chainName(p, n)}.`,
    risk: (p, n) => `the claim assessment behind ${n}'s cover and its expiry`,
  },
  curator: {
    main: (p, n) => `Deposit $${p.capital} of USDC into ${n}'s main vault on ${chainName(p, n)}; read the curator, the fee and the collateral the vault lends against, and pick the ${p.band} vault whose exit you could make quickly.`,
    maintain: (p, n) => `Each week, read ${n}'s vault allocation page and make one small deposit or withdrawal on ${chainName(p, n)}.`,
    risk: (p, n) => `who curates ${n}'s vault, what it lends against, and how you would wrap the position to leave`,
  },
  stablecoin: {
    main: (p, n) => `Mint or deposit $${p.capital} of ${n}'s stable asset on ${chainName(p, n)} by a route that keeps it fully backed, and use it in the protocol's own pool rather than another chain.`,
    maintain: (p, n) => `Each week, swap a small amount between ${n}'s stable asset and USDC on ${chainName(p, n)}.`,
    risk: (p, n) => `the backing of ${n}'s reserves and its peg on a second venue`,
  },
  options: {
    main: (p, n) => `On ${chainName(p, n)}, open one small covered option through ${n}: sell a call or put against collateral you hold, with a strike well away from the price.`,
    maintain: (p, n) => `Each week, close or roll one ${n} option and open a small new one at the same size on ${chainName(p, n)}.`,
    risk: (p, n) => `the settlement and margin rules of ${n} and every option's expiry`,
  },
  derivatives: {
    main: (p, n) => `On ${chainName(p, n)}, deposit $${p.capital} as collateral in ${n} and take one small position, with an opposite leg so the book stays close to delta-neutral.`,
    maintain: (p, n) => `Each week, rebalance or roll the ${n} book once and make one small add on ${chainName(p, n)}.`,
    risk: (p, n) => `the collateral and settlement rules of ${n} and what a gap in the market would do`,
  },
  basis: {
    main: (p, n) => `On ${chainName(p, n)}, deposit $${p.capital} into ${n}'s basis strategy, after reading which venues and assets hold the two legs.`,
    maintain: (p, n) => `Each week, read ${n}'s strategy page and make one small deposit or withdrawal on ${chainName(p, n)}.`,
    risk: (p, n) => `the venues and assets on both legs of ${n}'s basis trade`,
  },
  launchpad: {
    main: (p, n) => `On ${chainName(p, n)}, deposit $${p.capital} of USDC into ${n}'s pool and keep the position small enough that you could exit it the same day.`,
    maintain: (p, n) => `Each week, take one pool or ranking action on ${n} in ${chainName(p, n)} and withdraw or add a small amount.`,
    risk: (p, n) => `the lock-up and ranking rules of ${n}`,
  },
  chain: {
    main: (p, n) => `On ${n}, bridge $${p.capital} of USDC over and use it in at least two of its native applications, keeping a small gas balance of its own token.`,
    maintain: (p, n) => `Each week, transact once in a native ${n} application and keep the wallet's gas topped up.`,
    risk: (p, n) => `how ${n}'s bridge and sequencer work and how you would exit to a major chain`,
  },
  default: null,
};

/** A protocol's profile on the radar's own scale, from its figures and the snapshot's date. */
export function profileOf(p: SnapshotProtocol, age: number | null): Profile {
  const tvl = p.tvl_usd;
  return {
    category: p.category ?? '(none recorded)',
    chain: p.chains.length > 0 ? p.chains[0]! : null,
    chainList: p.chains,
    capital: capitalFor(tvl),
    hold: holdDaysFor(age),
    scale: tvl >= 5e9 ? 'huge' : tvl >= 1e9 ? 'large' : tvl >= 200e6 ? 'mid' : 'small',
    band: TVL_BAND_LABELS[tvlBand(tvl)]!,
  };
}

/**
 * The neutral main position: what the exit curve implies for a protocol without a category family of its
 * own. It is a deposit into the protocol's main product, never a slogan.
 */
export function impliedPosition(p: Profile, name: string): string {
  return `Put $${p.capital} of USDC into ${name}'s main paying product on ${chainName(p, name)}, read what that product holds, and keep its receipt in the same wallet.`;
}

/** The plan step list, from the protocol's profile: wallet, position, weekly action, hold, claim, exit. */
export function planSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const profile = profileOf(p, age);
  const text = PLAN_TEXT[planFamily(p.category)] ?? { main: null, maintain: (q, n) => `Each week, make one small deposit, swap or vote in ${n} on ${chainName(q, n)} so the position stays counted as active.`, risk: (q, n) => `what ${n} holds and the route out` };
  const name = p.name;
  const gas = profile.capital >= 150 ? 8 : 5;
  const main = text.main !== null ? text.main(profile, name) : impliedPosition(profile, name);
  return [
    {
      text: `Make a fresh wallet for ${name} alone on ${chainName(profile, name)}, add about $${gas} of the chain's own token for gas, and keep its seed phrase offline.`,
      cost: `$${gas} of gas money`,
      time: '10 minutes',
    },
    { text: main, cost: `$${profile.capital} of capital, plus about $${gas} of gas`, time: '20 to 30 minutes' },
    {
      text: text.maintain(profile, name),
      cost: `about $${Math.max(1, Math.round(gas / 2))} of gas a week`,
      time: '10 to 15 minutes a week',
    },
    {
      text: `Hold the position at least ${profile.hold} days${age !== null ? ` (${name} has run ${age} days with no token recorded)` : ''}, so it appears in more than one snapshot and in the protocol's own activity counts.`,
      cost: `the $${profile.capital} stays at risk`,
      time: `${profile.hold} days`,
    },
    {
      text: `Check ${name}'s own app and its official announcements for a points, rewards or token page, claim only from that page's link, and never sign a claim from a direct message.`,
      cost: 'nothing to check, never pay to claim',
      time: '10 minutes',
    },
    { text: exitStep(profile, name, text.risk(profile, name)), cost: `about $${gas} of gas, plus any exit fee`, time: '20 minutes' },
  ];
}

/** The exit step: the risk named, the order in which to leave, and the log a reader keeps. */
export function exitStep(p: Profile, name: string, risk: string): string {
  const order = p.scale === 'huge' ? 'in three parts a day apart' : p.scale === 'large' ? 'in two parts a day apart' : 'in one go';
  return `Before you unwind ${name}, weigh ${risk}; then withdraw ${order}, move the funds to a separate wallet, and log every date and cost.`;
}
