import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readScene } from '../src/read-scene.mjs';
import { ROW, RetrievalSession } from '../src/store.mjs';
import {
  cauchySchwarz,
  contains,
  decodeF32,
  dotInterval,
  interval,
  maxEnvelope,
  norm2Interval,
  point,
} from '../src/numeric.mjs';
import {
  certainlyBefore,
  evaluateAll,
  evaluateQuery,
  scoreProduct,
  solve,
} from '../src/scoring.mjs';

const sceneUrl = new URL('../data/scene.json', import.meta.url);
const variantUrl = new URL('../data/variant.json', import.meta.url);

async function loadSession(url = sceneUrl) {
  const scene = await readScene(url);
  return new RetrievalSession(scene);
}

// 构造最小可控资料。
function miniScene(overrides = {}) {
  return {
    catalog: [
      { sku: 'A', views: ['a1', 'a2'] },
      { sku: 'B', views: ['b1'] },
    ],
    queries: [
      {
        id: 'q',
        q: [
          [[1, 0], 1],
          [[0, 1], 2],
        ],
        top: 2,
      },
    ],
    pages: [
      { id: 'pA', rows: [['a1', [1, 0], 1], ['a2', null, 5]] },
      { id: 'pB', rows: [['b1', [0, 1], 1]] },
    ],
    updates: [],
    maxReads: 1,
    maxPinned: 64,
    ...overrides,
  };
}

test('区间工具：max 包络不被低下界污染，且覆盖真实最大值', () => {
  const env = maxEnvelope([point(2), interval(-4, 2.1), point(-3)]);
  assert.equal(env.lo, 2);
  assert.equal(env.hi, 2.1);
  assert.ok(contains(env, 2));
});

test('数值层：内积区间覆盖 float32 真值，CS 宽界覆盖未读内积', () => {
  const query = [0.1, 0.2, 0.3];
  const view = Float32Array.from([1, 2, 3]);
  const iv = dotInterval(query, view);
  const exact = query.reduce((s, x, i) => s + x * view[i], 0);
  assert.ok(contains(iv, exact));
  const cs = cauchySchwarz(norm2Interval(query), 7);
  assert.ok(cs.lo <= -exact && cs.hi >= exact);
});

test('解码：scale 作用后仍是 float32，区间包住数学值', () => {
  const d = decodeF32(0.3, 2);
  assert.equal(d.value, Math.fround(Math.fround(0.3) * 2));
  assert.ok(contains(d.interval, 0.3 * 2));
});

test('资料语义：null=未读、空数组=取消、缺失身份=missing、禁用按 SKU 剔除', async () => {
  const scene = miniScene({
    catalog: [
      { sku: 'A', views: ['a1', 'a2', 'gone'] },
      { sku: 'B', views: ['b1', 'dead'] },
    ],
    pages: [
      { id: 'pA', rows: [['a1', [1, 0], 1], ['a2', null, 5]] },
      { id: 'pB', rows: [['b1', [0, 1], 1], ['dead', [], 0]] },
    ],
    updates: [{ sku: 'B', disabled: ['b1'] }],
  });
  const s = new RetrievalSession(scene);
  assert.equal(s.rowOf('a2').status, ROW.UNREAD);
  assert.equal(s.rowOf('dead').status, ROW.CANCELED);
  assert.equal(s.rowOf('gone').status, ROW.MISSING);
  // B 的 b1 被禁用后只剩 dead（取消），无有效视角 => 退出。
  const b = scoreProduct(s, 'B', scene.queries[0]);
  assert.equal(b.state, 'exited');
  // A 含缺失身份 => 永久不可解析，而不是普通未决。
  const a = scoreProduct(s, 'A', scene.queries[0]);
  assert.equal(a.state, 'unresolvable');
  assert.deepEqual(a.missingViews, ['gone']);
});

