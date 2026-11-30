# Token Radar model card: radar-2-fit

One value model, fitted on the sealed network snapshot, scores every protocol that records no token.
No protocol name is special cased and no row is hand picked. `lib/model.ts` is the only place the
arithmetic lives; `board.json` carries its results and `data.js` carries the same figures to the page.

## Calibration set

Every protocol with a market cap above zero and a TVL above zero is a peer. In this snapshot that is
128 protocols (95 with a known listing date). A protocol with no listing date takes the peers' median
age, and one with no seven day change the peers' median change; both are flagged on any row that
inherits them. Records with a market cap of zero or below (17 here) cannot carry a multiple and are
left out.

## The fit

Ordinary least squares on the log market cap multiple, with every column standardised so the design
stays well conditioned:

    log10(mcap / tvl) = b0 + b_tvl log10(tvl) + b_growth growth + b_age ln(1 + age) + b_cat class

The class column is +1 for token heavy categories (DEXs, lending, CDP, perps, yield, RWA, prediction,
insurance, curators and the like), -1 for token light ones (bridges, CEXs, liquid staking, chains) and
0 for the rest. The fitted coefficients, R squared and the five fold cross validation error are written
to `data.js` on every run and stated on the page; the dashboard never recomputes them.

## From a fitted multiple to an implied value

    pred     = tvl x the fitted multiple at this TVL and class
    growth   = exp(clamped b_growth x change_7d)        against the peer at 0 percent growth
    maturity = exp(clamped b_age x (ln(1+age) - mean))  against the mean age peer
    discount = the pre token discount (below)
    odds     = the Laplace smoothed launch odds (below)
    implied  = max(1, round(pred x growth x maturity x discount x odds))

The growth and maturity lifts are each clamped to a natural log range of plus or minus 0.9, so one
week's move cannot swing a whole multiple. The three factors multiply back to the fitted peer multiple.

## The pre token discount

The discount is the 25th percentile of the multiples of the smallest TVL half of the live peers (64
peers), restated twice from the same snapshot: from that cohort's median growth to a peer at 0 percent
growth, and by the accumulated token lift, which is how much likelier a protocol in the top TVL decade
records a token than the field as a whole. Live peers already trade, so their multiple overstates what a
protocol with no token might be worth; the low quantile takes the tail where the protocol's own asset
carries the least of its TVL.

## Launch odds

For each category and decade of TVL, the share of protocols that record a token, Laplace smoothed with
one pseudo count. A protocol in a cell of its own takes the cell's share. A category with no cell in its
decade takes its share pooled over all decades, times the decade's tilt over the prior. Each row reports
the share, the live and pre token counts behind it, and which of the two routes it took.

## Screening

Every watchlist slug is ranked, and the strongest eligible protocols below the floor fill the board. A
protocol is kept out when it is a bridge, canonical bridge, cross chain bridge, liquid staking, liquid
restaking, restaked BTC or CEX; when its name ends in a version marker, carries a whole word wrapped,
staked or staking, or begins with an exchange's name. Live token protocols never enter the board.

## Confidence

Each row scores 0 to 100 from what is missing (a seven day change, a listing date, a category) and how
many peers stand behind it; its notes list what was imputed.

## Limitations

- The fit explains only about a fifth of the variance in log market cap. A held out peer is typically
  within a factor of five of its true multiple: implied value is a rough scale, never a price.
- The fitted growth coefficient is negative. In this snapshot peers that fell over seven days traded at
  higher multiples (some of them at zero market cap, excluded here). That is a fact about these peers,
  not a rule about token launches.
- Implied value asks what a token would be worth if the protocol's record stayed as it is. It says
  nothing about whether or when a token is issued.
- TVL dominates the ranking: the growth and age factors move a row by about half to two and a half
  times, while TVL spans more than two decades.
