// LIMIT LOG ダッシュボード生成（汎用版 v3.1.8）
// 使い方: node limit-log-dashboard.js [台帳jsonのパス] [出力htmlのパス]
//   既定: ./ledger.json を読み、./dashboard.html を出す。
//
// 計算の考え方（v3.1.1で見直し、v3.1.3で無料プランの既知の実測値を追加、
//   v3.1.4で実測拒否時の残り0表示と重み付き秒数（H3）の併記を追加、
//   v3.1.5で「回復感知による周期リセット」を追加、
//   v3.1.6で主表示を「Claude式の残量範囲」に変更、
//   v3.1.8で主表示を実測ベース「過去の最大実績までの差分」に変更、
//   v3.1.9で公開後レビュー（ChatGPT・Claude）の指摘を反映）:
//   - 主表示（v3.1.8）: 過去の最大実績までの差分。
//     物差し（作れた実績の最大 L）− 直近168時間の使用量。物差しと使用量は、
//     どちらも「日時あり・1件行・成功とボツ」という同じ条件で数える（引き算の
//     両辺の集計条件をそろえる）。これは実測の比較であり、生成可能な残量を
//     保証する数値ではない（その旨を画面に明記する）。実績がまだ無い区間では
//     「計測中」と表示する。あわせて、週上限の回復検知がある場合は
//     「週上限の回復検知（日時）から ○秒使って、まだ週上限に当たっていない」
//     という実測の事実を併記する。
//   - Claude式の残量範囲（v3.1.6で主表示だったもの）は副表示（診断用）に回す。
//     E − A ≦ 残り ＜ E − A ＋ d（E=拒否後に168時間を超えて抜けた秒数、
//     A=拒否後の使用量（開始点の生成を含む）、d=拒否されたリクエストの秒数）。
//     判定は3分岐: E−A ≧ 0 なら通常の範囲。E−A ＜ 0 でも E−A＋d ＞ 0 なら
//     下限を0に補正して範囲を出す。E−A＋d ≦ 0 なら「推定範囲不成立」として
//     範囲を出さず、E・A・d と不成立の理由を副表示に出す（実測例: 回復後に
//     上限へ当たらず使い続けた台帳では E=159, A=317, d=10 で不成立になった）。
//     d が不明な場合は算出不可とする。
//   - 周期（サイクル）: 7D拒否のあとに成功・ボツが来たら「回復を検知した」ものとし、
//     その生成の時刻を新しい周期の開始点とする。「週上限 回復検知から」の使用量は
//     開始点の生成も含めて数える（v3.1.9で全表示と計算スクリプトの周期に統一）。
//     この使用量は物差しから引かず、記録として併記するだけにする。
//     推移グラフも周期の開始点から積み上がる（参考表示）。
//     回復検知がまだ無い区間では、ラベルを「直近168時間」に切り替えて表示する。
//     下の「枠が戻る予定」はローリング方式だった場合の目安として出す。
//   - 主表示の引き算（v3.1.9）: 物差しは主表示専用の displayL（L1 と既知値の大きい方）を使い、
//     L2 は参考実績としてグラフと併記に残す。直近168時間の使用量は日時ありの行を
//     集約行も含めて数え、日時不明の行がある場合は注記する。使用量が物差しを超えたら
//     「0秒」と出さず「記録更新中」と表示する。拒否中でも差分は計算どおりに出し、
//     拒否の事実は状態欄が担う。
//   - 消費として数えるのは「成功」と「ボツ」（生成が完了したもの）。「失敗」は消費不明として数えない。
//   - 物差し（作れた実績＝実証済みの下限L）は、現在のプラン区間の中だけで、2つの実績の大きい方。
//     L1: 日時あり・1件行だけで見た「直近168時間の使用量」の最大値。
//     L2: 動画枠の拒否（errorClass=7D）の時点で、その直前168時間以内に作れた成功の合計の最大値。
//         日時不明の行は、台帳の記載順で前後の日時あり行に挟まれ、その間隔が168時間以内で、
//         かつ挟まれた範囲が拒否の直前168時間に収まる場合だけ数える。
//   - 無料プランの区間では、実測で確認された既知の値（1週間で120秒。I2V・開始画あり・720p級の条件）も
//     物差しの候補にし、自前の実績と比べて大きい方を使う（max）。自前の実績が120秒を超えればそちらが優先。
//   - 集約行（count>1）は合計の計算には使うが、個別の戻り時刻は分からないため、
//     回復予定と折れ線グラフには含めない。
//   - 区間内に7D拒否の記録がなければ、上限はまだ不明として「残り」を出さない。
//     ただし無料プランの区間は例外で、既知の実測値120秒を物差しにして「残り」を出す。
//   - 実測の拒否が最新の状態のときは「残り」を0とする（v3.1.4）: 区間内の最新の7D拒否より後に
//     成功・ボツの記録が無ければ、上限に当たっているものとして残りを0で表示し、
//     ドーナツ・バーも満杯（残りなし）で描く。拒否の後に成功・ボツがあれば通常の計算に戻る。
//   - 使用量は、別の数え方（H3: 重み付き秒数。複数シーン×1.0、参照画像あり×1.25）でも併記する。
//     係数1.25は検証用の仮置きで、確定した内部仕様ではない（計算スクリプトのH3仮説と同じ係数）。
//   - 回復予定は、生成ごとに168時間で失効するローリング方式と仮定して計算する（仮定であり未確認）。
//   - 時刻表示は台帳の timezone を使う。
const fs = require('fs');
const path = require('path');

