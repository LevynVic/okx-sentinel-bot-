import TelegramBot, { CallbackQuery, Message } from 'node-telegram-bot-api';
import cron from 'node-cron';
import { collectAll, collectDeltaStrangle } from './okx';
import {
  saveSnapshot, saveX2Event, upsertDailyDelta, markDeltaX2,
  updateDeltaPremAt20, updateDeltaPremAt09,
  getLatest, getToday, getAllWindowSnapshots, getTotalSnapshotCount,
  getAllX2Events, getLastNDays, getTodayDeltas, getAllDeltas, getAllSnapshots,
  calcIvRank, getKyivDateStr,
  Snapshot, X2Event, DailyDelta
} from './db';
import {
  formatStatus, formatStats, formatBest, formatDailySummary,
  formatCompareExit, formatNightStats, formatDeltas
} from './stats';
import { createWriteStream } from 'fs';
import path from 'path';

const TOKEN   = process.env.TELEGRAM_BOT_TOKEN!;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID!;
let COMMISSION = parseFloat(process.env.COMMISSION || '0.07');

if (!TOKEN || !CHAT_ID) { console.error('❌ Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID'); process.exit(1); }

const bot = new TelegramBot(TOKEN, { polling: true });

// ── Kyiv time ──────────────────────────────────────────────────────────────
function getKyivTime() {
  const now = new Date();
  const jan = new Date(now.getFullYear(), 0, 1).getTimezoneOffset();
  const jul = new Date(now.getFullYear(), 6, 1).getTimezoneOffset();
  const offset = now.getTimezoneOffset() < Math.max(jan, jul) ? 3 : 2;
  const kyiv = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + offset * 3600000);
  return { h: kyiv.getHours(), m: kyiv.getMinutes(), dow: kyiv.getDay() };
}

