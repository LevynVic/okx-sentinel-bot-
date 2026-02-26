import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

const DATA_DIR = process.env.DATA_DIR || './data';
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'sentinel.db'));
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS snapshots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          INTEGER NOT NULL,
    dow         INTEGER NOT NULL,
    kyiv_h      INTEGER NOT NULL,
    kyiv_m      INTEGER NOT NULL,
    in_window   INTEGER NOT NULL DEFAULT 0,

    btc_spot    REAL, btc_atm_strike REAL, btc_atm_prem REAL,
    btc_otm_call_strike REAL, btc_otm_call_price REAL,
    btc_otm_put_strike  REAL, btc_otm_put_price  REAL,
    btc_otm_prem REAL, btc_iv REAL, btc_rv REAL, btc_iv_rank REAL,

    eth_spot    REAL, eth_atm_strike REAL, eth_atm_prem REAL,
    eth_otm_call_strike REAL, eth_otm_call_price REAL,
    eth_otm_put_strike  REAL, eth_otm_put_price  REAL,
    eth_otm_prem REAL, eth_iv REAL, eth_rv REAL, eth_iv_rank REAL,

    bvol24h     REAL
  );

  CREATE INDEX IF NOT EXISTS idx_ts       ON snapshots(ts);
  CREATE INDEX IF NOT EXISTS idx_window   ON snapshots(in_window, ts);
  CREATE INDEX IF NOT EXISTS idx_dow      ON snapshots(dow, in_window);

  CREATE TABLE IF NOT EXISTS x2_events (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    ts                 INTEGER NOT NULL,
    asset              TEXT NOT NULL,
    leg                TEXT NOT NULL,
    construction_price REAL NOT NULL,
    x2_target          REAL NOT NULL,
    trigger_price      REAL NOT NULL,
    dow                INTEGER NOT NULL,
    kyiv_h             INTEGER NOT NULL,
    kyiv_m             INTEGER NOT NULL,
    mins_after_open    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_x2_ts ON x2_events(ts);
`);

// ── Types ──────────────────────────────────────────────────────────────────
export interface Snapshot {
  ts: number; dow: number; kyiv_h: number; kyiv_m: number; in_window: number;
  btc_spot: number; btc_atm_strike: number; btc_atm_prem: number;
  btc_otm_call_strike: number; btc_otm_call_price: number;
  btc_otm_put_strike: number;  btc_otm_put_price: number;
  btc_otm_prem: number; btc_iv: number; btc_rv: number; btc_iv_rank: number;
  eth_spot: number; eth_atm_strike: number; eth_atm_prem: number;
  eth_otm_call_strike: number; eth_otm_call_price: number;
  eth_otm_put_strike: number;  eth_otm_put_price: number;
  eth_otm_prem: number; eth_iv: number; eth_rv: number; eth_iv_rank: number;
  bvol24h: number;
}

export interface X2Event {
  ts: number; asset: string; leg: string;
  construction_price: number; x2_target: number; trigger_price: number;
  dow: number; kyiv_h: number; kyiv_m: number; mins_after_open: number;
}

// ── Writes ─────────────────────────────────────────────────────────────────
const stmtInsertSnap = db.prepare(`
  INSERT INTO snapshots (
    ts, dow, kyiv_h, kyiv_m, in_window,
    btc_spot, btc_atm_strike, btc_atm_prem,
    btc_otm_call_strike, btc_otm_call_price, btc_otm_put_strike, btc_otm_put_price, btc_otm_prem,
    btc_iv, btc_rv, btc_iv_rank,
    eth_spot, eth_atm_strike, eth_atm_prem,
    eth_otm_call_strike, eth_otm_call_price, eth_otm_put_strike, eth_otm_put_price, eth_otm_prem,
    eth_iv, eth_rv, eth_iv_rank, bvol24h
  ) VALUES (
    @ts, @dow, @kyiv_h, @kyiv_m, @in_window,
    @btc_spot, @btc_atm_strike, @btc_atm_prem,
    @btc_otm_call_strike, @btc_otm_call_price, @btc_otm_put_strike, @btc_otm_put_price, @btc_otm_prem,
    @btc_iv, @btc_rv, @btc_iv_rank,
    @eth_spot, @eth_atm_strike, @eth_atm_prem,
    @eth_otm_call_strike, @eth_otm_call_price, @eth_otm_put_strike, @eth_otm_put_price, @eth_otm_prem,
    @eth_iv, @eth_rv, @eth_iv_rank, @bvol24h
  )
`);

const stmtInsertX2 = db.prepare(`
  INSERT INTO x2_events (ts, asset, leg, construction_price, x2_target, trigger_price, dow, kyiv_h, kyiv_m, mins_after_open)
  VALUES (@ts, @asset, @leg, @construction_price, @x2_target, @trigger_price, @dow, @kyiv_h, @kyiv_m, @mins_after_open)
`);

export function saveSnapshot(s: Snapshot): void { stmtInsertSnap.run(s); }
export function saveX2Event(e: X2Event): void   { stmtInsertX2.run(e); }

// ── Reads ──────────────────────────────────────────────────────────────────
export function getLatest(): Snapshot | null {
  return db.prepare('SELECT * FROM snapshots ORDER BY ts DESC LIMIT 1').get() as Snapshot | null;
}

export function getToday(): Snapshot[] {
  // Start of today in Kyiv time (UTC+2/+3)
  const now = new Date();
  const offset = getKyivOffset() * 3600000;
  const kyivNow = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + offset);
  kyivNow.setHours(0, 0, 0, 0);
  const startTs = kyivNow.getTime() - now.getTimezoneOffset() * 60000 - offset;
  return db.prepare('SELECT * FROM snapshots WHERE ts >= ? ORDER BY ts ASC').all(startTs) as Snapshot[];
}

export function getLastNDays(days: number): Snapshot[] {
  const since = Date.now() - days * 86400000;
  return db.prepare('SELECT * FROM snapshots WHERE ts >= ? ORDER BY ts ASC').all(since) as Snapshot[];
}

export function getAllWindowSnapshots(): Snapshot[] {
  return db.prepare('SELECT * FROM snapshots WHERE in_window = 1 ORDER BY ts ASC').all() as Snapshot[];
}

export function getAllX2Events(): X2Event[] {
  return db.prepare('SELECT * FROM x2_events ORDER BY ts DESC').all() as X2Event[];
}

export function getX2EventsCount(): number {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM x2_events').get() as any;
  return row.cnt;
}

export function getTotalSnapshotCount(): number {
  const row = db.prepare('SELECT COUNT(*) as cnt FROM snapshots').get() as any;
  return row.cnt;
}

// IV rank: % of last 30 days where IV was lower than current
export function calcIvRank(asset: 'btc' | 'eth', currentIv: number): number {
  const since = Date.now() - 30 * 86400000;
  const col = asset === 'btc' ? 'btc_iv' : 'eth_iv';
  const rows = db.prepare(`SELECT ${col} as iv FROM snapshots WHERE ts >= ? AND ${col} > 0`).all(since) as any[];
  if (rows.length < 10) return 50; // not enough data
  const below = rows.filter(r => r.iv < currentIv).length;
  return Math.round((below / rows.length) * 100);
}

// Min OTM premium for the current trading day (window only)
export function getDayMinOtmPrem(asset: 'btc' | 'eth'): number {
  const today = getToday().filter(s => s.in_window === 1);
  if (!today.length) return 0;
  const col = asset === 'btc' ? 'btc_otm_prem' : 'eth_otm_prem';
  const vals = today.map(s => (s as any)[col]).filter((v: number) => v > 0);
  return vals.length ? Math.min(...vals) : 0;
}

function getKyivOffset(): number {
  const jan = new Date(new Date().getFullYear(), 0, 1).getTimezoneOffset();
  const jul = new Date(new Date().getFullYear(), 6, 1).getTimezoneOffset();
  return new Date().getTimezoneOffset() < Math.max(jan, jul) ? 3 : 2;
}

export default db;