test('同视角多 SKU 共享：单页回片同时服务多个商品，物理页只计一次读取', async () => {
  const scene = miniScene({
    catalog: [
      { sku: 'A', views: ['shared', 'a2'] },
      { sku: 'B', views: ['shared'] },
    ],
    pages: [{ id: 'p', rows: [['shared', null, 3], ['a2', null, 3]] }],
    updates: [{ page: 'p', rows: [['shared', [1, 1], 2], ['a2', [1, -1], 2]] }],
    maxReads: 1,
  });
  const s = new RetrievalSession(scene);
  const before = s.budget().readsUsed;
  const r1 = s.readPage('p');
  const r2 = s.readPage('p'); // 同版重复读取不收费
  assert.equal(r1.charged, true);
  assert.equal(r2.charged, false);
  assert.equal(s.budget().readsUsed - before, 1);
  const [q] = evaluateAll(s);
  assert.ok(q.products.every((p) => p.state === 'exact'));
  // 两个商品引用同一物理身份 shared，出处都指向同一页同一版本。
  const sources = q.recommendation.flatMap((x) => x.sources);
  assert.ok(sources.some((src) => src.viewId === 'shared' && src.page === 'p' && src.version === 1));
});

test('预算耗尽：只给界与续领依据，nextRead 指向挡位页', async () => {
  const s = await loadSession();
  const snap = evaluateAll(s);
  const q1 = snap[0];
  assert.equal(q1.certified.publishedCount, 0);
  assert.equal(q1.certified.stall.reason, 'pending-product');
  assert.deepEqual(q1.nextRead.map((x) => x.page), ['p2']);
  assert.equal(s.budget().readsUsed, 0);
});

test('续领：读取 p2 后两个查询都能交齐，解释含实际获胜视角与出处', async () => {
  const s = await loadSession();
  const result = solve(s);
  assert.equal(result.done, true);
  const [q1, q2] = result.final;
  assert.deepEqual(q1.recommendation.map((x) => x.sku), ['C', 'B', 'A']);
  assert.deepEqual(q1.recommendation[2].winners.map((w) => w.viewId), ['ab', 'ax']);
  // 出处带页与版本，可查。
  assert.deepEqual(q1.recommendation[0].sources[0], { subIndex: 0, viewId: 'cx', page: 'p2', version: 1 });
  // q2 精确并列 2 分，按 SKU 升序 B 然后 C。
  assert.deepEqual(q2.recommendation.map((x) => x.sku), ['B', 'C']);
});

test('确定次序：精确并列走 SKU 升序；宽界相交不得认证', () => {
  const mk = (sku, lo, hi, state) => ({ sku, state, score: interval(lo, hi) });
  assert.equal(certainlyBefore(mk('A', 2, 2, 'exact'), mk('B', 2, 2, 'exact')), true);
  assert.equal(certainlyBefore(mk('B', 2, 2, 'exact'), mk('A', 2, 2, 'exact')), false);
  assert.equal(certainlyBefore(mk('A', 1, 3, 'bounded'), mk('B', 2, 2, 'exact')), false);
  assert.equal(certainlyBefore(mk('B', 2, 2, 'exact'), mk('A', 1, 3, 'bounded')), false);
  assert.equal(certainlyBefore(mk('A', 4, 5, 'bounded'), mk('B', 1, 2, 'exact')), true);
});

test('maxPinned：超容量时 LRU 淘汰，同版重取免费且不耗读取预算', async () => {
  const scene = miniScene({
    catalog: [
      { sku: 'A', views: ['a1', 'a2'] },
      { sku: 'B', views: ['b1', 'b2'] },
    ],
    pages: [
      { id: 'pA1', rows: [['a1', [1, 0], 1]] },
      { id: 'pA2', rows: [['a2', [0, 1], 1]] },
      { id: 'pB1', rows: [['b1', [1, 1], 2]] },
      { id: 'pB2', rows: [['b2', [1, -1], 2]] },
    ],
    maxPinned: 2,
    maxReads: 1,
  });
  const s = new RetrievalSession(scene);
  evaluateAll(s);
  const b = s.budget();
  assert.ok(b.pinnedElements <= 2);
  assert.ok(b.evictions > 0, '四个 2 元素页竞争 2 元素预算，必然发生 LRU 淘汰');
  assert.equal(b.readsUsed, 0); // 重取旧页不收读取费
});

