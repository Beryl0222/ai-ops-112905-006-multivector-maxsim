// 资料会话：管理视角的物理身份、资料页版本、禁用关系、读取预算与钉住内存。
import { decodeF32, f32RoundAbs } from './numeric.mjs';

// 行状态：
//   unread   物理页未读（payload 为 null，或当前版本已被更新撤回）
//   canceled 已声明空（payload 为空数组，图片确定取消，不是有效视角，不参与评分）
//   present  已回片（非空 float32 向量）
//   missing  目录引用了视角，但任何资料页都没有该身份（永久不可解析）
export const ROW = Object.freeze({
  UNREAD: 'unread',
  CANCELED: 'canceled',
  PRESENT: 'present',
  MISSING: 'missing',
});

function uniqueInOrder(list) {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

export class RetrievalSession {
  constructor(scene, options = {}) {
    if (scene === null || typeof scene !== 'object' || Array.isArray(scene)) {
      throw new TypeError('资料根节点应为 JSON 对象');
    }
    this.scene = scene;
    this.options = { throwOnNormViolation: true, ...options };
    this.maxReads = Number.isFinite(scene.maxReads) ? scene.maxReads : Infinity;
    this.maxPinned = Number.isFinite(scene.maxPinned) ? scene.maxPinned : Infinity;
    this.readsUsed = 0;
    this.evictions = 0;
    this.repins = 0;

    // 目录：SKU -> 去重后的视角身份序列。
    this.catalog = new Map();
    for (const item of scene.catalog ?? []) {
      if (!item || typeof item.sku !== 'string' || !Array.isArray(item.views)) {
        throw new TypeError('catalog 每项须包含 sku 与 views');
      }
      if (this.catalog.has(item.sku)) {
        throw new TypeError(`catalog 中 SKU 重复：${item.sku}`);
      }
      this.catalog.set(item.sku, uniqueInOrder(item.views));
    }

    // 禁用关系按 SKU 累积；同一视角在一个商品中只计一次由目录去重保证。
    this.disabled = new Map(); // sku -> Set<viewId>
    // 资料页：pageId -> { scale, rows: Map<viewId, row>, version, staleVersion, updateRows }
    this.pages = new Map();
    // 视角 -> 所在页（物理身份唯一）。
    this.viewPage = new Map();
    // 尚未应用的页更新（新物理版本），按出现顺序后者覆盖前者。
    this.pendingUpdates = new Map(); // pageId -> update entry
    this.updateSeq = 0;
    this.invalidated = []; // 运行期 ingest 产生的撤回事件

    for (const page of scene.pages ?? []) {
      this.#ingestPage(page, 0);
    }
    // 初始资料中提供的页内容视为版本 0 已取得；含 null 的行才是未读。
    for (const [pageId, page] of this.pages) {
      page.version = 0;
      page.read = true;
      for (const row of page.rows.values()) {
        if (row.payload === null) {
          row.status = ROW.UNREAD;
          page.read = false; // 仍有未回片行，整页物理读取尚未发生
        }
      }
      if (page.read) {
        this.#materialize(pageId);
      }
    }

    // 交换更新：页更新登记为待读新版本；SKU 禁用立即生效。
    for (const entry of scene.updates ?? []) {
      this.#registerUpdate(entry);
    }

    // 钉住缓存：pageId -> { atime, vectors: Map<viewId, Float32Array> }
    this.cache = new Map();
    // 单页实占元素超过 maxPinned，当前预算下永远钉不住。
    this.pinBlocked = new Set();
    this.pinnedElements = 0;
    this.clock = 0;
  }

  #ingestPage(page, version) {
    if (!page || typeof page.id !== 'string' || !Array.isArray(page.rows)) {
      throw new TypeError('pages 每项须包含 id 与 rows');
    }
    const scale = Number.isFinite(page.scale) ? page.scale : 1;
    const rec = this.pages.get(page.id) ?? { scale, rows: new Map(), version: -1, read: false };
    rec.scale = scale;
    for (const tuple of page.rows) {
      if (!Array.isArray(tuple) || tuple.length < 3) {
        throw new TypeError(`页 ${page.id} 的行须为 [视角, 载荷, normBound]`);
      }
      const [viewId, payload, normBound] = tuple;
      if (typeof viewId !== 'string' || !(normBound >= 0)) {
        throw new TypeError(`页 ${page.id} 存在非法行`);
      }
      const other = this.viewPage.get(viewId);
      if (other !== undefined && other !== page.id) {
        throw new TypeError(`视角 ${viewId} 出现在多个物理页：${other} 与 ${page.id}`);
      }
      this.viewPage.set(viewId, page.id);
      const status = payload === null ? ROW.UNREAD : Array.isArray(payload) && payload.length === 0 ? ROW.CANCELED : ROW.PRESENT;
      rec.rows.set(viewId, { viewId, payload, normBound, status, pageId: page.id, version });
    }
    this.pages.set(page.id, rec);
  }

  #registerUpdate(entry) {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('updates 每项须为对象');
    }
    if (typeof entry.sku === 'string' && Array.isArray(entry.disabled)) {
      const set = this.disabled.get(entry.sku) ?? new Set();
      for (const viewId of entry.disabled) {
        if (typeof viewId !== 'string') {
          throw new TypeError('disabled 须为视角 ID 列表');
        }
        set.add(viewId);
      }
      this.disabled.set(entry.sku, set);
      return;
    }
    if (typeof entry.page === 'string' && Array.isArray(entry.rows)) {
      this.updateSeq += 1;
      this.pendingUpdates.set(entry.page, { ...entry, seq: this.updateSeq });
      const page = this.pages.get(entry.page);
      if (page) {
        // 新版本的范数界立即生效：未读宽界必须用最新声明，旧向量值撤回。
        for (const tuple of entry.rows) {
          const [viewId, , normBound] = tuple;
          const existing = page.rows.get(viewId);
          if (existing) {
            existing.normBound = normBound;
          }
        }
        // 已缓存的旧版本立即撤回：证明不得继续使用，行按未读处理直到重新读取。
        if (page.read) {
          page.stale = true;
          for (const row of page.rows.values()) {
            if (row.status === ROW.PRESENT) {
              row.status = ROW.UNREAD;
            }
          }
          this.invalidated.push({ page: entry.page, atVersion: page.version, seq: this.updateSeq });
        }
      }
      return;
    }
    throw new TypeError('updates 每项须为页更新或 SKU 禁用更新');
  }

  // 运行期到达的新交换更新（可重复调用的续领场景）。
  ingestUpdate(entry) {
    this.#registerUpdate(entry);
  }

  // 把已取得页的有符号码解码为 float32，并按 normBound 校验 L2。
  #materialize(pageId) {
    const page = this.pages.get(pageId);
    const vectors = new Map();
    for (const row of page.rows.values()) {
      if (row.status === ROW.PRESENT) {
        if (!Array.isArray(row.payload) || row.payload.some((x) => !Number.isFinite(x))) {
          throw new TypeError(`视角 ${row.viewId} 的向量载荷非法`);
        }
        const f32 = Float32Array.from(row.payload, (code) => decodeF32(code, page.scale).value);
        let norm = 0;
        for (const x of f32) {
          norm += x * x;
        }
        norm = Math.sqrt(norm);
        const tol = row.normBound * 1e-6 + f32.length * f32RoundAbs(norm) + 1e-12;
        if (norm > row.normBound + tol) {
          const msg = `视角 ${row.viewId} 的 L2 范数 ${norm} 超过声明上界 ${row.normBound}`;
          if (this.options.throwOnNormViolation) {
            throw new TypeError(msg);
          }
          row.normViolation = msg;
        }
        row.vector = f32;
        row.dim = f32.length;
        vectors.set(row.viewId, f32);
      }
    }
    return vectors;
  }

  // 视角在某 SKU 下是否被禁用。
  isDisabled(sku, viewId) {
    return this.disabled.get(sku)?.has(viewId) ?? false;
  }

  // 返回视角行；目录引用但资料缺失时给出 missing 占位。
  rowOf(viewId) {
    const pageId = this.viewPage.get(viewId);
    if (pageId === undefined) {
      return { viewId, status: ROW.MISSING, normBound: null, pageId: null, version: null };
    }
    const row = this.pages.get(pageId).rows.get(viewId);
    return row.status === ROW.PRESENT && this.pages.get(pageId).stale ? { ...row, status: ROW.UNREAD, stale: true } : row;
  }

  #cacheEntry(pageId) {
    let entry = this.cache.get(pageId);
    if (!entry) {
      const page = this.pages.get(pageId);
      const vectors = this.#materialize(pageId);
      entry = { atime: ++this.clock, vectors };
      this.cache.set(pageId, entry);
      let elements = 0;
      for (const v of vectors.values()) {
        elements += v.length;
      }
      entry.elements = elements;
      this.pinnedElements += elements;
    }
    entry.atime = ++this.clock;
    return entry;
  }

  // LRU 淘汰，直到除 skipPage 外的缓存能腾出 need 个元素。
  #ensureCapacity(need, skipPage) {
    if (need > this.maxPinned) {
      return false;
    }
    const lru = [...this.cache.keys()].filter((id) => id !== skipPage).sort((a, b) => {
      const d = this.cache.get(a).atime - this.cache.get(b).atime;
      return d !== 0 ? d : a < b ? -1 : a > b ? 1 : 0;
    });
    let guard = 0;
    while (this.pinnedElements + need > this.maxPinned && guard < lru.length) {
      const victim = lru[guard++];
      const entry = this.cache.get(victim);
      this.cache.delete(victim);
      this.pinnedElements -= entry.elements;
      this.evictions += 1;
    }
    return this.pinnedElements + need <= this.maxPinned;
  }

  // 评分时取用视角向量：同版重取免费，仅占钉住预算，LRU 决定淘汰谁。
  accessVector(viewId) {
    const pageId = this.viewPage.get(viewId);
    if (pageId === undefined) {
      return null;
    }
    const page = this.pages.get(pageId);
    const row = page.rows.get(viewId);
    if (row.status !== ROW.PRESENT || page.stale) {
      return null;
    }
    let entry = this.cache.get(pageId);
    if (!entry) {
      // 同版重取不耗读取预算；钉不住（单页超预算）时返回 null，评分降级为无界。
      if (!this.#pinPage(pageId)) {
        return null;
      }
      entry = this.cache.get(pageId);
    } else {
      entry.atime = ++this.clock;
    }
    return entry.vectors.get(viewId) ?? null;
  }

  // 评估窗口：单个商品评分期间，其全部有效视角所引用的页保持钉住，
  // 窗口之间允许 LRU 淘汰；被淘汰页的同版重取不耗读取预算。
  // 单页本身超过 maxPinned 时登记为钉住阻断，评分按无界处理而非抛错。
  #pageElements(pageId) {
    const vectors = this.#materialize(pageId);
    let elements = 0;
    for (const v of vectors.values()) {
      elements += v.length;
    }
    return elements;
  }

  #pinPage(pageId) {
    if (this.cache.has(pageId)) {
      this.cache.get(pageId).atime = ++this.clock;
      return true;
    }
    const elements = this.#pageElements(pageId);
    if (elements > this.maxPinned) {
      this.pinBlocked.add(pageId);
      return false;
    }
    if (!this.#ensureCapacity(elements, pageId)) {
      return false;
    }
    this.repins += 1;
    this.#cacheEntry(pageId);
    return true;
  }

  isPinBlocked(pageId) {
    return this.pinBlocked.has(pageId);
  }

  runForProduct(sku, fn) {
    for (const { row } of this.effectiveViews(sku)) {
      if (row.status === ROW.PRESENT && row.pageId) {
        this.#pinPage(row.pageId); // 钉不住时已登记 pinBlocked，评分降级为无界
      }
    }
    return fn();
  }

  // 收集当前评分实际需要的页（被任一在竞商品有效视角引用的已回片页）。
  #resolvedPagesInUse() {
    const inUse = new Set();
    for (const sku of this.catalog.keys()) {
      for (const { row } of this.effectiveViews(sku)) {
        if (row.status === ROW.PRESENT && row.pageId) {
          inUse.add(row.pageId);
        }
      }
    }
    return inUse;
  }

  // 评估结束后释放不再被任何在竞商品引用的钉住页，腾出后续读取的容量。
  releaseUnused() {
    const inUse = this.#resolvedPagesInUse();
    for (const pageId of [...this.cache.keys()]) {
      if (!inUse.has(pageId)) {
        const entry = this.cache.get(pageId);
        this.cache.delete(pageId);
        this.pinnedElements -= entry.elements;
      }
    }
  }

  runEvaluation(fn) {
    try {
      const out = fn();
      return out;
    } finally {
      this.releaseUnused();
    }
  }

  // 读取一个物理页（含撤回后的新版本）。同版本重复读取不耗读取预算。
  readPage(pageId) {
    const page = this.pages.get(pageId);
    if (!page) {
      throw new TypeError(`未知资料页：${pageId}`);
    }
    const update = this.pendingUpdates.get(pageId);
    const needsRead = !page.read || page.stale;
    if (needsRead) {
      if (this.readsUsed >= this.maxReads) {
        return { ok: false, reason: 'read-budget', page: pageId, readsUsed: this.readsUsed, maxReads: this.maxReads };
      }
      this.readsUsed += 1;
      if (update) {
        // 新版本行按视角替换；未列出的行保留旧声明。
        for (const tuple of update.rows) {
          const [viewId, payload, normBound] = tuple;
          const status = payload === null ? ROW.UNREAD : Array.isArray(payload) && payload.length === 0 ? ROW.CANCELED : ROW.PRESENT;
          this.viewPage.set(viewId, pageId);
          page.rows.set(viewId, { viewId, payload, normBound, status, pageId, version: update.seq });
        }
        page.version = update.seq;
        this.pendingUpdates.delete(pageId);
        // 旧版本缓存立即作废，避免用撤回版本证明新排名。
        if (this.cache.has(pageId)) {
          const old = this.cache.get(pageId);
          this.cache.delete(pageId);
          this.pinnedElements -= old.elements;
        }
      } else {
        page.version = Math.max(page.version, 0);
      }
      page.stale = false;
      page.read = true;
      // 按当前载荷归一化行状态：null=仍未回片，空数组=取消，其余=已回片。
      for (const row of page.rows.values()) {
        if (row.payload === null) {
          row.status = ROW.UNREAD;
        } else if (Array.isArray(row.payload) && row.payload.length === 0) {
          row.status = ROW.CANCELED;
        } else {
          row.status = ROW.PRESENT;
          row.version = page.version;
        }
      }
    }
    // 钉住容量按整页实占元素申请。
    const elements = this.#pageElements(pageId);
    const cached = this.cache.get(pageId);
    const need = cached ? 0 : elements;
    if (need > 0 && !this.#pinPage(pageId)) {
      // 读取本身已成立（同版重取免费），只是当前钉住预算放不下。
      return { ok: false, reason: 'pin-budget', page: pageId, elements: need, maxPinned: this.maxPinned };
    }
    return {
      ok: true,
      charged: needsRead,
      page: pageId,
      version: page.version,
      readsUsed: this.readsUsed,
      pinnedElements: this.pinnedElements,
    };
  }

  get remainingReads() {
    return Math.max(0, this.maxReads - this.readsUsed);
  }

  // 列出某 SKU 在本会话中的有效视角与各自状态（禁用已剔除）。
  effectiveViews(sku) {
    const ids = this.catalog.get(sku);
    if (!ids) {
      throw new TypeError(`未知 SKU：${sku}`);
    }
    return ids.filter((viewId) => !this.isDisabled(sku, viewId)).map((viewId) => ({ viewId, row: this.rowOf(viewId) }));
  }

  budget() {
    return {
      readsUsed: this.readsUsed,
      maxReads: this.maxReads,
      remainingReads: this.remainingReads,
      pinnedElements: this.pinnedElements,
      maxPinned: this.maxPinned,
      pinBlockedPages: [...this.pinBlocked],
      evictions: this.evictions,
      repins: this.repins,
    };
  }
}
