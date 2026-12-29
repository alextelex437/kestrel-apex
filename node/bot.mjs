// Kestrel Apex — leveraged crypto perpetual trend rotation bot for predicted.gg (make.fun bounty predicted-crypto-week-02). Node 22, stdlib only.

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL_INFO_URL = process.env.HL_INFO_URL || 'https://api.hyperliquid.xyz/info';
const UNIVERSE = ['AAVE', 'BTC', 'DOGE', 'ETH', 'HYPE', 'NEAR', 'SOL', 'UNI', 'XRP', 'ZEC'];
const symbolFor = (coin) => `${coin}-PERP.HYPERLIQUID`;
const LOOKBACK_HOURS = 336; // 14-day log return
const VOL_WINDOW = 168; // hourly returns used for realised volatility
const MIN_HOURLY_VOL = 0.0008;
const Z_MIN = 1.0; // minimum |z| to hold any position
const GROSS_TARGET = 4.0; // signed equity multiple when the signal qualifies; long if z>0, short if z<0
const BANK_FRAC = 0.10; // daily gain bank, UTC day
const STOP_FRAC = 0.08; // daily loss stop, UTC day
const MAX_CHUNK_FRAC = 0.24; // one order is at most 24% of equity: stays under the venue's 25% per-order cap
const MIN_TRADE_USD = 25;
const MAX_ORDERS_PER_CYCLE = 24;
const REBALANCE_BAND = 0.2; // only rebalance the held coin when |target - current| weight is at least this
const HTTP_TIMEOUT_MS = 15000;
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC || 60));

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

function fiveSig(x) {
  if (!Number.isFinite(x) || x === 0) return '0';
  const sign = x < 0 ? '-' : '';
  const abs = Math.abs(x);
  const rounded = Number(abs.toPrecision(5));
  if (!Number.isFinite(rounded) || rounded === 0) return '0';
  const magnitude = Math.floor(Math.log10(Math.abs(rounded)));
  const decimals = Math.max(0, 4 - magnitude);
  return sign + rounded.toFixed(decimals);
}

async function fetchJson(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    const path = new URL(url).pathname;
    throw new Error(`HTTP ${res.status} from ${path}: ${text.slice(0, 400)}`);
  }
  if (!text) return null;
  return JSON.parse(text);
}

function makeClient(apiKey) {
  const authHeaders = {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  };
  return {
    async account() {
      return fetchJson(`${API_BASE}/v1/account`, { headers: authHeaders });
    },
    async positions() {
      return fetchJson(`${API_BASE}/v1/positions`, { headers: authHeaders });
    },
    async order(payload) {
      return fetchJson(`${API_BASE}/v1/orders`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
    },
  };
}

async function hourlyCloses(coin, nowMs) {
  const startTime = nowMs - (LOOKBACK_HOURS + VOL_WINDOW + 80) * 3600000;
  const doc = await fetchJson(HL_INFO_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime },
    }),
  });
  const candles = Array.isArray(doc) ? doc : [];
  for (const c of candles) {
    const tClose = Number(c?.T);
    if (Number.isFinite(tClose) && tClose > nowMs + 3600000) {
      throw new Error(`${coin}: candle close time is more than 1 hour ahead of now`);
    }
  }
  const closed = candles
    .filter((c) => Number(c?.T) < nowMs)
    .sort((a, b) => Number(a.t) - Number(b.t));
  if (closed.length < LOOKBACK_HOURS + 2 || closed.length < VOL_WINDOW + 2) {
    throw new Error(`${coin}: insufficient closed candles (${closed.length})`);
  }
  const lastT = Number(closed[closed.length - 1].T);
  if (!Number.isFinite(lastT) || lastT < nowMs - 3 * 3600000) {
    throw new Error(`${coin}: newest close is stale (${lastT})`);
  }
  return closed.map((c) => {
    const px = Number(c.c);
    if (!Number.isFinite(px) || px <= 0) throw new Error(`${coin}: invalid close price`);
    return px;
  });
}

function trendScore(closes) {
  if (!Array.isArray(closes) || closes.length < LOOKBACK_HOURS + 2 || closes.length < VOL_WINDOW + 2) {
    return NaN;
  }
  const logC = closes.map((p) => Math.log(p));
  const n = logC.length;
  const returns = [];
  for (let i = n - VOL_WINDOW; i < n; i += 1) {
    returns.push(logC[i] - logC[i - 1]);
  }
  if (returns.length < 2) return NaN;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  let ss = 0;
  for (const r of returns) {
    const d = r - mean;
    ss += d * d;
  }
  const variance = ss / (returns.length - 1);
  const vol = Math.max(Math.sqrt(variance), MIN_HOURLY_VOL);
  const z = (logC[n - 1] - logC[n - 1 - LOOKBACK_HOURS]) / (vol * Math.sqrt(LOOKBACK_HOURS));
  return Number.isFinite(z) ? z : NaN;
}

