#!/usr/bin/env node
// Obsidian .excalidraw.md import checks — pure Node, no canvas server.
// Run after `npm run build:server`:
//   node scripts/check-obsidian-md.mjs
import assert from 'node:assert/strict';
import { extractSceneJsonFromObsidianMd } from '../dist/core/obsidian-md.js';
import {
  EXACT_LIMIT_PACKED,
  LIMIT_BYTES,
  OVER_LIMIT_PACKED,
  SMALL_PACKED,
  SMALL_SCENE,
} from './fixtures/obsidian-lz-fixtures.mjs';

const failures = [];
function check(name, fn) {
  try { fn(); process.stdout.write(`ok   ${name}\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}\n     ${error.message}\n`); }
}

function compressed(payload) {
  return `\n# Excalidraw Data\n## Drawing\n\`\`\`compressed-json\n${payload}\n\`\`\`\n`;
}

check('a plain json drawing block is returned unchanged', () => {
  const json = '{"type":"excalidraw","elements":[]}';
  const md = `\n# Excalidraw Data\n## Drawing\n\`\`\`json\n${json}\n\`\`\`\n`;
  assert.equal(extractSceneJsonFromObsidianMd(md), json);
});

check('a compressed drawing block round-trips a small scene', () => {
  // The importer strips whitespace; vault files wrap long base64 lines.
  const wrapped = SMALL_PACKED.replace(/(.{16})/g, '$1\n');
  assert.equal(extractSceneJsonFromObsidianMd(compressed(wrapped)), SMALL_SCENE);
});

check('a compressed drawing block of exactly 10 MiB is accepted', () => {
  const json = extractSceneJsonFromObsidianMd(compressed(EXACT_LIMIT_PACKED));
  assert.equal(Buffer.byteLength(json), LIMIT_BYTES);
  const scene = JSON.parse(json);
  assert.equal(scene.type, 'excalidraw');
  assert.deepEqual(scene.elements, []);
});

check('a compressed drawing block past 10 MiB is rejected (#154)', () => {
  assert.throws(
    () => extractSceneJsonFromObsidianMd(compressed(OVER_LIMIT_PACKED)),
    /10 MiB import limit/,
  );
});

if (failures.length > 0) {
  process.stdout.write(`\n${failures.length} obsidian import check(s) failed\n`);
  process.exit(1);
}
process.stdout.write('\nAll obsidian import checks passed\n');
