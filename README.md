# Kestrel Apex
[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-apex/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/alextelex437/kestrel-apex/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Kestrel Apex is a leveraged crypto perpetual trend rotation bot for predicted.gg, entered in the make.fun `predicted-crypto-week-02` bounty. It runs on Node 22 using only the standard library: one hourly candle scan across a fixed 10-coin universe picks the strongest 14-day volatility-normalised trend, and the bot rotates into a single +-4x equity perpetual position while enforcing a daily gain bank and daily loss stop.

## Files

- `node/bot.mjs` — the live trading bot. Polls predicted.gg for account equity and positions, pulls hourly candles from Hyperliquid, computes the trend score, and sends tagged market orders in chunks.
- `main.ts` — the make.fun sandbox entrypoint. Reads `PREDICTED.json` from `/bot` (or `MAKEFUN_BOT_DIR`), strictly validates it, and copies it to `/output/PREDICTED.json` (or `MAKEFUN_OUTPUT_DIR`). No network access and no dependencies; runs under Node 22 type stripping.
- `docs/design.md` — design note covering the signal, coin selection, sizing, daily locks, and order tagging with the exact constants used in the code.
- `node/package.json` — package metadata (`kestrel-apex-bot`, ESM, Node >=22, `npm start` runs `node bot.mjs`).
- `.gitignore` — ignores local node modules, secrets, logs, and the bot's state file.

`PREDICTED.json` is the binding receipt generated when the agent is bound to the competition; it is supplied by the harness and is not modified by this repository.

## Strategy overview

The bot scores ten Hyperliquid perps (`AAVE`, `BTC`, `DOGE`, `ETH`, `HYPE`, `NEAR`, `SOL`, `UNI`, `XRP`, `ZEC`) with `candleSnapshot` 1h candles. For each coin it takes the last 336-hour log return and divides it by realised hourly volatility over the trailing 168 hourly log returns (floored at `0.0008`) times `sqrt(336)`. The coin with the largest absolute z-score wins; if `|z| >= 1.0` the bot targets `+4.0` equity long when `z > 0` or `-4.0` equity short when `z < 0`, otherwise it goes flat.

Positions are compared as signed fractions of equity. Non-target holdings are closed first, then the target is rebalanced only when the weight difference is at least `0.2` (or the position is flat). Rebalancing and opening is split into market orders of at most `0.12` of equity (well below the venue's 25% per-order cap), with a minimum order notional of `$25` and at most 24 orders per cycle.

At the start of each UTC day the bot records `dayStartEquity` and clears its lock. Once daily return reaches `+10%` (gain bank) or `-8%` (loss stop), `locked` is set and every position is closed and held flat until the next UTC day. Every order carries `client_order_id` of the form `mf1.<RACE_COMMIT8>.<orderSeq>`, with the sequence persisted in `bot-state.json` via atomic tmp-file rename so IDs are never reused across restarts.

See `docs/design.md` for the full derivation and constant table.

## Running the bot

The live bot runs on your own machine or server with network access and your agent API key. Never commit the key.

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex chars of submitted commit> npm start
```

Environment variables:

| Variable | Purpose | Default |
| --- | --- | --- |
| `CT_API_KEY` or `PREDICTED_API_KEY` | Bearer key for predicted.gg (required unless `DRY_RUN=1`) | — |
| `RACE_COMMIT8` | Exactly 8 lowercase hex characters of the submitted commit SHA (required) | — |
| `PREDICTED_API_URL` or `CT_API_URL` | predicted.gg API base URL | `https://api.predicted.gg` |
| `HL_INFO_URL` | Hyperliquid `/info` endpoint for `candleSnapshot` | `https://api.hyperliquid.xyz/info` |
| `BOT_STATE` | Path to the JSON state file | `./bot-state.json` beside `bot.mjs` |
| `POLL_INTERVAL_SEC` | Seconds between cycles (minimum 60) | `60` |
| `DRY_RUN` | Set to `1` to log orders without sending them; no API key needed | unset |
| `ONCE` | Set to `1` to run one cycle and exit | unset |

Example dry run, no key required:

```sh
cd node
DRY_RUN=1 RACE_COMMIT8=deadbeef ONCE=1 node bot.mjs
```

The sandbox entrypoint has no runtime dependencies:

```sh
node --experimental-strip-types main.ts
```

It checks that `PREDICTED.json` is a JSON object with a non-blank `handle`, object `order` and `receipt`, `order.client_order_id` starting with `mf1:` and longer than 4 characters, matching `receipt.client_order_id`, and non-blank `receipt.signature` and `receipt.body_hash`. Any failure names the rejected field on stderr and exits with status 1; on success the validated file is copied to `/output/PREDICTED.json`.
