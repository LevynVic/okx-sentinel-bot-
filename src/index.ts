import TelegramBot, { CallbackQuery, Message } from 'node-telegram-bot-api';
import cron from 'node-cron';
import { collectAll } from './okx';
import {
  saveSnapshot, saveX2Event,
  getLatest, getToday, getAllWindowSnapshots, getTotalSnapshotCount,
  calcIvRank, Snapshot, X2Event, getAllX2Events, getLastNDays
} from './db';
import { formatStatus, formatStats, formatBest, formatDailySummary, formatCompareExit, formatNightStats } from './stats';
import { createWriteStream } from 'fs';
import path from 'path';

const TOKEN   = process.env.TELEGRAM_BOT_TOKEN!;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID!;

// Commission per order (configurable)
let COMMISSION = parseFloat(process.env.COMMISSION || '0.07');

if (!TOKEN || !CHAT_ID) {
  console.error('❌ Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID');
  process.exit(1);
}

const bot = new TelegramBot(TOKEN, { polling: true });

// ── Kyiv time ──────────────────────────────────────────────────────────────
function getKyivTime() {
  const now = new Date();
  const jan = new Date(now.getFullYear(), 0, 1).getTimezoneOffset();
  const jul = new Date(now.getFullYear(), 6, 1).getTimezoneOffset();
  const offset = now.getTimezoneOffset() < Math.max(jan, jul) ? 3 : 2;
  const kyivMs = now.getTime() + now.getTimezoneOffset() * 60000 + offset * 3600000;
  const kyiv = new Date(kyivMs);
  return { h: kyiv.getHours(), m: kyiv.getMinutes(), s: kyiv.getSeconds(), dow: kyiv.getDay(), offset };
}

function isInWindow(h: number, m: number): boolean {
  const t = h * 60 + m;
  return t >= 10 * 60 + 30 && t < 16 * 60 + 30;
}

function isNightWindow(h: number, m: number): boolean {
  const t = h * 60 + m;
  return t >= 20 * 60 || t < 10 * 60;
}

// ── X2 tracker ─────────────────────────────────────────────────────────────
const todayMin: Record<string, number> = { btc: 0, eth: 0 };
const x2Fired: Set<string> = new Set();

function calcConstructionPrice(minOtm: number): number {
  const entry = minOtm * 1.10;
  // Commission on each leg at entry (4 legs = 4 orders)
  const commissionEntry = entry * COMMISSION * 4;
  return entry + commissionEntry;
}

function calcX2Target(constructionPrice: number): number {
  // Need leg to reach: construction * 2 + exit commission (2 orders)
  const commissionExit = constructionPrice * 2 * COMMISSION * 2;
  return constructionPrice * 2 + commissionExit;
}

function checkX2(snap: Snapshot, kyivH: number, kyivM: number, dow: number) {
  const minsAfterOpen = kyivH * 60 + kyivM - (10 * 60 + 30);
  const dateStr = new Date().toDateString();

  for (const asset of ['btc', 'eth'] as const) {
    const otmCall = asset === 'btc' ? snap.btc_otm_call_price : snap.eth_otm_call_price;
    const otmPut  = asset === 'btc' ? snap.btc_otm_put_price  : snap.eth_otm_put_price;
    const otmPrem = asset === 'btc' ? snap.btc_otm_prem       : snap.eth_otm_prem;

    if (otmPrem > 0 && (todayMin[asset] === 0 || otmPrem < todayMin[asset])) {
      todayMin[asset] = otmPrem;
    }
    if (todayMin[asset] <= 0) continue;

    const constructionPrice = calcConstructionPrice(todayMin[asset]);
    const x2Target = calcX2Target(constructionPrice);

    for (const [leg, price] of [['call', otmCall], ['put', otmPut]] as [string, number][]) {
      const key = `${asset.toUpperCase()}-${leg}-${dateStr}`;
      if (!x2Fired.has(key) && price >= x2Target) {
        x2Fired.add(key);

        const event: X2Event = {
          ts: snap.ts, asset: asset.toUpperCase(), leg,
          construction_price: constructionPrice,
          x2_target: x2Target,
          trigger_price: price,
          dow, kyiv_h: kyivH, kyiv_m: kyivM,
          mins_after_open: minsAfterOpen,
        };
        saveX2Event(event);

        const msg = [
          `🎯 *X2 ПОДІЯ!*`,
          `${asset.toUpperCase()} OTM ${leg.toUpperCase()} = \`$${price.toFixed(2)}\``,
          ``,
          `💰 Мін OTM сьогодні: \`$${todayMin[asset].toFixed(2)}\``,
          `🏗 Ціна конструкції (+10% +комісії): \`$${constructionPrice.toFixed(2)}\``,
          `🎯 Ціль x2 (з комісіями): \`$${x2Target.toFixed(2)}\``,
          `✅ Досягнуто: \`$${price.toFixed(2)}\``,
          `⏰ ${String(kyivH).padStart(2,'0')}:${String(kyivM).padStart(2,'0')} Київ`,
        ].join('\n');

        bot.sendMessage(CHAT_ID, msg, { parse_mode: 'Markdown' }).catch(console.error);
      }
    }
  }
}