const isInWindow = (h: number, m: number) => { const t = h*60+m; return t >= 10*60+30 && t < 16*60+30; };
const isAt20     = (h: number, m: number) => h === 20 && m >= 0 && m < 5;
const isAt09     = (h: number, m: number) => h === 9  && m >= 55;
const ft         = (h: number, m: number) => `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
const fmins      = (t: number) => t > 0 ? ft(Math.floor(t/60), t%60) : '—';

// ── Calc helpers ───────────────────────────────────────────────────────────
function calcEntry(strangle: number): number {
  const base = strangle * 1.10;
  return base + base * COMMISSION * 4; // 4 orders in
}
function calcX2Target(entry: number): number {
  return entry * 2 * (1 + COMMISSION * 2); // 2 orders out
}
function calcPnl(entry: number, legPrice: number): number {
  return legPrice - entry - legPrice * COMMISSION * 2;
}

// ── In-memory state per day ────────────────────────────────────────────────
// Tracks min strangle seen today per delta (to know current entry/target)
const DELTAS = [1000, 1500, 2000] as const;
type DeltaKey = typeof DELTAS[number];

interface DeltaState {
  minStrangle: number;
  entry: number;
  x2Target: number;
  callStrike: number;
  putStrike: number;
  x2Fired: boolean;
}

const deltaState: Record<DeltaKey, DeltaState> = {
  1000: { minStrangle: 0, entry: 0, x2Target: 0, callStrike: 0, putStrike: 0, x2Fired: false },
  1500: { minStrangle: 0, entry: 0, x2Target: 0, callStrike: 0, putStrike: 0, x2Fired: false },
  2000: { minStrangle: 0, entry: 0, x2Target: 0, callStrike: 0, putStrike: 0, x2Fired: false },
};

// Also track OTM min for general x2
const otmMin: Record<string, number> = { btc: 0, eth: 0 };
const otmX2Fired: Set<string> = new Set();

function resetDailyState() {
  for (const d of DELTAS) {
    deltaState[d] = { minStrangle: 0, entry: 0, x2Target: 0, callStrike: 0, putStrike: 0, x2Fired: false };
  }
  otmMin.btc = 0; otmMin.eth = 0;
  otmX2Fired.clear();
}

// ── Delta processing ───────────────────────────────────────────────────────
async function processDelta(
  delta: DeltaKey,
  btcSpot: number,
  kyivH: number, kyivM: number,
  dow: number, dateStr: string
) {
  // Fetch current strangle prices for this delta
  const prices = await collectDeltaStrangle('BTC', btcSpot, delta);
  if (!prices.callPrem || !prices.putPrem) return;

  const strangle = prices.callPrem + prices.putPrem;
  const entry    = calcEntry(strangle);
  const x2target = calcX2Target(entry);
  const state    = deltaState[delta];

  // Update min if lower
  if (strangle > 0 && (state.minStrangle === 0 || strangle < state.minStrangle)) {
    state.minStrangle = strangle;
    state.entry       = entry;
    state.x2Target    = x2target;
    state.callStrike  = prices.callStrike;
    state.putStrike   = prices.putStrike;
  }

  // Persist to DB (upsert updates min if lower)
  upsertDailyDelta(dateStr, dow, delta, strangle, prices.callStrike, prices.putStrike, entry, x2target, kyivH, kyivM);

  // Check x2: has any leg reached 2× the current entry (based on today's min)
  if (state.x2Fired || state.minStrangle === 0) return;

  const currentX2Target = state.x2Target;

  for (const [leg, price] of [['call', prices.callPrem], ['put', prices.putPrem]] as [string, number][]) {
    if (price >= currentX2Target) {
      state.x2Fired = true;
      const pnl = calcPnl(state.entry, price);
      markDeltaX2(dateStr, delta, leg, price, pnl, kyivH, kyivM);

      const isMain = delta === 1500;
      const msg = [
        `${isMain ? '🎯🎯' : '🎯'} *X2 по Δ${delta}!*`,
        `BTC OTM ${leg.toUpperCase()} досяг \`$${price.toFixed(2)}\``,
        ``,
        `📉 Мін стренгл сьогодні: \`$${state.minStrangle.toFixed(2)}\``,
        `🏗 Ціна входу (+10% +ком.): \`$${state.entry.toFixed(2)}\``,
        `🎯 Ціль x2: \`$${currentX2Target.toFixed(2)}\``,
        `📈 Чистий P&L: \`${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}\``,
        `⏰ ${ft(kyivH, kyivM)} Київ`,
      ].join('\n');
      bot.sendMessage(CHAT_ID, msg, { parse_mode: 'Markdown' }).catch(console.error);
      break;
    }
  }
}

// ── OTM min x2 (general, not delta-specific) ──────────────────────────────
function checkOtmX2(snap: Snapshot, kyivH: number, kyivM: number, dow: number, dateStr: string) {
  for (const asset of ['btc', 'eth'] as const) {
    const otmCall = asset === 'btc' ? snap.btc_otm_call_price : snap.eth_otm_call_price;
    const otmPut  = asset === 'btc' ? snap.btc_otm_put_price  : snap.eth_otm_put_price;
    const otmPrem = asset === 'btc' ? snap.btc_otm_prem       : snap.eth_otm_prem;

    if (otmPrem > 0 && (otmMin[asset] === 0 || otmPrem < otmMin[asset])) otmMin[asset] = otmPrem;
    if (otmMin[asset] <= 0) continue;

    const entry  = calcEntry(otmMin[asset]);
    const x2tgt  = calcX2Target(entry);

    for (const [leg, price] of [['call', otmCall], ['put', otmPut]] as [string, number][]) {
      const key = `${asset}-${leg}-${dateStr}`;
      if (!otmX2Fired.has(key) && price >= x2tgt) {
        otmX2Fired.add(key);
        const pnl = calcPnl(entry, price);
        saveX2Event({ ts: snap.ts, asset: asset.toUpperCase(), leg, construction_price: entry, x2_target: x2tgt, trigger_price: price, dow, kyiv_h: kyivH, kyiv_m: kyivM, mins_after_open: kyivH*60+kyivM-(10*60+30) });
        bot.sendMessage(CHAT_ID, [
          `🎯 *X2 (мін OTM)!* ${asset.toUpperCase()} ${leg.toUpperCase()}`,
          `Мін OTM: \`$${otmMin[asset].toFixed(2)}\`  Вхід: \`$${entry.toFixed(2)}\`  Ціль: \`$${x2tgt.toFixed(2)}\``,
          `✅ Ціна: \`$${price.toFixed(2)}\`  P&L: \`${pnl>=0?'+':''}$${pnl.toFixed(2)}\``,
          `⏰ ${ft(kyivH, kyivM)} Київ`,
        ].join('\n'), { parse_mode: 'Markdown' }).catch(console.error);
      }
    }
  }
}