function heldBySymbol(positionsDoc, equity) {
  const items = Array.isArray(positionsDoc?.items) ? positionsDoc.items : Array.isArray(positionsDoc) ? positionsDoc : [];
  const out = new Map();
  for (const p of items) {
    const symbol = String(p?.symbol || '').trim().toUpperCase();
    if (!symbol) continue;
    const qty = Number(p?.qty ?? 0);
    if (!Number.isFinite(qty) || qty === 0) continue;
    // Venues usually report a signed weight or notional; fall back to mark price when needed.
    let weight = Number(p?.weight);
    if (!Number.isFinite(weight)) {
      const notional = Number(p?.notional ?? p?.position_value ?? p?.value);
      const mark = Number(p?.markPx ?? p?.mark_price ?? p?.price);
      if (Number.isFinite(notional)) weight = notional / equity;
      else if (Number.isFinite(mark)) weight = (qty * mark) / equity;
      else weight = 0;
    }
    // Keys are coin tickers (the part before the first dash), e.g. BTC for BTC-PERP.HYPERLIQUID.
    const coin = symbol.split('-')[0];
    out.set(coin, {
      symbol,
      qty,
      qtyText: String(p?.qty ?? '0'),
      weight,
    });
  }
  return out;
}

function loadState(path) {
  const fresh = { orderSeq: 0, dayKey: -1, dayStartEquity: 0, locked: false };
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fresh;
    const orderSeq = Number(parsed.orderSeq);
    const dayKey = Number(parsed.dayKey);
    const dayStartEquity = Number(parsed.dayStartEquity);
    return {
      orderSeq: Number.isInteger(orderSeq) && orderSeq >= 0 ? orderSeq : 0,
      dayKey: Number.isInteger(dayKey) ? dayKey : -1,
      dayStartEquity: Number.isFinite(dayStartEquity) && dayStartEquity > 0 ? dayStartEquity : 0,
      locked: Boolean(parsed.locked),
    };
  } catch {
    return fresh;
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  const payload = JSON.stringify({
    orderSeq: Number.isInteger(state.orderSeq) && state.orderSeq >= 0 ? state.orderSeq : 0,
    dayKey: Number.isInteger(state.dayKey) ? state.dayKey : -1,
    dayStartEquity: Number.isFinite(state.dayStartEquity) ? state.dayStartEquity : 0,
    locked: Boolean(state.locked),
  });
  writeFileSync(tmp, payload + '\n', 'utf8');
  renameSync(tmp, path);
}

