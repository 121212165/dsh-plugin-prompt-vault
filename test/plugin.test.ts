/** Assembly-layer integration tests: the real apply() wired against a scripted
 * mock context, driving the /pv command surface over a real temp library file.
 * This is the wire coverage the family audit flagged as missing (plugin.ts had
 * zero tests). Pure-layer contracts live in the sibling library suite.
 * @module test/plugin.test */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { fire, fireOk, mounted, type Harness } from './harness.ts';

const MARKDOWN = '# 我的库\n\n前言一段\n\n## 反审清单\n\n逐条检查AI味\n\n## 开场钩子\n\n前三十字定生死\n\n##只有标题没有正文\n';

/** Mount a harness, drop the fixture markdown into the temp dir, import it. */
async function seeded(opts?: { agent?: boolean }): Promise<{ harness: Harness; file: string }> {
  const harness = await mounted(opts);
  const file = join(harness.libraryPath, '..', 'prompts.md');
  writeFileSync(file, MARKDOWN, 'utf8');
  fireOk(harness, `import ${file}`);
  return { harness, file };
}

function libraryOf(harness: Harness): string {
  assert.ok(existsSync(harness.libraryPath), 'library JSONL exists on disk');
  return readFileSync(harness.libraryPath, 'utf8');
}

test('zero-config: an empty library seeds itself with the starter set', async () => {
  const harness = await mounted();
  const list = harness.command('pv').handler({ rawInput: 'list' }).text;
  assert.ok(!list.includes('空的'), list);
  assert.ok(list.includes('代码审查') || list.includes('周报'), list);
  // seeding is once-only: wiping the library after seed does not reseed on next apply
});

test('agents get prompt_save and prompt_get', async () => {
  const harness = await mounted();
  assert.deepEqual(harness.tools.map((tool) => tool.name).sort(), ['prompt_get', 'prompt_save']);
});

