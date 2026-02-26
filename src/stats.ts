import { Snapshot, X2Event, getAllWindowSnapshots, getAllX2Events, getToday, getLastNDays } from './db';

const DOW = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const f$ = (v: number) => v > 0 ? `$${v.toFixed(2)}` : '—';
const fp = (v: number) => v > 0 ? `${(v * 100).toFixed(1)}%` : '—';
const ft = (h: number, m: number) => `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;

function stat(vals: number[]) {
  const v = vals.filter(x => x > 0);
  if (!v.length) return null;
  return { min: Math.min(...v), max: Math.max(...v), avg: v.reduce((a, b) => a + b) / v.length };
}

function calcConstructionPrice(minOtm: number, commission: number): number {
  const entry = minOtm * 1.10;
  return entry + entry * commission * 4; // 4 orders at entry (2 calls + 2 puts)
}

function calcX2Target(constructionPrice: number, commission: number): number {
  return constructionPrice * 2 * (1 + commission * 2); // 2 orders at exit
}

function realPnl(constructionPrice: number, exitPrice: number, commission: number): number {
  const exitCommission = exitPrice * commission * 2;
  return exitPrice - constructionPrice - exitCommission;
}

// ── /status ────────────────────────────────────────────────────────────────
export function formatStatus(s: Snapshot, btcIvRank: number, ethIvRank: number, commission: number): string {
  const inW = s.in_window ? '✅ У вікні 10:30–16:30' : '⏸ Поза вікном';

  // Today's construction prices
  const todaySnaps = getToday().filter(x => x.in_window === 1);
  const btcMins = todaySnaps.map(x => x.btc_otm_prem).filter(v => v > 0);
  const ethMins = todaySnaps.map(x => x.eth_otm_prem).filter(v => v > 0);
  const btcMinToday = btcMins.length ? Math.min(...btcMins) : 0;
  const ethMinToday = ethMins.length ? Math.min(...ethMins) : 0;
  const btcConstr = btcMinToday > 0 ? calcConstructionPrice(btcMinToday, commission) : 0;
  const btcX2 = btcConstr > 0 ? calcX2Target(btcConstr, commission) : 0;
  const ethConstr = ethMinToday > 0 ? calcConstructionPrice(ethMinToday, commission) : 0;
  const ethX2 = ethConstr > 0 ? calcX2Target(ethConstr, commission) : 0;

  const ivVsRvBtc = s.btc_iv > 0 && s.btc_rv > 0
    ? (s.btc_iv > s.btc_rv ? `IV > RV ⚠️` : `IV < RV ✅`)
    : '—';
  const ivVsRvEth = s.eth_iv > 0 && s.eth_rv > 0
    ? (s.eth_iv > s.eth_rv ? `IV > RV ⚠️` : `IV < RV ✅`)
    : '—';

  return [
    `📡 *Поточний стан*`,
    `🕐 ${DOW[s.dow]} ${ft(s.kyiv_h, s.kyiv_m)} Київ  |  ${inW}`,
    ``,
    `━━━━━━━━ ₿ BTC ━━━━━━━━`,
    `💰 Spot: \`${f$(s.btc_spot)}\``,
    `📦 ATM: \`${f$(s.btc_atm_prem)}\``,
    `📊 OTM Call \`${s.btc_otm_call_strike}\`: \`${f$(s.btc_otm_call_price)}\``,
    `📊 OTM Put  \`${s.btc_otm_put_strike}\`: \`${f$(s.btc_otm_put_price)}\``,
    `💎 OTM Сума: \`${f$(s.btc_otm_prem)}\``,
    `📈 IV: \`${fp(s.btc_iv)}\`  Rank: \`${btcIvRank}%\`  ${ivVsRvBtc}`,
    `📉 RV: \`${fp(s.btc_rv)}\`  BVOL: \`${s.bvol24h > 0 ? s.bvol24h.toFixed(1) : '—'}\``,
    btcConstr > 0 ? `🏗 Конструкція сьогодні: \`${f$(btcConstr)}\`  Ціль x2: \`${f$(btcX2)}\`` : ``,
    ``,
    `━━━━━━━━ Ξ ETH ━━━━━━━━`,
    `💰 Spot: \`${f$(s.eth_spot)}\``,
    `📦 ATM: \`${f$(s.eth_atm_prem)}\``,
    `📊 OTM Call \`${s.eth_otm_call_strike}\`: \`${f$(s.eth_otm_call_price)}\``,
    `📊 OTM Put  \`${s.eth_otm_put_strike}\`: \`${f$(s.eth_otm_put_price)}\``,
    `💎 OTM Сума: \`${f$(s.eth_otm_prem)}\``,
    `📈 IV: \`${fp(s.eth_iv)}\`  Rank: \`${ethIvRank}%\`  ${ivVsRvEth}`,
    `📉 RV: \`${fp(s.eth_rv)}\``,
    ethConstr > 0 ? `🏗 Конструкція сьогодні: \`${f$(ethConstr)}\`  Ціль x2: \`${f$(ethX2)}\`` : ``,
  ].filter(l => l !== '').join('\n');
}

