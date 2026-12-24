#!/usr/bin/env node
/*
 * LIMIT LOG v2.0 計算エンジン（自家用）
 *
 * 設計正本：design-v2-final-2026-12-23.md
 * 役割：イベント台帳JSON（schema_version 2.0）を入力し、保存せず毎回再計算する。
 *   - 制約ごと（video_24h / video_week）の区間推定を、仮説の「組み合わせ単位」で行う
 *   - 仮説の状態：生存 / 保留（矛盾グループ1件）/ 棄却（独立グループ2件以上）
 *   - token_week は仮説推定せず usage_reading の実測表示
 *   - 比例調査は調査専用。未検証の間は残量推定に使わない
 *
 * 使い方（Node）： node limit-log-calc-v2.js <ledger.json> [--now <ISO8601>]
 * ブラウザ： <script> で読み込むと window.LimitLogV2.calculate(ledger, {now}) が使える。
 * 外部依存なし。
 */
'use strict';

const ENGINE_VERSION = '2.0.0';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// 重み付き秒数の係数（検証用の仮置き。design-v2-final 第5.1節）
const COEF = { multiScene: 1.0, referenceImage: 1.25 };

// プラン別週間トークン総量の既定参考値（未検証。台帳側にあればそちらを正とする）
const DEFAULT_PLAN_TOKEN_TOTALS = { Free: 100000000, Power: 500000000, Maximum: 3000000000 };

// ---------- 時刻（内部は UTC epoch ミリ秒） ----------
function parseTime(v) {
  if (v === null || v === undefined || v === '' || v === '不明') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}
