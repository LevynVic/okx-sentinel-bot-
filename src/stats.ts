import {
  Snapshot, DailyDelta,
  getAllWindowSnapshots, getAllX2Events, getToday, getLastNDays,
  getTodayDeltas, getAllDeltas, getDeltasByDelta
} from './db';

const DOW  = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const f$   = (v: number) => v > 0 ? `$${v.toFixed(2)}` : '—';
const fp   = (v: number) => v > 0 ? `${(v*100).toFixed(1)}%` : '—';
const ft   = (h: number, m: number) => `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
const fmin = (t: number) => t > 0 ? ft(Math.floor(t/60), t%60) : '—';

function st(vals: number[]) {
  const v = vals.filter(x => x > 0);
  if (!v.length) return null;
  return { min: Math.min(...v), max: Math.max(...v), avg: v.reduce((a,b)=>a+b)/v.length };
}

function calcEntry(strangle: number, commission: number): number {
  const base = strangle * 1.10;
  return base + base * commission * 4;
}
function calcX2(entry: number, commission: number): number {
  return entry * 2 * (1 + commission * 2);
}

// ── /status ────────────────────────────────────────────────────────────────
export function formatStatus(s: Snapshot, btcIvRank: number, ethIvRank: number, commission: number): string {
  const inW = s.in_window ? '✅ У вікні 10:30–16:30' : '⏸ Поза вікном';
  const ivBtc = s.btc_iv > 0 && s.btc_rv > 0 ? (s.btc_iv > s.btc_rv ? 'IV>RV ⚠️' : 'IV<RV ✅') : '—';
  const ivEth = s.eth_iv > 0 && s.eth_rv > 0 ? (s.eth_iv > s.eth_rv ? 'IV>RV ⚠️' : 'IV<RV ✅') : '—';
  const todayD = getTodayDeltas();

  const deltaLines = todayD.length ? [
    ``,
    `━━━━━━ 📌 Дельти (мін за день) ━━━━━━`,
    ...todayD.map(d => {
      const status = d.x2_hit
        ? `✅ X2! ${d.x2_leg?.toUpperCase()} \`${f$(d.x2_hit_price)}\` о ${fmin(d.x2_hit_time)}`
        : `⏳ мін \`${f$(d.min_strangle)}\`  ціль \`${f$(d.x2_target)}\``;
      return `  Δ${d.delta}: ${status}${d.delta === 1500 ? ' ← осн.' : ''}`;
    }),
  ] : [];

  return [
    `📡 *Поточний стан*`,
    `🕐 ${DOW[s.dow]} ${ft(s.kyiv_h, s.kyiv_m)} Київ  |  ${inW}`,
    ``,
    `━━━━━━ ₿ BTC ━━━━━━`,
    `💰 Spot: \`${f$(s.btc_spot)}\``,
    `📦 ATM: \`${f$(s.btc_atm_prem)}\``,
    `📊 OTM Call \`${s.btc_otm_call_strike}\`: \`${f$(s.btc_otm_call_price)}\``,
    `📊 OTM Put  \`${s.btc_otm_put_strike}\`: \`${f$(s.btc_otm_put_price)}\``,
    `💎 OTM Сума: \`${f$(s.btc_otm_prem)}\``,
    `📈 IV: \`${fp(s.btc_iv)}\`  Rank: \`${btcIvRank}%\`  ${ivBtc}`,
    `📉 RV: \`${fp(s.btc_rv)}\`  BVOL: \`${s.bvol24h > 0 ? s.bvol24h.toFixed(1) : '—'}\``,
    ``,
    `━━━━━━ Ξ ETH ━━━━━━`,
    `💰 Spot: \`${f$(s.eth_spot)}\``,
    `💎 OTM Сума: \`${f$(s.eth_otm_prem)}\``,
    `📈 IV: \`${fp(s.eth_iv)}\`  Rank: \`${ethIvRank}%\`  ${ivEth}`,
    ...deltaLines,
  ].join('\n');
}