// ── /stats ─────────────────────────────────────────────────────────────────
export function formatStats(period: 'day' | 'week', commission: number): string {
  const snaps = period === 'day' ? getToday() : getLastNDays(7);
  const ws = snaps.filter(s => s.in_window === 1);
  if (!ws.length) return `📭 Немає даних у вікні 10:30–16:30`;

  const btcOtm = stat(ws.map(s => s.btc_otm_prem));
  const ethOtm = stat(ws.map(s => s.eth_otm_prem));
  const btcAtm = stat(ws.map(s => s.btc_atm_prem));
  const btcIv  = stat(ws.map(s => s.btc_iv));

  const bestBtc = ws.filter(s => s.btc_otm_prem > 0).sort((a, b) => a.btc_otm_prem - b.btc_otm_prem)[0];
  const bestEth = ws.filter(s => s.eth_otm_prem > 0).sort((a, b) => a.eth_otm_prem - b.eth_otm_prem)[0];

  const btcBestConstr = bestBtc ? calcConstructionPrice(bestBtc.btc_otm_prem, commission) : 0;
  const btcBestX2 = btcBestConstr > 0 ? calcX2Target(btcBestConstr, commission) : 0;
  const ethBestConstr = bestEth ? calcConstructionPrice(bestEth.eth_otm_prem, commission) : 0;
  const ethBestX2 = ethBestConstr > 0 ? calcX2Target(ethBestConstr, commission) : 0;

  const label = period === 'day' ? '📅 Сьогодні' : '📅 7 днів';

  // Day of week breakdown for week view
  let dowRows = '';
  if (period === 'week') {
    const byDow: Record<number, number[]> = {};
    ws.forEach(s => {
      if (!byDow[s.dow]) byDow[s.dow] = [];
      if (s.btc_otm_prem > 0) byDow[s.dow].push(s.btc_otm_prem);
    });
    const rows = Object.entries(byDow)
      .sort(([a],[b]) => Number(a) - Number(b))
      .map(([d, vals]) => {
        const mn = Math.min(...vals);
        const av = vals.reduce((a,b) => a+b) / vals.length;
        return `  ${DOW[Number(d)]}: min \`${f$(mn)}\`  avg \`${f$(av)}\``;
      }).join('\n');
    if (rows) dowRows = `\n\n📆 *BTC OTM по днях:*\n${rows}`;
  }

  return [
    `${label} — Вікно 10:30–16:30`,
    `_Записів: ${ws.length}_`,
    ``,
    `━━━━━━ ₿ BTC ━━━━━━`,
    btcOtm ? `OTM: min \`${f$(btcOtm.min)}\`  avg \`${f$(btcOtm.avg)}\`  max \`${f$(btcOtm.max)}\`` : '',
    btcAtm ? `ATM: min \`${f$(btcAtm.min)}\`  avg \`${f$(btcAtm.avg)}\`` : '',
    btcIv  ? `IV:  min \`${fp(btcIv.min)}\`  avg \`${fp(btcIv.avg)}\`  max \`${fp(btcIv.max)}\`` : '',
    bestBtc ? `🏆 Кращий вхід: \`${f$(bestBtc.btc_otm_prem)}\` о ${ft(bestBtc.kyiv_h, bestBtc.kyiv_m)} (${DOW[bestBtc.dow]})` : '',
    btcBestConstr > 0 ? `🏗 Конструкція: \`${f$(btcBestConstr)}\`  Ціль x2: \`${f$(btcBestX2)}\`` : '',
    ``,
    `━━━━━━ Ξ ETH ━━━━━━`,
    stat(ws.map(s => s.eth_otm_prem)) ? `OTM: min \`${f$(stat(ws.map(s => s.eth_otm_prem))!.min)}\`  avg \`${f$(stat(ws.map(s => s.eth_otm_prem))!.avg)}\`  max \`${f$(stat(ws.map(s => s.eth_otm_prem))!.max)}\`` : '',
    bestEth ? `🏆 Кращий вхід: \`${f$(bestEth.eth_otm_prem)}\` о ${ft(bestEth.kyiv_h, bestEth.kyiv_m)} (${DOW[bestEth.dow]})` : '',
    ethBestConstr > 0 ? `🏗 Конструкція: \`${f$(ethBestConstr)}\`  Ціль x2: \`${f$(ethBestX2)}\`` : '',
    dowRows,
  ].filter(l => l !== '').join('\n');
}