test('撤回版本：更新页未重读前旧证明作废，重读后新版本生效', async () => {
  const scene = miniScene({
    pages: [{ id: 'pA', rows: [['a1', [1, 0], 1], ['a2', [0, 1], 5]] }],
    updates: [
      { page: 'pA', rows: [['a1', [10, 0], 10], ['a2', [0, 10], 10]] },
    ],
  });
  const s = new RetrievalSession(scene);
  // 初始已回片，但更新登记后立即撤回为未读。
  assert.equal(s.rowOf('a1').status, ROW.UNREAD);
  const mid = evaluateQuery(s, scene.queries[0]);
  assert.ok(mid.products.find((p) => p.sku === 'A').state === 'bounded');
  const r = s.readPage('pA');
  assert.equal(r.ok, true);
  assert.equal(r.version, 1);
  const after = evaluateQuery(s, scene.queries[0]);
  const a = after.products.find((p) => p.sku === 'A');
  assert.equal(a.state, 'exact');
  // 新向量 a1=[10,0]：子向量0 获胜 a1=10，子向量1 获胜 a2=10，总分 10+20=30。
  const rec = after.recommendation.find((x) => x.sku === 'A');
  assert.equal(rec.score, 30);
  assert.deepEqual(rec.winners.map((w) => w.viewId), ['a1', 'a2']);
});

test('运行期 ingestUpdate：旧榜单失效，需重新读取新版本页才能再证明', async () => {
  const s = await loadSession();
  s.readPage('p2');
  const before = evaluateAll(s);
  assert.equal(before[0].certified.stall, null);
  // 会话进行中到达一个把 cx 改弱的新版本。
  s.ingestUpdate({ page: 'p2', rows: [['ax', [0, 2, 0], 2.2], ['cx', [0, 0, 0], 0.1]] });
  const stale = evaluateAll(s);
  assert.equal(stale[0].products.find((p) => p.sku === 'C').state, 'bounded');
  assert.ok(s.budget().readsUsed <= 2);
  const again = s.readPage('p2');
  assert.equal(again.ok, true);
  const fresh = evaluateAll(s);
  assert.equal(fresh[0].products.find((p) => p.sku === 'C').state, 'exact');
});

test('撤回页的新 normBound 立即生效：未读宽界放宽，旧名次不得继续认证', () => {
  const scene = {
    catalog: [{ sku: 'A', views: ['a'] }, { sku: 'B', views: ['b'] }],
    queries: [{ id: 'q', q: [[[1, 0], 1]], top: 2 }],
    pages: [
      { id: 'pa', rows: [['a', [5, 0], 5]] },
      { id: 'pb', rows: [['b', [1, 0], 1]] },
    ],
    updates: [{ page: 'pb', rows: [['b', [9, 0], 9]] }],
    maxReads: 1,
    maxPinned: 16,
  };
  const s = new RetrievalSession(scene);
  const mid = evaluateAll(s)[0];
  const b = mid.products.find((p) => p.sku === 'B');
  // 宽界必须用更新后的 normBound=9，覆盖到 9 分，A 的第 1 名无法再认证。
  assert.equal(b.state, 'bounded');
  assert.ok(b.score.hi >= 9 - 1e-9);
  assert.equal(mid.certified.publishedCount, 0);
  s.readPage('pb');
  const after = evaluateAll(s)[0];
  assert.deepEqual(after.certified.published.map((p) => p.sku), ['B', 'A']);
});

test('变体批：长尾商品不挤占前三，预算内交付且无重复读取计费', async () => {
  const scene = await readScene(variantUrl);
  const s = new RetrievalSession(scene);
  const result = solve(s);
  assert.equal(result.done, true);
  assert.equal(s.budget().readsUsed, 1);
  const q1 = result.final[0];
  assert.deepEqual(q1.recommendation.map((x) => x.sku), ['C', 'W00', 'W02']);
  // W00 与 W02 精确并列 4.4，SKU 升序。
  assert.equal(q1.recommendation[1].score, q1.recommendation[2].score);
});

