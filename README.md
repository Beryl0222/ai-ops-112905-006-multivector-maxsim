# 分片 MaxSim 的评分边界与检索候选实交

交换资料和读取程序可在 Node.js 22.23.4 下离线使用。数据均为合成输入，常规交换批位于 `data/scene.json`，变体批位于 `data/variant.json`。这两个文件采用同一份[交换约定](exchange.md)。

使用 `npm ci --offline --ignore-scripts` 恢复锁定的依赖清单。`npm run inspect` 打印常规批各资料段的类型与规模，也可把文件路径传给 `node src/inspect.mjs data/variant.json`。`npm test` 检查资料的读取和关键值表示。`readScene(file)` 是供其他 Node.js 程序使用的 JSON 读取入口。
