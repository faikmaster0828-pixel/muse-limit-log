#!/usr/bin/env node
/*
 * LIMIT LOG v1.1.4 計算スクリプト
 * v1.1.4（2027-01-01）: Claude式の残量範囲（直近の上限拒否を基準点にする方式）を追加。
 *   E − A ≦ 残り ＜ E − A ＋ d（E=拒否後に168時間を超えて抜けた秒数、A=拒否後の使用量
 *   （開始点の生成を含む）、d=拒否されたリクエストの秒数）。ダッシュボードの主表示は
 *   周期方式の「物差し−周期使用量」ではなく、この範囲を使う（v3.1.6の本体仕様）。
 *
 * 役割：生成台帳（JSON）を正本として、Muse動画生成の上限と残量を推定する。
 * 方式（最終構成 v1.1.1 ①計算仕様に準拠。v1.1.2で残量の表示ルールを追加）：
 *   - ローリング窓は24時間と168時間の2本立て。窓は (T-W, T]（開始を含まず終了を含む）。
 *   - 3仮説を並走させる。H1=本数制、H2=秒数制、H3=重み付き秒数制。
 *     H3の係数：複数シーン 1.0（二重計算の疑いのため1.5は採用しない）、
 *     参照画像あり 1.25（検証用の仮置き）、実写系は係数対象外。
 *   - 上限は点ではなく区間 [L, U] で保持する。
 *     成功（およびボツ＝生成済み）で L = max(L, その生成を含めた窓内使用量)。
 *     上限拒否で U = min(U, 拒否直前の使用量 + 拒否依頼のコスト)。
 *     拒否依頼のコストが不明な場合は U を更新しない（使用量は参考情報として記録）。
 *     L > U になったら矛盾として警告する（L = U は上限が1点に確定した状態で、矛盾ではない）。
 *   - 拒否はエラー分類（24H/7D/TOKEN/REGION/CONTENT/OTHER/UNKNOWN）で振り分ける。
 *     24Hの拒否は24時間窓だけ、7Dの拒否は168時間窓だけを更新する。流用はしない。
 *     REGION/CONTENT は上限計算から除外。OTHER/UNKNOWN は保留（区間を更新しない）。
 *     TOKEN は単位がトークンのため秒数系の区間には混ぜず、基準点として別掲する。
 *   - プラン区間（FREE-1 / POWER-1 / MAXIMUM-1 …）ごとに独立推定する。
 *     区間開始から窓の長さが経過していない間は「持ち越しあり／なし」の両方を計算する。
 *   - ボツは消費に含める。失敗（生成未完了）は消費量不明として分離し、消費に数えない。
 *   - captureStatus が unverified（要確認）の行は、上限推定の根拠に使わない。
 *     使用量・区間 [L, U]・基準点・回復予測の入力から除外する（仕様【23】照合ルール）。
 *     行そのものの表示と件数カウントには残し、除外した件数と対象IDを結果に明示する。
 *   - 残量は区間 [Rmin, Rmax] で出す。Rmin = max(0, L-C)、Rmax = max(0, U-C)。
 *     U が未確定なら Rmax は null（「上限不明」）。
 *   - 実測の拒否が最新の状態のときは残量を 0 とする（v1.1.2で追加した表示ルール）：
 *     対象窓のエラー分類（24H／7D）の上限拒否が区間内にあり、その後に成功・ボツの記録が
 *     無ければ、その窓・仮説の残量は区間の推定値によらず 0 とし、atCapByRejection を立てる。
 *     拒否の後に成功・ボツがあれば通常の区間計算に戻る。上限区間 [L, U] 自体は変更しない。
 *     回復量予測は、現時点（+0時間）の分だけこのルールに合わせ、将来分は従来の計算のまま出す。
 *   - 周期（サイクル）計算（v1.1.3で追加）: 7D分類の上限拒否のあとに成功・ボツが来たら
 *     「回復を感知した」ものとし、その生成の時刻を新しい周期の開始点とする。開始点の生成
 *     そのものは新しい周期の使用量に数えず、開始点より後の成功・ボツだけを使用量とする
 *     （回復を感知した時点の使用量は0）。ダッシュボードの「使用中」「残り」「推移グラフ」は
 *     この周期ベースで表示する。区間推定 [L, U] は従来どおり併走させる。
 *   - 作れる本数は「次の動画の条件」が指定された場合のみ floor で算出する。
 *   - 回復予測：窓から生成が抜ける時刻を順にたどり、使用量が「確認済み下限L」
 *     （作れたことが実績で確認できている量）を下回る最初の時刻を候補とする。
 *     L が無い場合は U を閾値にする。拒否観測が無い等、根拠が不足する場合は「予測不可」。
 *   - 回復量予測：現在・+12時間・+24時間・+48時間・+72時間の各時点について、
 *     窓から抜けた生成を織り込んだ使用量から、残量と同じ約束で残量区間を出す
 *     （新しい生成をしない前提の見通し）。既存の推定値には影響しない追加出力。
 *   - U は排他的な上限として扱う（拒否は「使用量＋依頼コスト > 上限」を意味する）。
 *     そのため H1（本数）の残量上限は ceil(U-C)-1 で切り下げる。
 *
 * 使い方：
 *   node limit-log-calc.js <ledger.json> [--now <ISO8601>] [--next '{"seconds":30,"referenceImage":true}'] [--format json|summary|both]
 *
 * 外部依存なし（Node.js 標準のみ）。
 */