// ── Main collector ─────────────────────────────────────────────────────────
async function runCollect(): Promise<Snapshot | null> {
  console.log(`[${new Date().toISOString()}] Collecting...`);
  const data = await collectAll();
  if (!data) { console.error('Collection failed'); return null; }

  const { h, m, dow } = getKyivTime();
  const inWindow  = isInWindow(h, m) ? 1 : 0;
  const inNight   = isNightWindow(h, m) ? 1 : 0;

  const btcIvRank = calcIvRank('btc', data.btcIv);
  const ethIvRank = calcIvRank('eth', data.ethIv);

  const snap: Snapshot = {
    ts: Date.now(), dow, kyiv_h: h, kyiv_m: m, in_window: inWindow,
    btc_spot: data.btcSpot, btc_atm_strike: data.btcAtmStrike, btc_atm_prem: data.btcAtmPrem,
    btc_otm_call_strike: data.btcOtmCallStrike, btc_otm_call_price: data.btcOtmCallPrice,
    btc_otm_put_strike: data.btcOtmPutStrike, btc_otm_put_price: data.btcOtmPutPrice,
    btc_otm_prem: data.btcOtmPrem, btc_iv: data.btcIv, btc_rv: data.btcRv, btc_iv_rank: btcIvRank,
    eth_spot: data.ethSpot, eth_atm_strike: data.ethAtmStrike, eth_atm_prem: data.ethAtmPrem,
    eth_otm_call_strike: data.ethOtmCallStrike, eth_otm_call_price: data.ethOtmCallPrice,
    eth_otm_put_strike: data.ethOtmPutStrike, eth_otm_put_price: data.ethOtmPutPrice,
    eth_otm_prem: data.ethOtmPrem, eth_iv: data.ethIv, eth_rv: data.ethRv, eth_iv_rank: ethIvRank,
    bvol24h: data.bvol24h,
  };

  saveSnapshot(snap);
  if (inWindow) checkX2(snap, h, m, dow);

  // Reset at midnight Kyiv
  if (h === 0 && m < 5) {
    todayMin.btc = 0; todayMin.eth = 0; x2Fired.clear();
  }

  console.log(`[${new Date().toISOString()}] Saved. BTC: $${data.btcSpot} OTM: $${data.btcOtmPrem?.toFixed(2)}`);
  return snap;
}

// ── Menu builder ───────────────────────────────────────────────────────────
function mainMenu() {
  return {
    inline_keyboard: [
      [
        { text: '📡 Статус', callback_data: 'status' },
        { text: '🔄 Оновити', callback_data: 'refresh' },
      ],
      [
        { text: '📅 Сьогодні', callback_data: 'stats_day' },
        { text: '📅 Тиждень',  callback_data: 'stats_week' },
      ],
      [
        { text: '🏆 Кращі входи', callback_data: 'best' },
        { text: '🎯 X2 статистика', callback_data: 'x2stats' },
      ],
      [
        { text: '📈 20:00 vs 09:59', callback_data: 'compare_exit' },
        { text: '🌙 Нічна статистика', callback_data: 'night_stats' },
      ],
      [
        { text: '⚙️ Комісія: ' + (COMMISSION * 100).toFixed(0) + '%', callback_data: 'commission' },
        { text: '📥 Експорт CSV', callback_data: 'export' },
      ],
    ]
  };
}

function backMenu() {
  return {
    inline_keyboard: [[{ text: '« Головне меню', callback_data: 'main_menu' }]]
  };
}

// ── Send/edit main menu ────────────────────────────────────────────────────
async function sendMainMenu(chatId: number, snap: Snapshot | null) {
  const { h, m } = getKyivTime();
  const inW = snap && isInWindow(snap.kyiv_h, snap.kyiv_m);
  const totalSnaps = getTotalSnapshotCount();

  const header = [
    `🤖 *OKX Sentinel*`,
    `🕐 ${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')} Київ  |  ${inW ? '✅ У вікні' : '⏸ Поза вікном'}`,
    snap ? `₿ \`$${snap.btc_spot.toFixed(0)}\`  OTM \`$${snap.btc_otm_prem.toFixed(2)}\`` : ``,
    snap ? `Ξ \`$${snap.eth_spot.toFixed(0)}\`  OTM \`$${snap.eth_otm_prem.toFixed(2)}\`` : ``,
    `_📦 Записів у БД: ${totalSnaps}_`,
  ].filter(Boolean).join('\n');

  return bot.sendMessage(chatId, header, {
    parse_mode: 'Markdown',
    reply_markup: mainMenu(),
  });
}

