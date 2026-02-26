import fetch from 'node-fetch';

const BASE = 'https://www.okx.com/api/v5';
const BITMEX_BASE = 'https://www.bitmex.com/api/v1';

// ── Types ──────────────────────────────────────────────────────────────────
export interface Instrument {
  instId: string;
  expTime: string;
  stk: string;
  optType: string; // 'C' | 'P'
}

export interface Ticker {
  instId: string;
  bidPx: string;
  askPx: string;
  last: string;
  markPx: string;
  markVol: string;
}

export interface CollectedData {
  btcSpot: number;
  btcAtmStrike: number;
  btcAtmPrem: number;
  btcOtmCallStrike: number;
  btcOtmCallPrice: number;
  btcOtmPutStrike: number;
  btcOtmPutPrice: number;
  btcOtmPrem: number;
  btcIv: number;
  btcRv: number;

  ethSpot: number;
  ethAtmStrike: number;
  ethAtmPrem: number;
  ethOtmCallStrike: number;
  ethOtmCallPrice: number;
  ethOtmPutStrike: number;
  ethOtmPutPrice: number;
  ethOtmPrem: number;
  ethIv: number;
  ethRv: number;

  bvol24h: number;
}

// ── Helpers ────────────────────────────────────────────────────────────────
async function get(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'User-Agent': 'okx-sentinel-bot/1.0' } });
  return res.json();
}

function midPrice(t: Ticker): number {
  const bid = parseFloat(t.bidPx || '0');
  const ask = parseFloat(t.askPx || '0');
  const mark = parseFloat(t.markPx || '0');
  const last = parseFloat(t.last || '0');
  if (bid > 0 && ask > 0) return (bid + ask) / 2;
  if (mark > 0) return mark;
  return last;
}

function nearest(target: number, strikes: number[]): number {
  return strikes.reduce((p, c) => Math.abs(c - target) < Math.abs(p - target) ? c : p);
}

// ── Black-Scholes IV ───────────────────────────────────────────────────────
function normalCDF(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.7814779 + t * (-1.821256 + t * 1.3302744))));
  return x > 0 ? 1 - p : p;
}

function bsPrice(S: number, K: number, T: number, sigma: number, type: 'C' | 'P'): number {
  if (T <= 0 || sigma <= 0) return Math.max(0, type === 'C' ? S - K : K - S);
  const d1 = (Math.log(S / K) + 0.5 * sigma * sigma * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  if (type === 'C') return S * normalCDF(d1) - K * normalCDF(d2);
  return K * normalCDF(-d2) - S * normalCDF(-d1);
}

function impliedVol(priceUsd: number, S: number, K: number, T: number, type: 'C' | 'P'): number {
  if (priceUsd <= 0 || T <= 0) return 0;
  let lo = 0.001, hi = 5.0;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (bsPrice(S, K, T, mid, type) > priceUsd) hi = mid; else lo = mid;
    if (hi - lo < 1e-5) break;
  }
  return (lo + hi) / 2;
}

function yearsToExpiry(expTimeMs: string): number {
  const ms = Math.max(0, parseInt(expTimeMs) - Date.now());
  return ms / (1000 * 60 * 60 * 24 * 365);
}

// ── RV from index candles ──────────────────────────────────────────────────
async function fetchRV(asset: 'BTC' | 'ETH'): Promise<number> {
  try {
    const data = await get(`${BASE}/market/index-candles?instId=${asset}-USD&bar=1m&limit=100`);
    const prices: number[] = (data.data || []).map((c: string[]) => parseFloat(c[4]));
    if (prices.length < 2) return 0;
    const returns = prices.slice(1).map((p, i) => Math.log(p / prices[i]));
    const variance = returns.reduce((s, r) => s + r * r, 0) / returns.length;
    return Math.sqrt(variance * 365 * 24 * 60);
  } catch { return 0; }
}

// ── BVOL24H from BitMEX ────────────────────────────────────────────────────
async function fetchBvol24h(): Promise<number> {
  try {
    const data = await get(`${BITMEX_BASE}/instrument?symbol=.BVOL24H&count=1&columns=lastPrice`);
    if (data && data[0]) return data[0].lastPrice || 0;
    return 0;
  } catch { return 0; }
}