// ── Main collector ─────────────────────────────────────────────────────────
async function runCollect(): Promise<Snapshot | null> {
  const data = await collectAll();
  if (!data) return null;

  const { h, m, dow } = getKyivTime();
  const inWindow = isInWindow(h, m) ? 1 : 0;
  const dateStr  = getKyivDateStr();

  // Fetch delta prices during window
  let d1000 = { callStrike: 0, callPrem: 0, putStrike: 0, putPrem: 0 };
  let d1500 = { callStrike: 0, callPrem: 0, putStrike: 0, putPrem: 0 };
  let d2000 = { callStrike: 0, callPrem: 0, putStrike: 0, putPrem: 0 };

  if (inWindow && data.btcSpot > 0) {
    [d1000, d1500, d2000] = await Promise.all([
      collectDeltaStrangle('BTC', data.btcSpot, 1000),
      collectDeltaStrangle('BTC', data.btcSpot, 1500),
      collectDeltaStrangle('BTC', data.btcSpot, 2000),
    ]);
  }

  const snap: Snapshot = {
    ts: Date.now(), dow, kyiv_h: h, kyiv_m: m, in_window: inWindow,
    btc_spot: data.btcSpot, btc_atm_strike: data.btcAtmStrike, btc_atm_prem: data.btcAtmPrem,
    btc_otm_call_strike: data.btcOtmCallStrike, btc_otm_call_price: data.btcOtmCallPrice,
    btc_otm_put_strike: data.btcOtmPutStrike,   btc_otm_put_price: data.btcOtmPutPrice,
    btc_otm_prem: data.btcOtmPrem, btc_iv: data.btcIv, btc_rv: data.btcRv,
    btc_iv_rank: calcIvRank('btc', data.btcIv),
    eth_spot: data.ethSpot, eth_atm_strike: data.ethAtmStrike, eth_atm_prem: data.ethAtmPrem,
    eth_otm_call_strike: data.ethOtmCallStrike, eth_otm_call_price: data.ethOtmCallPrice,
    eth_otm_put_strike: data.ethOtmPutStrike,   eth_otm_put_price: data.ethOtmPutPrice,
    eth_otm_prem: data.ethOtmPrem, eth_iv: data.ethIv, eth_rv: data.ethRv,
    eth_iv_rank: calcIvRank('eth', data.ethIv),
    bvol24h: data.bvol24h,
    d1000_call_price: d1000.callPrem, d1000_put_price: d1000.putPrem, d1000_strangle: d1000.callPrem + d1000.putPrem,
    d1500_call_price: d1500.callPrem, d1500_put_price: d1500.putPrem, d1500_strangle: d1500.callPrem + d1500.putPrem,
    d2000_call_price: d2000.callPrem, d2000_put_price: d2000.putPrem, d2000_strangle: d2000.callPrem + d2000.putPrem,
  };
  saveSnapshot(snap);

  if (inWindow) {
    // Process each delta: update min + check x2
    await Promise.all(DELTAS.map(d => processDelta(d, data.btcSpot, h, m, dow, dateStr)));
    // Also check general OTM min x2
    checkOtmX2(snap, h, m, dow, dateStr);
  }

  // Capture value at 20:00 and 09:55
  if (isAt20(h, m)) {
    for (const d of DELTAS) {
      const st = deltaState[d];
      const prem = d === 1000 ? snap.d1000_strangle : d === 1500 ? snap.d1500_strangle : snap.d2000_strangle;
      if (prem > 0) updateDeltaPremAt20(dateStr, d, prem);
    }
  }
  if (isAt09(h, m)) {
    for (const d of DELTAS) {
      const prem = d === 1000 ? snap.d1000_strangle : d === 1500 ? snap.d1500_strangle : snap.d2000_strangle;
      if (prem > 0) updateDeltaPremAt09(dateStr, d, prem);
    }
  }

  // Midnight reset
  if (h === 0 && m < 5) resetDailyState();

  console.log(`[${new Date().toISOString()}] BTC=$${data.btcSpot} OTM=$${data.btcOtmPrem?.toFixed(2)} d1500=$${(d1500.callPrem+d1500.putPrem).toFixed(2)}`);
  return snap;
}

