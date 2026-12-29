# Kestrel Apex design note

This note describes the live strategy implemented in `node/bot.mjs`, including the constants that govern it.

## Signal

Market data comes from a single Hyperliquid call per coin to `HL_INFO_URL` (`https://api.hyperliquid.xyz/info`) with `type: 'candleSnapshot'`, `interval: '1h'`, and `startTime: nowMs - (LOOKBACK_HOURS + VOL_WINDOW + 80) * 3600000`. Only closed candles (`T < nowMs`) are kept, sorted by `t` ascending; at least `LOOKBACK_HOURS + 2` and `VOL_WINDOW + 2` closed bars are required. Two freshness guards reject bad feeds: the newest close `T` must be within 3 hours of now, and no raw candle may carry a `T` more than one hour in the future.

With `LOOKBACK_HOURS = 336` (14 days) and `VOL_WINDOW = 168` (7 days of hourly log returns):

1. Convert closes to logs `logC`.
2. Compute the last 168 hourly log returns, their sample mean and sample variance (dividing by `count - 1`).
3. Floor realised hourly volatility at `MIN_HOURLY_VOL = 0.0008` to avoid dividing by a near-zero denominator during quiet periods.
4. Score `z = (logC[n-1] - logC[n-1-LOOKBACK_HOURS]) / (vol * sqrt(LOOKBACK_HOURS))`.

The numerator is a 14-day cumulative log move; dividing by the volatility of hourly moves scaled by `sqrt(336)` turns it into a volatility-normalised trend strength that is comparable across high-beta and low-beta coins. `HTTP_TIMEOUT_MS = 15000` bounds every HTTP request, and a bad coin is logged (`skip <coin>: <message>`) and dropped from that cycle rather than aborting the rest of the scan.

## Coin selection and target

`UNIVERSE = ['AAVE','BTC','DOGE','ETH','HYPE','NEAR','SOL','UNI','XRP','ZEC']`.

All successful finite scores are sorted by `|z|` descending. A position is taken only when `|z| >= Z_MIN = 1.0`; the best coin then gets `targetW = Math.sign(z) * GROSS_TARGET` with `GROSS_TARGET = 4.0`, i.e. +4x equity long for a positive trend or -4x equity short for a negative trend. Below `Z_MIN`, or when no coin has valid data, `targetW = 0` and the bot flattens. Only one coin is ever held, which keeps the trend bet concentrated and avoids correlated multi-coin exposure.

Positions from `GET /v1/positions` are mapped by coin ticker (the upper-case part before the first dash of the symbol, e.g. `BTC` for `BTC-PERP.HYPERLIQUID`) to `{symbol, qty, qtyText, weight}` for non-zero quantities, where `weight` is the signed fraction of equity (for example `-0.045` is a short worth 4.5% of equity). Symbols outside the target are always closed. If the target is held with the opposite sign to `targetW`, that position is closed before adding new exposure.

`REBALANCE_BAND = 0.2` suppresses small adjustments: when a position already exists and `|targetW - curW| < 0.2`, the cycle skips rebalancing. A flat target (`targetW === 0`) instead closes every open holding.

## Leverage sizing and chunked order building

The desired notional change is `delta * equity`, where `delta = targetW - curW` is a signed weight change (e.g. going from flat to `+4.0` on `$1000` equity means `$4000` of buys). Rather than sending one large market order, the bot loops while `Math.abs(remaining) >= MIN_TRADE_USD = 25` and fewer than `MAX_ORDERS_PER_CYCLE = 24` orders have been sent in the cycle:

- `chunk = Math.min(Math.abs(remaining), MAX_CHUNK_FRAC * equity)` with `MAX_CHUNK_FRAC = 0.24`, keeping every single order below the venue's 25% per-order cap.
- `fiveSig(chunk)` rounds the chunk to five significant figures and returns a plain decimal string for the `notional` field; if that string is below `$25`, the loop stops.
- `side` is `buy` when `remaining > 0`, otherwise `sell`, and `remaining` is reduced by the signed amount actually sent.

So a full 4x entry takes roughly 17 orders at 24% of equity each (`4 / 0.24 ≈ 16.7`), which spreads market impact and stays within per-order and per-cycle limits. Closing orders use the exact absolute `qtyText` of the position with `qty`, not `notional`, so the full holding is liquidated.

Every order includes `asset_class: 'crypto'`, `type: 'market'`, `time_in_force: 'gtc'`, plus `symbol`, `side`, and either `notional` or `qty`. Polling defaults to `POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 60))`: the bot wakes once a minute, so an open position is topped up or cut quickly, while the hourly candle scores are cached per UTC hour (`signalCache.hourKey`) and refetched only when the hour rolls over.

The venue refuses orders that exceed a per-minute volume cap: orders to buy one market count together for a minute and are capped at 10% of that market's traded volume over the previous minute (or the size resting in the order book, whichever is larger). At four times equity a single minute can therefore only build part of the position, and a `volume_cap` refusal is logged and left for the next minute's cycle to retry. Because `REBALANCE_BAND = 0.2` compares the current signed weight with the 4.0 target, every minute's cycle keeps buying chunks of at most `MAX_CHUNK_FRAC = 0.24` of equity until the whole target is filled; the same logic unwinds a closed position over as many minutes as the cap requires.

## Daily gain bank and daily loss stop

`dayKey = Math.floor(nowMs / 86400000)` defines the UTC day. When `state.dayKey !== dayKey`, the bot sets `state.dayKey`, `state.dayStartEquity = equity`, and `state.locked = false`; a missing or non-positive `dayStartEquity` is reset to current equity. It then computes `dayReturn = equity / state.dayStartEquity - 1`.

- `BANK_FRAC = 0.10`: reaching `+10%` on the day locks in the gain.
- `STOP_FRAC = 0.08`: reaching `-8%` on the day stops the loss.

When either threshold is hit and the day is not already locked, `state.locked = true` is logged (`day lock: return <pct> (bank or stop)`). While locked, `targetW` is forced to `0` and all positions are closed, so the bot stays flat for the rest of that UTC day. The lock lifts automatically at the next UTC day rollover, when `dayStartEquity` is re-anchored to the equity actually banked. This protects the score's penalty on daily drawdowns and volatile equity curves while letting a winning day compound into the next day's base.

## Order tagging and state durability

State lives in `BOT_STATE` or `./bot-state.json` beside the module and holds `orderSeq` (int >= 0), `dayKey` (int or -1), `dayStartEquity` (number or 0), and `locked` (boolean). `saveState` writes to a `<path>.tmp` file and atomically renames it into place.

Each order receives `client_order_id = mf1.<commit8>.<state.orderSeq>`, where `commit8` comes from `RACE_COMMIT8` (validated as eight lowercase hex characters) and `orderSeq` is incremented and persisted *before* the order is sent. That means a crash or restart never reuses a client order ID, and every live fill is tagged for repo-to-tape attribution. `DRY_RUN=1` logs the full order JSON (`DRY ...`) without sending anything and works without an API key; otherwise `CT_API_KEY` or `PREDICTED_API_KEY` is required. The main loop catches per-cycle errors and logs `cycle error: <message>` rather than terminating, then sleeps for `POLL_SEC` seconds (or exits after one cycle when `ONCE=1`).
