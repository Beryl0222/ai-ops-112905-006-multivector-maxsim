// 分片 MaxSim 评分、严格界、连续名次认证与获胜视角解释。
import {
  ROW,
  RetrievalSession,
} from './store.mjs';
import {
  add,
  cauchySchwarz,
  dotInterval,
  interval,
  maxEnvelope,
  mayOverlap,
  norm2Interval,
  point,
  scale,
  strictlyAbove,
} from './numeric.mjs';

// 单个视角对单个子向量的内积区间。
// 取消图不是有效视角，由调用方在候选集合中直接排除，不参与 max。
function viewContribution(session, row, queryVector) {
  switch (row.status) {
    case ROW.PRESENT: {
      const vector = session.accessVector(row.viewId);
      if (!vector) {
        // 已回片但当前钉住预算放不下（单页超 maxPinned）：退化为无界，不臆造分数。
        return { interval: interval(-Infinity, Infinity), kind: ROW.MISSING };
      }
      return { interval: dotInterval(queryVector, vector), kind: ROW.PRESENT, vector };
    }
    case ROW.UNREAD: {
      const normQ = norm2Interval(queryVector);
      return { interval: cauchySchwarz(normQ, row.normBound), kind: ROW.UNREAD, pageId: row.pageId };
    }
    case ROW.MISSING:
    default:
      return { interval: interval(-Infinity, Infinity), kind: ROW.MISSING };
  }
}

// 计算一个商品对一个查询的分数区间与逐子向量细节。
export function scoreProduct(session, sku, query) {
  const views = session.effectiveViews(sku);
  if (views.length === 0) {
    return {
      sku,
      state: 'exited', // 网页明确下架所有视角，退出排序
      score: null,
      sub: [],
      unreadPages: [],
      missingViews: [],
    };
  }

  // 商品级状态由有效视角的行状态汇总。
  // 取消图不是有效视角：若没有任何已回片或未读视角，商品退出排序。
  let hasUnresolvable = false;
  let hasPending = false;
  let hasLive = false;
  const unreadPages = new Set();
  const missingViews = [];
  for (const { row, viewId } of views) {
    if (row.status === ROW.MISSING) {
      hasUnresolvable = true;
      missingViews.push(viewId);
    } else if (row.status === ROW.UNREAD) {
      hasPending = true;
      hasLive = true;
      if (row.normBound > 0) {
        unreadPages.add(row.pageId);
      }
    } else if (row.status === ROW.PRESENT) {
      // 单页超 maxPinned 时向量钉不住：资料在但当前预算不可解析，仍是竞争者。
      if (row.pageId && session.isPinBlocked(row.pageId)) {
        hasUnresolvable = true;
        hasLive = true;
        missingViews.push(viewId);
      } else {
        hasLive = true;
      }
    }
  }
  if (!hasLive) {
    return {
      sku,
      state: 'exited', // 所有有效视角均已取消（或被禁用），退出排序
      score: null,
      sub: [],
      unreadPages: [],
      missingViews: [...new Set(missingViews)],
    };
  }
  const exact = !hasUnresolvable && !hasPending;

  let total = point(0);
  const sub = session.runForProduct(sku, () =>
    query.q.map(([queryVector, weight], subIndex) => {
      // 取消图不是有效视角：完全不参与 max 与获胜解释。
      const liveViews = views.filter(({ row }) => row.status !== ROW.CANCELED);
      const perView = [];
      for (const { viewId, row } of liveViews) {
        const c = viewContribution(session, row, queryVector);
        perView.push({
          viewId,
          status: c.kind,
          pageId: row.pageId,
          version: row.version,
          interval: c.interval,
          normBound: row.normBound,
        });
      }
      // 逐点 max 包络：已回片视角给精确点值，未读视角只放宽与它有关的一端。
      // 该子向量的有效视角全被取消时无贡献，记确定的 0。
      const envelope = perView.length === 0 ? point(0) : maxEnvelope(perView.map((v) => v.interval));
      const weighted = scale(envelope, weight);
      total = add(total, weighted);

      // 实际获胜视角仅在商品分数已确定（所有有效视角已回片）时给出。
      let winner = null;
      if (exact) {
        const ranked = perView
          .filter((v) => v.status === ROW.PRESENT)
          .map((v) => ({ ...v, point: (v.interval.lo + v.interval.hi) / 2 }))
          .sort((a, b) => (b.point - a.point !== 0 ? b.point - a.point : a.viewId < b.viewId ? -1 : a.viewId > b.viewId ? 1 : 0));
        if (ranked.length > 0) {
          const top = ranked[0];
          // 子向量内积并列以视角 ID 升序；区间严格更高或点值并列且 ID 最小时可观察。
          const certain = ranked.every(
            (v) => v.viewId === top.viewId || strictlyAbove(top.interval, v.interval) || (top.point === v.point && top.viewId < v.viewId),
          );
          winner = {
            subIndex,
            viewId: top.viewId,
            pageId: top.pageId,
            version: top.version,
            dot: top.point,
            weight,
            weighted: top.point * weight,
            tieBreak: 'view-id-asc',
            certain,
          };
        } else {
          // 该子向量的有效视角全部未回片（exact 时不应发生），防御性置空。
          winner = { subIndex, viewId: null, pageId: null, version: null, dot: null, weight, weighted: null, tieBreak: 'view-id-asc', certain: false };
        }
      }
      return { subIndex, weight, envelope: weighted, rawEnvelope: envelope, perView, winner };
    }),
  );

  return {
    sku,
    state: hasUnresolvable ? 'unresolvable' : exact ? 'exact' : 'bounded',
    score: total,
    sub,
    unreadPages: [...unreadPages],
    missingViews: [...new Set(missingViews)],
  };
}

