// LIMIT LOG ダッシュボード生成（汎用版 v3.1）
// 使い方: node limit-log-dashboard.js [台帳jsonのパス] [出力htmlのパス]
//   既定: ./ledger.json を読み、./dashboard.html を出す。
// 考え方:
//   - 上限の物差しは「自分の台帳で実際に作れた最大の168時間使用量」（実証済みの下限）。
//     プラン区間（segmentId）ごとに計算し、区間をまたいで混ぜない。
//   - いまの使用量は、現在の区間の直近168時間の成功合計（ローリング）。
//   - 集約行（count>1）は1件あたり秒数＝seconds/count として展開する。
//   - 日時不明の行は計算に使わない。
const fs = require('fs');
const path = require('path');

const ledgerPath = process.argv[2] || path.join(__dirname, 'ledger.json');
const outPath = process.argv[3] || path.join(__dirname, 'dashboard.html');
const WINDOW_H = 168;
const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const ANON = ledger.anonymousId || '―';
const now = new Date();

// 日時ありの行だけを時系列に
const rows = (ledger.generations || [])
  .filter(g => g.datetime)
  .map(g => ({ ...g, t: new Date(g.datetime) }))
  .sort((a, b) => a.t - b.t);
const lastRow = rows[rows.length - 1];
const lastGen = lastRow ? lastRow.t : null;

// 現在のプラン区間（最後の行の segmentId）
const segId = lastRow ? lastRow.segmentId : null;
const seg = rows.filter(g => g.segmentId === segId);
const segSuccess = seg.filter(g => g.result === '成功');
const segReject = seg.filter(g => g.result !== '成功');

// 集約行を1件ずつに展開（日時・秒数つき）
function expand(list) {
  const out = [];
  for (const g of list) {
    const n = g.count || 1;
    const unit = g.seconds != null ? g.seconds / n : 10;
    for (let i = 0; i < n; i++) out.push({ t: g.t, sec: unit });
  }
  return out;
}
const segUnits = expand(segSuccess).sort((a, b) => a.t - b.t);

// 物差しL（実証済みの下限）: 2つの実績のうち大きい方
//  L1 = 日時ありの成功だけで見た「168時間使用量」の最大値
//  L2 = 現在の区間内で「拒否されるまでに作れた成功の合計」の最大値。
//       日時不明の行も、区間と記載順から拒否より前と分かるものは数える
//       （初期の集約行に日時がない台帳でも、課金直後に作れた量を拾うため）
let L = 0;
for (const u of segUnits) {
  const s = segUnits
    .filter(x => x.t > new Date(u.t.getTime() - WINDOW_H * 3600 * 1000) && x.t <= u.t)
    .reduce((a, x) => a + x.sec, 0);
  if (s > L) L = s;
}
{
  let runSum = 0;
  for (const g of (ledger.generations || [])) {
    if (g.segmentId !== segId) continue;
    if (g.result === '成功') runSum += g.seconds || 0;
    else { if (runSum > L) L = runSum; runSum = 0; }
  }
}
L = Math.round(L);

// いまの使用量（直近168時間）
const winStart = new Date(now.getTime() - WINDOW_H * 3600 * 1000);
const inWindow = segUnits.filter(u => u.t > winStart && u.t <= now);
const usedSec = Math.round(inWindow.reduce((a, u) => a + u.sec, 0));
const usedCount = inWindow.length;

// 上限に当たっているか: 最後の行が動画枠の拒否で、その後に成功がない
const atCap = !!lastRow && lastRow.result !== '成功' && (lastRow.errorClass === '7D' || lastRow.errorClass == null);