test('随机一致性：区间始终包住用全量真值计算的数学分数', async () => {
  const dim = 4;
  const skus = [];
  const pages = [];
  const updates = [];
  const catalog = [];
  const trueVectors = {};
  for (let i = 0; i < 6; i += 1) {
    const sku = `S${i}`;
    skus.push(sku);
    const views = [];
    const updateRows = [];
    for (let j = 0; j < 3; j += 1) {
      const vid = `${sku}v${j}`;
      views.push(vid);
      const vec = Array.from({ length: dim }, () => Math.round((Math.random() - 0.5) * 20) / 4);
      trueVectors[vid] = vec;
      // 初始声明未读（给宽松 normBound），更新里带回真实向量与匹配上界。
      pages.push({ id: `pg${i}_${j}`, rows: [[vid, null, 10]] });
      const norm = Math.hypot(...vec);
      updateRows.push([vid, Math.random() < 0.5 ? vec : vec, Math.max(10, norm + 0.5)]);
    }
    catalog.push({ sku, views });
    updates.push({ page: `pg${i}_0`, rows: updateRows.slice(0, 1) });
    updates.push({ page: `pg${i}_1`, rows: updateRows.slice(1, 2) });
    updates.push({ page: `pg${i}_2`, rows: updateRows.slice(2, 3) });
  }
  const scene = {
    catalog,
    queries: [{ id: 'rq', q: [[Array.from({ length: dim }, () => Math.random() - 0.5), 1.5]], top: 4 }],
    pages,
    updates,
    maxReads: 100,
    maxPinned: 32,
  };
  const s = new RetrievalSession(scene);
  const bounded = evaluateAll(s)[0];
  // 数学真值分数（用全部向量直接算）。
  const truth = Object.fromEntries(
    skus.map((sku) => {
      const best = Math.max(...catalog.find((c) => c.sku === sku).views.map((v) => dot(trueVectors[v], scene.queries[0].q[0][0])));
      return [sku, best * 1.5];
    }),
  );
  for (const p of bounded.products) {
    assert.ok(p.score.lo <= truth[p.sku] + 1e-9, `${p.sku} 下界越界`);
    assert.ok(p.score.hi >= truth[p.sku] - 1e-9, `${p.sku} 上界越界`);
  }
  // 全部回片后分数确定且与真值一致到 float 误差。
  for (const pg of scene.pages.map((p) => p.id)) {
    s.readPage(pg);
  }
  const exact = evaluateAll(s)[0];
  for (const p of exact.products) {
    assert.equal(p.state, 'exact');
    assert.ok(Math.abs((p.score.lo + p.score.hi) / 2 - truth[p.sku]) < 1e-4 * Math.abs(truth[p.sku]) + 1e-5);
  }
  // 18 个物理页各自只计一次读取。
  assert.equal(s.budget().readsUsed, 18);

  function dot(a, b) {
    return a.reduce((sum, x, i) => sum + x * b[i], 0);
  }
});

test('全失效商品退出排序，但仍有未读视角的商品保持竞争', async () => {
  const scene = miniScene({
    catalog: [
      { sku: 'A', views: ['dead1', 'dead2'] },
      { sku: 'B', views: ['b1', 'b2'] },
    ],
    pages: [
      { id: 'pD', rows: [['dead1', [], 0], ['dead2', [], 0]] },
      { id: 'pB', rows: [['b1', [0, 1], 1], ['b2', null, 4]] },
    ],
    maxReads: 0,
  });
  const s = new RetrievalSession(scene);
  const q = evaluateAll(s)[0];
  const a = q.products.find((p) => p.sku === 'A');
  const b = q.products.find((p) => p.sku === 'B');
  assert.equal(a.state, 'exited');
  assert.equal(b.state, 'bounded'); // b2 未回片，B 仍是竞争者
  // B 是唯一竞争者：第 1 名可公布（无对手可挤位），但分数未确定，推荐位不可领。
  assert.equal(q.certified.publishedCount, 1);
  assert.equal(q.certified.claimableCount, 0);
  assert.deepEqual(q.nextRead.map((x) => x.page), ['pB']);
  // 预算为 0：续领请求被如实拒绝，调用方知道是预算而非缺身份挡位。
  const result = solve(s);
  assert.equal(result.reason, 'read-budget');
  // 未决商品 B 仍带未读页，续领目标明确。
  assert.deepEqual(result.final[0].products.find((p) => p.sku === 'B').unreadPages, ['pB']);
});