// 约定总次序：总分降序，精确并列以 SKU 升序。
// 已确定分数带有浮点误差宽度：点值中心差落在双方误差半径内即视为精确并列。
// 任何仍有未回片/缺身份的宽界商品，只能用严格区间序证明，不得吃并列约定。
export function certainlyBefore(a, b) {
  const aExact = a.state === 'exact';
  const bExact = b.state === 'exact';
  if (aExact && bExact) {
    const ca = (a.score.lo + a.score.hi) / 2;
    const cb = (b.score.lo + b.score.hi) / 2;
    const tol = (a.score.hi - a.score.lo) / 2 + (b.score.hi - b.score.lo) / 2;
    if (ca - cb > tol) {
      return true;
    }
    if (Math.abs(ca - cb) <= tol && a.sku < b.sku) {
      return true; // 精确并列：SKU 升序约定
    }
    return false;
  }
  // 至少一方仍是宽界：只有严格区间分离才能确定排名。
  return strictlyAbove(a.score, b.score);
}

// 工程师视角的暂估榜：按区间中点降序、SKU 升序。
function provisionalOrder(competitors) {
  return [...competitors].sort((a, b) => {
    const ma = (a.score.lo + a.score.hi) / 2;
    const mb = (b.score.lo + b.score.hi) / 2;
    if (mb !== ma) {
      return mb - ma;
    }
    return a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0;
  });
}

// 求最长连续可公布名次前缀，并区分「名次可公布」与「推荐位可领取」。
export function certifyPrefix(products, topK) {
  const competitors = products.filter((p) => p.state !== 'exited');
  const remaining = new Set(competitors);
  const published = [];
  let stall = null;

  while (remaining.size > 0 && published.length < topK) {
    let pick = null;
    for (const candidate of remaining) {
      let dominatesAll = true;
      for (const other of remaining) {
        if (other === candidate) {
          continue;
        }
        if (!certainlyBefore(candidate, other)) {
          dominatesAll = false;
          break;
        }
      }
      if (dominatesAll) {
        pick = candidate;
        break;
      }
    }
    if (!pick) {
      // 找出与当前暂估榜首区间相交的挡位身份，给出可续领依据。
      const order = provisionalOrder([...remaining]);
      const front = order[0];
      const blockers = order
        .filter((p) => p !== front && mayOverlap(p.score, front.score))
        .map((p) => ({ sku: p.sku, state: p.state, score: p.score, unreadPages: p.unreadPages, missingViews: p.missingViews }));
      const pendingSkus = [...remaining].filter((p) => p.state === 'bounded').map((p) => p.sku).sort();
      const unresolvableSkus = [...remaining].filter((p) => p.state === 'unresolvable').map((p) => p.sku).sort();
      stall = {
        reason: unresolvableSkus.length > 0 ? 'missing-identity' : 'pending-product',
        frontSku: front.sku,
        frontState: front.state,
        tiedIdentities: blockers,
        pendingSkus,
        unresolvableSkus,
      };
      break;
    }
    published.push(pick);
    remaining.delete(pick);
  }

  // 推荐入口只领取已确定不会被未回片挤下来的商品：
  // 分数已确定(state=exact)且位于已认证连续前缀中；前缀被挡后后面的确定商品也不占位。
  const claimable = [];
  for (const p of published) {
    if (p.state === 'exact') {
      claimable.push(p);
    } else {
      break;
    }
  }

  return {
    publishedCount: published.length,
    topK,
    competitorCount: competitors.length,
    published,
    claimable,
    stall,
    provisional: provisionalOrder(competitors),
  };
}

