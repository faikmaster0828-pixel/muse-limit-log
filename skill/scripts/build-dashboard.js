#!/usr/bin/env node
/*
 * LIMIT LOG ダッシュボード生成（配布版・汎用）
 *
 * 使い方: node build-dashboard.js <台帳JSONのパス> [出力HTMLのパス] [--now <ISO8601>]
 * - 台帳は SKILL.md【5】の形式（segments / generations / events を持つJSON）です。
 * - 計算は、同じフォルダの limit-log-calc.js（仕様正本の計算エンジン）を使います。
 * - テンプレートは、1つ上のフォルダの dashboard-template.html を使います。
 * - 出力先を省略した場合は、台帳と同じフォルダに dashboard.html を作ります。
 * - 評価時刻は実行時の現在時刻を使います（表示のたびに再計算する仕様）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { calculate } = require('./limit-log-calc.js');

const args = process.argv.slice(2);
const nowIdx = args.indexOf('--now');
const NOW = nowIdx >= 0 ? args[nowIdx + 1] : new Date().toISOString();
const positional = args.filter((a, i) => nowIdx < 0 ? !a.startsWith('--') : (i !== nowIdx && i !== nowIdx + 1));
const ledgerPath = positional[0];
if (!ledgerPath) {
  console.error('使い方: node build-dashboard.js <台帳JSONのパス> [出力HTMLのパス] [--now <ISO8601>]');
  process.exit(1);
}
const outPath = positional[1] || path.join(path.dirname(path.resolve(ledgerPath)), 'dashboard.html');

const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const r = calculate(ledger, { now: NOW });

// 現在のプラン区間（end が null の区間。なければ最後の区間）
const segs = ledger.segments || [];
const curSeg = segs.find((s) => !s.end) || segs[segs.length - 1];
if (!curSeg || !r.segments[curSeg.id]) {
  console.error('現在のプラン区間の計算結果がありません。台帳の segments を確認してください。');
  process.exit(1);
}
const seg = r.segments[curSeg.id];
const w168 = seg.windows['168h'].variants;
const carry = w168.carryover;
const noCarry = w168.noCarryover;
const h2 = carry.H2;

function fmtDT(iso) {
  if (!iso) return '―';
  const m = String(iso).match(/(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  return m ? `${Number(m[2])}/${Number(m[3])} ${m[4]}:${m[5]}` : String(iso);
}
function fmtFull(iso) {
  if (!iso) return '開始日時不明';
  const m = String(iso).match(/(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  return m ? `${m[1]}/${Number(m[2])}/${Number(m[3])} ${m[4]}:${m[5]} 開始` : String(iso);
}
function rangeText(e) {
  const min = e.remaining.min === null ? '不明' : e.remaining.min;
  const max = e.remaining.max === null ? '上限不明' : e.remaining.max;
  return `${min}〜${max}`;
}

// ゲージ：確認済み下限Lに対する残量下限の割合（Uが未確定のため100%分母の確定表示はしない）
const L = h2.capInterval.L;
const U = h2.capInterval.U;
const frac = L && L > 0 ? Math.max(0, Math.min(1, (h2.remaining.min || 0) / L)) : 0;
const dash = (frac * 326.7).toFixed(1);

// 日別グラフ（直近14日、JST日付、成功・ボツの件数）
const counts = new Map();
for (const g of ledger.generations || []) {
  if (!g.datetime) continue;
  if (g.result !== '成功' && g.result !== 'ボツ') continue;
  const d = new Date(Date.parse(g.datetime) + 9 * 3600 * 1000);
  const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  counts.set(key, (counts.get(key) || 0) + (g.count || 1));
}
const days = [];
const base = new Date(Date.parse(NOW) + 9 * 3600 * 1000);
for (let i = 13; i >= 0; i--) {
  const d = new Date(base.getTime() - i * 86400 * 1000);
  const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  days.push({ key, label: `${d.getUTCMonth() + 1}/${d.getUTCDate()}`, value: counts.get(key) || 0, recent: i < 7 });
}
const maxV = Math.max(1, ...days.map((d) => d.value));
const bars = days.map((d) => {
  const h = Math.max(2, Math.round((d.value / maxV) * 100));
  return `<div class="bar-col"><div class="bar-val">${d.value || ''}</div><div class="bar${d.recent ? '' : ' prev'}" style="height:${h}%"></div><div class="bar-date">${d.label}</div></div>`;
}).join('');

// エラー履歴：区間ごとに「上限到達後に成功生成があるか」で回復状況を出す
const capAtBySeg = new Map();
for (const e of ledger.events || []) {
  if (e.type === '上限到達' && e.segmentId && e.datetime) {
    if (!capAtBySeg.has(e.segmentId) || e.datetime < capAtBySeg.get(e.segmentId)) capAtBySeg.set(e.segmentId, e.datetime);
  }
}
function segRecovered(segId) {
  const capAt = capAtBySeg.get(segId);
  if (!capAt) return null;
  return (ledger.generations || []).some((g) => g.segmentId === segId && g.datetime && g.datetime > capAt && (g.result === '成功' || g.result === 'ボツ'));
}
const errRows = r.baselines.map((b) => {
  const pill = b.errorClass === '7D' ? 'err7d' : b.errorClass === '24H' ? 'err24h' : 'other';
  const rec = segRecovered(b.segmentId);
  const recText = rec === null ? '―' : rec ? '回復確認済み' : '未回復';
  return `<tr><td>${fmtDT(b.at)}</td><td><span class="pill ${pill}">${b.errorClass}</span></td><td>${b.errorText || '（記録なし）'}</td><td>${recText}</td></tr>`;
}).join('');

const relRows = [
  ['台帳の記録範囲', `${fmtDT(r.ledgerRange.from)} 〜 ${fmtDT(r.ledgerRange.to)}`],
  ['総記録', `${r.meta.totalRecords}件（成功・ボツ ${r.meta.consumedRecords}件）`],
  ['モデル不明', `${r.meta.modelUnknownCount}件（モデル別推定には混ぜていない）`],
  ['日時不明で除外', `${r.meta.excluded.length}件`],
  ['矛盾検出', r.contradictions.length ? `<span class="bad">${r.contradictions.join(' / ')}</span>` : '<span class="ok">なし</span>'],
  ['警告', r.meta.warnings.length ? `<span class="warn">${r.meta.warnings.join(' / ')}</span>` : 'なし'],
  ['上限の上限（U）', U === null || U === undefined ? '未確定（上限拒否の記録がないか、拒否依頼のコストが不明です）' : `H2持ち越しあり ${U}秒`],
].map(([k, v]) => `<div class="rel-row"><span class="k">${k}</span><span class="v">${v}</span></div>`).join('');

const recoveryCarry = carry.H2.recovery;
const recoveryNoCarry = noCarry.H2.recovery;

// 回復量予測（168時間・H2・持ち越しあり。週間ゲージと同じ約束で区間表示）
const fcLabels = { 0: '現在', 12: '+12時間', 24: '+24時間', 48: '+48時間', 72: '+72時間' };
const fc = h2.recoveryForecast;
const fcRows = fc.map((p) => {
  const sec = `${p.remaining.min === null ? '不明' : p.remaining.min}〜${p.remaining.max === null ? '上限不明' : p.remaining.max}`;
  return `<div class="hyp-row"><div class="hyp-name">${fcLabels[p.offsetHours]}<small>${fmtDT(p.at)} 時点</small></div><div class="hyp-val">${sec}<small>秒</small></div></div>`;
}).join('');
const fcGrows = fc[fc.length - 1].remaining.max > fc[0].remaining.max || fc[fc.length - 1].remaining.min > fc[0].remaining.min;
const fcNote = `${fcGrows ? 'この先72時間で、窓から抜ける生成の分だけ残量が増える見込みです。' : 'この先72時間では、窓から抜ける生成がなく、残量は増えない見込みです。'}過去の生成が168時間窓から抜けていく分だけ使用量が減る前提で、各時点の残量区間を出した見通しです（新しい生成をしない前提）。残量の幅の出し方は週間ゲージと同じ約束です。${h2.contradiction ? '上限の区間に矛盾（下限が上限より大きい）があるため、幅は下限基準〜上限基準の順でそのまま表示しています。' : ''}`;

const gaugeNote = U === null || U === undefined
  ? `現在の使用量は ${h2.currentUsage}秒（確認済み下限 ${L}秒）。上限の上限（U）はまだ確定していないため、残量は下限だけを表示しています。ゲージは確認済み下限に対する残量下限の割合です。`
  : `現在の使用量は ${h2.currentUsage}秒（確認済み下限 ${L}秒、上限の上限 ${U}秒）。ゲージは確認済み下限に対する残量下限の割合です。`;

const values = {
  VERSION: '2.5',
  EVALUATED_AT: fmtDT(r.evaluatedAt),
  UPDATE_NOTE: '',
  PLAN: curSeg.plan || '不明',
  SEGMENT: curSeg.id,
  SEGMENT_START: fmtFull(curSeg.start),
  GAUGE_RING: dash,
  GAUGE_MAIN: rangeText(h2),
  GAUGE_UNIT: '秒（秒数制H2・持ち越しあり）',
  GAUGE_NOTE: gaugeNote,
  RECOVERY_MAIN: fmtDT(recoveryNoCarry.candidateAt),
  RECOVERY_SUB: `持ち越しなし（区間単独）の候補です。持ち越しありでは ${fmtDT(recoveryCarry.candidateAt)} が候補。どちらも「使用量が確認済み下限を下回る時刻」という下限基準の参考値で、回復が確認されたわけではありません。`,
  FORECAST_ROWS: fcRows,
  FORECAST_NOTE: fcNote,
  DAILY_BARS: bars,
  ERROR_HISTORY_ROWS: errRows,
  H1_RANGE: rangeText(carry.H1),
  H1_UNIT: '本',
  H2_RANGE: rangeText(carry.H2),
  H2_UNIT: '秒',
  H3_RANGE: rangeText(carry.H3),
  H3_UNIT: '加重秒',
  RELIABILITY_ROWS: relRows,
};

const templatePath = path.join(__dirname, '..', 'dashboard-template.html');
let html = fs.readFileSync(templatePath, 'utf8');
for (const [k, v] of Object.entries(values)) html = html.split(`{{${k}}}`).join(String(v));
const leftovers = html.match(/\{\{[A-Z_0-9]+\}\}/g);
if (leftovers) { console.error('未置換プレースホルダ:', leftovers); process.exit(1); }
fs.writeFileSync(outPath, html);
console.log(`生成完了: ${outPath}`);
