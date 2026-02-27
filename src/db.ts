import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';

const DATA_DIR = process.env.DATA_DIR || './data';
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'sentinel.db'));
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

// Migrate: add max columns if they don't exist yet
try {
  db.exec('ALTER TABLE daily_delta ADD COLUMN max_strangle REAL DEFAULT 0');
  db.exec('ALTER TABLE daily_delta ADD COLUMN max_time INTEGER DEFAULT 0');
} catch (_) { /* columns already exist */ }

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

    bvol24h     REAL,

    -- Delta strangle prices (fetched each snapshot during window)
    d1000_call_price REAL DEFAULT 0, d1000_put_price REAL DEFAULT 0, d1000_strangle REAL DEFAULT 0,
    d1500_call_price REAL DEFAULT 0, d1500_put_price REAL DEFAULT 0, d1500_strangle REAL DEFAULT 0,
    d2000_call_price REAL DEFAULT 0, d2000_put_price REAL DEFAULT 0, d2000_strangle REAL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_ts     ON snapshots(ts);
  CREATE INDEX IF NOT EXISTS idx_window ON snapshots(in_window, ts);
  CREATE INDEX IF NOT EXISTS idx_dow    ON snapshots(dow, in_window);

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

  -- One row per trading day, per delta
  -- Tracks min strangle and whether x2 was hit
  CREATE TABLE IF NOT EXISTS daily_delta (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    date_str      TEXT NOT NULL,
    dow           INTEGER NOT NULL,
    delta         INTEGER NOT NULL,  -- 1000, 1500, 2000

    -- Min strangle observed during window
    min_strangle  REAL DEFAULT 0,
    min_time      INTEGER DEFAULT 0, -- Kyiv minutes from 00:00 when min was seen
    call_strike   REAL DEFAULT 0,
    put_strike    REAL DEFAULT 0,

    -- Entry and target (calculated from min_strangle)
    entry         REAL DEFAULT 0,
    x2_target     REAL DEFAULT 0,

    -- Max price observed during window
    max_strangle  REAL DEFAULT 0,
    max_time      INTEGER DEFAULT 0, -- Kyiv minutes when max was seen

    -- X2 result
    x2_hit        INTEGER DEFAULT 0,
    x2_leg        TEXT DEFAULT '',   -- 'call' or 'put'
    x2_hit_time   INTEGER DEFAULT 0, -- Kyiv minutes when x2 was hit
    x2_hit_price  REAL DEFAULT 0,
    net_pnl       REAL DEFAULT 0,

    -- Value at exit times (for comparison)
    prem_at_20    REAL DEFAULT 0,
    prem_at_09    REAL DEFAULT 0,

    UNIQUE(date_str, delta)
  );
  CREATE INDEX IF NOT EXISTS idx_dd_date  ON daily_delta(date_str);
  CREATE INDEX IF NOT EXISTS idx_dd_delta ON daily_delta(delta, date_str);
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
  d1000_call_price: number; d1000_put_price: number; d1000_strangle: number;
  d1500_call_price: number; d1500_put_price: number; d1500_strangle: number;
  d2000_call_price: number; d2000_put_price: number; d2000_strangle: number;
}

export interface X2Event {
  ts: number; asset: string; leg: string;
  construction_price: number; x2_target: number; trigger_price: number;
  dow: number; kyiv_h: number; kyiv_m: number; mins_after_open: number;
}

export interface DailyDelta {
  date_str: string; dow: number; delta: number;
  min_strangle: number; min_time: number; call_strike: number; put_strike: number;
  entry: number; x2_target: number;
  max_strangle: number; max_time: number;
  x2_hit: number; x2_leg: string; x2_hit_time: number; x2_hit_price: number; net_pnl: number;
  prem_at_20: number; prem_at_09: number;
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
    eth_iv, eth_rv, eth_iv_rank, bvol24h,
    d1000_call_price, d1000_put_price, d1000_strangle,
    d1500_call_price, d1500_put_price, d1500_strangle,
    d2000_call_price, d2000_put_price, d2000_strangle
  ) VALUES (
    @ts, @dow, @kyiv_h, @kyiv_m, @in_window,
    @btc_spot, @btc_atm_strike, @btc_atm_prem,
    @btc_otm_call_strike, @btc_otm_call_price, @btc_otm_put_strike, @btc_otm_put_price, @btc_otm_prem,
    @btc_iv, @btc_rv, @btc_iv_rank,
    @eth_spot, @eth_atm_strike, @eth_atm_prem,
    @eth_otm_call_strike, @eth_otm_call_price, @eth_otm_put_strike, @eth_otm_put_price, @eth_otm_prem,
    @eth_iv, @eth_rv, @eth_iv_rank, @bvol24h,
    @d1000_call_price, @d1000_put_price, @d1000_strangle,
    @d1500_call_price, @d1500_put_price, @d1500_strangle,
    @d2000_call_price, @d2000_put_price, @d2000_strangle
  )
`);

const stmtInsertX2 = db.prepare(`
  INSERT INTO x2_events (ts, asset, leg, construction_price, x2_target, trigger_price, dow, kyiv_h, kyiv_m, mins_after_open)
  VALUES (@ts, @asset, @leg, @construction_price, @x2_target, @trigger_price, @dow, @kyiv_h, @kyiv_m, @mins_after_open)