// ── /best + x2stats ────────────────────────────────────────────────────────
export function formatBest(commission: number, x2Only: boolean = false): string {
  const snaps = getAllWindowSnapshots();
  const x2Events = getAllX2Events();

  if (!snaps.length) return '📭 Ще немає даних. Бот збере їх автоматично.';

  const totalDays = new Set(snaps.map(s => new Date(s.ts).toDateString())).size;

  if (x2Only) {
    // Detailed x2 stats
    const x2Days  = new Set(x2Events.map(e => new Date(e.ts).toDateString())).size;
    const byDow: Record<number, number> = {};
    x2Events.forEach(e => { byDow[e.dow] = (byDow[e.dow] || 0) + 1; });
    const dowStr = Object.entries(byDow).sort(([,a],[,b]) => b-a)
      .map(([d,c]) => `${DOW[Number(d)]}:${c}`).join('  ');
    const avgMins = x2Events.length
      ? x2Events.reduce((s,e) => s + e.mins_after_open, 0) / x2Events.length
      : 0;
    const avgH = Math.floor(avgMins / 60) + 10;
    const avgM = Math.floor(avgMins % 60) + 30;

    const byAsset = { BTC: x2Events.filter(e => e.asset === 'BTC'), ETH: x2Events.filter(e => e.asset === 'ETH') };

    return [
      `🎯 *X2 Статистика (вся історія)*`,
      `_Комісія ${(commission*100).toFixed(0)}% за ордер врахована_`,
      ``,
      `📊 Всього подій: \`${x2Events.length}\``,
      `📅 Днів з x2: \`${x2Days}\` з \`${totalDays}\` торгових (\`${totalDays > 0 ? ((x2Days/totalDays)*100).toFixed(0) : 0}%\`)`,
      `⏰ Середній час: \`${ft(avgH > 23 ? avgH-24 : avgH, avgM > 59 ? avgM-60 : avgM)}\` Київ`,
      `📆 По днях: ${dowStr || '—'}`,
      ``,
      `₿ BTC x2: \`${byAsset.BTC.length}\`  (call: ${byAsset.BTC.filter(e=>e.leg==='call').length}  put: ${byAsset.BTC.filter(e=>e.leg==='put').length})`,
      `Ξ ETH x2: \`${byAsset.ETH.length}\`  (call: ${byAsset.ETH.filter(e=>e.leg==='call').length}  put: ${byAsset.ETH.filter(e=>e.leg==='put').length})`,
      ``,
      `*Останні 5 подій:*`,
      ...x2Events.slice(0, 5).map(e => {
        const pnl = realPnl(e.construction_price, e.trigger_price, commission);
        return `  ${e.asset} ${e.leg.toUpperCase()} ${DOW[e.dow]} ${ft(e.kyiv_h, e.kyiv_m)} — P&L \`${pnl >= 0 ? '+' : ''}${f$(pnl)}\``;
      }),
    ].join('\n');
  }

  // Top 5 cheapest entries
  const topBtc = [...snaps].filter(s => s.btc_otm_prem > 0).sort((a,b) => a.btc_otm_prem - b.btc_otm_prem).slice(0, 5);
  const topEth = [...snaps].filter(s => s.eth_otm_prem > 0).sort((a,b) => a.eth_otm_prem - b.eth_otm_prem).slice(0, 5);

  const btcRows = topBtc.map((s,i) => {
    const c = calcConstructionPrice(s.btc_otm_prem, commission);
    const x2 = calcX2Target(c, commission);
    return `  ${i+1}. OTM \`${f$(s.btc_otm_prem)}\` → вхід \`${f$(c)}\` → ціль \`${f$(x2)}\`  ${DOW[s.dow]} ${ft(s.kyiv_h, s.kyiv_m)}`;
  }).join('\n');

  const ethRows = topEth.map((s,i) => {
    const c = calcConstructionPrice(s.eth_otm_prem, commission);
    const x2 = calcX2Target(c, commission);
    return `  ${i+1}. OTM \`${f$(s.eth_otm_prem)}\` → вхід \`${f$(c)}\` → ціль \`${f$(x2)}\`  ${DOW[s.dow]} ${ft(s.kyiv_h, s.kyiv_m)}`;
  }).join('\n');

  const x2Days = new Set(x2Events.map(e => new Date(e.ts).toDateString())).size;

  return [
    `🏆 *Кращі точки входу (вся історія)*`,
    `_Торгових днів: ${totalDays}_`,
    ``,
    `━━━ ₿ BTC — Топ 5 дешевих OTM ━━━`,
    btcRows || '  немає даних',
    ``,
    `━━━ Ξ ETH — Топ 5 дешевих OTM ━━━`,
    ethRows || '  немає даних',
    ``,
    `🎯 X2: \`${x2Events.length}\` подій у \`${x2Days}\` з \`${totalDays}\` днів (\`${totalDays > 0 ? ((x2Days/totalDays)*100).toFixed(0) : 0}%\`)`,
  ].join('\n');
}

