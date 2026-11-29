import { readScene } from './read-scene.mjs';

const input = process.argv[2];
if (!input) {
  process.stderr.write('请给出一个交换资料文件路径。\n');
  process.exitCode = 2;
} else {
  try {
    const scene = await readScene(input);
    const sections = {};
    for (const [key, value] of Object.entries(scene)) {
      if (Array.isArray(value)) {
        sections[key] = { 类型: '数组', 项数: value.length };
      } else if (value !== null && typeof value === 'object') {
        sections[key] = { 类型: '对象', 项数: Object.keys(value).length };
      } else {
        sections[key] = { 类型: value === null ? '空值' : typeof value };
      }
    }
    process.stdout.write(JSON.stringify(sections, null, 2) + '\n');
  } catch (error) {
    process.stderr.write('资料无法读取：' + error.message + '\n');
    process.exitCode = 1;
  }
}