// ── /deltas ────────────────────────────────────────────────────────────────
export function formatDeltas(commission: number): string {
  const todayD  = getTodayDeltas();
  const allD    = getAllDeltas();

  // Today
  let todaySection = '📭 Дані з\'являться після 10:30 коли відкриється вікно';
  if (todayD.length) {
    const rows = todayD.map(d => {
      const status = d.x2_hit
        ? [
            `  ✅ *X2 виконано!* ${d.x2_leg?.toUpperCase()} о ${fmin(d.x2_hit_time)}`,
            `  Ціна ноги: \`${f$(d.x2_hit_price)}\`  P&L: \`+${f$(d.net_pnl)}\``,
          ].join('\n')
        : `  ⏳ Ціль: \`${f$(d.x2_target)}\`  (поки не досягнуто)`;

      return [
        `*Δ${d.delta}*${d.delta === 1500 ? ' ← основна' : ''}`,
        `  Мін стренгл: \`${f$(d.min_strangle)}\` о ${fmin(d.min_time)}`,
        `  Ціна входу (+10% +ком.): \`${f$(d.entry)}\``,
        status,
      ].join('\n');
    });

    todaySection = [`📌 *Дельти сьогодні*`, ``, ...rows].join('\n');
  }

  if (!allD.length) return todaySection;

  // Historical by delta
  const statsByDelta = [1000, 1500, 2000].map(delta => {
    const rows = allD.filter(d => d.delta === delta);
    if (!rows.length) return null;
    const total = rows.length;
    const hits  = rows.filter(r => r.x2_hit === 1);
    const hitPct = ((hits.length / total) * 100).toFixed(0);

    // X2 avg time
    const avgX2Mins = hits.length
      ? Math.round(hits.reduce((s,r) => s + r.x2_hit_time, 0) / hits.length)
      : 0;
    const avgPnl = hits.length
      ? hits.reduce((s,r) => s + r.net_pnl, 0) / hits.length
      : 0;

    // Min strangle avg + avg time
    const minRows = rows.filter(r => r.min_strangle > 0);
    const avgMin  = minRows.length ? minRows.reduce((a,r) => a + r.min_strangle, 0) / minRows.length : 0;
    const avgMinTime = minRows.length
      ? Math.round(minRows.reduce((s,r) => s + r.min_time, 0) / minRows.length)
      : 0;

    // Max strangle avg + avg time
    const maxRows = rows.filter(r => r.max_strangle > 0);
    const avgMax  = maxRows.length ? maxRows.reduce((a,r) => a + r.max_strangle, 0) / maxRows.length : 0;
    const avgMaxTime = maxRows.length
      ? Math.round(maxRows.reduce((s,r) => s + r.max_time, 0) / maxRows.length)
      : 0;

    // By day of week
    const dowHits: Record<number,number[]> = {};
    rows.forEach(r => {
      if (!dowHits[r.dow]) dowHits[r.dow] = [0, 0];
      dowHits[r.dow][1]++;
      if (r.x2_hit) dowHits[r.dow][0]++;
    });
    const dowStr = Object.entries(dowHits)
      .sort(([,a],[,b]) => (b[0]/b[1]) - (a[0]/a[1]))
      .map(([d,[h,t]]) => `${DOW[Number(d)]}:${h}/${t}`)
      .join('  ');

    return [
      `*Δ${delta}*${delta === 1500 ? ' ← основна' : ''}`,
      `  📉 Мін avg: \`${f$(avgMin)}\` о \`${fmin(avgMinTime)}\``,
      `  📈 Макс avg: \`${f$(avgMax)}\` о \`${fmin(avgMaxTime)}\``,
      `  🎯 X2: \`${hits.length}/${total}\` (\`${hitPct}%\`)  Avg час: \`${fmin(avgX2Mins)}\`  Avg P&L: \`${avgPnl >= 0 ? '+' : ''}${f$(avgPnl)}\``,
      `  По днях: ${dowStr || '—'}`,
    ].join('\n');
  }).filter(Boolean);

  const uniqueDays = new Set(allD.map(d => d.date_str)).size;

  return [
    todaySection,
    ``,
    `📊 *Статистика по дельтах (${uniqueDays} торгових днів)*`,
    ``,
    ...statsByDelta,
  ].join('\n');
}