`);

// Upsert daily_delta: update min if new strangle is lower
const stmtUpsertDelta = db.prepare(`
  INSERT INTO daily_delta (date_str, dow, delta, min_strangle, min_time, call_strike, put_strike, entry, x2_target)
  VALUES (@date_str, @dow, @delta, @strangle, @t, @call_strike, @put_strike, @entry, @x2_target)
  ON CONFLICT(date_str, delta) DO UPDATE SET
    min_strangle = CASE WHEN @strangle < min_strangle AND @strangle > 0 THEN @strangle ELSE min_strangle END,
    min_time     = CASE WHEN @strangle < min_strangle AND @strangle > 0 THEN @t ELSE min_time END,
    call_strike  = CASE WHEN @strangle < min_strangle AND @strangle > 0 THEN @call_strike ELSE call_strike END,
    put_strike   = CASE WHEN @strangle < min_strangle AND @strangle > 0 THEN @put_strike  ELSE put_strike END,
    entry        = CASE WHEN @strangle < min_strangle AND @strangle > 0 THEN @entry       ELSE entry END,
    x2_target    = CASE WHEN @strangle < min_strangle AND @strangle > 0 THEN @x2_target   ELSE x2_target END
`);

const stmtMarkX2 = db.prepare(`
  UPDATE daily_delta
  SET x2_hit = 1, x2_leg = @leg, x2_hit_time = @t, x2_hit_price = @price, net_pnl = @pnl
  WHERE date_str = @date_str AND delta = @delta AND x2_hit = 0
`);

export function saveSnapshot(s: Snapshot): void { stmtInsertSnap.run(s); }
export function saveX2Event(e: X2Event): void   { stmtInsertX2.run(e); }

export function upsertDailyDelta(date_str: string, dow: number, delta: number,
  strangle: number, call_strike: number, put_strike: number,
  entry: number, x2_target: number, kyiv_h: number, kyiv_m: number): void {
  stmtUpsertDelta.run({ date_str, dow, delta, strangle, call_strike, put_strike, entry, x2_target, t: kyiv_h * 60 + kyiv_m });
}

export function markDeltaX2(date_str: string, delta: number, leg: string,
  price: number, pnl: number, kyiv_h: number, kyiv_m: number): void {
  stmtMarkX2.run({ date_str, delta, leg, price, pnl, t: kyiv_h * 60 + kyiv_m });
}

export function updateDeltaPremAt20(date_str: string, delta: number, prem: number): void {
  db.prepare('UPDATE daily_delta SET prem_at_20 = ? WHERE date_str = ? AND delta = ?').run(prem, date_str, delta);
}

export function updateDeltaPremAt09(date_str: string, delta: number, prem: number): void {
  db.prepare('UPDATE daily_delta SET prem_at_09 = ? WHERE date_str = ? AND delta = ?').run(prem, date_str, delta);
}

// ── Reads ──────────────────────────────────────────────────────────────────
export function getLatest(): Snapshot | null {
  return db.prepare('SELECT * FROM snapshots ORDER BY ts DESC LIMIT 1').get() as Snapshot | null;
}

export function getToday(): Snapshot[] {
  const offset = getKyivOffset() * 3600000;
  const now = new Date();
  const kyivNow = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + offset);
  kyivNow.setHours(0, 0, 0, 0);
  const startTs = kyivNow.getTime() - now.getTimezoneOffset() * 60000 - offset;
  return db.prepare('SELECT * FROM snapshots WHERE ts >= ? ORDER BY ts ASC').all(startTs) as Snapshot[];
}

export function getLastNDays(days: number): Snapshot[] {
  return db.prepare('SELECT * FROM snapshots WHERE ts >= ? ORDER BY ts ASC')
    .all(Date.now() - days * 86400000) as Snapshot[];
}

export function getAllWindowSnapshots(): Snapshot[] {
  return db.prepare('SELECT * FROM snapshots WHERE in_window = 1 ORDER BY ts ASC').all() as Snapshot[];
}

export function getAllX2Events(): X2Event[] {
  return db.prepare('SELECT * FROM x2_events ORDER BY ts DESC').all() as X2Event[];
}

export function getTotalSnapshotCount(): number {
  return (db.prepare('SELECT COUNT(*) as c FROM snapshots').get() as any).c;
}

export function getTodayDeltas(): DailyDelta[] {
  return db.prepare('SELECT * FROM daily_delta WHERE date_str = ? ORDER BY delta ASC')
    .all(getKyivDateStr()) as DailyDelta[];
}

export function getAllDeltas(): DailyDelta[] {
  return db.prepare('SELECT * FROM daily_delta ORDER BY date_str DESC, delta ASC').all() as DailyDelta[];
}

export function getDeltasByDelta(delta: number): DailyDelta[] {
  return db.prepare('SELECT * FROM daily_delta WHERE delta = ? ORDER BY date_str DESC').all(delta) as DailyDelta[];
}

export function calcIvRank(asset: 'btc' | 'eth', currentIv: number): number {
  const col = asset === 'btc' ? 'btc_iv' : 'eth_iv';
  const rows = db.prepare(`SELECT ${col} as iv FROM snapshots WHERE ts >= ? AND ${col} > 0`)
    .all(Date.now() - 30 * 86400000) as any[];
  if (rows.length < 10) return 50;
  return Math.round((rows.filter(r => r.iv < currentIv).length / rows.length) * 100);
}

export function getKyivDateStr(): string {
  const now = new Date();
  const offset = getKyivOffset() * 3600000;
  const kyiv = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + offset);
  return kyiv.toISOString().slice(0, 10);
}

function getKyivOffset(): number {
  const jan = new Date(new Date().getFullYear(), 0, 1).getTimezoneOffset();
  const jul = new Date(new Date().getFullYear(), 6, 1).getTimezoneOffset();
  return new Date().getTimezoneOffset() < Math.max(jan, jul) ? 3 : 2;
}

export default db;

export function getAllSnapshots(): Snapshot[] {
  return db.prepare('SELECT * FROM snapshots ORDER BY ts ASC').all() as Snapshot[];
}
