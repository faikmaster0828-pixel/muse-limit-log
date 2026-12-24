#!/usr/bin/env node
/*
 * 自家用ダッシュボード v2 のビルド（UI踏襲版）
 *
 * 構成は参考画面（v1.1.1 スマホUI / dashboard-ours-v1.3phone.html）を踏襲する：
 *   ヘッダー → 168H週間制限リング → 回復予測グラフ → 課金等を考慮した予測
 *   → 日別使用量 → 生成物の合計時間 → 注意カード → フッター → タブバー。
 * 回復予測の凡例は「予測最大値／予測最低値」（L／U表記は使わない）。
 * 課金考慮予測は台帳の実績（課金時刻と課金後の集中ブロック）から描く別読みの線。
 *
 * 数値はすべて v2 台帳（ledger-ours-v2.json）から計算して描く（直書き禁止）。
 * 計算は v1.1 互換の代表仮説ベース（秒数制H2・ローリング・168h/24h）：
 * v2 イベント列を v1.1 形式へ逆変換し、v1.1 計算モジュール
 * （../v1.1/limit-log-calc.js）の calculate() をそのまま使う。
 * 逆変換＋計算の正しさは、参考画面の評価時刻（2026-12-23 07:50）と
 * 移行メモの突き合わせ時刻（同13:51）で参考値と完全一致することを確認済み。
 *
 * 推定方式の平均化・トークン週間カード・仮説リスト等は下岡指示で今回入れない。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { calculate } = require(path.join(__dirname, '..', 'v1.1', 'limit-log-calc.js'));

const dir = __dirname;
const HOUR = 3600 * 1000;

// ---------- v2 台帳 → v1.1 形式への逆変換 ----------
const SCOPE_BACK = { video_week: '7D', video_24h: '24H', token_week: 'TOKEN', region: 'REGION', content: 'CONTENT', other: 'OTHER', unknown: 'UNKNOWN' };
const KIND_BACK = { live_action: '実写系', anime: 'アニメ', other: 'その他' };
const triBack = (v) => (v === true ? 'あり' : v === false ? 'なし' : '不明');

function convertV2toV11(v2) {
  const pcs = v2.events.filter((e) => e.type === 'plan_change' && e.at)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const segments = [];
  if (pcs.length) {
    const firstPlan = pcs[0].from || 'Free';
    segments.push({ id: firstPlan.toUpperCase() + '-1', plan: firstPlan, start: null, end: pcs[0].at, billingDateTime: null });
    pcs.forEach((pc, i) => {
      segments.push({
        id: (pc.to || 'PLAN').toUpperCase() + '-1', plan: pc.to,
        start: pc.at, end: i + 1 < pcs.length ? pcs[i + 1].at : null,
        billingDateTime: pc.billing_anchor || null,
      });
    });
  }
  const segOf = (at) => {
    if (!segments.length) return null;
    if (!at) return segments[segments.length - 1].id;
    const t = Date.parse(at);
    let cur = segments[0].id;
    for (const s of segments) { if (s.start && Date.parse(s.start) <= t) cur = s.id; }
    return cur;
  };
  const planOf = (segId) => { const s = segments.find((x) => x.id === segId); return s ? s.plan : null; };
  const generations = [];
  for (const e of v2.events) {
    if (e.type === 'generation') {
      const segId = segOf(e.time_known ? e.at : null);
      generations.push({
        id: e.id, datetime: e.time_known ? e.at : null, segmentId: segId, plan: planOf(segId),
        seconds: e.sec, count: e.count || 1,
        model: e.model || '不明', modelConfirmed: '不明',
        referenceImage: triBack(e.ref_image), multiScene: triBack(e.multi_scene),
        type: KIND_BACK[e.kind] || '不明',
        result: e.result === 'success' ? '成功' : e.result === 'discarded' ? 'ボツ' : e.result === 'failed' ? '失敗' : '成功',
        errorClass: null, errorText: null, rejectedRequest: null,
        tokenBeforePct: null, tokenAfterPct: null, note: e.note || '',
      });
    } else if (e.type === 'rejection') {
      const segId = segOf(e.at);
      const rr = e.requested || {};
      generations.push({
        id: e.id, datetime: e.at, segmentId: segId, plan: planOf(segId),
        seconds: 0, count: 1,
        model: rr.model || '不明', modelConfirmed: '不明',
        referenceImage: triBack(rr.ref_image), multiScene: triBack(rr.multi_scene),
        type: '不明', result: '上限拒否',
        errorClass: SCOPE_BACK[e.scope] || 'UNKNOWN', errorText: e.message || null,
        rejectedRequest: { seconds: rr.sec !== undefined ? rr.sec : null, model: rr.model || '不明', referenceImage: triBack(rr.ref_image), multiScene: triBack(rr.multi_scene) },
        tokenBeforePct: null, tokenAfterPct: null, note: e.note || '',
      });
    }
  }
  return { tool: 'LIMIT LOG', version: '1.1.1', anonymousId: v2.anonymous_id, timezone: v2.timezone || 'Asia/Tokyo', segments, generations, events: [] };
}

// ---------- 表示用ヘルパ ----------
const fmt = (n) => (n === null || n === undefined ? '不明' : Math.round(n).toLocaleString('en-US'));
const pad = (n) => String(n).padStart(2, '0');
// ISO(JST表記) → {md:'12/23', hm:'07:50', full:'2026-12-23 07:50'}
function dtParts(iso) {
  const m = String(iso).match(/(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return { md: '', hm: '', full: String(iso) };
  return { md: `${Number(m[2])}/${Number(m[3])}`, hm: `${m[4]}:${m[5]}`, full: `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` };
}
// 残量の表示区間（昇順にそろえる）: [max(0, min(L,U)-C), max(0, max(L,U)-C)]
function remainingSorted(est) {
  const { L, U } = est.capInterval;
  const C = est.currentUsage;
  if (L === null && U === null) return { lo: null, hi: null };
  if (U === null) return { lo: Math.max(0, L - C), hi: null };
  if (L === null) return { lo: 0, hi: Math.max(0, U - C) };
  return { lo: Math.max(0, Math.min(L, U) - C), hi: Math.max(0, Math.max(L, U) - C) };
}
function quotaSorted(est) {
  const { L, U } = est.capInterval;
  if (L === null && U === null) return '不明';
  if (U === null) return `${fmt(L)}s〜`;
  if (L === null) return `〜${fmt(U)}s`;
  return `${fmt(Math.min(L, U))}–${fmt(Math.max(L, U))}s`;
}

// ---------- 計算 ----------
const ledgerV2 = JSON.parse(fs.readFileSync(path.join(dir, 'ledger-ours-v2.json'), 'utf8'));
const NOW = new Date();
const result = calculate(convertV2toV11(ledgerV2), { now: NOW.toISOString() });

// 現在のプラン区間（開始済みの最後の区間 = POWER-1）
const segIds = Object.keys(result.segments);
const curSegId = segIds[segIds.length - 1];
const seg = result.segments[curSegId];
const carry = seg.windows['168h'].variants.carryover.H2;
const noCarry = seg.windows['168h'].variants.noCarryover ? seg.windows['168h'].variants.noCarryover.H2 : null;
const day24 = seg.windows['24h'].variants.carryover.H2;

const L = carry.capInterval.L, U = carry.capInterval.U, C = carry.currentUsage;
const remCarry = remainingSorted(carry);
const remNoCarry = noCarry ? remainingSorted(noCarry) : null;
// リング: 確認済み下限Lに対する残量上限（L-C）の割合（参考画面の約束）
const ringFrac = L && L > 0 ? Math.max(0, Math.min(1, (L - C) / L)) : 0;
const ringPct = Math.round(ringFrac * 100);

// 日別使用量（v2台帳の成功生成から、JST日付・全期間・秒数、横スクロール表示）
const consumed = ledgerV2.events.filter((e) => e.type === 'generation' && (e.result === 'success' || e.result === 'discarded') && e.time_known && e.at);
const byDay = new Map();
let totalSec = 0;
let firstGenMs = null, lastGenMs = null;
for (const e of consumed) {
  const t = Date.parse(e.at);
  totalSec += e.sec || 0;
  if (firstGenMs === null || t < firstGenMs) firstGenMs = t;
  if (lastGenMs === null || t > lastGenMs) lastGenMs = t;
  const d = new Date(t + 9 * HOUR);
  const key = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  byDay.set(key, (byDay.get(key) || 0) + (e.sec || 0));
}
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const todayJst = new Date(NOW.getTime() + 9 * HOUR);
// 全期間（最初の生成日〜今日）を出す。表示側は横スクロールで、初期位置は右端（最新）。
// 生成記録がない場合は従来どおり直近7日。
const todayUtcMs = Date.UTC(todayJst.getUTCFullYear(), todayJst.getUTCMonth(), todayJst.getUTCDate());
let startUtcMs = todayUtcMs - 6 * 86400 * 1000;
if (firstGenMs !== null) {
  const fg = new Date(firstGenMs + 9 * HOUR);
  startUtcMs = Math.min(startUtcMs, Date.UTC(fg.getUTCFullYear(), fg.getUTCMonth(), fg.getUTCDate()));
}
const days = [];
for (let tms = startUtcMs; tms <= todayUtcMs; tms += 86400 * 1000) {
  const d = new Date(tms);
  const key = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  days.push({ label: `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${WD[d.getUTCDay()]}`, value: byDay.get(key) || 0, today: tms === todayUtcMs });
}
const maxDay = Math.max(1, ...days.map((d) => d.value));
const palette = ['#38bdf8', '#4ade80', '#a78bfa', '#f472b6', '#34d399', '#facc15'];
let palIdx = 0;
const barsHtml = days.map((d) => {
  let color;
  if (d.value === 0) color = '#26334f';
  else if (d.value === maxDay) color = '#fbbf24';
  else color = palette[palIdx++ % palette.length];
  const h = d.value === 0 ? 2 : Math.max(4, Math.round((d.value / maxDay) * 84));
  const valColor = d.value === 0 ? '#44557a' : '#e8eefc';
  return `<div class="bar-col">${d.today ? '<div class="bar-today">今日</div>' : ''}<div class="bar-val" style="color:${valColor}">${fmt(d.value)}</div><div class="bar" style="height:${h}px;background:linear-gradient(180deg,${color},${color}99)"></div><div class="bar-day">${d.label}</div></div>`;
}).join('');
const mdOf = (ms) => { const d = new Date(ms + 9 * HOUR); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
let dailySum = `記録全期間の合計 ${fmt(totalSec)}s（${mdOf(firstGenMs)}–${mdOf(lastGenMs)}に生成`;
const lastGenDayMs = Date.UTC(new Date(lastGenMs + 9 * HOUR).getUTCFullYear(), new Date(lastGenMs + 9 * HOUR).getUTCMonth(), new Date(lastGenMs + 9 * HOUR).getUTCDate());
const todayDayMs = Date.UTC(todayJst.getUTCFullYear(), todayJst.getUTCMonth(), todayJst.getUTCDate());
if (lastGenDayMs < todayDayMs) dailySum += `、${mdOf(lastGenMs + 86400 * 1000)}以降は成功生成なし`;
dailySum += '）';

// 回復予測グラフ（回復量予測：新規生成なしの場合の残量推移）
// 緑実線 = 下限L基準（remaining.min = L-C(t)）、黄破線 = 上限U基準（remaining.max = U-C(t)）
const fc = carry.recoveryForecast;
const fcGreen = fc.map((p) => (p.remaining.min === null ? null : p.remaining.min));
const fcYellow = fc.map((p) => (p.remaining.max === null ? null : p.remaining.max));
// 凡例は L／U 表記を使わず、各線の終端値で「予測最大値（緑）／予測最低値（黄）」とする
const fcGLast = [...fcGreen].reverse().find((v) => v !== null);
const fcYLast = [...fcYellow].reverse().find((v) => v !== null);
function forecastSVG() {
  const Wpx = 372, Hpx = 210, x0 = 42, x1 = 356, yBase = 172, plotTop = 12;
  const vals = [...fcGreen, ...fcYellow].filter((v) => v !== null);
  const maxVal = Math.max(500, ...vals);
  const yTopVal = maxVal * 1.16;
  const X = (off) => x0 + (off / 72) * (x1 - x0);
  const Y = (v) => yBase - (v / yTopVal) * (yBase - plotTop);
  let s = `<svg width="100%" viewBox="0 0 ${Wpx} ${Hpx}" style="margin-top:6px">`;
  s += '<defs><linearGradient id="ag" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#4ade80" stop-opacity=".45"/><stop offset="100%" stop-color="#4ade80" stop-opacity=".03"/></linearGradient></defs>';
  for (let g = 0; g <= Math.floor(yTopVal / 500) * 500; g += 500) {
    s += `<line x1="${x0}" y1="${Y(g).toFixed(1)}" x2="${x1}" y2="${Y(g).toFixed(1)}" stroke="#1b2947" stroke-width="1"/><text x="${x0 - 5}" y="${(Y(g) + 3.5).toFixed(1)}" fill="#5b6b8c" font-size="10.5" text-anchor="end">${g.toLocaleString('en-US')}</text>`;
  }
  const line = (series, color, width, dash) => {
    const pts = fc.map((p, i) => (series[i] === null ? null : `${X(p.offsetHours).toFixed(1)},${Y(series[i]).toFixed(1)}`)).filter(Boolean);
    return `<path d="M ${pts.join(' L ')}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round"${dash ? ` stroke-dasharray="${dash}"` : ''}/>`;
  };
  const areaPts = fc.map((p, i) => `${X(p.offsetHours).toFixed(1)},${Y(fcGreen[i] || 0).toFixed(1)}`);
  s += `<path d="M ${areaPts.join(' L ')} L ${x1},${yBase} L ${x0},${yBase} Z" fill="url(#ag)"/>`;
  s += line(fcYellow, '#fbbf24', 2, '5 4');
  s += line(fcGreen, '#4ade80', 2.5, null);
  fc.forEach((p, i) => {
    if (fcGreen[i] !== null) s += `<circle cx="${X(p.offsetHours).toFixed(1)}" cy="${Y(fcGreen[i]).toFixed(1)}" r="3.2" fill="#0a1120" stroke="#4ade80" stroke-width="2"/>`;
    if (fcYellow[i] !== null) s += `<circle cx="${X(p.offsetHours).toFixed(1)}" cy="${Y(fcYellow[i]).toFixed(1)}" r="3.2" fill="#0a1120" stroke="#fbbf24" stroke-width="2"/>`;
  });
  const lastG = fcGreen[fcGreen.length - 1], lastY = fcYellow[fcYellow.length - 1];
  if (lastG !== null) s += `<text x="${x1 - 4}" y="${(Y(lastG) - 8).toFixed(1)}" fill="#4ade80" font-size="12.5" font-weight="700" text-anchor="end">${fmt(lastG)}s</text>`;
  if (lastY !== null) s += `<text x="${x1 - 4}" y="${(Y(lastY) + 16).toFixed(1)}" fill="#fbbf24" font-size="11.5" font-weight="600" text-anchor="end">${fmt(lastY)}s</text>`;
  fc.forEach((p) => {
    const lab = p.offsetHours === 0 ? 'Now' : `+${p.offsetHours}h`;
    s += `<text x="${X(p.offsetHours).toFixed(1)}" y="${yBase + 15}" fill="#5b6b8c" font-size="11" text-anchor="middle">${lab}</text>`;
    s += `<text x="${X(p.offsetHours).toFixed(1)}" y="${yBase + 29}" fill="#3d4c6b" font-size="10" text-anchor="middle">${dtParts(p.at).md}</text>`;
  });
  s += '</svg>';
  return s;
}

// 回復予測（多様性考慮ver.）＝Rさんのモデル（課金クリア＋ローリング回復）
// 定義（2026-12-24 本人の証言＋ファイル実測で訂正）：課金した時点で上限はクリアされ、課金前の使用分は現在の窓を占めない。
// 現在の窓を占めるのは課金後の使用分のみ。その回復は一括ではなく、生成した時刻の168時間後に、生成した順で少しずつ戻る（階段状）。
// 根拠データはファイル実測（post-billing-scan-2026-12-24.json：12/18 17:44〜12/19 14:00の生成ファイル27本・685秒、mtimeベース）。
// 台帳 ours-037（520秒バッチ）の日付付けが誤っていたための補正で、台帳自体の正式な付け替えは12/25の観測後に行う。
const H168 = 168 * HOUR;
const pcEvent = ledgerV2.events.filter((e) => e.type === 'plan_change' && e.billing_anchor)
  .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
const BILL_MS = pcEvent ? Date.parse(pcEvent.billing_anchor) : null;
const recStartMs = BILL_MS === null ? null : BILL_MS + H168; // 課金時刻＋168時間 = 2026-12-25 17:44
const exitSteps = []; // {at: 生成時刻+168h, cum: 累計回復秒} 評価時刻より後に抜ける全生成
{ let cum = 0;
  const gens = ledgerV2.events
    .filter((e) => e.type === 'generation' && e.result === 'success' && e.time_known && e.at)
    .map((e) => ({ at: Date.parse(e.at) + H168, sec: e.sec || 0 }))
    .filter((x) => x.at > NOW.getTime())
    .sort((a, b) => a.at - b.at);
  for (const g of gens) { cum += g.sec; exitSteps.push({ at: g.at, cum }); } }
const freedTotal = exitSteps.length ? exitSteps[exitSteps.length - 1].cum : 0;
// 課金後の実ファイル走査（post-billing-scan-2026-12-24.json）から回復の階段を作る
const pbScan = JSON.parse(fs.readFileSync(path.join(dir, 'post-billing-scan-2026-12-24.json'), 'utf8'));
const pbSteps = []; // {at: 生成時刻+168h, cum: 累計回復秒}
{ let cum = 0;
  const items = pbScan.files.map((f) => ({ at: Date.parse(f.gen_at) + H168, sec: f.sec || 0 })).sort((a, b) => a.at - b.at);
  for (const it of items) { cum += it.sec; pbSteps.push({ at: it.at, cum }); } }
const POST_BILL_SEC = pbSteps.length ? pbSteps[pbSteps.length - 1].cum : 0;
function billingSVG() {
  const Wpx = 372, Hpx = 196, x0 = 42, x1 = 356, yBase = 158, plotTop = 14;
  // X軸の決め方（Rさんの設計、2026-12-24）：軸の範囲と目盛りは「使用ブロックの長さ」から決める。
  // 使用が約20時間に集中すれば軸はその長さ＋余白になり目盛りは1時間、3日に分散すれば軸は約4日になり目盛りは粗くなる。
  // 回復の階段は使用ブロックを+168hへ写したものなので、軸は最初の回復〜最後の回復を中心に取る。
  const useSpanMs = pbSteps.length ? pbSteps[pbSteps.length - 1].at - pbSteps[0].at : 24 * HOUR;
  const padMs = Math.max(HOUR, useSpanMs * 0.15);
  const t0 = pbSteps.length ? pbSteps[0].at - padMs : NOW.getTime();
  const lastStepMs = exitSteps.length ? exitSteps[exitSteps.length - 1].at : recStartMs;
  const tEnd = pbSteps.length ? pbSteps[pbSteps.length - 1].at + padMs : t0 + 96 * HOUR;
  const gridMs = useSpanMs <= 24 * HOUR ? HOUR : useSpanMs <= 72 * HOUR ? 3 * HOUR : useSpanMs <= 168 * HOUR ? 6 * HOUR : 12 * HOUR;
  const labelEvery = 3;
  const yTopVal = Math.max(100, POST_BILL_SEC * 1.25);
  const gridStep = yTopVal > 500 ? 200 : 50;
  const X = (t) => x0 + ((t - t0) / (tEnd - t0)) * (x1 - x0);
  const Y = (v) => yBase - (v / yTopVal) * (yBase - plotTop);
  let s = `<svg width="100%" viewBox="0 0 ${Wpx} ${Hpx}" style="margin-top:6px">`;
  for (let g = 0; g <= Math.floor(yTopVal / gridStep) * gridStep; g += gridStep) {
    s += `<line x1="${x0}" y1="${Y(g).toFixed(1)}" x2="${x1}" y2="${Y(g).toFixed(1)}" stroke="#1b2947" stroke-width="1"/><text x="${x0 - 5}" y="${(Y(g) + 3.5).toFixed(1)}" fill="#5b6b8c" font-size="10.5" text-anchor="end">${g.toLocaleString('en-US')}</text>`;
  }
  // X軸：グリッド間隔は使用ブロックの長さで決まる（gridMs）。ラベルは3目盛りごと（時刻＋日付が変わる所だけ日付）
  { const seenDates = new Set(); let gi = 0;
    for (let t = t0; t <= tEnd; t += gridMs, gi++) {
      const major = gi % labelEvery === 0;
      s += `<line x1="${X(t).toFixed(1)}" y1="${plotTop}" x2="${X(t).toFixed(1)}" y2="${yBase}" stroke="#1b2947" stroke-width="1" opacity="${major ? 0.9 : 0.35}"/>`;
      if (major) {
        const tp = jstParts(t);
        s += `<text x="${X(t).toFixed(1)}" y="${yBase + 15}" fill="#5b6b8c" font-size="10.5" text-anchor="middle">${tp.hm}</text>`;
        if (!seenDates.has(tp.md)) { seenDates.add(tp.md); s += `<text x="${X(t).toFixed(1)}" y="${yBase + 29}" fill="#3d4c6b" font-size="10" text-anchor="middle">${tp.md}</text>`; }
      }
    } }
  // 課金から1週間の縦ガイド
  if (recStartMs && recStartMs > t0 && recStartMs < tEnd) {
    s += `<line x1="${X(recStartMs).toFixed(1)}" y1="${plotTop}" x2="${X(recStartMs).toFixed(1)}" y2="${yBase}" stroke="#38bdf8" stroke-width="1" stroke-dasharray="3 4" opacity=".5"/>`;
  }
  // 回復の線：課金後の生成が、生成した時刻+168hに生成した順で少しずつ戻る（階段状）
  let d = `M ${X(t0).toFixed(1)},${Y(0).toFixed(1)}`;
  { let prev = 0;
    for (const st of pbSteps) { d += ` L ${X(st.at).toFixed(1)},${Y(prev).toFixed(1)} L ${X(st.at).toFixed(1)},${Y(st.cum).toFixed(1)}`; prev = st.cum; }
    d += ` L ${X(tEnd).toFixed(1)},${Y(prev).toFixed(1)}`; }
  s += `<path d="${d}" fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-linejoin="round"/>`;
  if (pbSteps.length) { const last = pbSteps[pbSteps.length - 1]; s += `<circle cx="${X(last.at).toFixed(1)}" cy="${Y(last.cum).toFixed(1)}" r="3.2" fill="#0a1120" stroke="#38bdf8" stroke-width="2"/>`; }
  s += `<text x="${(X(tEnd) - 4).toFixed(1)}" y="${(Y(POST_BILL_SEC) - 8).toFixed(1)}" fill="#38bdf8" font-size="12.5" font-weight="700" text-anchor="end">${fmt(POST_BILL_SEC)}s</text>`;
  // 課金+1週間の目印ラベル（破線の上）
  if (recStartMs && recStartMs > t0 && recStartMs < tEnd) {
    s += `<text x="${X(recStartMs).toFixed(1)}" y="${plotTop - 3}" fill="#38bdf8" font-size="9.5" text-anchor="middle">課金+1週間</text>`;
  }
  s += '</svg>';
  return s;
}
const billParts = pcEvent ? dtParts(pcEvent.billing_anchor) : { md: '', hm: '' };

// 生成物の合計時間（旧 Window Breakdown）
function breakdown24() {
  const { L: l, U: u } = day24.capInterval;
  const c = day24.currentUsage;
  const rem = remainingSorted(day24);
  if (u === null) {
    const pct = l > 0 ? Math.min(100, (c / l) * 100) : 0;
    return `<div class="brow"><div class="brow-top"><span class="bk"><span class="cdot" style="background:#38bdf8"></span>24H Window (日次制限)</span><span class="bv">残量 <b>${fmt(rem.lo)}s 以上</b></span></div>` +
      `<div class="pbar"><div class="pfill" style="width:${pct.toFixed(1)}%;background:#38bdf8"></div></div>` +
      `<div class="bv" style="margin-top:6px">使用量 ${fmt(c)}s · 上限 下限${fmt(l)}s〜（上限は未確定）</div></div>`;
  }
  const pctU = u > 0 ? Math.min(100, (c / u) * 100) : 0;
  return `<div class="brow"><div class="brow-top"><span class="bk"><span class="cdot" style="background:#38bdf8"></span>24H Window (日次制限)</span><span class="bv">残量 <b>${fmt(rem.lo)}–${fmt(rem.hi)}s</b></span></div>` +
    `<div class="pbar"><div class="pfill" style="width:${pctU.toFixed(1)}%;background:#38bdf8"></div></div>` +
    `<div class="bv" style="margin-top:6px">使用量 ${fmt(c)}s · 上限 ${quotaSorted(day24)}<br>（使用率 上限基準 ${Math.round(pctU)}%）</div></div>`;
}
function breakdown168(hyp, variant, color, basis) {
  const { L: l, U: u } = hyp.capInterval;
  const c = hyp.currentUsage;
  const rem = remainingSorted(hyp);
  const label = variant === 'carryover'
    ? '<span class="bk-lines"><span>7 Days</span><span class="sub">(持越しありの場合)</span></span>'
    : '<span class="bk-lines"><span>7 Days</span><span class="sub">(持越しなしの場合)</span></span>';
  const denom = basis === 'L' ? l : (u !== null ? u : l);
  const pct = denom > 0 ? Math.min(100, (c / denom) * 100) : 0;
  const basisLabel = basis === 'L' ? '下限基準' : '上限基準';
  return `<div class="brow"><div class="brow-top"><span class="bk"><span class="cdot" style="background:${color}"></span>${label}</span><span class="bv">残量 <b>${fmt(rem.lo)}–${fmt(rem.hi)}s</b></span></div>` +
    `<div class="pbar"><div class="pfill" style="width:${pct.toFixed(1)}%;background:${color}"></div></div>` +
    `<div class="bv" style="margin-top:6px">使用量 ${fmt(c)}s · 上限 ${quotaSorted(hyp)}<br>（使用率 ${basisLabel} ${Math.round(pct)}%）</div></div>`;
}

// フッター（台帳件数・期間は v2 台帳の全イベントから。時刻はJSTで整形）
const evTimes = ledgerV2.events.filter((e) => e.at).map((e) => Date.parse(e.at)).filter((t) => !Number.isNaN(t));
function jstParts(ms) {
  const d = new Date(ms + 9 * HOUR);
  return { y: d.getUTCFullYear(), md: `${d.getUTCMonth() + 1}/${d.getUTCDate()}`, hm: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`, ymd: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` };
}
const evF = jstParts(Math.min(...evTimes));
const evT = jstParts(Math.max(...evTimes));
const footerRange = `${evF.ymd} ${evF.hm} 〜 ${evT.md} ${evT.hm}`;

// 注意カード
let warnHtml = '';
if (carry.contradiction) {
  warnHtml = `<div class="warn">⚠ 注意：168時間枠（持越しあり）の上限推定に矛盾があります（下限 ${fmt(L)}秒 ＞ 上限 ${fmt(U)}秒）。秒数制の単純な窓計算では説明しきれないため、残量は区間のまま表示しています。`;
  if (result.segments['FREE-1']) warnHtml += 'あわせて FREE-1 区間は開始日時が不明で、値は参考扱いです。';
  warnHtml += '</div>';
}

// ---------- HTML ----------
const CIRC = 2 * Math.PI * 78;
const ev = dtParts(result.evaluatedAt);
const nowHm = jstParts(NOW.getTime()).hm;

const html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=420">
<title>LIMIT LOG — Dashboard</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#02040a; font-family:-apple-system,"Hiragino Kaku Gothic ProN","Noto Sans JP",sans-serif; color:#e8eefc; }
  .phone { width:420px; margin:0 auto; background:linear-gradient(180deg,#070d1d 0%,#050a16 100%); padding:14px 16px 4px; }
  .statusbar { display:flex; justify-content:space-between; align-items:center; font-size:14.5px; font-weight:600; color:#cdd8f2; padding:2px 4px 10px; }
  .statusbar .icons { color:#8fa3c8; font-size:12.5px; letter-spacing:2px; }
  header { padding:2px 2px 12px; }
  .logo-row { display:flex; align-items:center; gap:9px; }
  .logo-row h1 { font-size:29px; font-weight:800; letter-spacing:.5px; }
  .live { margin-left:auto; display:flex; align-items:center; gap:5px; border:1px solid #22c55e; color:#4ade80; font-size:12px; font-weight:700; padding:3px 10px; border-radius:999px; }
  .live .dot { width:7px; height:7px; border-radius:50%; background:#4ade80; }
  .gear { color:#8fa3c8; font-size:19px; margin-left:8px; }
  .subtitle { font-size:18.5px; font-weight:600; margin-top:8px; line-height:1.45; }
  .calc-line { font-size:13px; color:#7186ad; margin-top:4px; line-height:1.6; }
  .card { background:#0b1425; border:1px solid #1c2a44; border-radius:18px; padding:18px; margin-bottom:16px; }
  .card h2 { font-size:18px; font-weight:700; line-height:1.4; }
  .hsub2 { font-size:13px; color:var(--muted); margin-top:10px; }
  .card .hsub { font-size:12.5px; color:#7186ad; margin-top:3px; line-height:1.55; }
  .hero-flex { display:flex; gap:8px; align-items:flex-start; margin-top:10px; }
  .ring-wrap { position:relative; width:178px; height:178px; flex:none; }
  .ring-center { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; }
  .ring-num { font-size:38px; font-weight:800; letter-spacing:-.5px; }
  .ring-unit { font-size:13px; color:#8fa3c8; line-height:1.4; text-align:center; }
  .ring-chip { margin-top:7px; font-size:12px; font-weight:700; color:#0a1120; background:#4ade80; border-radius:999px; padding:3px 11px; }
  .hero-rows { flex:1; min-width:0; }
  .hrow { padding:9px 0; border-bottom:1px solid #16223c; }
  .hrow:last-child { border-bottom:none; }
  .hrow .k-en { display:block; font-size:15.5px; font-weight:700; color:#cdd8f2; line-height:1.35; }
  .hrow .k-ja { display:block; font-size:12.5px; color:#7186ad; margin-top:2px; line-height:1.4; }
  .hrow .v { font-size:20px; font-weight:800; margin-top:4px; line-height:1.35; }
  .cdot { width:8px; height:8px; border-radius:50%; display:inline-block; flex:none; }
  .hrow .cdot { margin-right:6px; vertical-align:2px; }
  .cap-note { font-size:12.5px; color:#5b6b8c; margin-top:9px; line-height:1.65; }
  .legend { display:flex; gap:14px; font-size:12.5px; color:#9db1d6; margin-top:9px; }
  .legend .sw { display:inline-block; width:16px; height:0; border-top:3px solid #4ade80; vertical-align:middle; margin-right:5px; border-radius:2px; }
  .legend .sw2 { border-top:2.5px dashed #fbbf24; }
  .bars { display:flex; align-items:flex-end; gap:6px; margin-top:12px; }
  .daily-scroll { overflow-x:auto; -webkit-overflow-scrolling:touch; scrollbar-width:thin; }
  .bars-wide { width:max-content; min-width:100%; padding-bottom:4px; }
  .bars-wide .bar-col { flex:0 0 46px; }
  .bar-col { flex:1; display:flex; flex-direction:column; align-items:center; gap:5px; }
  .bar-val { font-size:13px; font-weight:700; }
  .bar { width:32px; border-radius:6px 6px 3px 3px; }
  .bar-day { font-size:11.5px; color:#5b6b8c; white-space:nowrap; }
  .bar-today { font-size:11px; font-weight:700; color:#4ade80; letter-spacing:.5px; margin-bottom:1px; }
  .daily-sum { font-size:13px; color:#9db1d6; margin-top:11px; border-top:1px solid #16223c; padding-top:10px; line-height:1.6; }
  .brow { padding:12px 0; border-bottom:1px solid #16223c; }
  .brow:last-child { border-bottom:none; padding-bottom:2px; }
  .brow-top { display:flex; justify-content:space-between; align-items:flex-start; gap:10px; }
  .brow .bk { font-size:15px; font-weight:700; display:flex; gap:7px; align-items:flex-start; line-height:1.4; }
  .brow .bk .cdot { margin-top:6px; }
  .bk-lines { display:flex; flex-direction:column; gap:1px; }
  .bk-lines .sub { font-size:12.5px; font-weight:600; color:#9db1d6; }
  .brow .bv { font-size:13.5px; color:#9db1d6; line-height:1.55; }
  .brow .bv b { color:#e8eefc; font-size:16px; }
  .pbar { height:8px; background:#16223c; border-radius:4px; margin-top:8px; overflow:hidden; }
  .pfill { height:100%; border-radius:4px; }
  .warn { background:#131022; border:1px solid #3a2f14; border-left:4px solid #fbbf24; border-radius:12px; padding:12px 14px; font-size:13px; line-height:1.7; color:#d8c690; margin-bottom:16px; }
  footer { font-size:12px; color:#44557a; text-align:center; line-height:1.65; padding-bottom:2px; }
  .tab.active { color:#4ade80; font-weight:700; }
</style>
</head>
<body>
<div class="phone">
  <div class="statusbar"><span>${nowHm}</span><span class="icons">▂▄▆ ●</span></div>
  <header>
    <div class="logo-row">
      <svg width="26" height="26" viewBox="0 0 26 26"><rect x="2" y="13" width="5.5" height="10" rx="1.5" fill="#4ade80"/><rect x="10.2" y="8" width="5.5" height="15" rx="1.5" fill="#22c55e"/><rect x="18.4" y="3" width="5.5" height="20" rx="1.5" fill="#86efac"/></svg>
      <h1>LIMIT LOG</h1>
      <span class="live"><span class="dot"></span>LIVE</span>
      <span class="gear">⚙</span>
    </div>
    <div class="subtitle">AI動画生成の上限を解析します</div>
    <div class="calc-line">Last calculated ${ev.full} JST<br>Plan: ${seg.plan} (${curSegId}) · 秒数制（H2）</div>
  </header>

  <section class="card">
    <h2>週間制限に当たるまでに作れる<br>生成動画の秒数（予測）</h2>
    <div class="hsub">TOTAL QUOTA (推定上限) — ${quotaSorted(carry)}</div>
    <div class="hero-flex">
      <div class="ring-wrap">
        <svg width="178" height="178" viewBox="0 0 186 186">
          <circle cx="93" cy="93" r="78" fill="none" stroke="#1b2947" stroke-width="13"/>
          <circle cx="93" cy="93" r="78" fill="none" stroke="#38bdf8" stroke-width="13" stroke-linecap="round"
                  stroke-dasharray="${(ringFrac * CIRC).toFixed(1)} ${CIRC.toFixed(1)}" transform="rotate(-90 93 93)"/>
        </svg>
        <div class="ring-center">
          <div class="ring-num">${fmt(remNoCarry.lo)}–${fmt(remCarry.hi)}</div>
          <div class="ring-unit">seconds<br>remaining</div>
          <div class="ring-chip">MAX ${ringPct}% (最大)</div>
        </div>
      </div>
      <div class="hero-rows">
        <div class="hrow"><span class="k-en"><span class="cdot" style="background:#4ade80"></span>Remaining</span><span class="k-ja">(持越しあり)</span><div class="v">${fmt(remCarry.lo)}–${fmt(remCarry.hi)}s</div></div>
        <div class="hrow"><span class="k-en"><span class="cdot" style="background:#fbbf24"></span>Remaining</span><span class="k-ja">(持越しなし)</span><div class="v">${remNoCarry ? `${fmt(remNoCarry.lo)}–${fmt(remNoCarry.hi)}s` : '―'}</div></div>
        <div class="hrow"><span class="k-en"><span class="cdot" style="background:#64748b"></span>Used</span><span class="k-ja">(168H使用量)</span><div class="v">${fmt(C)}s</div></div>
        <div class="hrow"><span class="k-en"><span class="cdot" style="background:#38bdf8"></span>Quota</span><span class="k-ja">(推定上限)</span><div class="v">${quotaSorted(carry)}</div></div>
      </div>
    </div>
    <div class="cap-note">リングは上限の下限 L=${fmt(L)}秒に対する残量の上限 ${fmt(remCarry.hi)}秒の割合。残量は上限推定の幅があるため、1つの数字ではなく区間で表示しています。</div>
  </section>

  <section class="card">
    <h2>回復予測（ローリング方式）</h2><div class="hsub2">その時点での作成可能秒数（予測）</div>
    <div class="hsub">168H window remaining, if no new generations (新規生成なしの場合)</div>
    ${forecastSVG()}
    <div class="legend"><span><span class="sw"></span>予測最大値（${fmt(fcGLast)}s）</span><span><span class="sw sw2"></span>予測最低値（${fmt(fcYLast)}s）</span></div>
  </section>

  <section class="card">
    <h2>回復予測（多様性考慮ver.）</h2><div class="hsub2">その時点での作成可能秒数（予測）</div>
    <div class="hsub">課金でクリアされた後の使用分が、使った順に戻る回復予測</div>
    ${billingSVG()}
    <div class="cap-note">課金時刻を起点に読む回復予測です。課金（${billParts.md} ${billParts.hm}）の時点で上限はいったんクリアされ、そこから使った分（${fmt(POST_BILL_SEC)}秒・27本）が、生成した時刻の168時間後にあたる12/25 17:48〜12/26 11:39にかけて、使った順に少しずつ回復すると読んでいます。課金前の使用分はこのグラフでは数えていません（本人の証言とファイル実測に基づく訂正済み）。上のローリング方式のグラフとの違いは、課金前の分を除いていることと、上限の推定幅ではなく実ファイルの時刻で描いていることです。どちらが正しいかは、12/25〜26の実測で判定します。</div>
  </section>

  <section class="card">
    <h2>毎日の使用量（秒数）</h2>
    <div class="hsub">Daily totals in seconds (全期間・横スクロールで過去へ)</div>
    <div class="daily-scroll"><div class="bars bars-wide">${barsHtml}</div></div>
    <div class="daily-sum">${dailySum}</div>
  </section>

  <section class="card">
    <h2>生成物の週間合計作成時間と<br>上限に当たるまでに作れる秒数（予測）</h2>
    <div class="hsub">Usage, quota and remaining by window (窓別)</div>
    ${breakdown168(carry, 'carryover', '#4ade80', 'L')}
    ${noCarry ? breakdown168(noCarry, 'nocarry', '#fbbf24', 'U') : ''}
  </section>

  ${warnHtml}
  <footer>LIMIT LOG v2 · 台帳 ${ledgerV2.events.length}件（${footerRange}）<br>表示はすべて実測記録からの計算値です</footer>
</div>
<script>var ds=document.querySelector('.daily-scroll');if(ds){ds.scrollLeft=ds.scrollWidth;}</script>
</body>
</html>
`;

fs.writeFileSync(path.join(dir, 'dashboard-ours-v2.html'), html);
console.log('written dashboard-ours-v2.html', html.length, 'bytes');
console.log('eval:', result.evaluatedAt, '| carry L/U/C:', L, U, C, '| rem:', remCarry.lo, '-', remCarry.hi, '| nocarry L/U/C:', noCarry && noCarry.capInterval.L, noCarry && noCarry.capInterval.U, noCarry && noCarry.currentUsage, '| 24h L/U/C:', day24.capInterval.L, day24.capInterval.U, day24.currentUsage);
console.log('forecast terminals: green(max)=', fcGLast, 'yellow(min)=', fcYLast);
console.log('billing-aware(all-exits): anchor=', pcEvent && pcEvent.billing_anchor, '| freedTotal=', freedTotal, '| steps:', exitSteps.map((x) => `${new Date(x.at).toISOString()}:${x.cum}`).join(', '));