// ── /stats ─────────────────────────────────────────────────────────────────
export function formatStats(period: 'day' | 'week', commission: number): string {
  const snaps = (period === 'day' ? getToday() : getLastNDays(7)).filter(s => s.in_window === 1);
  if (!snaps.length) return `📭 Немає даних у вікні 10:30–16:30`;

  const btcOtm = st(snaps.map(s => s.btc_otm_prem));
  const ethOtm = st(snaps.map(s => s.eth_otm_prem));
  const btcIv  = st(snaps.map(s => s.btc_iv));
  const d1500s = st(snaps.map(s => s.d1500_strangle));

  const bestBtc = snaps.filter(s=>s.btc_otm_prem>0).sort((a,b)=>a.btc_otm_prem-b.btc_otm_prem)[0];

  let dowRows = '';
  if (period === 'week') {
    const byDow: Record<number, number[]> = {};
    snaps.forEach(s => { if (!byDow[s.dow]) byDow[s.dow]=[]; if(s.btc_otm_prem>0) byDow[s.dow].push(s.btc_otm_prem); });
    dowRows = '\n\n📆 BTC OTM по днях:\n' + Object.entries(byDow).sort(([a],[b])=>Number(a)-Number(b))
      .map(([d,v]) => `  ${DOW[Number(d)]}: min \`${f$(Math.min(...v))}\`  avg \`${f$(v.reduce((a,b)=>a+b)/v.length)}\``)
      .join('\n');
  }

  return [
    `${period === 'day' ? '📅 Сьогодні' : '📅 7 днів'} — вікно 10:30–16:30 (${snaps.length} записів)`,
    ``,
    `━━━━ ₿ BTC ━━━━`,
    btcOtm ? `OTM: min \`${f$(btcOtm.min)}\`  avg \`${f$(btcOtm.avg)}\`  max \`${f$(btcOtm.max)}\`` : '',
    btcIv  ? `IV:  min \`${fp(btcIv.min)}\`  avg \`${fp(btcIv.avg)}\`` : '',
    bestBtc ? `🏆 Кращий вхід OTM: \`${f$(bestBtc.btc_otm_prem)}\` о ${ft(bestBtc.kyiv_h,bestBtc.kyiv_m)} (${DOW[bestBtc.dow]})` : '',
    d1500s ? `Δ1500 стренгл: min \`${f$(d1500s.min)}\`  avg \`${f$(d1500s.avg)}\`  max \`${f$(d1500s.max)}\`` : '',
    ``,
    `━━━━ Ξ ETH ━━━━`,
    ethOtm ? `OTM: min \`${f$(ethOtm.min)}\`  avg \`${f$(ethOtm.avg)}\`  max \`${f$(ethOtm.max)}\`` : '',
    dowRows,
  ].filter(l => l !== '').join('\n');
}