// ── Main collector ─────────────────────────────────────────────────────────
async function collectAsset(asset: 'BTC' | 'ETH', spot: number): Promise<{
  atmStrike: number; atmPrem: number;
  otmCallStrike: number; otmCallPrice: number;
  otmPutStrike: number; otmPutPrice: number;
  otmPrem: number; iv: number; rv: number;
}> {
  const OTM_OFFSET = asset === 'BTC' ? 1500 : 100;
  const zero = { atmStrike: 0, atmPrem: 0, otmCallStrike: 0, otmCallPrice: 0, otmPutStrike: 0, otmPutPrice: 0, otmPrem: 0, iv: 0, rv: 0 };

  try {
    // Fetch instruments
    const instData = await get(`${BASE}/public/instruments?instType=OPTION&uly=${asset}-USD`);
    if (instData.code !== '0' || !instData.data?.length) return zero;

    const instruments: Instrument[] = instData.data.map((i: any) => ({
      instId: i.instId, expTime: i.expTime, stk: i.stk, optType: i.optType.toUpperCase()
    }));

    // Pick nearest expiry
    const expiries = [...new Set(instruments.map(i => i.expTime))].sort();
    const expiry = expiries[0];
    const expInst = instruments.filter(i => i.expTime === expiry);
    const strikes = [...new Set(expInst.map(i => parseFloat(i.stk)))].sort((a, b) => a - b);

    const atmStrike = nearest(spot, strikes);
    const otmCallStrike = nearest(atmStrike + OTM_OFFSET, strikes);
    const otmPutStrike  = nearest(atmStrike - OTM_OFFSET, strikes);

    const legs = [
      expInst.find(i => parseFloat(i.stk) === atmStrike     && i.optType === 'C'),
      expInst.find(i => parseFloat(i.stk) === atmStrike     && i.optType === 'P'),
      expInst.find(i => parseFloat(i.stk) === otmCallStrike && i.optType === 'C'),
      expInst.find(i => parseFloat(i.stk) === otmPutStrike  && i.optType === 'P'),
    ].filter(Boolean) as Instrument[];

    if (!legs.length) return zero;

    // Fetch all tickers in one batch call
    const ids = legs.map(l => l.instId).join(',');
    const tickData = await get(`${BASE}/market/tickers?instType=OPTION&instFamily=${asset}-USD-OPTION`);
    const tickerMap: Record<string, Ticker> = {};
    if (tickData.data) {
      tickData.data.forEach((t: Ticker) => { tickerMap[t.instId] = t; });
    }

    const getTicker = async (instId: string): Promise<Ticker | null> => {
      if (tickerMap[instId]) return tickerMap[instId];
      // fallback single
      try {
        const d = await get(`${BASE}/market/ticker?instId=${instId}`);
        return d.data?.[0] || null;
      } catch { return null; }
    };

    const [atmC, atmP, otmC, otmP] = await Promise.all(legs.map(l => getTicker(l.instId)));

    const atmCallPrice = atmC ? midPrice(atmC) * spot : 0;
    const atmPutPrice  = atmP ? midPrice(atmP) * spot : 0;
    const otmCallPrice = otmC ? midPrice(otmC) * spot : 0;
    const otmPutPrice  = otmP ? midPrice(otmP) * spot : 0;

    const atmPrem = atmCallPrice + atmPutPrice;
    const otmPrem = otmCallPrice + otmPutPrice;

    // IV from ATM average
    const T = yearsToExpiry(expiry);
    const ivC = impliedVol(atmCallPrice, spot, atmStrike, T, 'C');
    const ivP = impliedVol(atmPutPrice,  spot, atmStrike, T, 'P');
    const iv  = ivC > 0 && ivP > 0 ? (ivC + ivP) / 2 : Math.max(ivC, ivP);

    const rv = await fetchRV(asset);

    return { atmStrike, atmPrem, otmCallStrike, otmCallPrice, otmPutStrike, otmPutPrice, otmPrem, iv, rv };
  } catch (e) {
    console.error(`[OKX] ${asset} collect error:`, e);
    return zero;
  }
}