function fmtTime(ms) {
  if (ms === null || ms === undefined) return null;
  const d = new Date(ms + 9 * HOUR); // 表示は JST に統一
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}+09:00`;
}
function round(x) { return x === null || x === undefined ? null : Math.round(x * 1000) / 1000; }

// ---------- 台帳の正規化（重複排除・訂正適用） ----------
function normalizeLedger(ledger) {
  const notes = [];
  if (!ledger || typeof ledger !== 'object') throw new Error('台帳がオブジェクトではありません');
  if (ledger.schema_version && ledger.schema_version !== '2.0') {
    notes.push(`schema_version が "${ledger.schema_version}" です（このエンジンは 2.0 用）。移行が必要な可能性があります`);
  }
  const raw = Array.isArray(ledger.events) ? ledger.events : [];
  const byId = new Map();
  let duplicates = 0;
  for (const ev of raw) {
    if (!ev || !ev.id) { notes.push('id の無いイベントを除外しました'); continue; }
    if (byId.has(ev.id)) { duplicates++; continue; } // 重複インポートは二重計上しない
    byId.set(ev.id, JSON.parse(JSON.stringify(ev)));
  }
  // correction の適用（patch / void）。元のイベントは書き換えず、実効イベントを作る
  const voided = new Set();
  let patchCount = 0;
  for (const ev of byId.values()) {
    if (ev.type !== 'correction') continue;
    const target = byId.get(ev.target_id);
    if (!target) { notes.push(`correction ${ev.id}: 対象 ${ev.target_id} が見つかりません`); continue; }
    if (ev.op === 'void') { voided.add(ev.target_id); }
    else if (ev.op === 'patch' && ev.patch && typeof ev.patch === 'object') {
      Object.assign(target, ev.patch); patchCount++;
    }
  }
  const events = [];
  for (const ev of byId.values()) {
    if (ev.type === 'correction') continue;
    if (voided.has(ev.id)) continue;
    ev._t = ev.type === 'generation'
      ? parseTime(ev.at !== undefined ? ev.at : (ev.requested_at || ev.completed_at))
      : parseTime(ev.at);
    events.push(ev);
  }
  events.sort((a, b) => {
    if (a._t === null && b._t === null) return 0;
    if (a._t === null) return 1;
    if (b._t === null) return -1;
    return a._t - b._t;
  });
  return { events, duplicates, voidedCount: voided.size, patchCount, notes };
}

// ---------- プラン履歴 ----------
function planTimeline(events) {
  const changes = events.filter((e) => e.type === 'plan_change' && e._t !== null)
    .sort((a, b) => a._t - b._t);
  let billingAnchor = null;
  for (const c of changes) {
    const ba = parseTime(c.billing_anchor);
    if (ba !== null) { billingAnchor = ba; break; }
  }
  if (billingAnchor === null && changes.length) billingAnchor = changes[0]._t;
  function planAt(t) {
    let plan = null;
    for (const c of changes) { if (c._t <= t) plan = c.to; else break; }
    return plan;
  }
  function lastChangeAt(t) {
    let at = null;
    for (const c of changes) { if (c._t <= t) at = c._t; else break; }
    return at;
  }
  return { changes, billingAnchor, planAt, lastChangeAt };
}

// ---------- コスト ----------
function genCost(g, costKind) {
  const count = typeof g.count === 'number' && g.count > 0 ? g.count : 1;
  if (costKind === 'count') return count;
  if (g.sec === null || g.sec === undefined) return null;
  // バッチ集計行（sec_is_total）は sec が合計秒数。それ以外は sec×count
  const totalSec = g.sec_is_total === true ? Number(g.sec) : Number(g.sec) * count;
  if (Number.isNaN(totalSec)) return null;
  if (costKind === 'seconds') return totalSec;
  // weighted
  let k = 1.0;
  if (g.multi_scene === true) k *= COEF.multiScene;
  if (g.ref_image === true) k *= COEF.referenceImage;
  return totalSec * k;
}
function requestedCost(req, costKind) {
  if (!req) return null;
  if (costKind === 'count') return 1;
  if (req.sec === null || req.sec === undefined) return null;
  const s = Number(req.sec);
  if (Number.isNaN(s) || s <= 0) return null;
  if (costKind === 'seconds') return s;
  let k = 1.0;
  if (req.multi_scene === true) k *= COEF.multiScene;
  if (req.ref_image === true) k *= COEF.referenceImage;
  return s * k;
}
function isConsumed(g) { return g.type === 'generation' && (g.result === 'success' || g.result === 'discarded'); }

// ---------- 仮説の列挙（組み合わせ単位） ----------
function enumerateHypotheses(constraint) {
  const W = constraint === 'video_24h' ? 24 * HOUR : 168 * HOUR;
  const costs = ['seconds', 'count', 'weighted'];
  const acceptances = ['precheck', 'any_remaining'];
  const hyps = [];
  const push = (axes) => hyps.push({ constraint, windowMs: W, axes });
  const windowKinds = constraint === 'video_24h' ? ['rolling', 'fixed'] : ['rolling', 'rolling_daily', 'fixed'];
  for (const win of windowKinds) {
    if (win === 'fixed') {
      for (const anchor of ['billing', 'plan_change', 'first_use']) {
        for (const handling of ['carryover', 'reset']) {
          for (const cost of costs) for (const acc of acceptances) {
            push({ window: win, anchor, plan_handling: handling, cost, acceptance: acc });
          }
        }
      }
    } else {
      for (const handling of ['carryover', 'reset']) {
        for (const cost of costs) for (const acc of acceptances) {
          push({ window: win, anchor: null, plan_handling: handling, cost, acceptance: acc });
        }
      }
    }
  }
  return hyps;
}
function hypId(h) {
  const a = h.axes;
  return [h.constraint, a.window, a.anchor || '-', a.plan_handling, a.cost, a.acceptance].join('/');
}

// ---------- 窓内の使用量（仮説の意味論で） ----------
function makeUsageFn(ctx, hyp) {
  const { consumed, timeline, firstUseAt, tzOffsetMs } = ctx;
  const W = hyp.windowMs;
  const a = hyp.axes;
  function anchorAt(t) {
    if (a.anchor === 'billing') return timeline.billingAnchor;
    if (a.anchor === 'plan_change') return timeline.lastChangeAt(t) || timeline.billingAnchor;
    if (a.anchor === 'first_use') return firstUseAt;
    return null;
  }
  function dayIndex(ms) { return Math.floor((ms + tzOffsetMs) / DAY); }
  return function usageAt(t, opts = {}) {
    let sum = 0;
    let unknown = 0;
    const resetFloor = a.plan_handling === 'reset' ? timeline.lastChangeAt(t) : null;
    let periodStart = null;
    if (a.window === 'fixed') {
      const anchor = anchorAt(t);
      if (anchor === null || anchor === undefined) return { usage: 0, unknownCostRows: 0 };
      periodStart = anchor + Math.floor((t - anchor) / W) * W;
    }
    const days = W / DAY;
    for (const g of consumed) {
      if (g._t === null) continue;
      if (g._t > t) continue;
      if (resetFloor !== null && g._t < resetFloor) continue;
      if (opts.excludeId && g.id === opts.excludeId) continue;
      let inside = false;
      if (a.window === 'rolling') inside = g._t > t - W;
      else if (a.window === 'rolling_daily') {
        const di = dayIndex(g._t);
        inside = di <= dayIndex(t) && di > dayIndex(t) - days;
      } else { // fixed
        inside = g._t >= periodStart;
      }
      if (!inside) continue;
      const c = genCost(g, a.cost);
      if (c === null) { unknown++; continue; }
      sum += c;
    }
    return { usage: sum, unknownCostRows: unknown };
  };
}

// ---------- 回復予測（仮説ごと） ----------
function predictRecovery(ctx, hyp, usageAt, L, U, now) {
  const threshold = L !== null ? L : U;
  if (threshold === null) return { status: '予測不可', reason: '上限の下限・上限とも未確定', threshold: null, candidateAt: null };
  const a = hyp.axes;
  const cur = usageAt(now).usage;
  if (cur < threshold) {
    return { status: '回復見込みあり（現在使用量が閾値未満）', method: L !== null ? '下限基準' : '上限基準', threshold: round(threshold), candidateAt: fmtTime(now) };
  }
  if (a.window === 'fixed') {
    const anchor = a.anchor === 'billing' ? ctx.timeline.billingAnchor
      : a.anchor === 'plan_change' ? (ctx.timeline.lastChangeAt(now) || ctx.timeline.billingAnchor)
      : ctx.firstUseAt;
    if (anchor === null || anchor === undefined) return { status: '予測不可', reason: '起点が定まらない', threshold: round(threshold), candidateAt: null };
    const next = anchor + (Math.floor((now - anchor) / hyp.windowMs) + 1) * hyp.windowMs;
    return { status: '予測あり', method: '固定窓リセット', threshold: round(threshold), candidateAt: fmtTime(next) };
  }
  // ローリング系：窓から抜ける時刻をたどる
  const batchInWindow = ctx.consumed.some((g) => g.batch === true && g._t !== null && g._t <= now && g._t > now - hyp.windowMs);
  if (a.window === 'rolling') {
    const exits = new Set();
    for (const g of ctx.consumed) {
      if (g._t === null || g.batch === true) continue; // バッチ行は正確な回復予測に使わない
      const e = g._t + hyp.windowMs;
      if (e > now) exits.add(e);
    }
    const times = [...exits].sort((x, y) => x - y);
    for (const tc of times) {
      if (usageAt(tc).usage < threshold) {
        return { status: '予測あり', method: L !== null ? '下限基準' : '上限基準', threshold: round(threshold), candidateAt: fmtTime(tc), approximate: batchInWindow || undefined, note: batchInWindow ? '窓内にバッチ行があるため近似' : undefined };
      }
    }
    return { status: '予測不可', reason: '窓内の生成がすべて抜けても閾値を下回らない', threshold: round(threshold), candidateAt: null };
  }
  // rolling_daily：日境界をたどる
  const days = hyp.windowMs / DAY;
  for (let d = 1; d <= days + 1; d++) {
    const boundary = (Math.floor((now + ctx.tzOffsetMs) / DAY) + d) * DAY - ctx.tzOffsetMs;
    if (usageAt(boundary).usage < threshold) {
      return { status: '予測あり', method: '日単位ローリング', threshold: round(threshold), candidateAt: fmtTime(boundary), approximate: batchInWindow || undefined };
    }
  }
  return { status: '予測不可', reason: '日境界をたどっても閾値を下回らない', threshold: round(threshold), candidateAt: null };
}

// ---------- 仮説の評価 ----------
function evaluateHypothesis(ctx, hyp, now) {
  const usageAt = makeUsageFn(ctx, hyp);
  const a = hyp.axes;
  let L = null, U = null, Lsrc = null, Usrc = null;
  const groups = new Map(); // groupKey -> {L_source, U_source, instances:[{at, L, U}]}
  let inContradiction = false;
  const notes = [];
  const relevant = ctx.events.filter((e) =>
    (isConsumed(e) && e._t !== null) ||
    (e.type === 'rejection' && e.scope === hyp.constraint && e._t !== null));
  for (const e of relevant) {
    if (isConsumed(e)) {
      const u = usageAt(e._t).usage;
      if (L === null || u > L) { L = u; Lsrc = e.id; }
    } else { // rejection
      const before = usageAt(e._t).usage;
      if (a.acceptance === 'precheck') {
        const rc = requestedCost(e.requested, a.cost);
        if (rc === null) { notes.push({ at: fmtTime(e._t), id: e.id, note: '拒否依頼のコスト不明のため U は更新しない' }); }
        else {
          const cand = before + rc;
          if (U === null || cand < U) { U = cand; Usrc = e.id; }
        }
      } else { // any_remaining：拒否＝残量が尽きた
        if (U === null || before < U) { U = before; Usrc = e.id; }
      }
    }
    const contra = L !== null && U !== null && L > U + 1e-9;
    if (contra) {
      const key = `${Lsrc}|${Usrc}`;
      if (!inContradiction || !groups.has(key)) {
        if (!groups.has(key)) groups.set(key, { L_source: Lsrc, U_source: Usrc, instances: [] });
        groups.get(key).instances.push({ at: fmtTime(e._t), L: round(L), U: round(U), triggered_by: e.id });
      }
      inContradiction = true;
    } else {
      inContradiction = false;
    }
  }
  const cur = usageAt(now);
  const C = cur.usage;
  let remMin = L === null ? null : Math.max(0, round(L - C));
  let remMax = null;
  if (U !== null) {
    remMax = a.cost === 'count' ? Math.max(0, Math.ceil(U - C) - 1) : Math.max(0, round(U - C));
  }
  const groupList = [...groups.values()];
  const status = groupList.length === 0 ? '生存' : groupList.length === 1 ? '保留' : '棄却';
  const recovery = status === '棄却'
    ? { status: '予測不可', reason: '棄却された仮説のため予測しない', threshold: null, candidateAt: null }
    : predictRecovery(ctx, hyp, usageAt, L, U, now);
  return {
    id: hypId(hyp),
    constraint: hyp.constraint,
    axes: a,
    status,
    cap_interval: { L: round(L), U: round(U) },
    current_usage: round(C),
    unknown_cost_rows_in_window: cur.unknownCostRows,
    remaining: { min: remMin, max: remMax },
    contradiction_groups: groupList,
    contradiction_instance_count: groupList.reduce((s, g) => s + g.instances.length, 0),
    recovery,
    notes,
  };
}

// ---------- 制約ごとの集計 ----------
function summarizeConstraint(hyps) {
  const alive = hyps.filter((h) => h.status === '生存');
  const hold = hyps.filter((h) => h.status === '保留');
  const rejected = hyps.filter((h) => h.status === '棄却');
  // 軸別集計（生き残った組み合わせからの集計結果にすぎない）
  const axisAlive = {};
  for (const axis of ['window', 'anchor', 'plan_handling', 'cost', 'acceptance']) {
    const s = new Set();
    for (const h of alive) { const v = h.axes[axis]; if (v !== null && v !== undefined) s.add(v); }
    axisAlive[axis] = [...s];
  }
  // 生存仮説（なければ保留）全体での残量レンジ（コスト単位別。単位の違う仮説は混ぜない）
  const pool = alive.length ? alive : hold;
  const rangeByCost = {};
  for (const cost of ['seconds', 'count', 'weighted']) {
    const sub = pool.filter((h) => h.axes.cost === cost);
    if (!sub.length) continue;
    const mins = sub.map((h) => h.remaining.min).filter((v) => v !== null);
    const maxs = sub.map((h) => h.remaining.max).filter((v) => v !== null);
    rangeByCost[cost] = {
      basis: alive.length ? '生存仮説' : '保留仮説（生存なし）',
      hypothesis_count: sub.length,
      min: mins.length ? Math.min(...mins) : null,
      max: maxs.length ? Math.max(...maxs) : null,
    };
  }
  const range = Object.keys(rangeByCost).length ? rangeByCost : null;
  return {
    counts: { alive: alive.length, on_hold: hold.length, rejected: rejected.length, total: hyps.length },
    insufficient_hypotheses: alive.length === 0,
    axis_aggregation_alive: axisAlive,
    remaining_range: range,
    hypotheses: hyps,
  };
}

// ---------- token_week（実測表示） ----------
function tokenWeekSummary(ctx, now) {
  const readings = ctx.events.filter((e) => e.type === 'usage_reading' && e._t !== null)
    .sort((a, b) => a._t - b._t);
  const latest = readings.length ? readings[readings.length - 1] : null;
  const out = {
    method: '実測表示（仮説推定しない）',
    latest_reading: null,
    next_reset_at: null,
    reset_basis: null,
    current_plan: ctx.timeline.planAt(now),
  };
  if (latest) {
    out.latest_reading = {
      at: fmtTime(latest._t),
      token_used_pct: latest.token_used_pct ?? null,
      token_reset_at: latest.token_reset_at || null,
      add_on: latest.add_on || null,
      source: latest.source || null,
      settled: latest.settled !== false,
    };
    out.next_reset_at = latest.token_reset_at || null;
    out.reset_basis = '最新の読み取り表示';
  } else if (ctx.timeline.billingAnchor !== null) {
    const W = 168 * HOUR;
    const anchor = ctx.timeline.billingAnchor;
    const next = anchor + (Math.floor((now - anchor) / W) + 1) * W;
    out.next_reset_at = fmtTime(next);
    out.reset_basis = '課金アンカー＋7日周期（実測読み取りなし）';
  }
  out.reading_count = readings.length;
  return out;
}

// ---------- 比例調査（調査専用。残量推定には使わない） ----------
function proportionality(ctx, ledger) {
  const totals = ledger.plan_token_totals || DEFAULT_PLAN_TOKEN_TOTALS;
  const byId = new Map(ctx.events.map((e) => [e.id, e]));
  const sessions = ctx.events.filter((e) => e.type === 'session');
  const results = [];
  for (const s of sessions) {
    const r = {
      session_id: s.id,
      started_at: s.started_at || null,
      ended_at: s.ended_at || null,
      excluded: false,
      exclusion_reasons: [],
      reliability: '通常',
      delta_pct: null,
      delta_interval_pct: null,
      total_sec: null,
      total_count: null,
      rate_per_sec_tokens: null,
      rate_per_clip_tokens: null,
    };
    const rs = byId.get(s.reading_start_id);
    const re = byId.get(s.reading_end_id);
    if (!rs || !re || rs.type !== 'usage_reading' || re.type !== 'usage_reading') {
      r.excluded = true; r.exclusion_reasons.push('開始・終了の読み取りがそろっていない');
      results.push(r); continue;
    }
    if (rs.settled === false || re.settled === false) { r.excluded = true; r.exclusion_reasons.push('未確定の読み取りを含む（メーター反映遅延の可能性）'); }
    const p0 = rs.token_used_pct, p1 = re.token_used_pct;
    if (typeof p0 === 'number' && p0 >= 100) { r.excluded = true; r.exclusion_reasons.push('週間枠100%張り付き（開始時）'); }
    if (typeof p1 === 'number' && p1 >= 100) { r.excluded = true; r.exclusion_reasons.push('週間枠100%張り付き（終了時）'); }
    if (rs.add_on_active === true || re.add_on_active === true) { r.excluded = true; r.exclusion_reasons.push('追加トークン使用中'); }
    if (!rs.token_reset_at || !re.token_reset_at) { r.excluded = true; r.exclusion_reasons.push('リセット時刻を確認できない'); }
    else if (rs.token_reset_at !== re.token_reset_at) { r.excluded = true; r.exclusion_reasons.push('リセットまたぎ'); }
    const t0 = parseTime(s.started_at), t1 = parseTime(s.ended_at);
    if (t0 !== null && t1 !== null) {
      const spansChange = ctx.timeline.changes.some((c) => c._t > t0 && c._t <= t1);
      if (spansChange) { r.excluded = true; r.exclusion_reasons.push('プラン変更またぎ'); }
    }
    const hasOther = (s.other_activity !== null && s.other_activity !== undefined && s.other_activity !== '')
      || ctx.events.some((e) => e.type === 'activity' && e.session_id === s.id);
    if (hasOther) r.reliability = '低（他活動あり）';
    if (typeof p0 === 'number' && typeof p1 === 'number') {
      r.delta_pct = p1 - p0;
      r.delta_interval_pct = [Math.max(0, r.delta_pct - 1), r.delta_pct + 1];
    }
    let totalSec = 0, totalCount = 0, secUnknown = false;
    for (const gid of s.generation_ids || []) {
      const g = byId.get(gid);
      if (!g || !isConsumed(g)) continue;
      const cnt = typeof g.count === 'number' && g.count > 0 ? g.count : 1;
      totalCount += cnt;
      if (g.sec === null || g.sec === undefined) secUnknown = true;
      else totalSec += g.sec_is_total === true ? Number(g.sec) : Number(g.sec) * cnt;
    }
    r.total_sec = secUnknown ? null : totalSec;
    r.total_count = totalCount;
    const plan = t0 !== null ? ctx.timeline.planAt(t0) : null;
    const total = plan ? totals[plan] : null;
    if (!r.excluded && r.delta_interval_pct && total && r.total_sec) {
      const lo = (r.delta_interval_pct[0] / 100) * total;
      const hi = (r.delta_interval_pct[1] / 100) * total;
      r.rate_per_sec_tokens = [Math.round(lo / r.total_sec), Math.round(hi / r.total_sec)];
      if (r.total_count > 0) r.rate_per_clip_tokens = [Math.round(lo / r.total_count), Math.round(hi / r.total_count)];
    }
    results.push(r);
  }
  const clean = results.filter((r) => !r.excluded && r.reliability === '通常' && r.rate_per_sec_tokens);
  let verdict = '未判定';
  let intersection = null;
  if (clean.length >= 2) {
    const lo = Math.max(...clean.map((r) => r.rate_per_sec_tokens[0]));
    const hi = Math.min(...clean.map((r) => r.rate_per_sec_tokens[1]));
    intersection = [lo, hi];
    verdict = lo <= hi ? '傍証あり（クリーンなセッションのレート区間が重なる）' : '区間が重ならない（モデル不一致の可能性。未判定として扱う）';
  } else if (clean.length === 1) {
    verdict = '未判定（クリーンなセッションが1件のみ）';
  } else {
    verdict = '未判定（クリーンなセッションなし）';
  }
  return {
    purpose: '調査専用。未検証の間は残量推定・上限推定に使わない',
    verdict,
    clean_session_count: clean.length,
    rate_intersection_tokens_per_sec: intersection,
    sessions: results,
  };
}

// ---------- メイン ----------
function calculate(ledger, options = {}) {
  const now = options.now ? Date.parse(options.now) : Date.now();
  const norm = normalizeLedger(ledger);
  const events = norm.events;
  const timeline = planTimeline(events);
  const consumed = events.filter(isConsumed);
  const timedConsumed = consumed.filter((g) => g._t !== null && g.time_known !== false);
  const firstUseAt = timedConsumed.length ? timedConsumed[0]._t : null;
  const tzOffsetMs = (typeof ledger.tz_offset_minutes === 'number' ? ledger.tz_offset_minutes : 540) * 60 * 1000;
  const ctx = { events, timeline, consumed: timedConsumed, firstUseAt, tzOffsetMs };
  const constraints = {};
  for (const c of ['video_24h', 'video_week']) {
    const hyps = enumerateHypotheses(c).map((h) => evaluateHypothesis(ctx, h, now));
    constraints[c] = summarizeConstraint(hyps);
  }
  const times = events.filter((e) => e._t !== null).map((e) => e._t);
  return {
    tool: 'LIMIT LOG',
    engine_version: ENGINE_VERSION,
    schema_version: ledger.schema_version || null,
    evaluated_at: fmtTime(now),
    meta: {
      total_events: events.length,
      generation_events: events.filter((e) => e.type === 'generation').length,
      rejection_events: events.filter((e) => e.type === 'rejection').length,
      consumed_records: consumed.length,
      failed_separated: events.filter((e) => e.type === 'generation' && e.result === 'failed').length,
      time_unknown_excluded: events.filter((e) => e.type === 'generation' && (e._t === null || e.time_known === false)).length,
      duplicates_skipped: norm.duplicates,
      voided_events: norm.voidedCount,
      patches_applied: norm.patchCount,
      ledger_range: times.length ? { from: fmtTime(Math.min(...times)), to: fmtTime(Math.max(...times)) } : null,
      notes: norm.notes,
    },
    constraints,
    token_week: tokenWeekSummary(ctx, now),
    proportionality: proportionality(ctx, ledger),
  };
}

// ---------- CLI ----------
function main(argv) {
  const args = argv.slice(2);
  const file = args[0];
  if (!file) { console.error('使い方: node limit-log-calc-v2.js <ledger.json> [--now ISO8601]'); process.exit(1); }
  const opts = {};
  for (let i = 1; i < args.length; i++) { if (args[i] === '--now') opts.now = args[++i]; }
  const ledger = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  const result = calculate(ledger, opts);
  console.log(JSON.stringify(result, null, 2));
  return result;
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) main(process.argv);
if (typeof module !== 'undefined' && module.exports) module.exports = { calculate, normalizeLedger, enumerateHypotheses, ENGINE_VERSION };
if (typeof window !== 'undefined') window.LimitLogV2 = { calculate, ENGINE_VERSION };