'use strict';

const fs = require('fs');

const HOUR = 3600 * 1000;
const WINDOWS = [
  { key: '24h', hours: 24, errorClass: '24H', label: '24時間制限' },
  { key: '168h', hours: 168, errorClass: '7D', label: '週間制限（168時間）' },
];
const COEF = {
  multiScene: 1.0,       // 複数シーン係数は v1.1.1 では 1.0（二重計算の疑い）
  referenceImage: 1.25,  // 参照画像ありの検証用仮説係数
  // 実写系は判定が曖昧なため係数対象外
};
const HYPOTHESES = ['H1', 'H2', 'H3'];

// ---------- 時刻 ----------
function parseTime(value) {
  if (value === null || value === undefined || value === '' || value === '不明') return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}
function fmtTime(ms) {
  if (ms === null || ms === undefined) return null;
  // JST (+09:00) 表記に統一する
  const d = new Date(ms + 9 * HOUR);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+09:00`;
}

// ---------- エラー分類（補助：台帳に errorClass があればそちらを正とする） ----------
function classifyErrorText(text) {
  if (!text) return 'UNKNOWN';
  const t = String(text);
  if (/last 7 days|7日|週間|weekly/i.test(t)) return '7D';
  if (/video_daily_budget_exhausted/i.test(t)) return '7D'; // 実測上は7日上限として観測された文言（名称に daily を含む点に注意）
  if (/24 ?hours|24時間|daily limit|1日/i.test(t)) return '24H';
  if (/token/i.test(t)) return 'TOKEN';
  if (/region|country|地域/i.test(t)) return 'REGION';
  if (/content|policy|safety|内容/i.test(t)) return 'CONTENT';
  return 'UNKNOWN';
}

// ---------- コスト ----------
function genCost(gen, hypothesis) {
  const count = typeof gen.count === 'number' && gen.count > 0 ? gen.count : 1;
  if (hypothesis === 'H1') return count;
  const sec = gen.seconds;
  if (sec === null || sec === undefined || sec === '不明') return null;
  const totalSec = Number(sec);
  if (Number.isNaN(totalSec)) return null;
  if (hypothesis === 'H2') return totalSec;
  // H3: 重み付き秒数。バッチ行は総秒数に係数を掛ける（クリップ単位の属性が無い場合の近似）
  let k = 1.0;
  if (gen.multiScene === 'あり') k *= COEF.multiScene;
  if (gen.referenceImage === 'あり') k *= COEF.referenceImage;
  // 実写系（gen.type）は係数対象外
  return totalSec * k;
}
function rejectedCost(gen, hypothesis) {
  const r = gen.rejectedRequest;
  if (!r) return null;
  if (hypothesis === 'H1') return 1;
  if (r.seconds === null || r.seconds === undefined || r.seconds === '不明') return null;
  const s = Number(r.seconds);
  if (Number.isNaN(s) || s <= 0) return null;
  if (hypothesis === 'H2') return s;
  let k = 1.0;
  if (r.multiScene === 'あり') k *= COEF.multiScene;
  if (r.referenceImage === 'あり') k *= COEF.referenceImage;
  return s * k;
}
function isConsumed(gen) { return gen.result === '成功' || gen.result === 'ボツ'; }
function isRejection(gen) { return gen.result === '上限拒否' || gen.result === '拒否'; } // '拒否' 表記も上限拒否として扱う（v1.1.3。分類は errorClassOf で振り分ける）
function errorClassOf(gen) {
  if (gen.errorClass && gen.errorClass !== '不明') {
    // 生のエラー名（例: video_daily_budget_exhausted）がそのまま入っている場合は分類し直す（v1.1.3）
    const re = classifyErrorText(gen.errorClass);
    return re !== 'UNKNOWN' ? re : gen.errorClass;
  }
  return classifyErrorText(gen.errorText);
}

// 窓 (t-W, t] 内の使用量
function usageAt(consumed, t, windowMs, hypothesis, filterFn) {
  let sum = 0;
  let unknownCost = 0;
  for (const g of consumed) {
    if (filterFn && !filterFn(g)) continue;
    const dt = g._t;
    if (dt === null || dt <= t - windowMs || dt > t) continue;
    const c = genCost(g, hypothesis);
    if (c === null) { unknownCost++; continue; }
    sum += c;
  }
  return { usage: sum, unknownCostRows: unknownCost };
}

// ---------- 区間推定 ----------
function estimateForWindow({ segment, windowDef, variant, consumedAll, segmentEvents, now }) {
  const W = windowDef.hours * HOUR;
  const inSegment = (g) => g.segmentId === segment.id;
  const usageFilter = variant === 'noCarryover' ? inSegment : (g) => g.segmentId !== null && g.segmentId !== undefined;
  const out = {};
  for (const H of HYPOTHESES) {
    let L = null;
    let U = null;
    const rejectionNotes = [];
    // 時系列順にイベントを処理する（成功・ボツは下限、対象分類の拒否は上限）
    const events = segmentEvents
      .filter((g) => g._t !== null)
      .sort((a, b) => a._t - b._t);
    for (const g of events) {
      if (isConsumed(g)) {
        const u = usageAt(consumedAll, g._t, W, H, usageFilter).usage;
        if (L === null || u > L) L = u;
      } else if (isRejection(g)) {
        const cls = errorClassOf(g);
        if (cls !== windowDef.errorClass) continue; // 他の制限の拒否は流用しない
        const before = usageAt(consumedAll, g._t, W, H, usageFilter).usage;
        const cost = rejectedCost(g, H);
        if (cost === null) {
          rejectionNotes.push({
            at: fmtTime(g._t),
            note: '拒否依頼のコスト不明のため上限の上限（U）は更新しない',
            usageBefore: round(before),
          });
        } else {
          const cand = before + cost;
          if (U === null || cand < U) U = cand;
          rejectionNotes.push({ at: fmtTime(g._t), note: 'Uを更新', usageBefore: round(before), rejectedCost: round(cost) });
        }
      }
    }
    const cur = usageAt(consumedAll, now, W, H, usageFilter);
    const C = cur.usage;
    const contradiction = L !== null && U !== null && L > U;
    // 実測拒否時の残量0（v1.1.2）: この窓の分類の拒否が、区間内の最後の成功・ボツより新しければ上限到達中
    let lastRejT = null;
    let lastConsT = null;
    for (const g of segmentEvents) {
      if (g._t === null) continue;
      if (isConsumed(g)) { if (lastConsT === null || g._t > lastConsT) lastConsT = g._t; }
      else if (isRejection(g) && errorClassOf(g) === windowDef.errorClass) { if (lastRejT === null || g._t > lastRejT) lastRejT = g._t; }
    }
    const atCapByRejection = lastRejT !== null && (lastConsT === null || lastRejT > lastConsT);
    let remMax = U === null ? null : Math.max(0, round(U - C));
    if (H === 'H1' && remMax !== null) remMax = Math.max(0, Math.ceil(U - C) - 1); // Uは排他的上限
    const remaining = atCapByRejection
      ? { min: 0, max: 0, status: '上限到達（実測の拒否あり・その後に成功なし）' }
      : {
        min: L === null ? null : Math.max(0, round(L - C)),
        max: remMax,
        status: U === null ? '上限不明（拒否依頼のコストが確定していない、または拒否観測なし）' : (contradiction ? '矛盾あり' : '推定あり'),
      };
    // 回復量予測：将来の各時点で、窓から抜けた生成を織り込んだ使用量から残量区間を出す。
    // 残量の出し方は現在の残量とまったく同じ約束（Rmin = max(0, L-C)、Rmax = max(0, U-C)、
    // H1のみ U の排他扱いで切り下げ）。新しい生成をしない前提の見通し。
    const FORECAST_OFFSETS_H = [0, 12, 24, 48, 72];
    const recoveryForecast = FORECAST_OFFSETS_H.map((offsetHours) => {
      const t = now + offsetHours * HOUR;
      const ct = usageAt(consumedAll, t, W, H, usageFilter).usage;
      let fMin = L === null ? null : Math.max(0, round(L - ct));
      let fMax = U === null ? null : Math.max(0, round(U - ct));
      if (H === 'H1' && fMax !== null) fMax = Math.max(0, Math.ceil(U - ct) - 1); // Uは排他的上限
      if (atCapByRejection && offsetHours === 0) { fMin = 0; fMax = 0; } // 現時点の分は残量0ルールに合わせる
      return {
        offsetHours,
        at: fmtTime(t),
        currentUsage: round(ct),
        remaining: { min: fMin, max: fMax },
        remainingIn30sUnits: (H === 'H2' || H === 'H3') ? {
          min: fMin === null ? null : round1(fMin / 30),
          max: fMax === null ? null : round1(fMax / 30),
        } : undefined,
      };
    });
    // 回復予測
    const recovery = predictRecovery({ consumedAll, now, W, H, usageFilter, L, U, segmentEvents, windowDef, usageAtNow: C });
    out[H] = {
      capInterval: { L: L === null ? null : round(L), U: U === null ? null : round(U) },
      currentUsage: round(C),
      unknownCostRowsInWindow: cur.unknownCostRows,
      remaining,
      remainingIn30sUnits: (H === 'H2' || H === 'H3') ? {
        min: remaining.min === null ? null : round1(remaining.min / 30),
        max: remaining.max === null ? null : round1(remaining.max / 30),
        note: '30秒換算は「30秒動画何本分に相当するか」の換算値であり、実際の生成可能本数ではない',
      } : undefined,
      contradiction,
      atCapByRejection,
      rejectionNotes,
      recovery,
      recoveryForecast,
    };
  }
  return out;
}

function predictRecovery({ consumedAll, now, W, H, usageFilter, L, U, segmentEvents, windowDef }) {
  const rejections = segmentEvents
    .filter((g) => isRejection(g) && g._t !== null && errorClassOf(g) === windowDef.errorClass)
    .sort((a, b) => a._t - b._t);
  if (rejections.length === 0) {
    return { status: '予測不可', reason: 'この制限に分類できる拒否の観測がない' };
  }
  let threshold = null;
  let method = null;
  if (L !== null) {
    threshold = L;
    method = '下限基準（使用量が、作れたことが確認できている下限Lを下回る最初の時刻）';
  } else if (U !== null) {
    threshold = U;
    method = '区間推定（上限の上限Uを閾値）';
  } else {
    return { status: '予測不可', reason: '上限の下限・上限とも未確定で、回復を判定する根拠がない' };
  }
  // 現在すでに閾値を下回っているか
  const nowUsage = usageAt(consumedAll, now, W, H, usageFilter).usage;
  if (nowUsage < threshold) {
    return { status: '回復見込みあり（現在使用量が閾値未満）', method, threshold: round(threshold), candidateAt: fmtTime(now) };
  }
  // 窓から抜ける時刻の候補を順にたどる
  const exits = new Map();
  for (const g of consumedAll) {
    if (usageFilter && !usageFilter(g)) continue;
    if (g._t === null) continue;
    const exitAt = g._t + W;
    if (exitAt > now) exits.set(exitAt, true);
  }
  const times = [...exits.keys()].sort((a, b) => a - b);
  for (const tc of times) {
    const u = usageAt(consumedAll, tc, W, H, usageFilter).usage;
    if (u < threshold) {
      return { status: '予測あり', method, threshold: round(threshold), candidateAt: fmtTime(tc), usageAtCandidate: round(u) };
    }
  }
  return { status: '予測不可', reason: '窓内の生成がすべて抜けても閾値を下回らない', method, threshold: round(threshold) };
}

// ---------- 周期（サイクル）計算（v1.1.3） ----------
// 回復検知による周期リセット: 7D上限拒否のあとの最初の成功・ボツが新しい周期の開始点。
// 開始点の生成も新しい周期の使用量に数える（v3.1.9でダッシュボードと定義を統一。
// それ以前は開始点を数えず、ダッシュボードの併記と数字が食い違っていた）。
function computeCycles(events) {
  const sorted = events.filter((g) => g._t !== null).sort((a, b) => a._t - b._t);
  const cycles = [];
  let cur = { start: null, capHitAt: null, usage: { H1: 0, H2: 0, H3: 0 }, records: 0 };
  let pendingCapAt = null;
  for (const g of sorted) {
    if (isRejection(g) && errorClassOf(g) === '7D') {
      if (pendingCapAt === null) pendingCapAt = g._t;
      cur.capHitAt = fmtTime(g._t);
      continue;
    }
    if (!isConsumed(g)) continue;
    if (pendingCapAt !== null) {
      cycles.push(cur);
      cur = { start: fmtTime(g._t), capHitAt: null, usage: { H1: 0, H2: 0, H3: 0 }, records: 0 };
      pendingCapAt = null;
      for (const H of HYPOTHESES) {
        const c = genCost(g, H);
        if (c !== null) cur.usage[H] += c;
      }
      cur.records++;
      continue;
    }
    if (cur.start === null) cur.start = fmtTime(g._t);
    for (const H of HYPOTHESES) {
      const c = genCost(g, H);
      if (c !== null) cur.usage[H] += c;
    }
    cur.records++;
  }
  cycles.push(cur);
  const current = cycles[cycles.length - 1];
  return {
    currentCycleStart: current.start,
    currentCycleUsage: { H1: round(current.usage.H1), H2: round(current.usage.H2), H3: round(current.usage.H3) },
    currentCycleRecords: current.records,
    atCapNow: pendingCapAt !== null,
    history: cycles.map((c) => ({ start: c.start, capHitAt: c.capHitAt, usageH2: round(c.usage.H2), records: c.records })),
    note: '周期は「7D上限拒否のあとの最初の成功・ボツ」で切り替わる。開始点の生成も使用量に数える（回復検知後の使用量は、直近の7D拒否より後の成功・ボツの合計）。',
  };
}

// ---------- Claude式の残量範囲（v1.1.4で追加、v3.1.6の主表示、v3.1.8から副表示） ----------
// 直近の7D上限拒否を基準点にする。拒否の時点で残りは [0, d) だったはずなので、
// その後の増減（抜けた分E・使った分A）だけで現在の残りを挟める。上限値そのものは不要。
// 前提：回復がローリングであること、台帳に漏れがないこと、拒否の原因が週間上限であること。
// 成立判定（v3.1.9で追加、ダッシュボードと共通）: 丸め前の E−A で判定する。
//   E−A ≧ 0 → '通常'。E−A ＜ 0 でも E−A＋d ＞ 0 → '下限0補正'。
//   E−A＋d ≦ 0 → '不成立'（範囲は出さない）。d が不明 → '算出不可'。
const KNOWN_BASELINES = { Free: 120, Power: 685 }; // 実測で作れた下限（秒）。Maximumは未実測のため対象外
function rejectedSecondsOf(gen) {
  const r = gen.rejectedRequest;
  if (!r) return null;
  if (typeof r === 'object') {
    const s = Number(r.seconds);
    return Number.isNaN(s) || s <= 0 ? null : s;
  }
  const m = String(r).match(/(\d+(?:\.\d+)?)\s*秒/);
  return m ? Number(m[1]) : null;
}
function computeRollingRange(events, now, plan) {
  const W = 168 * HOUR;
  const sorted = events.filter((g) => g._t !== null).sort((a, b) => a._t - b._t);
  const rejections = sorted.filter((g) => isRejection(g) && errorClassOf(g) === '7D');
  if (rejections.length === 0) {
    return { status: '計算不可', reason: 'この区間に7D上限拒否の記録がない' };
  }
  const last = rejections[rejections.length - 1];
  const d = rejectedSecondsOf(last);
  let A = 0;
  let E = 0;
  let nextExpiry = null;
  for (const g of sorted) {
    if (!isConsumed(g)) continue;
    const c = genCost(g, 'H2');
    if (c === null) continue;
    if (g._t > last._t) A += c;
    const exitAt = g._t + W;
    if (exitAt > last._t && exitAt <= now) E += c;
    if (exitAt > now && (nextExpiry === null || exitAt < nextExpiry.atMs)) {
      nextExpiry = { atMs: exitAt, at: fmtTime(exitAt), seconds: round(c) };
    }
  }
  // 物差しとの矛盾チェック：拒否直前の窓使用量で物差しから d 以上あまっていたのに拒否されたら、前提のどれかが崩れている
  let baselineContradiction = false;
  let usageBeforeRejection = null;
  const baseline = KNOWN_BASELINES[plan] || null;
  if (baseline !== null && d !== null) {
    usageBeforeRejection = round(usageAt(sorted.filter(isConsumed), last._t, W, 'H2', null).usage);
    baselineContradiction = baseline - usageBeforeRejection >= d;
  }
  const rawLow = E - A;
  const rangeState = d === null ? '算出不可'
    : rawLow >= 0 ? '通常'
    : (rawLow + d) > 0 ? '下限0補正'
    : '不成立';
  return {
    status: '推定あり',
    rangeState,
    lastRejectionAt: fmtTime(last._t),
    rejectedSeconds: d,
    expiredSinceRejection: round(E),
    usedSinceRejection: round(A),
    remainingMin: (rangeState === '不成立' || rangeState === '算出不可') ? null : Math.max(0, round(rawLow)),
    remainingMaxExclusive: (d === null || rangeState === '不成立') ? null : round(rawLow + d),
    nextExpiry,
    baseline,
    usageBeforeRejection,
    baselineContradiction,
    note: '前提：回復がローリングであること、台帳に漏れがないこと、拒否の原因が週間上限であること。範囲の上限は「未満」。成立判定は rangeState（通常／下限0補正／不成立／算出不可）。不成立と算出不可のとき範囲は null。',
  };
}

function round(x) { return Math.round(x * 1000) / 1000; }
function round1(x) { return Math.round(x * 10) / 10; }

// ---------- メイン ----------
function calculate(ledger, options = {}) {
  const now = options.now ? Date.parse(options.now) : Date.now();
  const generations = (ledger.generations || []).filter((g) => g.invalid !== true).map((g) => ({ ...g, _t: parseTime(g.datetime) }));
  const segments = ledger.segments || [];
  const warnings = [];
  const excluded = [];

  for (const g of generations) {
    if (g._t === null) excluded.push({ id: g.id, reason: '生成日時が不明のため、時刻計算から除外' });
  }
  // captureStatus が unverified（要確認）の行は上限推定の根拠に使わない（仕様【23】）。
  // 行の表示・件数カウントには残し、推定入力（使用量・区間・基準点・回復予測）からのみ除外する。
  const unverifiedRows = generations.filter((g) => g.captureStatus === 'unverified');
  const estimationRows = generations.filter((g) => g.captureStatus !== 'unverified');
  const unverifiedExcluded = unverifiedRows.map((g) => ({ id: g.id, reason: 'captureStatus が unverified（要確認）のため、上限推定の入力から除外' }));
  const consumedAll = estimationRows.filter(isConsumed);
  const failedSeparated = generations.filter((g) => g.result === '失敗');
  const modelUnknownCount = generations.filter((g) => !g.model || g.model === '不明' || g.modelConfirmed === '不明').length;
  const planUnknown = generations.filter((g) => !g.segmentId);

  const times = generations.filter((g) => g._t !== null).map((g) => g._t);
  const ledgerRange = times.length ? { from: fmtTime(Math.min(...times)), to: fmtTime(Math.max(...times)) } : null;

  // 全体集計（モデル非依存の参考値）：168時間窓の使用量、確定分のみ／不明分を含む
  const windowTotals = {};
  for (const w of WINDOWS) {
    const W = w.hours * HOUR;
    const known = consumedAll.filter((g) => g.model && g.model !== '不明' && g.modelConfirmed !== '不明');
    windowTotals[w.key] = {
      H1: { confirmedOnly: round(usageAt(known, now, W, 'H1', null).usage), includingUnknown: round(usageAt(consumedAll, now, W, 'H1', null).usage) },
      H2: { confirmedOnly: round(usageAt(known, now, W, 'H2', null).usage), includingUnknown: round(usageAt(consumedAll, now, W, 'H2', null).usage) },
    };
  }

  // 基準点一覧（制限別）。unverified の拒否行は推定の根拠に使わないため含めない
  const baselines = estimationRows
    .filter(isRejection)
    .map((g) => ({
      id: g.id, at: fmtTime(g._t), segmentId: g.segmentId || null,
      errorClass: errorClassOf(g), errorText: g.errorText || null,
      treatment: (() => {
        const c = errorClassOf(g);
        if (c === '24H') return '24時間窓の基準点として使用';
        if (c === '7D') return '168時間窓の基準点として使用';
        if (c === 'TOKEN') return 'トークン制限として別掲（秒数系の区間には混ぜない）';
        if (c === 'REGION' || c === 'CONTENT') return '上限計算から除外';
        return '保留（区間は更新しない）';
      })(),
    }));

  // プラン区間ごとの推定
  const segmentResults = {};
  for (const seg of segments) {
    const segStart = parseTime(seg.start);
    if (segStart === null) warnings.push(`区間 ${seg.id}: 区間開始日時不明（推測で補完しない）`);
    const segmentEvents = estimationRows.filter((g) => g.segmentId === seg.id);
    const segmentRecordCount = generations.filter((g) => g.segmentId === seg.id).length;
    const windows = {};
    for (const w of WINDOWS) {
      const W = w.hours * HOUR;
      const needBoth = segStart !== null && now - segStart < W;
      const variants = {};
      variants.carryover = estimateForWindow({ segment: seg, windowDef: w, variant: 'carryover', consumedAll, segmentEvents, now });
      if (needBoth) {
        variants.noCarryover = estimateForWindow({ segment: seg, windowDef: w, variant: 'noCarryover', consumedAll, segmentEvents, now });
      }
      windows[w.key] = {
        label: w.label,
        carryoverNote: needBoth
          ? '区間開始から窓の長さが経過していないため、持ち越しあり／なしの両方を計算した'
          : '区間開始から窓の長さが経過している（または開始不明）ため、持ち越しありのみ表示',
        variants,
      };
    }
    segmentResults[seg.id] = {
      plan: seg.plan || '不明',
      start: seg.start || null,
      end: seg.end || null,
      recordCount: segmentRecordCount,
      windows,
      cycles: computeCycles(segmentEvents),
      rollingRange: computeRollingRange(segmentEvents, now, seg.plan),
    };
  }

  // 次の動画の条件が指定された場合のみ、作れる本数を算出する
  let nextVideo = null;
  if (options.next) {
    const nv = options.next;
    const costH2 = typeof nv.seconds === 'number' ? nv.seconds : null;
    const costH3 = costH2 === null ? null : costH2 * (nv.referenceImage ? COEF.referenceImage : 1.0);
    nextVideo = {
      condition: { seconds: nv.seconds ?? null, referenceImage: !!nv.referenceImage },
      note: '本数は上限区間からの推定範囲であり、保証値ではない',
      perSegment: {},
    };
    for (const [segId, res] of Object.entries(segmentResults)) {
      const w168 = res.windows['168h'].variants.carryover;
      const w24 = res.windows['24h'].variants.carryover;
      const clips = (est, cost, isCount) => {
        if (!est) return null;
        if (isCount) {
          return {
            min: est.remaining.min === null ? null : Math.floor(est.remaining.min),
            max: est.remaining.max === null ? null : Math.floor(est.remaining.max),
          };
        }
        if (cost === null) return null;
        return {
          min: est.remaining.min === null ? null : Math.floor(est.remaining.min / cost),
          max: est.remaining.max === null ? null : Math.floor(est.remaining.max / cost),
        };
      };
      nextVideo.perSegment[segId] = {
        '168h': { H1: clips(w168.H1, 1, true), H2: clips(w168.H2, costH2, false), H3: clips(w168.H3, costH3, false) },
        '24h': { H1: clips(w24.H1, 1, true), H2: clips(w24.H2, costH2, false), H3: clips(w24.H3, costH3, false) },
      };
    }
  }

  const contradictions = [];
  for (const [segId, res] of Object.entries(segmentResults)) {
    for (const [wk, wres] of Object.entries(res.windows)) {
      for (const [vk, vres] of Object.entries(wres.variants)) {
        for (const H of HYPOTHESES) {
          if (vres[H].contradiction) contradictions.push(`${segId}/${wk}/${vk}/${H}: 下限L > 上限U（記録漏れ・プラン変更・モデル変更・単位間違い・誤分類・仕様変更のいずれかの可能性）`);
        }
      }
    }
  }

  return {
    tool: 'LIMIT LOG',
    version: '1.1.4',
    evaluatedAt: fmtTime(now),
    ledgerRange,
    meta: {
      totalRecords: generations.length,
      consumedRecords: consumedAll.length,
      failedSeparatedCount: failedSeparated.length,
      failedSeparatedNote: '失敗（生成未完了）は消費量不明として分離し、消費に数えていない',
      modelUnknownCount,
      planUnknownCount: planUnknown.length,
      unverifiedExcludedCount: unverifiedRows.length,
      unverifiedExcluded,
      unverifiedExcludedNote: 'captureStatus が unverified（要確認）の行は、上限推定の根拠に使わないため、使用量・区間・基準点・回復予測の入力から除外した。行の表示と件数カウントには残している',
      excluded,
      warnings,
      hypotheses: {
        H1: '本数制（生成件数）',
        H2: '秒数制（実秒数の合計）。v1.1.1の基本表示',
        H3: `重み付き秒数制（複数シーン×${COEF.multiScene}、参照画像あり×${COEF.referenceImage}、実写系は係数対象外）。係数は検証用の仮置きであり、H3は参考値`,
      },
    },
    windowTotals,
    baselines,
    segments: segmentResults,
    contradictions,
    nextVideo,
  };
}

// ---------- 人間可読サマリ ----------
function summarize(r) {
  const lines = [];
  lines.push(`LIMIT LOG v${r.version} 推定結果（評価時刻: ${r.evaluatedAt}）`);
  lines.push('※ 数字はすべて本人の実測記録からの推定であり、公式の残量表示ではありません。');
  lines.push(`台帳: 全${r.meta.totalRecords}件（消費に数える成功・ボツ ${r.meta.consumedRecords}件 / 失敗は分離 ${r.meta.failedSeparatedCount}件 / モデル不明 ${r.meta.modelUnknownCount}件 / 日時不明で除外 ${r.meta.excluded.length}件${r.meta.unverifiedExcludedCount ? ` / 要確認（unverified）のため推定から除外 ${r.meta.unverifiedExcludedCount}件` : ''}）`);
  if (r.meta.warnings.length) lines.push(`警告: ${r.meta.warnings.join(' / ')}`);
  lines.push('');
  for (const [segId, seg] of Object.entries(r.segments)) {
    lines.push(`■ 区間 ${segId}（プラン: ${seg.plan}、開始: ${seg.start || '不明'}）`);
    const rr = seg.rollingRange;
    if (rr && rr.status === '推定あり' && rr.rangeState === '不成立') {
      lines.push(`  【残量（Claude式・ローリング仮説）】推定範囲不成立： 抜けた分 ${rr.expiredSinceRejection}秒 − 使った分 ${rr.usedSinceRejection}秒 が、拒否された依頼 ${rr.rejectedSeconds}秒 を差し引いても負になるため、現在の実績とローリングモデルが整合していません。残量推定は停止しています${rr.baselineContradiction ? ' / ⚠物差しと矛盾（前提のどれかが崩れている可能性）' : ''}`);
    } else if (rr && rr.status === '推定あり' && rr.rangeState === '算出不可') {
      lines.push(`  【残量（Claude式・ローリング仮説）】算出不可： 拒否されたリクエストの秒数が不明なため、推定範囲を算出できません（直近の拒否 ${rr.lastRejectionAt}）`);
    } else if (rr && rr.status === '推定あり') {
      lines.push(`  【残量（Claude式・ローリング仮説）】直近の拒否 ${rr.lastRejectionAt}（${rr.rejectedSeconds === null ? '秒数不明' : rr.rejectedSeconds + '秒'}）以降： 抜けた分 ${rr.expiredSinceRejection}秒 − 使った分 ${rr.usedSinceRejection}秒 → 残り ${rr.remainingMin}秒以上${rr.remainingMaxExclusive === null ? '（上限不明）' : rr.remainingMaxExclusive + '秒未満'}${rr.rangeState === '下限0補正' ? '（下限は0に補正）' : ''}${rr.nextExpiry ? ` / 次に抜けるのは ${rr.nextExpiry.at}（${rr.nextExpiry.seconds}秒）` : ''}${rr.baselineContradiction ? ' / ⚠物差しと矛盾（前提のどれかが崩れている可能性）' : ''}`);
    } else if (rr) {
      lines.push(`  【残量（Claude式）】${rr.status}（${rr.reason || ''}）`);
    }
    for (const wk of ['168h', '24h']) {
      const w = seg.windows[wk];
      lines.push(`  【${w.label}】${w.carryoverNote}`);
      for (const [vk, v] of Object.entries(w.variants)) {
        const vlabel = vk === 'carryover' ? '持ち越しあり' : '持ち越しなし';
        for (const H of HYPOTHESES) {
          const e = v[H];
          const unit = H === 'H1' ? '本' : '秒';
          const rem = e.remaining.max === null
            ? `${e.remaining.min === null ? '不明' : e.remaining.min}〜上限不明`
            : `${e.remaining.min}〜${e.remaining.max}`;
          const conv = e.remainingIn30sUnits ? `（30秒換算: ${e.remainingIn30sUnits.min === null ? '不明' : e.remainingIn30sUnits.min}〜${e.remainingIn30sUnits.max === null ? '上限不明' : e.remainingIn30sUnits.max}本分）` : '';
          const rec = e.recovery.status === '予測あり' ? ` / 回復候補: ${e.recovery.candidateAt}（${e.recovery.method}）`
            : e.recovery.status.startsWith('回復見込み') ? ` / ${e.recovery.status}`
            : ` / 回復予測: ${e.recovery.status}${e.recovery.reason ? `（${e.recovery.reason}）` : ''}`;
          lines.push(`    ${vlabel} ${H}: 上限区間 [${e.capInterval.L === null ? '不明' : e.capInterval.L}, ${e.capInterval.U === null ? '不明' : e.capInterval.U}]${unit} / 現在使用量 ${e.currentUsage}${unit} / 残量 ${rem}${unit}${conv}${rec}${e.contradiction ? ' / ⚠矛盾あり' : ''}${e.atCapByRejection ? ' / 実測の拒否により上限到達中（残量は0）' : ''}`);
        }
      }
    }
    if (seg.cycles) lines.push(`  【周期】開始: ${seg.cycles.currentCycleStart || '―'} / 今の周期の使用量: ${seg.cycles.currentCycleUsage.H2}秒（${seg.cycles.currentCycleRecords}件）${seg.cycles.atCapNow ? ' / 上限到達中' : ''}`);
    lines.push('');
  }
  if (r.baselines.length) {
    lines.push('■ 上限到達の記録（基準点）');
    for (const b of r.baselines) lines.push(`  ${b.at || '日時不明'} 区間:${b.segmentId || '不明'} 分類:${b.errorClass} 文言:${b.errorText || '（記録なし）'} → ${b.treatment}`);
    lines.push('');
  }
  lines.push(r.contradictions.length ? `■ 矛盾警告: ${r.contradictions.join(' / ')}` : '■ 矛盾警告: なし');
  if (r.nextVideo) {
    lines.push(`■ 次の動画の条件（${r.nextVideo.condition.seconds}秒・参照画像${r.nextVideo.condition.referenceImage ? 'あり' : 'なし'}）での生成可能本数（推定範囲）`);
    for (const [segId, per] of Object.entries(r.nextVideo.perSegment)) {
      for (const wk of ['168h', '24h']) {
        for (const H of HYPOTHESES) {
          const c = per[wk][H];
          if (c) lines.push(`  ${segId}/${wk}/${H}: ${c.min === null ? '不明' : c.min}〜${c.max === null ? '上限不明' : c.max}本`);
        }
      }
    }
  }
  return lines.join('\n');
}

// ---------- CLI ----------
function main(argv) {
  const args = argv.slice(2);
  const file = args[0];
  if (!file) {
    console.error('使い方: node limit-log-calc.js <ledger.json> [--now ISO8601] [--next JSON] [--format json|summary|both]');
    process.exit(1);
  }
  const opts = { format: 'both' };
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--now') opts.now = args[++i];
    else if (args[i] === '--next') opts.next = JSON.parse(args[++i]);
    else if (args[i] === '--format') opts.format = args[++i];
  }
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
  const result = calculate(ledger, opts);
  if (opts.format === 'json') console.log(JSON.stringify(result, null, 2));
  else if (opts.format === 'summary') console.log(summarize(result));
  else { console.log(summarize(result)); console.log('\n--- JSON ---\n'); console.log(JSON.stringify(result, null, 2)); }
  return result;
}

if (require.main === module) main(process.argv);
module.exports = { calculate, summarize, classifyErrorText };