// ── /best ──────────────────────────────────────────────────────────────────
export function formatBest(commission: number, x2Only: boolean): string {
  const snaps    = getAllWindowSnapshots();
  const x2Events = getAllX2Events();
  const allD     = getAllDeltas();
  if (!snaps.length) return '📭 Ще немає даних.';

  const totalDays = new Set(snaps.map(s => new Date(s.ts).toDateString())).size;

  if (x2Only) {
    const x2Days = new Set(x2Events.map(e => new Date(e.ts).toDateString())).size;
    const avgMins = x2Events.length ? x2Events.reduce((s,e)=>s+e.mins_after_open,0)/x2Events.length : 0;
    const byDow: Record<number,number> = {};
    x2Events.forEach(e => { byDow[e.dow]=(byDow[e.dow]||0)+1; });
    const dowStr = Object.entries(byDow).sort(([,a],[,b])=>b-a).map(([d,c])=>`${DOW[Number(d)]}:${c}`).join('  ');

    const uniqueDaysDelta = new Set(allD.map(d=>d.date_str)).size;
    const deltaRows = [1000, 1500, 2000].map(delta => {
      const rows = allD.filter(d=>d.delta===delta);
      if (!rows.length) return `  Δ${delta}: немає даних`;
      const hits = rows.filter(r=>r.x2_hit===1);
      const avgPnl = hits.length ? hits.reduce((s,r)=>s+r.net_pnl,0)/hits.length : 0;
      return `  Δ${delta}: \`${hits.length}/${rows.length}\` (\`${((hits.length/rows.length)*100).toFixed(0)}%\`)  avg P&L \`${avgPnl>=0?'+':''}${f$(avgPnl)}\`${delta===1500?' ← осн.':''}`;
    });

    return [
      `🎯 *X2 Статистика (вся історія)*`,
      ``,
      `📊 X2 мін OTM: \`${x2Events.length}\` подій у \`${x2Days}/${totalDays}\` днів (\`${totalDays>0?((x2Days/totalDays)*100).toFixed(0):0}%\`)`,
      `⏰ Середній час: \`${avgMins > 0 ? fmin(Math.round(10*60+30+avgMins)) : '—'}\` Київ`,
      `📆 По днях: ${dowStr || '—'}`,
      ``,
      `*X2 по дельтах (${uniqueDaysDelta} торг. днів):*`,
      ...deltaRows,
      ``,
      `*Останні 5 подій (мін OTM):*`,
      ...x2Events.slice(0,5).map(e => {
        const pnl = e.trigger_price - e.construction_price - e.trigger_price * commission * 2;
        return `  ${e.asset} ${e.leg.toUpperCase()} ${DOW[e.dow]} ${ft(e.kyiv_h,e.kyiv_m)} P&L \`${pnl>=0?'+':''}${f$(pnl)}\``;
      }),
    ].join('\n');
  }

  const topBtc = [...snaps].filter(s=>s.btc_otm_prem>0).sort((a,b)=>a.btc_otm_prem-b.btc_otm_prem).slice(0,5);
  return [
    `🏆 *Топ-5 найдешевших входів (вся історія)*`,
    ``,
    `₿ BTC OTM:`,
    ...topBtc.map((s,i) => {
      const e = calcEntry(s.btc_otm_prem, commission);
      return `  ${i+1}. \`${f$(s.btc_otm_prem)}\` → вхід \`${f$(e)}\` → x2 \`${f$(calcX2(e,commission))}\`  ${DOW[s.dow]} ${ft(s.kyiv_h,s.kyiv_m)}`;
    }),
  ].join('\n');
}

// ── Compare exits ──────────────────────────────────────────────────────────
export function formatCompareExit(commission: number): string {
  const d1500 = getDeltasByDelta(1500).filter(d => d.prem_at_20 > 0 || d.prem_at_09 > 0);
  if (d1500.length < 3) return '📭 Недостатньо даних (потрібно 3+ дні)';

  const w20  = d1500.filter(d => d.prem_at_20 > 0);
  const w09  = d1500.filter(d => d.prem_at_09 > 0);
  const avg20 = w20.length ? w20.reduce((s,d)=>s+d.prem_at_20,0)/w20.length : 0;
  const avg09 = w09.length ? w09.reduce((s,d)=>s+d.prem_at_09,0)/w09.length : 0;
  const both  = d1500.filter(d=>d.prem_at_20>0&&d.prem_at_09>0);
  const better09 = both.filter(d=>d.prem_at_09>d.prem_at_20).length;

  return [
    `📈 *Порівняння виходів Δ1500: 20:00 vs 09:59*`,
    `_${d1500.length} днів з даними_`,
    ``,
    `Серед. стренгл о 20:00: \`${f$(avg20)}\``,
    `Серед. стренгл о 09:59: \`${f$(avg09)}\`  ${avg09>avg20?'✅ більше':'⚠️ менше'}`,
    ``,
    both.length > 0 ? `📊 Днів де 09:59 > 20:00: \`${better09}/${both.length}\` (\`${((better09/both.length)*100).toFixed(0)}%\`)` : '',
    ``,
    better09 / Math.max(both.length, 1) > 0.5
      ? `✅ Статистично вигідніше тримати до 09:59`
      : `⚠️ Статистично вигідніше виходити о 20:00`,
    ``,
    `_Мін поріг виходу: якщо залишок < \`${f$(avg20*commission*2)}\` — комісія невигідна_`,
  ].filter(l=>l!=='').join('\n');
}

