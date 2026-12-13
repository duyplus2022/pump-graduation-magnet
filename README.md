# pump-graduation-magnet

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/duyplus2022/pump-graduation-magnet/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/duyplus2022/pump-graduation-magnet/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the pump.fun replay (agent-fun/replay/v2) that trades
the launch burst: coins whose real SOL reserve rockets past 25 SOL within
their first 75 slots, with low sell share, tend to be the ones that graduate.
It buys that burst in stages, pyramids while the reserve keeps printing new
highs, and exits on stalls, distribution flow, trailing stops or just before
graduation. Small breadth probes on younger bursts keep the book rotating.
Everything is slot-based and deterministic — two runs of the same data
produce byte-identical action logs.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=duy-lam&utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