async function editMainMenu(chatId: number, messageId: number, snap: Snapshot | null) {
  const { h, m } = getKyivTime();
  const inW = snap ? isInWindow(snap.kyiv_h, snap.kyiv_m) : false;
  const totalSnaps = getTotalSnapshotCount();

  const header = [
    `🤖 *OKX Sentinel*`,
    `🕐 ${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')} Київ  |  ${inW ? '✅ У вікні' : '⏸ Поза вікном'}`,
    snap ? `₿ \`$${snap.btc_spot.toFixed(0)}\`  OTM \`$${snap.btc_otm_prem.toFixed(2)}\`` : ``,
    snap ? `Ξ \`$${snap.eth_spot.toFixed(0)}\`  OTM \`$${snap.eth_otm_prem.toFixed(2)}\`` : ``,
    `_📦 Записів у БД: ${totalSnaps}_`,
  ].filter(Boolean).join('\n');

  return bot.editMessageText(header, {
    chat_id: chatId,
    message_id: messageId,
    parse_mode: 'Markdown',
    reply_markup: mainMenu(),
  }).catch(() => {});
}

// ── Callback handler ───────────────────────────────────────────────────────
bot.on('callback_query', async (query: CallbackQuery) => {
  const chatId = query.message!.chat.id;
  const msgId  = query.message!.message_id;
  const data   = query.data!;

  // Always answer to remove loading spinner
  bot.answerCallbackQuery(query.id).catch(() => {});

  if (data === 'main_menu') {
    const snap = getLatest();
    await editMainMenu(chatId, msgId, snap);
    return;
  }

  if (data === 'refresh') {
    await bot.editMessageText('⏳ Оновлюю дані...', {
      chat_id: chatId, message_id: msgId, parse_mode: 'Markdown'
    }).catch(() => {});
    const snap = await runCollect();
    await editMainMenu(chatId, msgId, snap || getLatest());
    return;
  }

  if (data === 'status') {
    const snap = getLatest();
    if (!snap) {
      await bot.editMessageText('📭 Ще немає даних. Натисни 🔄 Оновити', {
        chat_id: chatId, message_id: msgId,
        reply_markup: backMenu(),
      }).catch(() => {});
      return;
    }
    const text = formatStatus(snap, snap.btc_iv_rank, snap.eth_iv_rank, COMMISSION);
    await bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown', reply_markup: backMenu(),
    }).catch(() => {});
    return;
  }

  if (data === 'stats_day' || data === 'stats_week') {
    const period = data === 'stats_day' ? 'day' : 'week';
    const text = formatStats(period, COMMISSION);
    await bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown', reply_markup: backMenu(),
    }).catch(() => {});
    return;
  }

  if (data === 'best' || data === 'x2stats') {
    const text = formatBest(COMMISSION, data === 'x2stats');
    await bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown', reply_markup: backMenu(),
    }).catch(() => {});
    return;
  }

  if (data === 'compare_exit') {
    const text = formatCompareExit(COMMISSION);
    await bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown', reply_markup: backMenu(),
    }).catch(() => {});
    return;
  }

  if (data === 'night_stats') {
    const text = formatNightStats(COMMISSION);
    await bot.editMessageText(text, {
      chat_id: chatId, message_id: msgId,
      parse_mode: 'Markdown', reply_markup: backMenu(),
    }).catch(() => {});
    return;
  }

  if (data === 'commission') {
    await bot.editMessageText(
      `⚙️ *Налаштування комісії*\n\nПоточна комісія: \`${(COMMISSION * 100).toFixed(0)}%\` за кожен ордер\n\nОбери нове значення:`,
      {
        chat_id: chatId, message_id: msgId,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '5%',  callback_data: 'set_commission_5' },
              { text: '7%',  callback_data: 'set_commission_7' },
              { text: '10%', callback_data: 'set_commission_10' },
            ],
            [{ text: '« Назад', callback_data: 'main_menu' }],
          ]
        }
      }
    ).catch(() => {});
    return;
  }

  if (data.startsWith('set_commission_')) {
    const pct = parseInt(data.replace('set_commission_', ''));
    COMMISSION = pct / 100;
    const snap = getLatest();
    await editMainMenu(chatId, msgId, snap || null);
    return;
  }

  if (data === 'export') {
    await bot.editMessageText('⏳ Генерую CSV...', {
      chat_id: chatId, message_id: msgId,
      reply_markup: backMenu(),
    }).catch(() => {});

    const snaps = getAllWindowSnapshots();
    if (!snaps.length) {
      await bot.sendMessage(chatId, '📭 Немає даних для експорту.');
      return;
    }

    const filePath = path.join(process.env.DATA_DIR || './data', 'export.csv');
    const ws = createWriteStream(filePath);
    const DOW_NAMES = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

    const header = [
      'timestamp','kyiv_time','day_of_week','in_window',
      'btc_spot','btc_atm_prem','btc_otm_call_price','btc_otm_put_price','btc_otm_prem',
      'btc_iv','btc_rv','btc_iv_rank',
      'eth_spot','eth_atm_prem','eth_otm_call_price','eth_otm_put_price','eth_otm_prem',
      'eth_iv','eth_rv','eth_iv_rank','bvol24h',
      'construction_price_btc','x2_target_btc',
      'construction_price_eth','x2_target_eth',
    ].join(',');
    ws.write(header + '\n');

    // Group by day to calc daily min for construction price
    const byDay: Record<string, Snapshot[]> = {};
    snaps.forEach(s => {
      const d = new Date(s.ts).toDateString();
      if (!byDay[d]) byDay[d] = [];
      byDay[d].push(s);
    });

    const dayMins: Record<string, { btc: number; eth: number }> = {};
    Object.entries(byDay).forEach(([day, daySnaps]) => {
      const btcVals = daySnaps.map(s => s.btc_otm_prem).filter(v => v > 0);
      const ethVals = daySnaps.map(s => s.eth_otm_prem).filter(v => v > 0);
      dayMins[day] = {
        btc: btcVals.length ? Math.min(...btcVals) : 0,
        eth: ethVals.length ? Math.min(...ethVals) : 0,
      };
    });

    snaps.forEach(s => {
      const day = new Date(s.ts).toDateString();
      const mins = dayMins[day] || { btc: 0, eth: 0 };
      const btcConstr = mins.btc > 0 ? calcConstructionPrice(mins.btc) : 0;
      const btcX2 = btcConstr > 0 ? calcX2Target(btcConstr) : 0;
      const ethConstr = mins.eth > 0 ? calcConstructionPrice(mins.eth) : 0;
      const ethX2 = ethConstr > 0 ? calcX2Target(ethConstr) : 0;

      const row = [
        new Date(s.ts).toISOString(),
        `${String(s.kyiv_h).padStart(2,'0')}:${String(s.kyiv_m).padStart(2,'0')}`,
        DOW_NAMES[s.dow], s.in_window,
        s.btc_spot, s.btc_atm_prem, s.btc_otm_call_price, s.btc_otm_put_price, s.btc_otm_prem,
        s.btc_iv?.toFixed(4), s.btc_rv?.toFixed(4), s.btc_iv_rank,
        s.eth_spot, s.eth_atm_prem, s.eth_otm_call_price, s.eth_otm_put_price, s.eth_otm_prem,
        s.eth_iv?.toFixed(4), s.eth_rv?.toFixed(4), s.eth_iv_rank, s.bvol24h,
        btcConstr.toFixed(2), btcX2.toFixed(2),
        ethConstr.toFixed(2), ethX2.toFixed(2),
      ].join(',');
      ws.write(row + '\n');
    });

    ws.end(() => {
      bot.sendDocument(chatId, filePath, {}, {
        filename: `okx_sentinel_${new Date().toISOString().slice(0,10)}.csv`,
        contentType: 'text/csv',
      }).catch(e => {
        console.error(e);
        bot.sendMessage(chatId, '❌ Помилка відправки файлу');
      });
    });

    // Restore menu
    setTimeout(() => editMainMenu(chatId, msgId, getLatest()), 2000);
    return;
  }
});

// ── /start and /menu ───────────────────────────────────────────────────────
bot.onText(/\/start|\/menu/, async (msg: Message) => {
  const snap = getLatest();
  await sendMainMenu(msg.chat.id, snap);
});

// ── Cron: collect every 5 min ──────────────────────────────────────────────
cron.schedule('*/5 * * * *', runCollect);

// ── Cron: daily summary at 16:35 Kyiv (14:35 UTC winter) ──────────────────
cron.schedule('35 14 * * *', () => {
  const summary = formatDailySummary(COMMISSION);
  if (summary) {
    bot.sendMessage(CHAT_ID, summary, { parse_mode: 'Markdown' })
      .then(() => sendMainMenu(parseInt(CHAT_ID), getLatest()))
      .catch(console.error);
  }
});

// ── Start ──────────────────────────────────────────────────────────────────
console.log('🤖 OKX Sentinel Bot starting...');
console.log(`📦 Total snapshots: ${getTotalSnapshotCount()}`);
console.log(`💰 Commission: ${(COMMISSION * 100).toFixed(0)}%`);

runCollect().then(snap => {
  sendMainMenu(parseInt(CHAT_ID), snap).catch(console.error);
});

bot.on('polling_error', (err) => console.error('[TG polling]', err));
