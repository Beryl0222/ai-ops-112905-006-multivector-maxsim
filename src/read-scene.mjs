import { readFile } from 'node:fs/promises';

export async function readScene(file) {
  const content = await readFile(file, 'utf8');
  const scene = JSON.parse(content);
  if (scene === null || typeof scene !== 'object' || Array.isArray(scene)) {
    throw new TypeError('资料根节点应为 JSON 对象');
  }
  return scene;
}