// ── Index prices ───────────────────────────────────────────────────────────
async function fetchSpot(asset: 'BTC' | 'ETH'): Promise<number> {
  try {
    const data = await get(`${BASE}/market/index-tickers?instId=${asset}-USD`);
    return parseFloat(data.data?.[0]?.idxPx || '0');
  } catch { return 0; }
}

// ── Public API ─────────────────────────────────────────────────────────────
export async function collectAll(): Promise<CollectedData | null> {
  try {
    const [btcSpot, ethSpot, bvol24h] = await Promise.all([
      fetchSpot('BTC'),
      fetchSpot('ETH'),
      fetchBvol24h(),
    ]);

    if (btcSpot <= 0) {
      console.error('[OKX] Could not fetch spot prices');
      return null;
    }

    const [btc, eth] = await Promise.all([
      collectAsset('BTC', btcSpot),
      collectAsset('ETH', ethSpot),
    ]);

    return {
      btcSpot, btcAtmStrike: btc.atmStrike, btcAtmPrem: btc.atmPrem,
      btcOtmCallStrike: btc.otmCallStrike, btcOtmCallPrice: btc.otmCallPrice,
      btcOtmPutStrike: btc.otmPutStrike,   btcOtmPutPrice: btc.otmPutPrice,
      btcOtmPrem: btc.otmPrem, btcIv: btc.iv, btcRv: btc.rv,
      ethSpot, ethAtmStrike: eth.atmStrike, ethAtmPrem: eth.atmPrem,
      ethOtmCallStrike: eth.otmCallStrike, ethOtmCallPrice: eth.otmCallPrice,
      ethOtmPutStrike: eth.otmPutStrike,   ethOtmPutPrice: eth.otmPutPrice,
      ethOtmPrem: eth.otmPrem, ethIv: eth.iv, ethRv: eth.rv,
      bvol24h,
    };
  } catch (e) {
    console.error('[OKX] collectAll error:', e);
    return null;
  }
}

// ── Fetch specific OTM strangle by delta offset or exact strikes ───────────
export async function collectDeltaStrangle(
  asset: 'BTC' | 'ETH',
  spot: number,
  offset: number,
  exactCallStrike?: number,
  exactPutStrike?: number
): Promise<{ callStrike: number; callPrem: number; putStrike: number; putPrem: number }> {
  const zero = { callStrike: 0, callPrem: 0, putStrike: 0, putPrem: 0 };
  try {
    const instData = await get(`${BASE}/public/instruments?instType=OPTION&uly=${asset}-USD`);
    if (instData.code !== '0' || !instData.data?.length) return zero;

    const instruments: Instrument[] = instData.data.map((i: any) => ({
      instId: i.instId, expTime: i.expTime, stk: i.stk, optType: i.optType.toUpperCase()
    }));

    const expiry  = [...new Set(instruments.map(i => i.expTime))].sort()[0];
    const expInst = instruments.filter(i => i.expTime === expiry);
    const strikes = [...new Set(expInst.map(i => parseFloat(i.stk)))].sort((a, b) => a - b);

    const callStrike = exactCallStrike ?? nearest(spot + offset, strikes);
    const putStrike  = exactPutStrike  ?? nearest(spot - offset, strikes);

    const callInst = expInst.find(i => parseFloat(i.stk) === callStrike && i.optType === 'C');
    const putInst  = expInst.find(i => parseFloat(i.stk) === putStrike  && i.optType === 'P');
    if (!callInst || !putInst) return { callStrike, callPrem: 0, putStrike, putPrem: 0 };

    const [callTicker, putTicker] = await Promise.all([
      get(`${BASE}/market/ticker?instId=${callInst.instId}`),
      get(`${BASE}/market/ticker?instId=${putInst.instId}`),
    ]);

    const callT = callTicker.data?.[0];
    const putT  = putTicker.data?.[0];
    const refSpot = spot > 0 ? spot : callStrike; // fallback

    const callPrem = callT ? midPrice(callT) * refSpot : 0;
    const putPrem  = putT  ? midPrice(putT)  * refSpot : 0;

    return { callStrike, callPrem, putStrike, putPrem };
  } catch (e) {
    console.error(`[OKX] collectDeltaStrangle error:`, e);
    return zero;
  }
}