const ledgerPath = process.argv[2] || path.join(__dirname, 'ledger.json');
const outPath = process.argv[3] || path.join(__dirname, 'dashboard.html');
const WINDOW_H = 168;
const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const ANON = ledger.anonymousId || '―';
const TZ = ledger.timezone || 'Asia/Tokyo';
const now = new Date();

const isInvalid = (g) => (g.note && g.note.includes('INVALID')) || g.valid === 'invalid' || g.confidence === 'invalid';
const allRows = (ledger.generations || []).filter(g => !isInvalid(g));
const isConsumed = (g) => g.result === '成功' || g.result === 'ボツ';
// 7D拒否の判定: errorClass='7D' のほか、生のエラー名・エラー文言からも拾う（v3.1.5）
const isCapReject = (g) => (g.result === '上限拒否' || g.result === '拒否')
  && (g.errorClass === '7D' || /video_daily_budget_exhausted|last 7 days/i.test(g.errorClass || '') || /video_daily_budget_exhausted|last 7 days|週間|7日/i.test(g.errorText || ''));

// 時系列（日時あり）と、現在のプラン区間
const dated = allRows.filter(g => g.datetime).map(g => ({ ...g, t: new Date(g.datetime) })).sort((a, b) => a.t - b.t);
const lastRow = dated[dated.length - 1] || allRows[allRows.length - 1] || null;
const lastGen = lastRow && lastRow.datetime ? new Date(lastRow.datetime) : null;
const segId = lastRow ? lastRow.segmentId : null;
const segInfo = (ledger.segments || []).find(s => s.id === segId) || null;
const segPlan = segInfo ? segInfo.plan : (lastRow ? lastRow.plan : null);
// 無料プランの既知の実測値（1週間で120秒。I2V・開始画あり・720p級の条件で確認）
const KNOWN_FREE_SEC = 120;
const knownFloor = segPlan === 'Free' ? KNOWN_FREE_SEC : 0;
const segDated = dated.filter(g => g.segmentId === segId);
const segConsumed = segDated.filter(isConsumed);
const segSingles = segConsumed.filter(g => (g.count || 1) === 1);
const segCapRejects = segDated.filter(isCapReject);
const hasCapEvidence = segCapRejects.length > 0;

// L1: 日時あり・1件行の168時間最大値
let L1 = 0;
for (const g of segSingles) {
  const s = segSingles
    .filter(x => x.t > new Date(g.t.getTime() - WINDOW_H * 3600 * 1000) && x.t <= g.t)
    .reduce((a, x) => a + (x.seconds || 0), 0);
  if (s > L1) L1 = s;
}

