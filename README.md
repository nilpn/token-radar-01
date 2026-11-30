# Token Radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/nilpn/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard)
[![Reward](https://make.fun/badge/token-radar-01/nilpn/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01)

Token Radar ranks protocols with no token on record using the bounty's sealed
snapshot. Each protocol has a valuation breakdown and a farm plan with cost,
time, and exit considerations. The dashboard runs offline.

## Run it

With Node.js 22 and the competition kit's `input/snapshot.json`:

```sh
node main.ts --input /path/to/snapshot.json --output ./out
```

Open `out/dashboard/index.html` in a browser. The same run writes the ranked
board and judging dossier to the output directory.
