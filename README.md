# Surge-rider — Pump.fun 6H Paper Bot Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/baon-creator/pumpfun-6h-surge-rider/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/baon-creator/pumpfun-6h-surge-rider/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds
are traded. Entry for the
[Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
on [make.fun](https://make.fun).

## Idea

Pump.fun curves move fast and fees are heavy (1.25% curve fees per side plus
105k lamports per transaction), so chasing every coin loses. This bot buys
one small stake per coin, only after the curve has proved real demand, and
exits on a fixed plan instead of hoping:

- **Entry — survivors only.** The coin must be at least 900 slots old
  (the bundled-launch burst and its dump are over), its real SOL reserves
  must clear 1 SOL, its price must be up 8% over creation but not past
  +120%, and the last 300 slots must show real inflow: at least 0.1 SOL
  net buys, at least 3 buy trades, at least 3 distinct buyers, no single
  wallet over 60% of the window's buy SOL, and buys at least 1.5x sells.
- **Exits — sell the whole position at +30%, stop at −5%.** No hoping:
  a tight stop cuts losers fast and the take-profit takes the whole
  position, because the rest of a winner usually dumps. Positions are
  also closed after 9000 slots (~60 min) at the latest.
- **Add-ons — scale into winners.** While a position is up 15% or more,
  real reserves clear 3 SOL, and fresh inflow still holds, up to two
  extra tranches of 0.03 SOL are added.
- **Determinism.** Every decision comes from the batch data and exact
  bigint ratio math. No clock, no randomness, no environment reads, so the
  two grading runs produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the strategy (`createStrategy`, `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, vendored
  byte for byte.

## Local check

With the competition kit unpacked:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see `LICENSE`.
