import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { readScene } from '../src/read-scene.mjs';

const input = new URL('../data/scene.json', import.meta.url);
const variant = new URL('../data/variant.json', import.meta.url);

test('常规资料保留交换字段的原始值', async () => {
  const scene = await readScene(input);
  assert.deepEqual(scene["catalog"]["1"]["views"]["0"], "aa");
});

test('两个交换批均可由公开入口读取且资料不同', async () => {
  const scene = await readScene(input);
  const alternative = await readScene(variant);
  assert.deepEqual(Object.keys(scene), Object.keys(alternative));
  assert.notDeepEqual(scene, alternative);
});

test('清点入口列出资料的所有外层段', async () => {
  const scene = await readScene(input);
  const output = execFileSync(process.execPath, ['src/inspect.mjs', 'data/scene.json'], { encoding: 'utf8' });
  const inventory = JSON.parse(output);
  assert.deepEqual(Object.keys(inventory), Object.keys(scene));
  for (const [key, section] of Object.entries(scene)) {
    if (Array.isArray(section)) {
      assert.equal(inventory[key].项数, section.length);
    }
  }
});