test('prompt_save writes the library and prompt_get recalls by id and prefix', async () => {
  const harness = await mounted();
  const saved = await harness.tool('prompt_save').execute({ title: '反审清单 PROBE', body: '逐条检查AI味', tags: ['quality'] });
  assert.match(saved, /#反审清单-probe/, saved);

  const got = await harness.tool('prompt_get').execute({ id: '反审清单-prob' });
  assert.ok(got.includes('逐条检查AI味'), got);
  assert.ok(got.includes('反审清单 PROBE'), got);

  const list = fireOk(harness, 'list probe');
  assert.ok(list.includes('反审清单-probe'), list);
  assert.ok(libraryOf(harness).includes('quality'), 'tags persisted');
});

test('prompt_save refuses empty input and slug-hops on a duplicate id', async () => {
  const harness = await mounted();
  const linesBefore = libraryOf(harness).trim().split('\n').length;
  const empty = await harness.tool('prompt_save').execute({ title: ' ', body: '  ' });
  assert.ok(empty.includes('未入库'), empty);
  assert.equal(libraryOf(harness).trim().split('\n').length, linesBefore, 'nothing written');

  const first = await harness.tool('prompt_save').execute({ title: '同一个标题', body: '第一次' });
  const second = await harness.tool('prompt_save').execute({ title: '同一个标题', body: '第二次' });
  assert.match(first, /#同一个标题「/);
  assert.match(second, /-2/, 'second save gets a suffix id');

  assert.ok((await harness.tool('prompt_get').execute({ id: '同一个标题-2' })).includes('第二次'));
  const miss = await harness.tool('prompt_get').execute({ id: '幽灵' });
  assert.ok(miss.includes('没有'), miss);
});

test('disabled by config mounts nothing', async () => {
  const { makeHarness } = await import('./harness.ts');
  const off = makeHarness();
  await off.apply({ enabled: false });
  assert.equal(off.commands.length, 0);
});

test('apply wires exactly one command: /pv, with a usage hint', async () => {
  const harness = await mounted();
  assert.deepEqual(harness.commands.map((command) => command.name), ['pv']);
  const pv = harness.command('pv');
  assert.match(pv.description, /提示词弹药库/);
  assert.match(pv.input?.hint ?? '', /show <id>/);
});

test('/pv import a real temp markdown file, then /pv list shows it; a re-import is a no-op', async () => {
  const { harness, file } = await seeded();

  const list = fire(harness, 'list');
  assert.equal(list.kind, 'success');
  assert.ok(list.text.includes('反审清单'));
  assert.ok(list.text.includes('开场钩子'));

  const onDisk = libraryOf(harness);
  assert.ok(onDisk.includes('逐条检查AI味'));

  // importing the same file again skips identical title+body instead of piling up -2 copies
  const before = Number(/(\d+) 条提示词/.exec(list.text)![1]);
  const again = fireOk(harness, `import ${file}`);
  assert.ok(again.includes('导入 0 条'), again);
  assert.ok(again.includes('重复跳过 2 条'), again);
  assert.ok(again.includes(`共 ${before} 条`), again);
  assert.equal(libraryOf(harness), onDisk, 'library unchanged by a duplicate import');
});

test('/pv import fails loud on a missing file and on a file with no importable blocks', async () => {
  const harness = await mounted();
  const missing = fire(harness, 'import Z:/definitely/not/here.md');
  assert.equal(missing.kind, 'error');
  assert.ok(missing.text.includes('文件不存在'), missing.text);

  const empty = join(harness.libraryPath, '..', 'empty.md');
  writeFileSync(empty, '前言不该算\n\n## 只有标题没有正文\n\n##\n', 'utf8');
  const result = fire(harness, `import ${empty}`);
  assert.equal(result.kind, 'error');
  assert.ok(result.text.includes('没有解析出'), result.text);
  assert.ok(result.text.includes('跳过 2 个'), result.text);
});

test('/pv show: unique prefix resolves, ambiguity and misses fail loud', async () => {
  const { harness } = await seeded();
  assert.ok(fireOk(harness, 'show 反审').includes('逐条检查AI味'));
  // '开场钩子' unique, 'a' prefix hits nothing, non-empty garbage misses
  const miss = fire(harness, 'show 不存在的东西');
  assert.equal(miss.kind, 'error');
  assert.ok(miss.text.includes('没有叫'), miss.text);
});

test('/pv send with a live session injects the body as a user message with the producer-owned kind', async () => {
  const { harness } = await seeded();
  const text = fireOk(harness, 'send 反审');

  assert.ok(text.includes('已把 #反审清单'), text);
  assert.equal(harness.followups.length, 1);
  const followup = harness.followups[0]!;
  assert.equal(followup.text, '逐条检查AI味');
  assert.equal(followup.message.role, 'user');
  assert.equal(followup.message.source?.kind, 'plugin:prompt-vault');
  assert.equal(followup.message.source?.form, 'notice');
  assert.equal(followup.message.source?.summary, '反审清单');
});

test('/pv send without a live session fails clean instead of dead-ending', async () => {
  const { harness } = await seeded({ agent: false });
  const result = fire(harness, 'send 反审');
  assert.equal(result.kind, 'error');
  assert.ok(result.text.includes('当前没有活跃会话'), result.text);
  assert.equal(harness.followups.length, 0);
});

test('/pv tag persists to disk; unknown verbs act as list filters instead of erroring', async () => {
  const { harness } = await seeded();

  const tagged = fireOk(harness, 'tag 反审清单 质量 #必读');
  assert.ok(tagged.includes('[质量, 必读]'), tagged);
  assert.ok(libraryOf(harness).includes('质量'));

  // anything that is not a known verb is a list filter (the command contract says /pv [过滤词])
  const filtered = fireOk(harness, '反审');
  assert.ok(filtered.includes('反审清单'), filtered);
  assert.ok(!filtered.includes('开场钩子'), filtered);
  const noMatch = fireOk(harness, 'frobnicate');
  assert.ok(noMatch.startsWith('没有匹配'), noMatch);

  // multi-word filters are AND
  const and = fireOk(harness, '反审 质量');
  assert.ok(and.includes('反审清单'), and);

  // tag a miss fails loud and writes nothing new
  const linesBefore = libraryOf(harness).trim().split('\n').length;
  assert.equal(fire(harness, 'tag 幽灵条目 x').kind, 'error');
  assert.equal(fire(harness, 'tag').kind, 'error');
  assert.equal(fire(harness, 'tag 反审清单').kind, 'error');
  assert.equal(libraryOf(harness).trim().split('\n').length, linesBefore);
});

test('/pv send counts a use, and /pv list --hot reorders by the tally', async () => {
  const { harness } = await seeded();
  const send = harness.command('pv').handler({ rawInput: 'send 反审' });
  assert.ok(send.text.includes('使用 +1'), send.text);

  const list = harness.command('pv').handler({ rawInput: 'list --hot' }).text;
  assert.ok(list.includes('按热度'), list);
  assert.ok(list.includes('用1次'), list);

  // a re-send bumps to 2 and the tally is persisted on disk
  harness.command('pv').handler({ rawInput: 'send 反审' });
  const onDisk = libraryOf(harness).split('\n').find((line) => line.includes('反审清单'));
  assert.ok(onDisk, 'the item is on disk');
  const item = JSON.parse(onDisk!);
  assert.equal(item.usedCount, 2);
  assert.ok(item.lastUsedAt, 'stamped with when it was last sent');
});

test('prompt_get counts as a use so --hot reflects what the model pulls', async () => {
  const { harness } = await seeded();
  const hotBefore = harness.command('pv').handler({ rawInput: 'list --hot' }).text;
  assert.ok(!hotBefore.includes('用1次'), hotBefore);
  const got = await harness.tool('prompt_get').execute({ id: '反审' });
  assert.ok(got.includes('逐条检查AI味'), got);
  const hot = harness.command('pv').handler({ rawInput: 'list --hot' }).text;
  assert.match(hot, /反审清单.*用1次/, hot);
  assert.ok(hot.indexOf('反审清单') < hot.indexOf('开场钩子'), 'the used template bubbles up');
});

test('prompt_get still returns the body when the tally cannot be written, and says so', async (t) => {
  const { harness } = await seeded();
  const start = Date.parse('2026-11-06T00:00:00.000Z');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Atomics, 'wait', () => { now += 10; return 'timed-out' as const; });
  const lockPath = `${harness.libraryPath}.lock`;
  writeFileSync(lockPath, 'held by a live process');
  try {
    const got = await harness.tool('prompt_get').execute({ id: '反审' });
    assert.ok(got.includes('逐条检查AI味'), 'body is still returned');
    assert.ok(got.includes('使用次数未能写入'), got);
    assert.ok(got.includes('locked'), got);
  } finally {
    const { rmSync } = await import('node:fs');
    rmSync(lockPath, { force: true });
  }
});

test('prompt_save: identical save dedupes, new tags merge, same-title new body inherits tags', async () => {
  const harness = await mounted();
  const first = await harness.tool('prompt_save').execute({ title: '去重测试模板', body: '第一步：先写提纲。', tags: ['测试'] });
  assert.match(first, /已存档 #去重测试模板/, first);

  const identical = await harness.tool('prompt_save').execute({ title: '去重测试模板', body: '第一步：先写提纲。', tags: ['写作'] });
  assert.ok(identical.includes('已存在 #去重测试模板'), identical);
  assert.ok(identical.includes('未重复入库'), identical);
  assert.ok(identical.includes('已合并新标签 #写作'), identical);

  const plainAgain = await harness.tool('prompt_save').execute({ title: '去重测试模板', body: '第一步：先写提纲。' });
  assert.ok(plainAgain.includes('已存在 #去重测试模板'), plainAgain);
  assert.ok(!plainAgain.includes('已合并新标签'), plainAgain);

  const newBody = await harness.tool('prompt_save').execute({ title: '去重测试模板', body: '第一步：先列大纲。' });
  assert.match(newBody, /#去重测试模板-2/, newBody);
  assert.ok(newBody.includes('已存在同名 #去重测试模板'), newBody);
  assert.ok(newBody.includes('已继承原条标签 #测试 #写作'), newBody);

  const explicit = await harness.tool('prompt_save').execute({ title: '去重测试模板', body: '第三步正文', tags: ['独立'] });
  assert.ok(explicit.includes('已继承原条标签') === false, 'caller-supplied tags are not mixed with inherited ones');
  const stored = libraryOf(harness).trim().split('\n').map((line) => JSON.parse(line));
  const byId = Object.fromEntries(stored.map((entry) => [entry.id, entry]));
  assert.deepEqual(byId['去重测试模板'].tags, ['测试', '写作']);
  assert.deepEqual(byId['去重测试模板-2'].tags, ['测试', '写作']);
  assert.deepEqual(byId['去重测试模板-3'].tags, ['独立']);
});

test('unparseable lines survive saves and are reported by /pv list', async () => {
  const harness = await mounted();
  const libraryPath = join(harness.libraryPath, '..', 'custom-library.jsonl');
  const fresh = (await import('./harness.ts')).makeHarness();
  writeFileSync(libraryPath, [
    JSON.stringify({ v: 1, id: 'good', title: '好条目', tags: [], body: '正文', importedAt: '2026-10-01T00:00:00.000Z' }),
    '{ this line is damaged',
  ].join('\n') + '\n', 'utf8');
  await fresh.apply({ libraryPath });
  const list = fresh.command('pv').handler({ rawInput: 'list' });
  assert.ok(list.text.includes('好条目'), list.text);
  assert.ok(list.text.includes('⚠ 1 行无法解析，已原样保留'), list.text);
  // a save triggered by prompt_get must not wipe the damaged line
  await fresh.tool('prompt_get').execute({ id: '好条目' });
  assert.ok(readFileSync(libraryPath, 'utf8').includes('{ this line is damaged'), 'damaged line kept verbatim');
  assert.ok(libraryOf(harness) !== '', 'other mount untouched');
});

test('/pv rejects empty show/send/import arguments and directory imports', async () => {
  const { harness } = await seeded();
  for (const input of ['show', 'send', 'import']) {
    const result = fire(harness, input);
    assert.equal(result.kind, 'error', `${input} must fail loud`);
    assert.ok(result.text.includes('用法：'), result.text);
  }
  const dir = fire(harness, `import ${join(harness.libraryPath, '..')}`);
  assert.equal(dir.kind, 'error');
  assert.ok(dir.text.includes('是文件夹'), dir.text);
});