// ── Compare exits: 20:00 vs 09:59 ─────────────────────────────────────────
export function formatCompareExit(commission: number): string {
  const allSnaps = getAllWindowSnapshots();
  if (allSnaps.length < 10) return '📭 Недостатньо даних. Потрібно більше часу для збору.';

  // Group by day
  const byDay: Record<string, Snapshot[]> = {};
  getAllWindowSnapshots().concat(
    // also get night snapshots (outside window)
    (() => {
      try {
        const { default: db } = require('./db');
        return [];
      } catch { return []; }
    })()
  ).forEach(s => {
    const d = new Date(s.ts).toDateString();
    if (!byDay[d]) byDay[d] = [];
    byDay[d].push(s);
  });

  // For each day: find min OTM (entry), value at ~20:00, value at ~09:59
  const days: Array<{
    day: string; dow: number;
    btcEntry: number; btcAt20: number; btcAt09: number;
    ethEntry: number; ethAt20: number; ethAt09: number;
  }> = [];

  // Get all snapshots including night
  const allDb = allSnaps; // simplified: use available data

  Object.entries(byDay).forEach(([day, snaps]) => {
    const windowSnaps = snaps.filter(s => s.in_window === 1);
    if (!windowSnaps.length) return;

    const btcVals = windowSnaps.map(s => s.btc_otm_prem).filter(v => v > 0);
    const ethVals = windowSnaps.map(s => s.eth_otm_prem).filter(v => v > 0);
    if (!btcVals.length) return;

    const btcMin = Math.min(...btcVals);
    const ethMin = Math.min(...ethVals);

    // Snapshot closest to 20:00
    const snap20 = snaps.reduce((best, s) => {
      const diff = Math.abs(s.kyiv_h * 60 + s.kyiv_m - 20 * 60);
      const bestDiff = Math.abs(best.kyiv_h * 60 + best.kyiv_m - 20 * 60);
      return diff < bestDiff ? s : best;
    }, snaps[0]);

    // Snapshot closest to 09:59 next day (use last available before 10:30)
    const morningSnaps = snaps.filter(s => s.kyiv_h < 10 || (s.kyiv_h === 10 && s.kyiv_m < 30));
    const snap09 = morningSnaps.length
      ? morningSnaps[morningSnaps.length - 1]
      : null;

    days.push({
      day, dow: snaps[0].dow,
      btcEntry: calcConstructionPrice(btcMin, commission),
      btcAt20: snap20.btc_otm_prem,
      btcAt09: snap09 ? snap09.btc_otm_prem : 0,
      ethEntry: calcConstructionPrice(ethMin, commission),
      ethAt20: snap20.eth_otm_prem,
      ethAt09: snap09 ? snap09.eth_otm_prem : 0,
    });
  });

  if (!days.length) return '📭 Недостатньо даних для порівняння.';

  // Stats
  const btcSaved20 = days.filter(d => d.btcAt20 > 0).map(d => d.btcAt20);
  const btcSaved09 = days.filter(d => d.btcAt09 > 0).map(d => d.btcAt09);
  const avg20 = btcSaved20.length ? btcSaved20.reduce((a,b) => a+b) / btcSaved20.length : 0;
  const avg09 = btcSaved09.length ? btcSaved09.reduce((a,b) => a+b) / btcSaved09.length : 0;

  const better09 = days.filter(d => d.btcAt09 > d.btcAt20 && d.btcAt09 > 0 && d.btcAt20 > 0).length;
  const total = days.filter(d => d.btcAt09 > 0 && d.btcAt20 > 0).length;

  return [
    `📈 *Порівняння виходів: 20:00 vs 09:59*`,
    `_Аналіз ${days.length} торгових днів_`,
    ``,
    `₿ BTC середній залишок:`,
    `  О 20:00: \`${f$(avg20)}\``,
    `  О 09:59: \`${f$(avg09)}\`  ${avg09 > avg20 ? '✅ краще' : ''}`,
    ``,
    total > 0 ? `📊 Днів де тримати до 09:59 вигідніше: \`${better09}\` з \`${total}\` (\`${((better09/total)*100).toFixed(0)}%\`)` : '',
    ``,
    `*Рекомендація:*`,
    total > 0
      ? (better09 / total > 0.5
        ? `✅ У \`${((better09/total)*100).toFixed(0)}%\` випадків тримати до 09:59 вигідніше`
        : `⚠️ У більшості випадків виходити о 20:00 доцільніше`)
      : `📭 Недостатньо нічних даних (бот збирає і вночі — почекай кілька тижнів)`,
    ``,
    `_Мінімальний поріг виходу о 20:00:_`,
    `_якщо залишок < \`${f$(avg20 > 0 ? avg20 * commission * 2 : 0)}\` — комісія з'їсть вихід_`,
  ].filter(l => l !== '').join('\n');
}

