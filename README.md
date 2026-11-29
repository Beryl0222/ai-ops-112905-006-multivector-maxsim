# 分片 MaxSim 的评分边界与检索候选实交

交换资料和读取程序可在 Node.js 22.23.4 下离线使用，零第三方依赖，纯 CPU 可重复调用。数据均为合成输入，常规交换批位于 `data/scene.json`，变体批位于 `data/variant.json`，两个文件采用同一份[交换约定](exchange.md)。

## 快速开始

```bash
npm ci --offline --ignore-scripts   # 恢复锁定的依赖清单（本项目无第三方依赖）
npm run inspect                     # 打印常规批各资料段的类型与规模
npm run evaluate                    # 只按当前资料评估：给分数界、可交连续名次与续领建议
npm run solve                       # 续领读取，直到榜单交齐或预算耗尽
npm test                            # 全部单元测试
```

也可以直接指定文件与读取动作：

```bash
node src/run-session.mjs data/variant.json            # 仅评估，输出界
node src/run-session.mjs data/scene.json --read p2    # 先读物理页 p2 再评估
node src/run-session.mjs data/variant.json --solve    # 自动续领到交齐
```

## 算子分层

| 模块 | 职责 |
| --- | --- |
| `src/numeric.mjs` | float32 解码、内积/范数的严格误差区间、Cauchy–Schwarz 宽界、区间 max 与排序判定 |
| `src/store.mjs` | `RetrievalSession`：视角物理身份、资料页版本、禁用关系、读取预算、LRU 钉住内存 |
| `src/scoring.mjs` | 分片 MaxSim 评分、分数上下界、连续名次认证、获胜视角解释、续领取页决策 |
| `src/run-session.mjs` | 命令行入口，输出可机读 JSON |

## 评分模型

每个查询含多个 `[子向量, 正权重]`。商品分数为各子向量对该商品**有效视角**内积最大值的加权和，不同子向量的最佳视角可以不同：

```
score(sku, q) = Σ_j w_j · max_{v ∈ 有效视角(sku)} <q_j, v>
```

- 同一视角在一个商品中只计一次（目录去重）；`disabled` 中的身份按 SKU 排除。
- 视角实际值是 float32，资料页的有符号码按页 `scale` 解码；所有内积用误差区间包裹，**可观察区间严格覆盖真实数学分数**。
- 未读取视角只知道 L2 上界 `normBound`，其内积界由 Cauchy–Schwarz 给出 `±‖q_j‖·normBound`；更新页带来的新范数界在登记时立即生效。
- 已声明空（载荷 `[]`）的取消图不是有效视角，不参与 max、不抬分数，只用于判定商品是否还留在排序里。
- 目录引用但任何资料页都没有的身份是永久缺身份，产生无界区间并标记 `unresolvable`。

## 商品与名次的三种确定性

- `exact`：所有有效视角都已回片，分数确定，可给出每个子向量实际获胜视角（内积并列按视角 ID 升序）与可查出处（页 + 版本）。
- `bounded`：还有未回片视角，只能给分数上下界，仍是竞争者。
- `exited`：没有任何有效视角（全部禁用或取消），退出排序；只要还存在未回片视角就不会退出。

名次认证只产出**最长连续可公布前缀**：商品 A 能排在 B 前，当且仅当 A 的下界严格高于 B 的上界；两个分数都已确定且在浮点误差内相等时，按约定以 SKU 升序打破并列。宽界相交永远不构成确定排名。

- 查询页（工程师视图）拿到全部商品的分数区间、暂估榜与挡位身份。
- 推荐入口只领取连续前缀中**分数已确定、不会被未回片挤下来**的商品，并附完整解释；前缀一旦被挡，后面的确定商品也不占位。
- 已经能公布的名次不会因为与其无关的页面缺失而搁置；`stall` 字段说明当前是被 `pending-product`（未决商品）还是 `missing-identity`（同分/无界身份）挡住。

## 预算与续领语义

- `maxReads` 只对**新物理页的读取**计费；同版本重复读取（含 LRU 淘汰后的重取）不收费，多个查询共享同一物理页也只计一次。
- `maxPinned` 按钉住的实占 float32 元素计；以单个商品的评估为窗口，窗口之间用 LRU 淘汰，交付物本身不计入。
- 页更新登记后旧版本立即撤回：缓存行回到未读，旧版本证明作废，只有重新读取新版本后才能用于排名；运行期可用 `session.ingestUpdate(entry)` 喂入新交换更新。
- `solve()` 在资料仅够给界时返回 `done:false` 与原因（`read-budget` / `pin-budget` / `unresolvable-identity`），并在 `nextRead`/`trace` 中给出该读哪一页、由哪些未决商品或查询发起，调用方可反复续领。

## 作为库调用

```js
import { readScene } from './src/read-scene.mjs';
import { RetrievalSession } from './src/store.mjs';
import { evaluateAll, solve } from './src/scoring.mjs';

const scene = await readScene('data/scene.json');
const session = new RetrievalSession(scene);

evaluateAll(session);          // 只给界与可交前缀，不消耗读取预算
session.readPage('p2');        // 显式读取某个物理页
const report = solve(session); // 自动续领：{ done, reason, trace, final, budget }
```

`report.final` 中每个查询包含 `products`（全部分数区间）、`certified`（连续名次前缀、推荐位、挡位）、`recommendation`（带获胜视角与出处的确定推荐）和 `nextRead`（下一页读取建议）。