// 组装单个查询的完整评估结果。
export function evaluateQuery(session, query) {
  if (!query || typeof query.id !== 'string' || !Array.isArray(query.q)) {
    throw new TypeError('查询须包含 id 与 q');
  }
  const dims = new Set(query.q.map(([v]) => v.length));
  if (dims.size !== 1) {
    throw new TypeError(`查询 ${query.id} 的子向量维度不一致`);
  }
  const products = session.runEvaluation(() =>
    [...session.catalog.keys()].map((sku) => scoreProduct(session, sku, query)),
  );
  const certification = certifyPrefix(products, query.top);

  // 可查出处：推荐位上的每个商品给出每个子向量实际获胜视角与页版本。
  const recommendation = certification.claimable.map((p) => ({
    sku: p.sku,
    score: (p.score.lo + p.score.hi) / 2,
    scoreInterval: p.score,
    winners: p.sub.map((s) => s.winner),
    sources: p.sub
      .filter((s) => s.winner && s.winner.viewId)
      .map((s) => ({ subIndex: s.subIndex, viewId: s.winner.viewId, page: s.winner.pageId, version: s.winner.version })),
  }));

  // 下一次读取建议：挡在认证前缀上的未决页，按覆盖的未决商品数排序。
  const pageDemand = new Map();
  for (const p of certification.provisional) {
    for (const pageId of p.unreadPages) {
      const rec = pageDemand.get(pageId) ?? { page: pageId, pendingSkus: new Set() };
      rec.pendingSkus.add(p.sku);
      pageDemand.set(pageId, rec);
    }
  }
  const nextRead = [...pageDemand.values()]
    .map((rec) => ({ page: rec.page, pendingSkus: [...rec.pendingSkus].sort(), weight: rec.pendingSkus.size }))
    .sort((a, b) => (b.weight - a.weight !== 0 ? b.weight - a.weight : a.page < b.page ? -1 : a.page > b.page ? 1 : 0));

  return {
    queryId: query.id,
    topK: query.top,
    competitorCount: certification.competitorCount,
    budget: session.budget(),
    products: products.map((p) => ({
      sku: p.sku,
      state: p.state,
      score: p.score,
      unreadPages: p.unreadPages,
      missingViews: p.missingViews,
      provisionalWinner: p.state === 'exact' ? p.sub.map((s) => s.winner?.viewId ?? null) : undefined,
    })),
    certified: {
      publishedCount: certification.publishedCount,
      claimableCount: certification.claimable.length,
      competitorCount: certification.competitorCount,
      published: certification.published.map((p, index) => ({
        rank: index + 1,
        sku: p.sku,
        state: p.state,
        score: p.state === 'exact' ? (p.score.lo + p.score.hi) / 2 : null,
        scoreInterval: p.score,
        claimable: p.state === 'exact',
        explanationReady: p.state === 'exact',
      })),
      stall: certification.stall,
    },
    recommendation,
    nextRead,
  };
}

// 全量评估所有查询（共享已取得页，物理页不重复计入预算）。
export function evaluateAll(session) {
  return session.runEvaluation(() => session.scene.queries.map((query) => evaluateQuery(session, query)));
}

// 可重复调用的续领算子：按建议读取，直到预算耗尽、无未决页或所有查询榜单交齐。
export function solve(session, options = {}) {
  const maxPasses = options.maxPasses ?? Number.MAX_SAFE_INTEGER;
  const trace = [];
  let pass = 0;
  while (pass < maxPasses) {
    pass += 1;
    const snapshot = evaluateAll(session);
    // 交齐条件：没有挡位，且每个已公布名次的分数都已确定（推荐位可领、解释可出）。
    const unfinished = snapshot.filter(
      (r) => r.certified.stall !== null || r.certified.claimableCount < r.certified.publishedCount,
    );
    if (unfinished.length === 0) {
      return { done: true, reason: 'all-delivered', trace, final: snapshot, budget: session.budget() };
    }
    if (session.remainingReads === 0) {
      return { done: false, reason: 'read-budget', trace, final: snapshot, budget: session.budget() };
    }
    // 多查询共享页：合并所有查询的读取需求，权重最高的页先读。
    const demand = new Map();
    for (const r of unfinished) {
      for (const cand of r.nextRead) {
        const rec = demand.get(cand.page) ?? { page: cand.page, weight: 0, queries: new Set(), pendingSkus: new Set() };
        rec.weight += cand.weight;
        rec.queries.add(r.queryId);
        for (const sku of cand.pendingSkus) {
          rec.pendingSkus.add(sku);
        }
        demand.set(cand.page, rec);
      }
    }
    if (demand.size === 0) {
      return { done: false, reason: 'unresolvable-identity', trace, final: snapshot, budget: session.budget() };
    }
    const choice = [...demand.values()].sort((a, b) => {
      if (b.weight !== a.weight) {
        return b.weight - a.weight;
      }
      return a.page < b.page ? -1 : a.page > b.page ? 1 : 0;
    })[0];
    const result = session.readPage(choice.page);
    trace.push({
      pass,
      page: choice.page,
      requestedBy: { queries: [...choice.queries].sort(), pendingSkus: [...choice.pendingSkus].sort() },
      result,
    });
    if (!result.ok) {
      return { done: false, reason: result.reason, trace, final: evaluateAll(session), budget: session.budget() };
    }
  }
  return { done: false, reason: 'pass-limit', trace, final: evaluateAll(session), budget: session.budget() };
}

export { RetrievalSession };
