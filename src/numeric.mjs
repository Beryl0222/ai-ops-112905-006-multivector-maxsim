// 浮点区间与可观察误差工具。
// 约定要求：可观察误差区间必须覆盖真实数学分数。
// 视角实际值是 float32；查询向量与权重按 JSON 给出的 float64 处理。

export const F32_EPS = Math.pow(2, -23); // 单精度相对舍入单位

// 把一个数严格包装成退化区间。
export function point(x) {
  if (!Number.isFinite(x)) {
    throw new TypeError('区间端点必须是有限数');
  }
  return { lo: x, hi: x };
}

// 允许端点放宽的区间构造，自动纠正反向端点。±Infinity 用于永久缺身份的无界区间。
export function interval(lo, hi) {
  if (Number.isNaN(lo) || Number.isNaN(hi)) {
    throw new TypeError('区间端点不能是 NaN');
  }
  return lo <= hi ? { lo, hi } : { lo: hi, hi: lo };
}

export function add(a, b) {
  return { lo: a.lo + b.lo, hi: a.hi + b.hi };
}

// 一组区间的逐点最大值包络：
// 真实 max 的下界为各区间下界的 max，上界为各区间上界的 max。
// 对已回片的退化点区间，这给出精确的 max 点值，不会被其它视角的下界污染。
export function maxEnvelope(intervals) {
  let lo = -Infinity;
  let hi = -Infinity;
  for (const iv of intervals) {
    lo = Math.max(lo, iv.lo);
    hi = Math.max(hi, iv.hi);
  }
  return interval(lo, hi);
}

// 乘以非负权重（交换约定中的权重为正）。无界区间乘以有限正权重仍无界。
export function scale(a, w) {
  if (!(w > 0)) {
    throw new TypeError('子向量权重必须为正数');
  }
  return { lo: a.lo * w, hi: a.hi * w };
}

// float32 单次四舍五入的绝对误差上界。
export function f32RoundAbs(x) {
  const u = Math.abs(x);
  if (u === 0 || !Number.isFinite(u)) {
    return 0;
  }
  // 次正规数的绝对误差不超过最小正规数的半个 ULP。
  const minNormal = Math.pow(2, -126);
  if (u < minNormal) {
    return minNormal * F32_EPS * 0.5;
  }
  return u * F32_EPS * 0.5;
}

// 把资料页里有符号码按页 scale 解码为 float32，并给出严格的误差界。
// scale 缺省为 1。
export function decodeF32(code, scaleFactor = 1) {
  if (!Number.isFinite(scaleFactor)) {
    throw new TypeError('页 scale 必须是有限数');
  }
  const rounded = Math.fround(code);
  const value = Math.fround(rounded * scaleFactor);
  // 真实数学值 = code * scale；两次舍入（若 scale=1 只有一次）的误差合并。
  const err1 = f32RoundAbs(code);
  const err2 = f32RoundAbs(rounded * scaleFactor);
  return { value, interval: interval(value - err1 * Math.abs(scaleFactor) - err2, value + err1 * Math.abs(scaleFactor) + err2) };
}

// float64 内积的严格误差界：n 次乘加，每次按 IEEE 正确舍入处理。
function f64RoundingError(n) {
  // (n+1) 个正常数求和/乘加的保守界，留 2 倍余量。
  return (n + 1) * Number.EPSILON;
}

// 已读取视角（Float32Array）与查询向量（普通 number[]）的内积区间。
// 严格覆盖：真实数学内积 q·v_true，其中 v_true 是编码对应的真实 float32 值。
export function dotInterval(query, view) {
  const n = query.length;
  if (view.length !== n) {
    throw new TypeError(`视角维度 ${view.length} 与查询维度 ${n} 不一致`);
  }
  let center = 0;
  let radius = 0;
  for (let i = 0; i < n; i++) {
    const q = query[i];
    const v = view[i];
    center += q * v;
    // float32 表示自身的舍入半径（解码时已含 scale 误差，这里再加一层 ULP 兜底）。
    radius += Math.abs(q) * f32RoundAbs(v);
  }
  // float64 乘加链的舍入半径。
  radius += Math.abs(center) * f64RoundingError(n) + (n + 1) * Number.EPSILON;
  return interval(center - radius, center + radius);
}

// 查询向量 L2 范数（float64，给保守误差）。
export function norm2Interval(query) {
  let sum = 0;
  for (const x of query) {
    if (!Number.isFinite(x)) {
      throw new TypeError('查询向量必须全部有限');
    }
    sum += x * x;
  }
  const n = query.length;
  const rad = Math.abs(sum) * f64RoundingError(n) + (n + 1) * Number.EPSILON;
  const lo = Math.sqrt(Math.max(0, sum - rad));
  const hi = Math.sqrt(sum + rad);
  return interval(lo, hi);
}

// Cauchy–Schwarz 宽界：未读取视角的内积 ∈ [-‖q‖·b, ‖q‖·b]，b 为 L2 上界。
export function cauchySchwarz(normQ, normBound) {
  if (!(normBound >= 0)) {
    throw new TypeError('normBound 必须是非负数');
  }
  const r = normQ.hi * normBound;
  return interval(-r, r);
}

// 严格序判定：a 的整个区间是否严格高于 b（用于确定排名）。
export function strictlyAbove(a, b) {
  return a.lo > b.hi;
}

// 两个区间是否可能相交（含端点接触）。
export function mayOverlap(a, b) {
  return !(a.hi < b.lo || b.hi < a.lo);
}

// 点值是否落在区间内（测试用）。
export function contains(a, x) {
  return x >= a.lo && x <= a.hi;
}