// ── Menu ───────────────────────────────────────────────────────────────────
function mainMenu() {
  return { inline_keyboard: [
    [{ text: '📡 Статус', callback_data: 'status' }, { text: '🔄 Оновити', callback_data: 'refresh' }],
    [{ text: '📅 Сьогодні', callback_data: 'stats_day' }, { text: '📅 Тиждень', callback_data: 'stats_week' }],
    [{ text: '📌 Дельти', callback_data: 'deltas' }, { text: '🎯 X2 статистика', callback_data: 'x2stats' }],
    [{ text: '🏆 Кращі входи', callback_data: 'best' }, { text: '📈 20:00 vs 09:59', callback_data: 'compare_exit' }],
    [{ text: '🌙 Нічна стат.', callback_data: 'night_stats' }, { text: `⚙️ Комісія ${(COMMISSION*100).toFixed(0)}%`, callback_data: 'commission' }],
    [{ text: '📥 Експорт CSV', callback_data: 'export' }],
  ]};
}
function backMenu() { return { inline_keyboard: [[{ text: '« Головне меню', callback_data: 'main_menu' }]] }; }

function menuHeader(): string {
  const snap = getLatest();
  const { h, m } = getKyivTime();
  const inW = snap ? isInWindow(snap.kyiv_h, snap.kyiv_m) : false;
  const todayD = getTodayDeltas();
  const d1500 = todayD.find(d => d.delta === 1500);

  return [
    `🤖 *OKX Sentinel*`,
    `🕐 ${ft(h,m)} Київ  |  ${inW ? '✅ У вікні' : '⏸ Поза вікном'}`,
    snap ? `₿ \`$${snap.btc_spot.toFixed(0)}\`  OTM \`$${snap.btc_otm_prem.toFixed(2)}\`` : '',
    snap ? `Ξ \`$${snap.eth_spot.toFixed(0)}\`  OTM \`$${snap.eth_otm_prem.toFixed(2)}\`` : '',
    d1500 ? `📌 Δ1500 мін \`$${d1500.min_strangle.toFixed(2)}\`  ${d1500.x2_hit ? '✅ X2!' : `ціль \`$${d1500.x2_target.toFixed(2)}\``}` : '',
    `_📦 Записів: ${getTotalSnapshotCount()}_`,
  ].filter(Boolean).join('\n');
}

bot.onText(/\/start|\/menu/, async (msg: Message) => {
  bot.sendMessage(msg.chat.id, menuHeader(), { parse_mode: 'Markdown', reply_markup: mainMenu() });
});

bot.on('callback_query', async (query: CallbackQuery) => {
  const chatId = query.message!.chat.id;
  const msgId  = query.message!.message_id;
  const data   = query.data!;
  bot.answerCallbackQuery(query.id).catch(() => {});

  const edit = (text: string, menu: any = backMenu()) =>
    bot.editMessageText(text, { chat_id: chatId, message_id: msgId, parse_mode: 'Markdown', reply_markup: menu }).catch(() => {});

  if (data === 'main_menu')    { await edit(menuHeader(), mainMenu()); return; }
  if (data === 'refresh')      { await edit('⏳...', mainMenu()); await runCollect(); await edit(menuHeader(), mainMenu()); return; }
  if (data === 'status')       { const s = getLatest(); await edit(s ? formatStatus(s, s.btc_iv_rank, s.eth_iv_rank, COMMISSION) : '📭 Немає даних'); return; }
  if (data === 'deltas')       { await edit(formatDeltas(COMMISSION)); return; }
  if (data === 'stats_day')    { await edit(formatStats('day',  COMMISSION)); return; }
  if (data === 'stats_week')   { await edit(formatStats('week', COMMISSION)); return; }
  if (data === 'best')         { await edit(formatBest(COMMISSION, false)); return; }
  if (data === 'x2stats')      { await edit(formatBest(COMMISSION, true));  return; }
  if (data === 'compare_exit') { await edit(formatCompareExit(COMMISSION)); return; }
  if (data === 'night_stats')  { await edit(formatNightStats(COMMISSION));  return; }

  if (data === 'commission') {
    await bot.editMessageText(`⚙️ *Комісія*\nПоточна: \`${(COMMISSION*100).toFixed(0)}%\`\n\nОбери:`, {
      chat_id: chatId, message_id: msgId, parse_mode: 'Markdown',
      reply_markup: { inline_keyboard: [
        [{ text: '5%', callback_data: 'sc_5' }, { text: '7%', callback_data: 'sc_7' }, { text: '10%', callback_data: 'sc_10' }],
        [{ text: '« Назад', callback_data: 'main_menu' }],
      ]},
    }).catch(() => {});
    return;
  }
  if (data.startsWith('sc_')) { COMMISSION = parseInt(data.slice(3)) / 100; await edit(menuHeader(), mainMenu()); return; }