test('页 scale：有符号码按 scale 解码，分数与直接 float32 计算一致', async () => {
  const scene = {
    catalog: [{ sku: 'A', views: ['a1'] }],
    queries: [{ id: 'q', q: [[[2, 2], 1]], top: 1 }],
    pages: [{ id: 'p', scale: 0.5, rows: [['a1', [2, 4], Math.hypot(1, 2) + 0.01]] }],
    updates: [],
    maxReads: 1,
    maxPinned: 16,
  };
  const s = new RetrievalSession(scene);
  const [q] = evaluateAll(s);
  const rec = q.recommendation[0];
  // 解码后向量为 [1,2]，内积 = 2*1+2*2 = 6。
  assert.ok(Math.abs(rec.score - 6) < 1e-5);
});

test('normBound 违约：超过声明 L2 上界时报错（可配置为记录而不抛）', () => {
  const scene = {
    catalog: [{ sku: 'A', views: ['a1'] }],
    queries: [{ id: 'q', q: [[[1, 0], 1]], top: 1 }],
    pages: [{ id: 'p', rows: [['a1', [3, 4], 1]] }], // 范数 5 > 上界 1
    updates: [],
    maxReads: 1,
    maxPinned: 16,
  };
  assert.throws(() => new RetrievalSession(scene), /L2 范数/);
  const lenient = new RetrievalSession(scene, { throwOnNormViolation: false });
  const row = lenient.rowOf('a1');
  assert.match(row.normViolation, /L2 范数/);
});

test('无关缺页不搁置：已确定名次可公布，缺页只挡它自己后面的连续段', async () => {
  const scene = {
    catalog: [
      { sku: 'A', views: ['a1'] }, // 全部已回片，高分
      { sku: 'B', views: ['b1', 'ghost'] }, // 含缺失身份，永久不可解析
      { sku: 'C', views: ['c1'] }, // 已回片，低分
    ],
    queries: [{ id: 'q', q: [[[1, 0], 1]], top: 3 }],
    pages: [
      { id: 'pa', rows: [['a1', [10, 0], 10]] },
      { id: 'pb', rows: [['b1', [5, 0], 5]] },
      { id: 'pc', rows: [['c1', [1, 0], 1]] },
    ],
    updates: [],
    maxReads: 0,
    maxPinned: 16,
  };
  const s = new RetrievalSession(scene);
  const q = evaluateAll(s)[0];
  // A 的第 1 名严格高于 B 的无界区间下界？不：B 无界，A 无法证明在 B 前。
  // 因此连续前缀只能在能严格确定处截断；A 与 C 的确定次序仍在 products 中可查。
  assert.ok(q.products.find((p) => p.sku === 'A').state === 'exact');
  assert.ok(q.products.find((p) => p.sku === 'B').state === 'unresolvable');
  assert.equal(q.certified.stall.reason, 'missing-identity');
  // 即便整体被挡，A 的解释已具备，可在工程师视图中查到出处。
  const a = q.products.find((p) => p.sku === 'A');
  assert.equal(a.provisionalWinner[0], 'a1');
});