// L2: 7D拒否の直前168時間に作れた量（日時不明行は挟み込み条件を満たす時だけ）
let L2 = 0;
if (hasCapEvidence) {
  const segAll = allRows.filter(g => g.segmentId === segId); // 記載順
  for (let j = 0; j < segAll.length; j++) {
    const rej = segAll[j];
    if (!isCapReject(rej) || !rej.datetime) continue;
    const T = new Date(rej.datetime).getTime();
    const winStartT = T - WINDOW_H * 3600 * 1000;
    let sum = 0;
    for (let i = 0; i < j; i++) {
      const g = segAll[i];
      if (!isConsumed(g)) continue;
      if (g.datetime) {
        const t = new Date(g.datetime).getTime();
        if (t > winStartT && t <= T) sum += g.seconds || 0;
        continue;
      }
      // 日時不明: 記載順で前後の日時あり行（同区間、拒否行まで）に挟まれているか
      let p = null, s = null;
      for (let k = i - 1; k >= 0; k--) if (segAll[k].datetime) { p = new Date(segAll[k].datetime).getTime(); break; }
      for (let k = i + 1; k <= j; k++) if (segAll[k].datetime) { s = new Date(segAll[k].datetime).getTime(); break; }
      if (p !== null && s !== null && s - p <= WINDOW_H * 3600 * 1000 && p > winStartT) sum += g.seconds || 0;
    }
    if (sum > L2) L2 = sum;
  }
}
const ownL = Math.max(L1, L2);
const L = Math.round(Math.max(ownL, knownFloor));
// 物差しが既知の実測値で決まっている（自前の実績より大きい）場合
const knownApplied = knownFloor > 0 && ownL < knownFloor;
// 主表示専用の物差し（v3.1.9）: 主表示の引き算は、両辺の集計条件をそろえるため、
// L1（日時あり・1件行）と同じ条件で数えた実績だけを使う。L2は集約行・日時不明行を
// 含むため上限研究用の参考実績として残し（グラフの線と併記）、主表示には使わない。
const displayL = Math.round(Math.max(L1, knownFloor));

// 周期（サイクル）の開始点: 最後の「7D拒否→成功・ボツ」の成功・ボツの時刻（回復感知点）
let cycleStartT = null;
{
  let pending = false;
  for (const g of segDated) {
    if (isCapReject(g)) { pending = true; continue; }
    if (pending && isConsumed(g)) { cycleStartT = g.t; pending = false; }
  }
}

// いまの使用量（回復検知がある区間は周期ベース、無い区間は直近168時間）
// 周期の使用量は開始点の生成も含めて数える（v3.1.9で全表示に統一。計算スクリプトの周期も同じ定義）
const winStart = new Date(now.getTime() - WINDOW_H * 3600 * 1000);
const inWindow = segConsumed.filter(g => g.t > winStart && g.t <= now);
const usageRows = cycleStartT ? segConsumed.filter(g => g.t >= cycleStartT) : inWindow;
const usedSec = Math.round(usageRows.reduce((a, g) => a + (g.seconds || 0), 0));
const usedCount = usageRows.reduce((a, g) => a + (g.count || 1), 0);
const hasAggregateInWindow = usageRows.some(g => (g.count || 1) > 1);

// H3（重み付き秒数）: 計算スクリプトのH3仮説と同じ係数（複数シーン×1.0、参照画像あり×1.25）
const H3_COEF_MULTI_SCENE = 1.0;
const H3_COEF_REFERENCE_IMAGE = 1.25;
const usedSecH3 = Math.round(usageRows.reduce((a, g) => {
  let k = 1.0;
  if (g.multiScene === 'あり') k *= H3_COEF_MULTI_SCENE;
  if (g.referenceImage === 'あり') k *= H3_COEF_REFERENCE_IMAGE;
  return a + (g.seconds || 0) * k;
}, 0) * 100) / 100;

// 実測拒否時の残り0表示（v3.1.4）: 区間内の最新の7D拒否より後に成功・ボツが無ければ上限到達中
const lastConsumedT = segConsumed.length ? Math.max(...segConsumed.map(g => g.t.getTime())) : null;
const lastCapRejT = segCapRejects.length ? Math.max(...segCapRejects.map(g => g.t.getTime())) : null;
const rejectedAtCap = lastCapRejT !== null && (lastConsumedT === null || lastCapRejT > lastConsumedT);