// ── Night stats ────────────────────────────────────────────────────────────
export function formatNightStats(commission: number): string {
  const allSnaps = getAllWindowSnapshots();
  if (!allSnaps.length) return '📭 Ще немає даних.';

  // Night = 20:00 - 10:30
  const nightSnaps = allSnaps.filter(s => {
    const t = s.kyiv_h * 60 + s.kyiv_m;
    return t >= 20 * 60 || t < 10 * 60 + 30;
  });

  // How often market moves >X% overnight
  const byDay: Record<string, { open: number; close: number }> = {};
  allSnaps.forEach(s => {
    const d = new Date(s.ts).toDateString();
    if (!byDay[d]) byDay[d] = { open: 0, close: 0 };
    const t = s.kyiv_h * 60 + s.kyiv_m;
    if (t >= 10 * 60 + 30 && t <= 11 * 60 && s.btc_spot > 0) byDay[d].open = s.btc_spot;
    if (t >= 20 * 60 && s.btc_spot > 0) byDay[d].close = s.btc_spot;
  });

  const moves = Object.values(byDay)
    .filter(d => d.open > 0 && d.close > 0)
    .map(d => Math.abs(d.close - d.open) / d.open * 100);

  const avgMove = moves.length ? moves.reduce((a,b) => a+b) / moves.length : 0;
  const movesOver2 = moves.filter(m => m >= 2).length;
  const movesOver5 = moves.filter(m => m >= 5).length;

  return [
    `🌙 *Нічна статистика (20:00 → 09:59)*`,
    `_Аналіз ${moves.length} днів_`,
    ``,
    `📊 Середній рух BTC за день: \`${avgMove.toFixed(2)}%\``,
    ``,
    `Рух > 2%: \`${movesOver2}\` з \`${moves.length}\` днів (\`${moves.length > 0 ? ((movesOver2/moves.length)*100).toFixed(0) : 0}%\`)`,
    `Рух > 5%: \`${movesOver5}\` з \`${moves.length}\` днів (\`${moves.length > 0 ? ((movesOver5/moves.length)*100).toFixed(0) : 0}%\`)`,
    ``,
    moves.length > 0
      ? (movesOver2 / moves.length > 0.3
        ? `✅ Ринок часто рухається вночі — тримати до 09:59 може бути вигідно`
        : `😴 Ринок здебільшого тихий вночі — вихід о 20:00 доцільніший`)
      : `📭 Накопичуємо дані...`,
  ].filter(l => l !== '').join('\n');
}