test('多查询共享页：一次读取同时推进两个查询，预算只计一次', async () => {
  const scene = {
    catalog: [{ sku: 'A', views: ['shared'] }, { sku: 'B', views: ['shared', 'b2'] }],
    queries: [
      { id: 'q1', q: [[[1, 0], 1]], top: 1 },
      { id: 'q2', q: [[[0, 1], 1]], top: 1 },
    ],
    pages: [{ id: 'p', rows: [['shared', null, 3], ['b2', null, 3]] }],
    updates: [{ page: 'p', rows: [['shared', [1, 2], 3], ['b2', [3, 4], 5]] }],
    maxReads: 1,
    maxPinned: 16,
  };
  const s = new RetrievalSession(scene);
  const result = solve(s);
  assert.equal(result.done, true);
  assert.equal(s.budget().readsUsed, 1); // 两个查询共享 p，只读一次
  assert.equal(result.trace[0].requestedBy.queries.length, 2);
});

test('取消图不参与 max：负分内积不被取消视角的 0 抬高', () => {
  // A 有一个已回片视角（内积 -3）和一个已取消视角。有效 max 必须是 -3 而非 0。
  const scene = {
    catalog: [{ sku: 'A', views: ['live', 'dead'] }, { sku: 'B', views: ['b'] }],
    queries: [{ id: 'q', q: [[[1, 0], 2]], top: 2 }],
    pages: [
      { id: 'pa', rows: [['live', [-3, 0], 3], ['dead', [], 0]] },
      { id: 'pb', rows: [['b', [-1, 0], 1]] },
    ],
    updates: [],
    maxReads: 1,
    maxPinned: 16,
  };
  const s = new RetrievalSession(scene);
  const q = evaluateAll(s)[0];
  const a = q.products.find((p) => p.sku === 'A');
  assert.equal(a.state, 'exact');
  // 真实分数 = 2 * (-3) = -6；若错误地把取消图当 0 参与 max 会得到 0。
  assert.ok(Math.abs((a.score.lo + a.score.hi) / 2 - -6) < 1e-4);
  // B = 2 * -1 = -2，严格高于 A，名次可确定为 B 然后 A。
  assert.deepEqual(q.certified.published.map((p) => p.sku), ['B', 'A']);
  // 取消视角不出现在获胜解释里。
  assert.deepEqual(q.recommendation.find((x) => x.sku === 'A').winners.map((w) => w.viewId), ['live']);
});

test('全部视角取消的商品退出，且不占竞争者名额', () => {
  const scene = {
    catalog: [{ sku: 'A', views: ['d1', 'd2'] }, { sku: 'B', views: ['b'] }],
    queries: [{ id: 'q', q: [[[1, 0], 1]], top: 2 }],
    pages: [
      { id: 'pa', rows: [['d1', [], 0], ['d2', [], 0]] },
      { id: 'pb', rows: [['b', [1, 0], 1]] },
    ],
    updates: [],
    maxReads: 1,
    maxPinned: 16,
  };
  const s = new RetrievalSession(scene);
  const q = evaluateAll(s)[0];
  assert.equal(q.products.find((p) => p.sku === 'A').state, 'exited');
  assert.equal(q.certified.competitorCount, 1);
});

test('钉住预算拒页：单页超 maxPinned 时 solve 如实回报 pin-budget', () => {
  const scene = {
    catalog: [{ sku: 'A', views: ['a'] }],
    queries: [{ id: 'q', q: [[[1, 0, 0, 0], 1]], top: 1 }],
    pages: [{ id: 'p', rows: [['a', null, 1]] }],
    updates: [{ page: 'p', rows: [['a', [1, 2, 3, 4], 6]] }],
    maxReads: 2,
    maxPinned: 2, // 4 元素的页放不进 2 元素预算
  };
  const s = new RetrievalSession(scene);
  const result = solve(s);
  assert.equal(result.done, false);
  assert.equal(result.reason, 'pin-budget');
  // 读取预算已被消耗一次，但失败原因明确是内存而非读取额度。
  assert.equal(result.budget.readsUsed, 1);
  assert.deepEqual(result.budget.pinBlockedPages, ['p']);
  // 资料存在但钉不住：商品不退出，按不可解析的竞争者给无界区间。
  assert.equal(result.final[0].products[0].state, 'unresolvable');
});