// Claude式の残量範囲（v3.1.6の主表示）: 直近の7D拒否を基準点に E・A・d を数える
let rangeInfo = null;
if (hasCapEvidence) {
  const lastRej = segCapRejects.reduce((a, b) => (a.t > b.t ? a : b));
  const rr = lastRej.rejectedRequest;
  let d = null;
  if (rr && typeof rr === 'object' && Number(rr.seconds) > 0) d = Number(rr.seconds);
  else if (rr) { const m = String(rr).match(/(\d+(?:\.\d+)?)\s*秒/); if (m) d = Number(m[1]); }
  let A = 0, E = 0, usageBefore = 0, nextExpiryRec = null;
  for (const g of segConsumed) {
    const sec = g.seconds || 0;
    if (g.t > lastRej.t) A += sec;
    const exitAt = new Date(g.t.getTime() + WINDOW_H * 3600 * 1000);
    if (exitAt > lastRej.t && exitAt <= now) E += sec;
    if (g.t > new Date(lastRej.t.getTime() - WINDOW_H * 3600 * 1000) && g.t <= lastRej.t) usageBefore += sec;
    if ((g.count || 1) === 1 && exitAt > now && (!nextExpiryRec || exitAt < nextExpiryRec.when)) nextExpiryRec = { when: exitAt, sec };
  }
  rangeInfo = {
    at: lastRej.t, d, A: Math.round(A), E: Math.round(E), usageBefore: Math.round(usageBefore),
    rawLow: Math.round(E - A),
    low: Math.max(0, Math.round(E - A)),
    high: d === null ? null : Math.round(E - A + d),
    nextExpiryRec,
    contradiction: d !== null && (L - Math.round(usageBefore)) >= d,
  };
  // 推定範囲の成立判定（v3.1.8、計算スクリプトと共通）: valid=通常 / corrected=下限0補正で成立 /
  // invalid=不成立（範囲を出さない） / unknown=d不明で算出不可
  rangeInfo.state = d === null ? 'unknown'
    : (E - A) >= 0 ? 'valid'
    : (E - A + d) > 0 ? 'corrected'
    : 'invalid';
  // 表示の丸めで範囲が潰れる場合（例：0秒以上0秒未満）は、上限を下限+1にして表示する（v3.1.9）
  if (rangeInfo.state !== 'invalid' && rangeInfo.high !== null && rangeInfo.high <= rangeInfo.low) {
    rangeInfo.high = rangeInfo.low + 1;
  }
}
// 直近168時間の使用量（v3.1.9）: 日時ありの行は集約行も含めて数える（実際に使った量に合わせる）。
// 日時不明の行は窓に入れられないため、その旨を注記する（hasUndatedConsumed）。
const windowUsageSec = Math.round(inWindow.reduce((a, g) => a + (g.seconds || 0), 0));
const windowUsageCnt = inWindow.reduce((a, g) => a + (g.count || 1), 0);
const hasUndatedConsumed = allRows.some(g => g.segmentId === segId && isConsumed(g) && !g.datetime);
// 区間推定 [L, U]（H2・168時間窓）は計算スクリプトの結果を併記する（読めなければ省略）
let capLU = null;
try {
  const { calculate } = require(path.join(__dirname, 'limit-log-calc.js'));
  const res = calculate(ledger, {});
  const segRes = res.segments[segId];
  const h2 = segRes && segRes.windows['168h'].variants.carryover.H2;
  if (h2) capLU = h2.capInterval;
} catch (e) { /* 併記できなくても主表示は出す */ }

// 回復予定（1件行のみ・台帳タイムゾーンの1時間単位で合算）
const tzHourKey = (d) => new Intl.DateTimeFormat('ja-JP', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }).format(d);
const expiryMap = new Map();
for (const g of inWindow) {
  if ((g.count || 1) > 1) continue;
  const when = new Date(g.t.getTime() + WINDOW_H * 3600 * 1000);
  const key = tzHourKey(when);
  const cur = expiryMap.get(key) || { when, sec: 0 };
  cur.sec += g.seconds || 0;
  if (when < cur.when) cur.when = when;
  expiryMap.set(key, cur);
}
const expiries = [...expiryMap.values()].sort((a, b) => a.when - b.when);
let run = 0;
// 回復予定の積み上げ起点は主表示の差分（主表示の物差し − 直近168時間の使用量）にそろえる
const expBase = Math.max(0, displayL - windowUsageSec);
for (const e of expiries) { run += e.sec; e.total = expBase + Math.round(run); e.sec = Math.round(e.sec); }
const nextExpiry = expiries[0] || null;