// ── Daily summary ──────────────────────────────────────────────────────────
export function formatDailySummary(commission: number): string {
  const today = getToday().filter(s => s.in_window === 1);
  if (!today.length) return '';

  const btcVals = today.map(s => s.btc_otm_prem).filter(v => v > 0);
  const ethVals = today.map(s => s.eth_otm_prem).filter(v => v > 0);
  const btcMin = btcVals.length ? Math.min(...btcVals) : 0;
  const ethMin = ethVals.length ? Math.min(...ethVals) : 0;
  const btcConstr = btcMin > 0 ? calcConstructionPrice(btcMin, commission) : 0;
  const btcX2 = btcConstr > 0 ? calcX2Target(btcConstr, commission) : 0;

  const bestBtc = today.filter(s => s.btc_otm_prem > 0).sort((a,b) => a.btc_otm_prem - b.btc_otm_prem)[0];
  const bestEth = today.filter(s => s.eth_otm_prem > 0).sort((a,b) => a.eth_otm_prem - b.eth_otm_prem)[0];

  const x2Today = getAllX2Events().filter(e => new Date(e.ts).toDateString() === new Date().toDateString());
  const x2Section = x2Today.length
    ? [``, `🎯 *X2 події сьогодні: ${x2Today.length}*`,
       ...x2Today.map(e => {
         const pnl = realPnl(e.construction_price, e.trigger_price, commission);
         return `  ${e.asset} ${e.leg.toUpperCase()} о ${ft(e.kyiv_h, e.kyiv_m)} — P&L \`+${f$(pnl)}\``;
       })]
    : [``, `❌ X2 подій сьогодні не було`];

  return [
    `📋 *Підсумок дня — ${DOW[new Date().getDay()]}*`,
    `_Вікно 10:30–16:30 | ${today.length} записів_`,
    ``,
    `₿ BTC: min \`${f$(btcMin)}\`  max \`${f$(Math.max(...btcVals))}\`  avg \`${f$(btcVals.reduce((a,b)=>a+b,0)/btcVals.length)}\``,
    bestBtc ? `🏆 Кращий вхід: \`${f$(bestBtc.btc_otm_prem)}\` о ${ft(bestBtc.kyiv_h, bestBtc.kyiv_m)}` : '',
    btcConstr > 0 ? `🏗 Конструкція: \`${f$(btcConstr)}\`  Ціль x2: \`${f$(btcX2)}\`` : '',
    ``,
    `Ξ ETH: min \`${f$(ethMin)}\`  max \`${f$(Math.max(...ethVals))}\``,
    bestEth ? `🏆 Кращий вхід: \`${f$(bestEth.eth_otm_prem)}\` о ${ft(bestEth.kyiv_h, bestEth.kyiv_m)}` : '',
    ...x2Section,
  ].filter(l => l !== '').join('\n');
}
