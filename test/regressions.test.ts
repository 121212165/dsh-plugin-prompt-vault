/** Round 3 regression tests for confirmed prompt-vault defects (PV-REG-01..06). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseLibrary, parseLibraryLine, slugify } from '../src/library.ts';
import { expandHome } from '../src/plugin.ts';
import { fire, makeHarness, mounted } from './harness.ts';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('PV-REG-01 expandHome only expands ~, ~/... and ~\\...; ~foo stays literal', () => {
  assert.equal(expandHome('~'), homedir());
  assert.equal(expandHome('~/prompts.md'), join(homedir(), 'prompts.md'));
  assert.equal(expandHome('~\\prompts.md'), join(homedir(), 'prompts.md'));
  assert.equal(expandHome('~foo'), '~foo');
  assert.equal(expandHome('~foo/prompts.md'), '~foo/prompts.md');
});

test('PV-REG-02 slugify truncation never splits a UTF-16 surrogate pair', () => {
  const id = slugify('a'.repeat(39) + '𠮷', new Set());
  assert.equal(LONE_SURROGATE.test(id), false, JSON.stringify(id));
  assert.equal(id, 'a'.repeat(39));
});

test('PV-REG-03 library parser rejects non-string or blank tags', () => {
  const base = { v: 1, id: 'tag-check', title: '标签校验', body: '正文', importedAt: '2026-12-01T00:00:00.000Z' };
  assert.ok(parseLibraryLine(JSON.stringify({ ...base, tags: ['质量', '写作'] })), 'valid string tags parse');
  for (const tags of [['ok', 42], [null], [''], ['  '], [{}]]) {
    assert.equal(parseLibraryLine(JSON.stringify({ ...base, tags })), null, `must reject ${JSON.stringify(tags)}`);
  }
  const parsed = parseLibrary(
    `${JSON.stringify({ ...base, tags: ['ok', 42] })}\n${JSON.stringify({ ...base, id: 'good', tags: ['ok'] })}\n`,
  );
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.skipped, 1);
});

test('PV-REG-04 blocked libraryPath still mounts and returns readable errors instead of raw fs codes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'pv-reg-blocked-'));
  try {
    // target path itself is a directory: original apply() threw EISDIR
    const dirLib = join(tmp, 'library-dir');
    mkdirSync(dirLib);
    const h = makeHarness();
    await h.apply({ libraryPath: dirLib });
    assert.deepEqual(h.commands.map((command) => command.name), ['pv'], 'plugin still mounts');

    const list = fire(h, 'list');
    assert.equal(list.kind, 'error', list.text);
    assert.ok(list.text.includes('提示词库操作失败'), list.text);
    assert.ok(list.text.includes('libraryPath 不是文件'), list.text);
    assert.ok(!/EISDIR|ENOTDIR|EEXIST/.test(list.text), list.text);

    const get = await h.tool('prompt_get').execute({ id: 'x' });
    assert.ok(get.includes('读取提示词库失败'), get);
    assert.ok(get.includes('libraryPath 不是文件'), get);

    const save = await h.tool('prompt_save').execute({ title: 't', body: 'b' });
    assert.ok(save.includes('保存提示词失败'), save);
    assert.ok(save.includes('libraryPath 不是文件'), save);

    const send = fire(h, 'send 代码审查');
    assert.equal(send.kind, 'error', send.text);
    assert.equal(h.followups.length, 0, 'nothing injected when library cannot be read');

    // a regular file occupies a parent segment: original list() silently returned empty
    const blocker = join(tmp, 'blocker');
    writeFileSync(blocker, 'occupied', 'utf8');
    const nested = join(blocker, 'library.jsonl');
    const hb = makeHarness();
    await hb.apply({ libraryPath: nested });
    const blocked = fire(hb, 'list');
    assert.equal(blocked.kind, 'error', blocked.text);
    assert.ok(blocked.text.includes('libraryPath 路径被文件占用'), blocked.text);
    assert.ok(!/EISDIR|ENOTDIR|EEXIST/.test(blocked.text), blocked.text);
    const getBlocked = await hb.tool('prompt_get').execute({ id: 'x' });
    assert.ok(getBlocked.includes('读取提示词库失败'), getBlocked);
    assert.ok(getBlocked.includes('libraryPath 路径被文件占用'), getBlocked);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PV-REG-05 /pv send reports success with a tally note when the usage write is locked', async (t) => {
  const h = await mounted();
  const lockPath = `${h.libraryPath}.lock`;
  writeFileSync(lockPath, 'held by a live process', 'utf8');
  const start = Date.parse('2026-11-06T00:00:00.000Z');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Atomics, 'wait', () => {
    now += 10;
    return 'timed-out' as const;
  });
  try {
    const result = fire(h, 'send 代码审查');
    assert.equal(result.kind, 'success', result.text);
    assert.ok(result.text.includes('已把 #代码审查'), result.text);
    assert.ok(result.text.includes('使用次数未能写入'), result.text);
    assert.equal(h.followups.length, 1, 'message was injected once');
    assert.ok(h.followups[0]!.message.content?.[0]?.text?.includes('审查下面的代码'));
  } finally {
    rmSync(lockPath, { force: true });
  }
});

test('PV-REG-06 duplicate detection matches an existing same-title/different-body variant', async () => {
  const h = await mounted();
  const save = h.tool('prompt_save').execute;
  const original = await save({ title: '模板', body: '正文 A', tags: ['原'] });
  assert.ok(original.startsWith('已存档 #模板「模板」'), original);
  const variant = await save({ title: '模板', body: '正文 B' });
  assert.ok(variant.startsWith('已存档 #模板-2「模板」'), variant);
  assert.ok(variant.includes('已继承原条标签 #原'), variant);
  const repeat = await save({ title: '模板', body: '正文 B', tags: ['复核'] });
  assert.ok(repeat.startsWith('已存在 #模板-2「模板」（标题和正文都相同，未重复入库'), repeat);
  assert.ok(repeat.includes('已合并新标签 #复核'), repeat);
  assert.ok(!repeat.includes('已存档'), repeat);
  const list = fire(h, 'list 模板');
  assert.equal(list.kind, 'success', list.text);
  assert.ok(list.text.startsWith('2 条提示词:'), list.text);
  assert.ok(list.text.includes('模板-2'), list.text);
  assert.ok(!list.text.includes('模板-3'), list.text);
  const got = await h.tool('prompt_get').execute({ id: '模板-2' });
  assert.ok(got.split('\n')[0]!.includes('[原, 复核]'), got);
});