// ── Night stats ────────────────────────────────────────────────────────────
export function formatNightStats(commission: number): string {
  const snaps = getAllWindowSnapshots();
  if (!snaps.length) return '📭 Ще немає даних.';
  const byDay: Record<string,{open:number;close:number}> = {};
  snaps.forEach(s => {
    const d = new Date(s.ts).toDateString();
    if (!byDay[d]) byDay[d] = {open:0,close:0};
    const t = s.kyiv_h*60+s.kyiv_m;
    if (t>=10*60+30&&t<=11*60&&s.btc_spot>0&&!byDay[d].open) byDay[d].open=s.btc_spot;
    if (t>=20*60&&s.btc_spot>0) byDay[d].close=s.btc_spot;
  });
  const moves = Object.values(byDay).filter(d=>d.open>0&&d.close>0).map(d=>Math.abs(d.close-d.open)/d.open*100);
  if (!moves.length) return '📭 Недостатньо даних.';
  const avg = moves.reduce((a,b)=>a+b)/moves.length;
  const over2 = moves.filter(m=>m>=2).length;
  const over5 = moves.filter(m=>m>=5).length;
  return [
    `🌙 *Нічна статистика BTC*`,
    `_${moves.length} торгових днів_`,
    ``,
    `Середній рух: \`${avg.toFixed(2)}%\``,
    `Рух > 2%: \`${over2}/${moves.length}\` (\`${((over2/moves.length)*100).toFixed(0)}%\`)`,
    `Рух > 5%: \`${over5}/${moves.length}\` (\`${((over5/moves.length)*100).toFixed(0)}%\`)`,
    ``,
    over2/moves.length>0.3 ? `✅ Ринок часто рухається — є сенс тримати до 09:59` : `😴 Здебільшого тихо — вихід о 20:00 доцільніший`,
  ].join('\n');
}

// ── Daily summary ──────────────────────────────────────────────────────────
export function formatDailySummary(commission: number): string {
  const today = getToday().filter(s => s.in_window===1);
  const todayD = getTodayDeltas();
  if (!today.length) return '';

  const btcVals = today.map(s=>s.btc_otm_prem).filter(v=>v>0);
  if (!btcVals.length) return '';

  const bestBtc = today.filter(s=>s.btc_otm_prem>0).sort((a,b)=>a.btc_otm_prem-b.btc_otm_prem)[0];
  const x2Today = getAllX2Events().filter(e=>new Date(e.ts).toDateString()===new Date().toDateString());

  const deltaLines = todayD.map(d => {
    const result = d.x2_hit
      ? `✅ X2 о ${fmin(d.x2_hit_time)}  P&L \`+${f$(d.net_pnl)}\``
      : `❌ не досягнуто (ціль \`${f$(d.x2_target)}\`)`;
    return [
      `  Δ${d.delta}${d.delta===1500?' ← осн.':''}:`,
      `    📉 Мін \`${f$(d.min_strangle)}\` о ${fmin(d.min_time)}  📈 Макс \`${f$(d.max_strangle)}\` о ${fmin(d.max_time)}`,
      `    🏗 Вхід \`${f$(d.entry)}\` — ${result}`,
    ].join('\n');
  });;

  return [
    `📋 *Підсумок дня — ${DOW[new Date().getDay()]}*`,
    `_Вікно 10:30–16:30 | ${today.length} записів_`,
    ``,
    `₿ BTC OTM: min \`${f$(Math.min(...btcVals))}\`  max \`${f$(Math.max(...btcVals))}\`  avg \`${f$(btcVals.reduce((a,b)=>a+b)/btcVals.length)}\``,
    bestBtc ? `🏆 Кращий вхід: \`${f$(bestBtc.btc_otm_prem)}\` о ${ft(bestBtc.kyiv_h,bestBtc.kyiv_m)}` : '',
    ``,
    `📌 *Результати по дельтах:*`,
    ...deltaLines,
    ``,
    x2Today.length
      ? `🎯 X2 мін OTM: ${x2Today.length} подій\n` + x2Today.map(e=>{
          const pnl=e.trigger_price-e.construction_price-e.trigger_price*commission*2;
          return `  ${e.asset} ${e.leg.toUpperCase()} о ${ft(e.kyiv_h,e.kyiv_m)} P&L \`+${f$(pnl)}\``;
        }).join('\n')
      : `❌ X2 мін OTM сьогодні не було`,
  ].filter(l=>l!=='').join('\n');
}
