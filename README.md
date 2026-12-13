# Sharpest Six — selective momentum paper trader

![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/heruruben-hub/pump-fun-sharpest-6h-20261213/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/heruruben-hub/pump-fun-sharpest-6h-20261213/reward.svg)

Entry for the make.fun competition
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).
Paper trading only: the bot trades simulated SOL on a replay of pump.fun
bonding-curve data; nothing is traded for real.

## Strategy

`main.ts` (Node 22+, no dependencies; `vendor/makefun-bot.ts` is the kit SDK)
answers every batch with orders decided on that slot.

- **Main sleeve** — buys only coins that survived their first ~300 slots,
  hold 8–50 SOL of real reserve, and rose 22–55% over the last ~250 slots on
  broad buy flow (at least 2 SOL of buys, buys at least 2.5x sells, at least
  6 distinct buyers). Moves above +55% are treated as parabolic and skipped.
  Size is 0.10 SOL, capped by the harness order-size limit.
- **Exits** — +18% take-profit, −8% stop-loss, 8% trailing stop once up 5%,
  600-slot time stop, 900-slot cooldown before re-entering a coin.
- **Filler sleeve** — keeps the 20-coin round-trip guardrail safe: if
  round-tripped coins fall behind pace, it round-trips 0.012 SOL on a liquid,
  price-stable coin it has not round-tripped yet.
- **Risk brakes** — the main sleeve stops opening above +0.20 SOL estimated
  PnL (lock the win) and below −0.35 SOL (stay far from the drawdown limit).

The bot is deterministic: no clock, no randomness, ties broken by mint
address, so two runs produce identical action logs.

## Local check

On the kit's dev window (approximate local replay of the harness rules,
fees included), the bot finished near breakeven over the full 24h window
with 69 round-tripped coins and ~1.6% max drawdown; the four 6h quarters
ranged from about −0.065 to +0.058 SOL. That is a sanity check, not a
forecast: the final window is different data.

## License

MIT — see [LICENSE](LICENSE).