if (data === 'export') {
    await edit('⏳ Генерую CSV...\nЦе може зайняти кілька секунд...', backMenu());

    const allSnaps = getAllSnapshots();
    const allD     = getAllDeltas();

    if (!allSnaps.length) {
      bot.sendMessage(chatId, '📭 Немає даних. Бот ще не зібрав жодного snapshot.');
      await edit(menuHeader(), mainMenu());
      return;
    }

    const DOWS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
    const dataDir = process.env.DATA_DIR || './data';
    const dateTag = new Date().toISOString().slice(0, 10);

    // ── FILE 1: snapshots.csv — all rows ever collected ──────────────────
    const snapPath = path.join(dataDir, 'snapshots.csv');
    const snapWs   = createWriteStream(snapPath);

    const deltaByKey = allD.reduce((m, d) => {
      m[`${d.date_str}-${d.delta}`] = d; return m;
    }, {} as Record<string, DailyDelta>);

    snapWs.write([
      'timestamp','kyiv_date','kyiv_time','dow','in_window',
      'btc_spot','btc_atm_prem',
      'btc_otm_call_strike','btc_otm_call_price',
      'btc_otm_put_strike','btc_otm_put_price',
      'btc_otm_prem','btc_iv','btc_rv','btc_iv_rank',
      'eth_spot','eth_atm_prem',
      'eth_otm_call_strike','eth_otm_call_price',
      'eth_otm_put_strike','eth_otm_put_price',
      'eth_otm_prem','eth_iv','eth_rv','eth_iv_rank',
      'bvol24h',
      'd1000_call_price','d1000_put_price','d1000_strangle',
      'd1500_call_price','d1500_put_price','d1500_strangle',
      'd2000_call_price','d2000_put_price','d2000_strangle',
      'd1000_day_min','d1000_day_min_time','d1000_day_max','d1000_day_max_time','d1000_day_entry','d1000_day_x2_target','d1000_day_x2_hit','d1000_day_x2_time','d1000_day_pnl',
      'd1500_day_min','d1500_day_min_time','d1500_day_max','d1500_day_max_time','d1500_day_entry','d1500_day_x2_target','d1500_day_x2_hit','d1500_day_x2_time','d1500_day_pnl',
      'd2000_day_min','d2000_day_min_time','d2000_day_max','d2000_day_max_time','d2000_day_entry','d2000_day_x2_target','d2000_day_x2_hit','d2000_day_x2_time','d2000_day_pnl',
      'd1500_prem_at_20','d1500_prem_at_09',
    ].join(',') + '\n');

    allSnaps.forEach(s => {
      const dt = new Date(s.ts);
      const ds = dt.toISOString().slice(0, 10);
      const g  = (delta: number, key: keyof DailyDelta) => deltaByKey[`${ds}-${delta}`]?.[key] ?? '';
      const gt = (delta: number, key: keyof DailyDelta) => {
        const v = deltaByKey[`${ds}-${delta}`]?.[key];
        return (v && typeof v === 'number' && v > 0) ? fmins(v) : '';
      };
      snapWs.write([
        dt.toISOString(), ds, ft(s.kyiv_h, s.kyiv_m), DOWS[s.dow], s.in_window,
        s.btc_spot, s.btc_atm_prem,
        s.btc_otm_call_strike, s.btc_otm_call_price,
        s.btc_otm_put_strike,  s.btc_otm_put_price,
        s.btc_otm_prem, s.btc_iv?.toFixed(4), s.btc_rv?.toFixed(4), s.btc_iv_rank,
        s.eth_spot, s.eth_atm_prem,
        s.eth_otm_call_strike, s.eth_otm_call_price,
        s.eth_otm_put_strike,  s.eth_otm_put_price,
        s.eth_otm_prem, s.eth_iv?.toFixed(4), s.eth_rv?.toFixed(4), s.eth_iv_rank,
        s.bvol24h,
        (s.d1000_call_price||0).toFixed(2), (s.d1000_put_price||0).toFixed(2), (s.d1000_strangle||0).toFixed(2),
        (s.d1500_call_price||0).toFixed(2), (s.d1500_put_price||0).toFixed(2), (s.d1500_strangle||0).toFixed(2),
        (s.d2000_call_price||0).toFixed(2), (s.d2000_put_price||0).toFixed(2), (s.d2000_strangle||0).toFixed(2),
        g(1000,'min_strangle'), gt(1000,'min_time'), g(1000,'max_strangle'), gt(1000,'max_time'), g(1000,'entry'), g(1000,'x2_target'), g(1000,'x2_hit'), gt(1000,'x2_hit_time'), g(1000,'net_pnl'),
        g(1500,'min_strangle'), gt(1500,'min_time'), g(1500,'max_strangle'), gt(1500,'max_time'), g(1500,'entry'), g(1500,'x2_target'), g(1500,'x2_hit'), gt(1500,'x2_hit_time'), g(1500,'net_pnl'),
        g(2000,'min_strangle'), gt(2000,'min_time'), g(2000,'max_strangle'), gt(2000,'max_time'), g(2000,'entry'), g(2000,'x2_target'), g(2000,'x2_hit'), gt(2000,'x2_hit_time'), g(2000,'net_pnl'),
        g(1500,'prem_at_20'), g(1500,'prem_at_09'),
      ].join(',') + '\n');
    });

    // ── FILE 2: daily_summary.csv — one row per day per delta ────────────
    const summPath = path.join(dataDir, 'daily_summary.csv');
    const summWs   = createWriteStream(summPath);

    summWs.write([
      'date','dow',
      'd1000_min_strangle','d1000_min_time','d1000_max_strangle','d1000_max_time','d1000_entry','d1000_x2_target','d1000_x2_hit','d1000_x2_leg','d1000_x2_time','d1000_net_pnl',
      'd1500_min_strangle','d1500_min_time','d1500_max_strangle','d1500_max_time','d1500_entry','d1500_x2_target','d1500_x2_hit','d1500_x2_leg','d1500_x2_time','d1500_net_pnl',
      'd2000_min_strangle','d2000_entry','d2000_max_strangle','d2000_max_time','d2000_entry','d2000_x2_target','d2000_x2_hit','d2000_x2_leg','d2000_x2_time','d2000_net_pnl',
      'd1500_prem_at_20','d1500_prem_at_09',
    ].join(',') + '\n');

    const byDate: Record<string, Record<number, DailyDelta>> = {};
    allD.forEach(d => {
      if (!byDate[d.date_str]) byDate[d.date_str] = {};
      byDate[d.date_str][d.delta] = d;
    });

    Object.entries(byDate).sort(([a],[b]) => a.localeCompare(b)).forEach(([date, deltas]) => {
      const dow = deltas[1500]?.dow ?? deltas[1000]?.dow ?? 0;
      const gd  = (delta: number, key: keyof DailyDelta) => deltas[delta]?.[key] ?? '';
      const gdt = (delta: number, key: keyof DailyDelta) => {
        const v = deltas[delta]?.[key];
        return (v && typeof v === 'number' && v > 0) ? fmins(v) : '';
      };
      summWs.write([
        date, DOWS[dow],
        gd(1000,'min_strangle'), gdt(1000,'min_time'), gd(1000,'max_strangle'), gdt(1000,'max_time'), gd(1000,'entry'), gd(1000,'x2_target'), gd(1000,'x2_hit'), gd(1000,'x2_leg'), gdt(1000,'x2_hit_time'), gd(1000,'net_pnl'),
        gd(1500,'min_strangle'), gdt(1500,'min_time'), gd(1500,'max_strangle'), gdt(1500,'max_time'), gd(1500,'entry'), gd(1500,'x2_target'), gd(1500,'x2_hit'), gd(1500,'x2_leg'), gdt(1500,'x2_hit_time'), gd(1500,'net_pnl'),
        gd(2000,'min_strangle'), gdt(2000,'min_time'), gd(2000,'max_strangle'), gdt(2000,'max_time'), gd(2000,'entry'), gd(2000,'x2_target'), gd(2000,'x2_hit'), gd(2000,'x2_leg'), gdt(2000,'x2_hit_time'), gd(2000,'net_pnl'),
        gd(1500,'prem_at_20'), gd(1500,'prem_at_09'),
      ].join(',') + '\n');
    });

    // ── Send both files ───────────────────────────────────────────────────
    await new Promise<void>(resolve => snapWs.end(resolve));
    await new Promise<void>(resolve => summWs.end(resolve));

    const windowCount = allSnaps.filter(s => s.in_window === 1).length;
    const nightCount  = allSnaps.length - windowCount;
    const daysCount   = Object.keys(byDate).length;

    await bot.sendMessage(chatId,
      `📊 *Експорт готовий*\n` +
      `📦 Всього рядків: \`${allSnaps.length}\`\n` +
      `✅ Вікно 10:30–16:30: \`${windowCount}\`\n` +
      `🌙 Вночі/ранок: \`${nightCount}\`\n` +
      `📅 Торгових днів: \`${daysCount}\``,
      { parse_mode: 'Markdown' }
    );

    // snapshots.csv — detailed every-5-min data
    await bot.sendDocument(chatId, snapPath, {}, {
      filename: `snapshots_${dateTag}.csv`,
      contentType: 'text/csv',
    });

    // daily_summary.csv — one row per day, delta results
    await bot.sendDocument(chatId, summPath, {}, {
      filename: `daily_summary_${dateTag}.csv`,
      contentType: 'text/csv',
    });

    await edit(menuHeader(), mainMenu());
  }
});

// ── Cron ───────────────────────────────────────────────────────────────────
cron.schedule('*/5 * * * *', runCollect);
cron.schedule('35 14 * * *', () => {
  const s = formatDailySummary(COMMISSION);
  if (s) bot.sendMessage(CHAT_ID, s, { parse_mode: 'Markdown' }).catch(console.error);
});

// ── Start ──────────────────────────────────────────────────────────────────
console.log('🤖 OKX Sentinel Bot starting...');
runCollect().then(() => {
  bot.sendMessage(CHAT_ID, menuHeader(), { parse_mode: 'Markdown', reply_markup: mainMenu() }).catch(console.error);
});
bot.on('polling_error', err => console.error('[TG]', err));