// 回復予定（1時間単位で合算）
const expiryMap = new Map();
for (const u of inWindow) {
  const when = new Date(u.t.getTime() + WINDOW_H * 3600 * 1000);
  const key = when.toISOString().slice(0, 13);
  const cur = expiryMap.get(key) || { when, sec: 0 };
  cur.sec += u.sec;
  if (when < cur.when) cur.when = when;
  expiryMap.set(key, cur);
}
const expiries = [...expiryMap.values()].sort((a, b) => a.when - b.when);
let run = 0;
for (const e of expiries) { run += e.sec; e.total = L - usedSec + Math.round(run); e.sec = Math.round(e.sec); }
const nextExpiry = expiries[0] || null;

// 折れ線グラフ: 今回のサイクル（最後の拒否の後の最初の成功から）
let cycleStart = winStart;
const lastReject = segReject[segReject.length - 1];
if (lastReject) {
  const after = segSuccess.find(g => g.t > lastReject.t);
  if (after) cycleStart = after.t;
} else if (segUnits.length) {
  cycleStart = segUnits[Math.max(0, segUnits.length - inWindow.length)]?.t || winStart;
}
const cycleUnits = segUnits.filter(u => u.t >= cycleStart);
const chartEnd = cycleUnits.length
  ? new Date(cycleUnits[cycleUnits.length - 1].t.getTime() + WINDOW_H * 3600 * 1000)
  : new Date(now.getTime() + WINDOW_H * 3600 * 1000);
const events = [{ t: cycleStart, v: 0 }];
let acc = 0;
for (const u of cycleUnits) { acc += u.sec; events.push({ t: u.t, v: acc }); }
for (const u of cycleUnits) { acc -= u.sec; events.push({ t: new Date(u.t.getTime() + WINDOW_H * 3600 * 1000), v: acc }); }
events.sort((a, b) => a.t - b.t);
const X0 = cycleStart.getTime(), X1 = chartEnd.getTime();
const YMAX = Math.max(L, 1);
const px = (t) => (20 + ((t.getTime() - X0) / (X1 - X0)) * 320).toFixed(1);
const py = (v) => (150 - (v / YMAX) * 128).toFixed(1);
let pastPath = `M ${px(cycleStart)} ${py(0)}`;
let prev = events[0];
for (const e of events) {
  if (e.t > now) break;
  pastPath += ` L ${px(e.t)} ${py(prev.v)} L ${px(e.t)} ${py(e.v)}`;
  prev = e;
}
pastPath += ` L ${px(now)} ${py(prev.v)}`;
let futPath = `M ${px(now)} ${py(prev.v)}`;
for (const e of events) {
  if (e.t <= now) continue;
  futPath += ` L ${px(e.t)} ${py(prev.v)} L ${px(e.t)} ${py(e.v)}`;
  prev = e;
}
const areaPath = pastPath + ` L ${px(now)} ${py(0)} Z`;
const capY = py(L);
const nowX = px(now);
const midX = px(new Date((X0 + X1) / 2));

// ドーナツ
const CIRC = 2 * Math.PI * 54;
const usedFrac = L > 0 ? Math.max(0, Math.min(1, usedSec / L)) : 0;
const donutUsed = (CIRC * usedFrac).toFixed(1);