// 状態判定
const elapsedH = lastGen ? Math.floor((now - lastGen) / 3600000) : null;
let statusKind = 'ok'; // ok / cap / other / stale
if (lastRow) {
  if (elapsedH !== null && elapsedH >= WINDOW_H) statusKind = 'stale';
  else if (isCapReject(lastRow) || rejectedAtCap) statusKind = 'cap';
  else if (lastRow.result === '上限拒否' || lastRow.result === '失敗') statusKind = 'other';
}

// 折れ線グラフ（1件行のみ）: 今の周期。開始点で0、そこから積み上がる（ローリング失効は引かない）
let cycleStart = cycleStartT || (segSingles.length ? segSingles[0].t : winStart);
const cycleSingles = cycleStartT ? segSingles.filter(g => g.t >= cycleStartT) : segSingles.filter(g => g.t >= cycleStart);
const chartEnd = cycleSingles.length
  ? new Date(cycleSingles[cycleSingles.length - 1].t.getTime() + WINDOW_H * 3600 * 1000)
  : new Date(now.getTime() + WINDOW_H * 3600 * 1000);
const events = [{ t: cycleStart, v: 0 }];
let acc = 0;
for (const g of cycleSingles) { acc += g.seconds || 0; events.push({ t: g.t, v: acc }); }
events.sort((a, b) => a.t - b.t);
const X0 = cycleStart.getTime(), X1 = chartEnd.getTime();
const YMAX = Math.max(L, usedSec, 1);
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
let futPath = `M ${px(now)} ${py(prev.v)} L ${px(chartEnd)} ${py(prev.v)}`;
const areaPath = pastPath + ` L ${px(now)} ${py(0)} Z`;
const capY = py(L);
const nowX = px(now);
const midX = px(new Date((X0 + X1) / 2));

// ドーナツ（回復検知からの使用量と物差しの割合。残りの判定には使わない参考表示）
const CIRC = 2 * Math.PI * 54;
const usedFrac = L > 0 ? Math.max(0, Math.min(1, usedSec / L)) : 0;
const donutUsed = (CIRC * usedFrac).toFixed(1);