async function tradeCycle({ client, state, statePath, commit8, log, dryRun, signalCache }) {
  const nowMs = Date.now();
  const dayKey = Math.floor(nowMs / 86400000);

  const acct = await client.account();
  const equity = Number(acct?.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`account equity unavailable or non-positive: ${acct?.equity}`);
  }

  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    state.locked = false;
  }
  if (!Number.isFinite(state.dayStartEquity) || state.dayStartEquity <= 0) {
    state.dayStartEquity = equity;
  }
  saveState(statePath, state);

  const dayReturn = equity / state.dayStartEquity - 1;
  if (!state.locked && (dayReturn >= BANK_FRAC || dayReturn <= -STOP_FRAC)) {
    state.locked = true;
    const pct = (dayReturn * 100).toFixed(2);
    log(`day lock: return ${pct}% (bank or stop)`);
  }
  saveState(statePath, state);

  const held = heldBySymbol(await client.positions(), equity);

  // Hourly candles only change once an hour: reuse the previous scores within the same UTC hour.
  const hourKey = Math.floor(nowMs / 3600000);
  if (!signalCache || signalCache.hourKey !== hourKey || !Array.isArray(signalCache.scores)) {
    const fresh = [];
    for (const coin of UNIVERSE) {
      try {
        const closes = await hourlyCloses(coin, nowMs);
        const z = trendScore(closes);
        if (Number.isFinite(z)) fresh.push({ coin, z });
      } catch (err) {
        log(`skip ${coin}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (signalCache && fresh.length > 0) {
      signalCache.hourKey = hourKey;
      signalCache.scores = fresh;
    }
    var scores = fresh;
  } else {
    var scores = signalCache.scores;
  }
  scores.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  const best = scores[0] ?? null;

  let targetCoin = null;
  let targetW = 0;
  if (best && Math.abs(best.z) >= Z_MIN) {
    targetCoin = best.coin;
    targetW = Math.sign(best.z) * GROSS_TARGET;
  }
  if (state.locked || !targetCoin) {
    targetW = 0;
    targetCoin = null;
  }
  const bestZ = best ? best.z.toFixed(3) : 'na';
  const cycleLog = () => {
    const pct = (dayReturn * 100).toFixed(2);
    log(`cycle equity=${equity.toFixed(2)} day=${pct}% locked=${state.locked} coin=${targetCoin ?? 'flat'} z=${bestZ}`);
  };

  let ordersSent = 0;

  async function sendOrder(payload) {
    if (ordersSent >= MAX_ORDERS_PER_CYCLE) return false;
    const id = `mf1.${commit8}.${state.orderSeq}`;
    state.orderSeq += 1;
    saveState(statePath, state);
    const full = {
      client_order_id: id,
      asset_class: 'crypto',
      type: 'market',
      time_in_force: 'gtc',
      ...payload,
    };
    ordersSent += 1;
    if (dryRun) {
      log(`DRY ${JSON.stringify(full)}`);
      return true;
    }
    try {
      const resp = await client.order(full);
      const status = resp?.order?.status ?? resp?.status ?? 'accepted';
      log(`order ${id} ${full.symbol} ${full.side} ${full.notional ?? full.qty ?? ''} -> ${status}`);
      return true;
    } catch (err) {
      log(`order ${id} FAILED ${full.symbol} ${full.side}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  async function closePosition(pos) {
    const side = pos.qty > 0 ? 'sell' : 'buy';
    const qty = pos.qtyText.replace('-', '');
    if (!qty || Number(qty) === 0) return;
    await sendOrder({ symbol: pos.symbol, side, qty });
  }

  if (targetW === 0) {
    for (const pos of held.values()) {
      await closePosition(pos);
    }
    cycleLog();
    return;
  }

  for (const [coin, pos] of held.entries()) {
    if (coin !== targetCoin) {
      await closePosition(pos);
    }
  }

  const pos = held.get(targetCoin) || null;
  let curW = pos ? pos.weight : 0;
  if (pos && ((curW > 0 && targetW < 0) || (curW < 0 && targetW > 0) || targetW === 0)) {
    await closePosition(pos);
    curW = 0;
  }

  const delta = targetW - curW;
  if ((Math.abs(delta) < REBALANCE_BAND && (curW !== 0 || targetW === 0)) || delta === 0) {
    cycleLog();
    return;
  }

  let remaining = delta * equity;
  while (Math.abs(remaining) >= MIN_TRADE_USD && ordersSent < MAX_ORDERS_PER_CYCLE) {
    const chunk = Math.min(Math.abs(remaining), MAX_CHUNK_FRAC * equity);
    const str = fiveSig(chunk);
    if (Number(str) < MIN_TRADE_USD) break;
    const side = remaining > 0 ? 'buy' : 'sell';
    const ok = await sendOrder({ symbol: symbolFor(targetCoin), side, notional: str });
    if (!ok && !dryRun) break;
    remaining -= Math.sign(remaining) * Number(str);
  }

  cycleLog();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeLog() {
  return (msg) => {
    const ts = new Date().toISOString();
    console.log(`[${ts}] ${msg}`);
  };
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = (process.env.CT_API_KEY || process.env.PREDICTED_API_KEY || '').trim();
  if (!dryRun && !apiKey) {
    throw new Error('Missing required environment variable: CT_API_KEY or PREDICTED_API_KEY (set DRY_RUN=1 to run without a key)');
  }

  const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters from your submitted commit SHA');
  }

  const statePath = process.env.BOT_STATE || fileURLToPath(new URL('./bot-state.json', import.meta.url));
  const state = loadState(statePath);
  const client = makeClient(apiKey);
  const log = makeLog();

  log(`Kestrel Apex starting (api=${API_BASE}, commit8=${commit8}, dryRun=${dryRun}, pollSec=${POLL_SEC}, state=${statePath})`);

  const runOnce = process.env.ONCE === '1';
  const signalCache = { hourKey: -1, scores: null };
  while (true) {
    try {
      await tradeCycle({ client, state, statePath, commit8, log, dryRun, signalCache });
    } catch (err) {
      log(`cycle error: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (runOnce) return;
    await sleep(POLL_SEC * 1000);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