const fmtDT = (d) => `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const fmtD = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
const remainSec = L - usedSec;
const clips30 = Math.floor(Math.max(0, remainSec) / 30);
const pct = L > 0 ? Math.min(100, (usedSec / L) * 100).toFixed(0) : 0;
const elapsedH = lastGen ? Math.floor((now - lastGen) / 3600000) : null;

const statusHtml = atCap
  ? `<div class="status cap">● 上限に当たっています（拒否の記録あり）</div>`
  : `<div class="status ok">● 記録上は利用可能（上限の拒否記録なし）</div>`;
const heroHtml = atCap
  ? `<div class="hero-label">次に使えるようになるのは</div>
     <div class="hero-num" style="font-size:40px;">${nextExpiry ? fmtDT(nextExpiry.when) : '―'}</div>
     <div class="hero-sub">まず ${nextExpiry ? nextExpiry.sec : 0} 秒ぶん戻ります（ローリング）</div>`
  : `<div class="hero-label">実証済み下限までの残り目安</div>
     <div class="hero-num">約${remainSec}<span class="unit">秒</span></div>
     <div class="hero-sub">10秒クリップなら約${Math.floor(Math.max(0, remainSec) / 10)}本分<br>30秒クリップなら約${clips30}本分</div>`;

const SHOW = 3;
const expRows = expiries.slice(0, SHOW).map(e =>
  `<div class="exp-row"><span>${fmtDT(e.when)}ごろ</span><span class="exp-sec">+${e.sec}秒</span><span class="exp-total">→ 使える量 約${e.total}秒</span></div>`).join('\n      ');
const expRest = expiries.slice(SHOW).map(e =>
  `<div class="exp-row"><span>${fmtDT(e.when)}ごろ</span><span class="exp-sec">+${e.sec}秒</span><span class="exp-total">→ 使える量 約${e.total}秒</span></div>`).join('\n      ');

const html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LIMIT LOG ダッシュボード</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background:#0d1522; color:#e8f1fa; font-family:"Hiragino Kaku Gothic ProN","Noto Sans JP",sans-serif; padding:14px 12px 20px; }
  .wrap { max-width:520px; margin:0 auto; }
  header { display:flex; justify-content:space-between; align-items:baseline; margin-bottom:10px; }
  h1 { font-size:19px; letter-spacing:.14em; color:#7fd4f2; }
  .meta { font-size:11px; color:#8fa8c4; text-align:right; line-height:1.6; }
  .card { background:#131f31; border:1px solid #22385c; border-radius:14px; padding:16px; margin-bottom:12px; }
  .status { font-size:15px; font-weight:700; margin-bottom:12px; }
  .status.ok { color:#7be495; }
  .status.cap { color:#ff9d9d; }
  .hero-label { font-size:12px; color:#8fa8c4; margin-bottom:2px; }
  .hero-num { font-size:56px; font-weight:800; line-height:1.05; }
  .hero-num .unit { font-size:24px; margin-left:4px; }
  .hero-sub { font-size:13px; color:#c9d8ea; margin-top:6px; line-height:1.7; }
  .hero-flex{display:flex; align-items:center; gap:8px;}
  .hero-left{flex:1; min-width:0;}
  .donut{flex:none;}
  .chart{width:100%; height:auto; display:block;}
  .bar-track { background:#22385c; border-radius:99px; height:14px; margin-top:14px; overflow:hidden; }
  .bar-fill { background:linear-gradient(90deg,#2ea6cc,#38c8e8); height:100%; border-radius:99px; }
  .bar-labels { display:flex; justify-content:space-between; font-size:11px; color:#8fa8c4; margin-top:6px; }
  h2 { font-size:14px; margin-bottom:10px; color:#e8f1fa; }
  .exp-row { display:flex; gap:10px; align-items:baseline; padding:7px 0; border-bottom:1px dashed #22385c; font-size:14px; }
  .exp-row:last-child { border-bottom:none; }
  .exp-sec { color:#7fd4f2; font-weight:700; white-space:nowrap; }
  .exp-total { color:#8fa8c4; font-size:12px; margin-left:auto; text-align:right; }
  details { margin-top:6px; }
  summary { font-size:12px; color:#7fd4f2; cursor:pointer; padding:6px 0; }
  .note{font-size:11px; color:#8fa8c4; line-height:1.7;}
  footer { font-size:11px; color:#5f7a99; line-height:1.7; padding:0 4px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>LIMIT LOG</h1>
    <div class="meta">ID: ${ANON}<br>最終記録 ${lastGen ? fmtDT(lastGen) : '―'} ／ 評価時刻 ${fmtDT(now)}</div>
  </header>

  <section class="card">
    ${statusHtml}
    <div class="hero-flex">
      <div class="hero-left">${heroHtml}</div>
      <svg class="donut" width="132" height="132" viewBox="0 0 132 132" role="img" aria-label="使用割合">
        <circle cx="66" cy="66" r="54" fill="none" stroke="#22385c" stroke-width="15"/>
        <circle cx="66" cy="66" r="54" fill="none" stroke="#38c8e8" stroke-width="15" stroke-linecap="round"
          stroke-dasharray="${donutUsed} ${CIRC.toFixed(1)}" transform="rotate(-90 66 66)"/>
        <text x="66" y="60" text-anchor="middle" fill="#8fa8c4" font-size="11">使用中</text>
        <text x="66" y="84" text-anchor="middle" fill="#e8f1fa" font-size="21" font-weight="800">${usedSec}秒</text>
      </svg>
    </div>
    <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
    <div class="bar-labels"><span>使用中 ${usedSec}秒（${usedCount}本）</span><span>実証済みの上限 ${L}秒</span></div>
    <div class="note" style="margin-top:6px;">${L}秒は実際に作れた分です。上限はこれより上かもしれません（未確認）。最終記録から約${elapsedH}時間経過しています。それより後の生成が未記録なら、残りはこれより少なくなります。${L < usedSec ? '<br>注意：記録に矛盾があります（使用量が物差しを超えています）。台帳を確認してください。' : ''}</div>
  </section>

  <section class="card">
    <h2>使用量の推移と回復の見通し</h2>
    <svg class="chart" viewBox="0 0 360 178" role="img" aria-label="使用量の推移グラフ">
      <line x1="20" y1="${capY}" x2="340" y2="${capY}" stroke="#ff9d9d" stroke-width="1" stroke-dasharray="4 4"/>
      <text x="338" y="${Number(capY) - 5}" text-anchor="end" fill="#ff9d9d" font-size="10">上限の目安 ${L}秒</text>
      <path d="${areaPath}" fill="rgba(56,200,232,0.13)"/>
      <path d="${pastPath}" fill="none" stroke="#38c8e8" stroke-width="2.5"/>
      <path d="${futPath}" fill="none" stroke="#8fa8c4" stroke-width="2" stroke-dasharray="5 4"/>
      <line x1="${nowX}" y1="18" x2="${nowX}" y2="150" stroke="#e8f1fa" stroke-width="1" stroke-dasharray="2 3" opacity="0.6"/>
      <text x="${nowX}" y="12" text-anchor="middle" fill="#e8f1fa" font-size="10">いま</text>
      <line x1="20" y1="150" x2="340" y2="150" stroke="#22385c" stroke-width="1"/>
      <text x="20" y="166" fill="#8fa8c4" font-size="10">${fmtD(cycleStart)}</text>
      <text x="${midX}" y="166" text-anchor="middle" fill="#8fa8c4" font-size="10">${fmtD(new Date((X0 + X1) / 2))}</text>
      <text x="340" y="166" text-anchor="end" fill="#8fa8c4" font-size="10">${fmtD(chartEnd)}</text>
    </svg>
    <div class="note">実線はこれまでの使用、点線はこの先の戻り方の見通しです。</div>
  </section>

  <section class="card">
    <h2>枠が戻る予定（ローリング：作った順に168時間で抜ける）</h2>
    <div class="note" style="margin:-4px 0 8px;">作った順に戻る場合の予定です。まとめて戻る方式の可能性もあり、未確認です。</div>
    ${expRows || '<div class="note">いま戻る予定はありません。</div>'}
    ${expiries.length > SHOW ? `<details><summary>残り ${expiries.length - SHOW} 件を見る</summary>\n      ${expRest}\n    </details>` : ''}
  </section>

  <footer>目安は自分の記録からの推定です。枠は生成の168時間後に戻る前提で計算しています。</footer>
</div>
</body>
</html>
`;
fs.writeFileSync(outPath, html);
console.log(`生成完了: ${outPath} / 物差し ${L}秒 / 使用 ${usedSec}秒・${usedCount}本 / 残り目安 ${remainSec}秒 / 上限到達=${atCap}`);