const dtf = new Intl.DateTimeFormat('ja-JP', { timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const df = new Intl.DateTimeFormat('ja-JP', { timeZone: TZ, month: 'numeric', day: 'numeric' });
const fmtDT = (d) => dtf.format(d);
const fmtD = (d) => df.format(d);
const pct = L > 0 ? Math.min(100, (usedSec / L) * 100).toFixed(0) : 0;
// 回復検知の有無でラベルを分岐する（v3.1.9）: 検知が無いのに「回復検知から」とは表示しない
const cycleLabel = cycleStartT ? '週上限 回復検知から' : '直近168時間';
const lLabel = knownApplied ? '無料プランの実測値（既知）' : '作れた実績（下限）';

const statusHtml =
  !lastRow ? `<div class="status stale">● 記録がありません</div>`
  : statusKind === 'cap' ? `<div class="status cap">● 上限に当たっています（拒否の記録あり）</div>`
  : statusKind === 'stale' ? `<div class="status stale">● 記録が古いため、現在の状態は不明です</div>`
  : statusKind === 'other' ? `<div class="status stale">● 最後の記録は上限以外の理由の拒否・失敗です</div>`
  : `<div class="status ok">● 記録上は週上限に当たっていません</div>`;

// 前提崩れの警告は副表示（残量推定）の側に出す（v3.1.9。主カードには出さない）
const warnHtml = rangeInfo && rangeInfo.contradiction
  ? `<div class="warn">⚠ 前提のどれかが崩れている可能性があります：${fmtDT(rangeInfo.at)} の拒否の時点で使用量は ${rangeInfo.usageBefore} 秒で、物差し ${L} 秒からは ${rangeInfo.d} 秒の依頼が通るはずでした。台帳の漏れ・上限の変更・ローリング仮説の誤りのいずれかが考えられます。</div>`
  : '';
// 区間推定 [L, U] が矛盾（L>U）している場合は出さない（v3.1.9）
const capLUDisp = capLU && capLU.L !== null && capLU.U !== null && capLU.L > capLU.U ? null : capLU;
const annexHtml = rangeInfo ? `
    <div class="annex">
      <div class="annex-row"><span>直近168時間の使用量</span><b>${windowUsageSec}秒</b></div>
      <div class="annex-row"><span>次に抜ける日時・秒数</span><b>${rangeInfo.nextExpiryRec ? `${fmtDT(rangeInfo.nextExpiryRec.when)}・${rangeInfo.nextExpiryRec.sec}秒` : '―'}</b></div>
      <div class="annex-row"><span>直近の週上限の拒否</span><b>${fmtDT(rangeInfo.at)}（${rangeInfo.d === null ? '秒数不明' : rangeInfo.d + '秒'}）</b></div>
      <div class="annex-row"><span>週上限の回復検知日時</span><b>${cycleStartT ? fmtDT(cycleStartT) : '―'}</b></div>
      <div class="annex-row"><span>上限の区間推定 [L, U]（秒数制）</span><b>${capLUDisp ? `[${capLUDisp.L === null ? '不明' : capLUDisp.L}, ${capLUDisp.U === null ? '不明' : capLUDisp.U}]` : '―'}</b></div>
      <div class="annex-row"><span>${cycleLabel}使った秒数</span><b>${usedSec}秒（${usedCount}本）</b></div>
    </div>` : '';
// Claude式の残量範囲は副表示（診断用）。成立条件で文面を切り替える（v3.1.8）
const rangeHtml = !rangeInfo ? ''
  : rangeInfo.state === 'invalid'
  ? `<div class="annex"><div class="annex-row"><span>残量推定（ローリングモデル）</span><b>推定範囲不成立</b></div>
     <div class="note" style="margin-top:4px;">現在の生成実績と168時間ローリングモデルが整合していないため、残量推定を停止しています。抜けた量 E=${rangeInfo.E}秒、拒否後の使用量 A=${rangeInfo.A}秒、拒否された依頼 d=${rangeInfo.d}秒。回復方式・拒否時点の条件・記録漏れのいずれかが影響している可能性があります。</div></div>`
  : rangeInfo.state === 'unknown'
  ? `<div class="annex"><div class="annex-row"><span>残量推定（ローリングモデル）</span><b>算出不可</b></div>
     <div class="note" style="margin-top:4px;">拒否されたリクエストの秒数が不明なため、推定範囲を算出できません。</div></div>`
  : `<div class="annex"><div class="annex-row"><span>残量推定（ローリングモデル・診断用）</span><b>${rangeInfo.low}秒〜${rangeInfo.high}秒未満</b></div>
     <div class="note" style="margin-top:4px;">${fmtDT(rangeInfo.at)} の週上限の拒否のあと、抜けた ${rangeInfo.E} 秒 − 使った ${rangeInfo.A} 秒 で計算しています。前提：回復がローリングであること、台帳に漏れがないこと。${rangeInfo.state === 'corrected' ? '下限は0に補正しています。' : ''}主表示の判定には使っていません。</div></div>`;
// 主表示（v3.1.8〜）: 実測ベース「過去の最大実績までの差分」
// v3.1.9: 拒否中でも差分は計算どおりに出す（拒否の事実は状態欄が担う）。
// 使用量が物差しを超えている場合は「0秒」と出さず「記録更新中」と出す
// （0秒は「もう作れない」と誤読されるため）。0秒になるのは差分がちょうど0のときだけ。
const diffSec = displayL - windowUsageSec;
const recoveryNote = cycleStartT
  ? `<br>週上限の回復検知（${fmtDT(cycleStartT)}）から ${usedSec} 秒（${usedCount}本）使って、まだ週上限に当たっていません。`
  : '';
const undatedNote = hasUndatedConsumed ? '<br>日時不明の記録があるため、使用量は実際より少なく出ている可能性があります。' : '';
const heroLabel = knownApplied ? '既知の参考実績（無料プラン）までの差分' : '過去の最大実績までの差分';
const heroHtml =
  ownL === 0 && !knownApplied
    ? `<div class="hero-label">${heroLabel}</div>
       <div class="hero-num" style="font-size:40px;">計測中</div>
       <div class="hero-sub">まだ作れた実績が記録されていません。生成の記録がたまると、ここに実測の差分が出ます。</div>`
    : diffSec < 0
    ? `<div class="hero-label">${heroLabel}</div>
       <div class="hero-num" style="font-size:40px;">記録更新中</div>
       <div class="hero-sub">直近168時間の使用量（${windowUsageSec}秒）が、これまでの最大実績（${displayL}秒）を超えています。${rejectedAtCap ? 'なお、直近の記録は週上限の拒否です。' : '週上限の拒否は起きていません。'}これは生成可能な残量を保証する数値ではありません。${undatedNote}</div>`
    : `<div class="hero-label">${heroLabel}</div>
       <div class="hero-num">${diffSec}<span class="unit">秒</span></div>
       <div class="hero-sub">物差しは、同じ条件（日時あり・1件行）で数えた作れた実績の最大 ${displayL} 秒（168時間の窓）、直近168時間の使用は ${windowUsageSec} 秒・${windowUsageCnt} 本です。${knownApplied ? `物差しには無料プランの実測値${KNOWN_FREE_SEC}秒を使っています（本人の実績ではありません）。` : ''}${rejectedAtCap ? '<br>直近の記録は週上限の拒否で、成功の記録がまだありません。' : ''}<br>これは実測の比較で、生成可能な残量を保証する数値ではありません。${recoveryNote}${undatedNote}${rangeInfo && rangeInfo.nextExpiryRec ? `<br>次に枠が抜ける見込みは ${fmtDT(rangeInfo.nextExpiryRec.when)}（${rangeInfo.nextExpiryRec.sec}秒）です。` : ''}</div>`;

const SHOW = 3;
const expRows = expiries.slice(0, SHOW).map(e =>
  `<div class="exp-row"><span>${fmtDT(e.when)}ごろ</span><span class="exp-sec">+${e.sec}秒</span><span class="exp-total">→ 差分の目安 約${e.total}秒</span></div>`).join('\n      ');
const expRest = expiries.slice(SHOW).map(e =>
  `<div class="exp-row"><span>${fmtDT(e.when)}ごろ</span><span class="exp-sec">+${e.sec}秒</span><span class="exp-total">→ 差分の目安 約${e.total}秒</span></div>`).join('\n      ');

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
  header { margin-bottom:10px; }
  h1 { font-size:27px; letter-spacing:.14em; color:#7fd4f2; }
  .meta { font-size:11px; color:#8fa8c4; line-height:1.7; margin-top:3px; }
  .card { background:#131f31; border:1px solid #22385c; border-radius:14px; padding:16px; margin-bottom:12px; }
  .status { font-size:15px; font-weight:700; margin-bottom:12px; }
  .status.ok { color:#7be495; }
  .status.cap { color:#ff9d9d; }
  .status.stale { color:#f2c97f; }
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
  .warn{background:#3d1620; border:1px solid #7c2d3e; color:#ffb3ba; border-radius:10px; padding:10px 12px; font-size:12px; line-height:1.6; margin:10px 0 2px;}
  .annex{margin-top:10px; border-top:1px solid #22385c; padding-top:6px;}
  .annex-row{display:flex; justify-content:space-between; align-items:baseline; gap:10px; padding:5px 0; border-bottom:1px dashed #22385c; font-size:12px; color:#8fa8c4;}
  .annex-row:last-child{border-bottom:none;}
  .annex-row b{color:#e8f1fa; font-size:13px; text-align:right;}
  footer { font-size:11px; color:#5f7a99; line-height:1.7; padding:0 4px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>LIMIT LOG</h1>
    <div class="meta">ID: ${ANON} ／ 最終記録 ${lastGen ? fmtDT(lastGen) : '―'} ／ 評価時刻 ${fmtDT(now)}</div>
  </header>

  <section class="card">
    ${statusHtml}
    <div class="hero-flex">
      <div class="hero-left">${heroHtml}</div>
      <svg class="donut" width="132" height="132" viewBox="0 0 132 132" role="img" aria-label="使用割合">
        <circle cx="66" cy="66" r="54" fill="none" stroke="#22385c" stroke-width="15"/>
        <circle cx="66" cy="66" r="54" fill="none" stroke="#38c8e8" stroke-width="15" stroke-linecap="round"
          stroke-dasharray="${donutUsed} ${CIRC.toFixed(1)}" transform="rotate(-90 66 66)"/>
        <text x="66" y="50" text-anchor="middle" fill="#8fa8c4" font-size="11">${cycleStartT ? '週上限' : '直近'}</text>
        <text x="66" y="64" text-anchor="middle" fill="#8fa8c4" font-size="10">${cycleStartT ? '回復検知から' : '168時間'}</text>
        <text x="66" y="90" text-anchor="middle" fill="#e8f1fa" font-size="22" font-weight="800">${usedSec}秒</text>
        <text x="66" y="106" text-anchor="middle" fill="#8fa8c4" font-size="10">${usedCount}本</text>
      </svg>
    </div>
    <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
    <div class="bar-labels"><span>${cycleLabel}の使用量 ${usedSec}秒（${usedCount}本）</span><span>${lLabel}${L}秒</span></div>
    ${annexHtml}
    ${warnHtml}
    ${rangeHtml}
    <div class="note" style="margin-top:6px;">主表示は実測の比較（過去の最大実績までの差分）です。${cycleLabel}の使用量は記録として併記しています。円グラフとバーは、その使用量と${lLabel}の割合です（上限到達を表すものではありません）。上限はこれより上かもしれません（未確認）。${elapsedH !== null ? `最終記録から約${elapsedH}時間経過しています。それより後の生成が未記録なら、残りはこれより少なくなります。` : ''}${knownApplied ? `<br>物差しには、無料プランで実測された既知の値${KNOWN_FREE_SEC}秒（I2V・開始画あり・720p級の条件で確認）を使っています。自分の記録の作れた実績がこれを超えたら、そちらを使います。` : ''}${hasAggregateInWindow ? '<br>集約行（複数件まとめ）の戻り時刻は計算できないため、回復予定には含んでいません。' : ''}<br>別の数え方（重み付き秒数H3：参照画像あり×1.25）では、${cycleLabel}の使用量は ${usedSecH3} 秒になります。係数1.25は検証用の仮置きで、確定した内部仕様ではありません。</div>
  </section>

  <section class="card">
    <h2>使用量の推移（${cycleStartT ? '回復検知ごとの積み上がり' : '直近168時間の積み上がり'}・参考）</h2>
    <svg class="chart" viewBox="0 0 360 178" role="img" aria-label="使用量の推移グラフ">
      <line x1="20" y1="${capY}" x2="340" y2="${capY}" stroke="#ff9d9d" stroke-width="1" stroke-dasharray="4 4"/>
      <text x="338" y="${Number(capY) - 5}" text-anchor="end" fill="#ff9d9d" font-size="10">${lLabel}${L}秒</text>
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
    <div class="note">実線は回復検知ごとの使用量（周期）です。回復を感知すると0に戻り、そこから積み上がります。残りの判定には使わない参考表示です。</div>
  </section>

  <section class="card">
    <h2>枠が戻る予定（ローリング：作った順に168時間で抜ける）</h2>
    <div class="note" style="margin:-4px 0 8px;">「差分の目安」は、主表示の差分（過去の最大実績までの差分）に、抜けた分を積み上げた目安です。ローリング方式を仮定した参考表示で、生成可能な残量や回復を保証するものではありません。</div>
    ${expRows || '<div class="note">いま戻る予定はありません。</div>'}
    ${expiries.length > SHOW ? `<details><summary>残り ${expiries.length - SHOW} 件を見る</summary>\n      ${expRest}\n    </details>` : ''}
  </section>

  <footer>主表示は自分の記録からの実測の比較です（過去の最大実績までの差分）。残量推定（ローリングモデル）は診断用の副表示で、前提が実測と整合しない場合は「推定範囲不成立」と表示します。週上限の回復検知からの使用量は記録として併記しています。記録されていない生成がある場合、差分は実際より大きく表示されます。</footer>
</div>
</body>
</html>
`;
fs.writeFileSync(outPath, html);
console.log(`生成完了: ${outPath} / 物差し ${L}秒（L1=${Math.round(L1)} L2=${Math.round(L2)}${knownApplied ? ` 既知の実測値${KNOWN_FREE_SEC}秒を適用` : ''}） / 主表示の物差し ${displayL}秒・差分 ${diffSec}秒（直近168時間の使用 ${windowUsageSec}秒） / 残量推定 ${rangeInfo ? `${rangeInfo.state}（E=${rangeInfo.E} A=${rangeInfo.A} d=${rangeInfo.d}）` : '―（拒否記録なし）'} / ${cycleLabel}の使用 ${usedSec}秒・${usedCount}本 / H3使用 ${usedSecH3}秒 / 状態=${statusKind}`);
