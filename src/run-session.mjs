// 命令行入口：
//   node src/run-session.mjs data/scene.json            只评估当前资料，给出界与可交前缀
//   node src/run-session.mjs data/scene.json --solve    续领读取，直到交齐或预算耗尽
//   node src/run-session.mjs data/scene.json --read p2  指定读取某物理页后再评估
import { readScene } from './read-scene.mjs';
import { RetrievalSession } from './store.mjs';
import { evaluateAll, solve } from './scoring.mjs';

const input = process.argv[2];
if (!input) {
  process.stderr.write('用法：node src/run-session.mjs <资料文件> [--solve|--read <页ID>...]\n');
  process.exit(2);
}
const args = process.argv.slice(3);

try {
  const scene = await readScene(input);
  const session = new RetrievalSession(scene);

  const forced = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--read') {
      forced.push(args[++i]);
    }
  }
  for (const pageId of forced) {
    if (!pageId) {
      process.stderr.write('--read 需要一个页 ID。\n');
      process.exit(2);
    }
    const result = session.readPage(pageId);
    if (!result.ok) {
      process.stderr.write(`读取 ${pageId} 被拒：${result.reason}\n`);
      process.exit(1);
    }
  }

  const report = args.includes('--solve')
    ? solve(session)
    : { done: null, reason: 'evaluate-only', trace: [], final: evaluateAll(session), budget: session.budget() };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} catch (error) {
  process.stderr.write('会话无法运行：' + error.message + '\n');
  process.exit(1);
}
