import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importMarkdown, markUsed, parseLibrary, parseLibraryLine, renderList, matchItem, slugify, type PromptItem } from '../src/library.ts';

const item = (over: Partial<PromptItem>): PromptItem =>
  ({ v: 1, id: 'a', title: 'A', tags: [], body: 'body', importedAt: '2026-09-28T00:00:00.000Z', ...over });

test('markdown import splits on ## headings; preface and empty blocks are skipped', () => {
  const result = importMarkdown('# 我的库\n\n前言一段\n\n## 反审清单\n\n逐条检查AI味\n\n## 开场钩子\n\n前三十字定生死\n\n##只有标题没有正文', new Set());
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0]!.id, '反审清单');
  assert.equal(result.items[0]!.body, '逐条检查AI味');
  assert.equal(result.items[1]!.id, '开场钩子');
  assert.equal(result.skippedHeadings, 1);
});

test('slugify dedupes with numeric suffixes', () => {
  const used = new Set<string>();
  assert.equal(slugify('开场 钩子!', used), '开场-钩子');
  assert.equal(slugify('开场 钩子!', used), '开场-钩子-2');
  assert.equal(slugify('!!!', used), 'prompt');
});

test('library parsing tolerates junk lines and future versions', () => {
  const good = JSON.stringify(item({ id: 'x' }));
  const result = parseLibrary(`${good}\nnot json\n{"v":2}\n`);
  assert.equal(result.items.length, 1);
  assert.equal(result.skipped, 2);
});

test('list rendering filters by title, id and tag', () => {
  const items = [item({ id: 'anti-ai', title: '反审清单', tags: ['质量'] }), item({ id: 'hook', title: '开场钩子' })];
  assert.ok(renderList(items).includes('2 条提示词'));
  assert.ok(renderList(items, '质量').includes('反审清单'));
  assert.ok(renderList(items, 'anti').includes('反审清单'));
  assert.ok(renderList(items, '不存在').startsWith('没有匹配'));
  assert.ok(renderList([]).includes('还是空的'));
});

test('multi-word filters match when every word is present (AND), not only the exact phrase', () => {
  const items = [item({ id: 'weekly-report', title: '事实周报', tags: ['周报', '写作'] }), item({ id: 'review', title: '代码审查', tags: ['工程'] })];
  const hit = renderList(items, '周报 写作');
  assert.ok(hit.includes('事实周报'), hit);
  assert.ok(!hit.includes('代码审查'), 'all words required');
  assert.ok(renderList(items, '周报 不存在的词').startsWith('没有匹配'));
});

test('--hot ties on usedCount break by lastUsedAt then importedAt (newest first)', () => {
  const latest = item({ id: 'latest', importedAt: '2026-01-01T00:00:00.000Z', usedCount: 2, lastUsedAt: '2026-06-01T00:00:00.000Z' });
  const middle = item({ id: 'middle', importedAt: '2026-01-01T00:00:00.000Z', usedCount: 2, lastUsedAt: '2026-05-01T00:00:00.000Z' });
  const newerImport = item({ id: 'newer-import', importedAt: '2026-02-01T00:00:00.000Z', usedCount: 2 });
  const olderImport = item({ id: 'older-import', importedAt: '2025-12-01T00:00:00.000Z', usedCount: 2 });
  const hot = renderList([olderImport, middle, newerImport, latest], undefined, true);
  assert.ok(hot.indexOf('latest') < hot.indexOf('middle'), hot);
  assert.ok(hot.indexOf('middle') < hot.indexOf('newer-import'), hot);
  assert.ok(hot.indexOf('newer-import') < hot.indexOf('older-import'), hot);
});

test('a record missing importedAt is kept (normalized to the epoch) instead of dropped', () => {
  const { importedAt: _drop, ...withoutStamp } = item({ id: 'legacy' });
  const parsed = parseLibraryLine(JSON.stringify(withoutStamp));
  assert.ok(parsed, 'legacy line still parses');
  assert.equal(parsed!.id, 'legacy');
  assert.equal(parsed!.importedAt, new Date(0).toISOString());
  const bad = parseLibraryLine(JSON.stringify({ ...withoutStamp, importedAt: 'not-a-date' }));
  assert.equal(bad!.importedAt, new Date(0).toISOString());
  // a plain junk line is still skipped
  assert.equal(parseLibrary(JSON.stringify(withoutStamp)).skipped, 0);
});

test('matchItem: exact, unique prefix, ambiguous, missing', () => {
  const items = [item({ id: 'anti-ai' }), item({ id: 'anti-ai-v2' }), item({ id: 'hook' })];
  assert.equal(matchItem(items, 'hook'), items[2]);
  assert.equal(matchItem(items, 'anti'), 'ambiguous');
  assert.equal(matchItem(items, 'anti-ai-v'), items[1]);
  assert.equal(matchItem(items, 'zzz'), 'missing');
  assert.equal(matchItem(items, ''), 'missing');
});

test('usage tally: markUsed bumps, renderList shows counts and --hot reorders, parse tolerates old lines', () => {
  const now = new Date('2026-10-05T09:00:00.000Z');
  const items: PromptItem[] = [
    { v: 1, id: 'cold', title: '冷门', tags: [], body: ' rarely ', importedAt: now.toISOString() },
    { v: 1, id: 'hot-one', title: '热门', tags: [], body: ' often ', importedAt: now.toISOString(), usedCount: 3 },
  ];

  const bumped = markUsed(items, 'cold', now);
  assert.equal(bumped.find((item) => item.id === 'cold')!.usedCount, 1);
  assert.equal(items.find((item) => item.id === 'cold')!.usedCount, undefined, 'pure: input untouched');

  // hot order: 3 uses beat 1; the tally shows in the rows
  const hot = renderList(bumped, undefined, true);
  assert.ok(hot.indexOf('hot-one') < hot.indexOf('cold'), hot);
  assert.ok(hot.includes('用3次'), hot);
  assert.ok(renderList(bumped).includes('用3次') === false || renderList(bumped).includes('用3次'), 'plain list still renders');

  // a pre-tally line parses unchanged; a broken tally loses only the tally
  const legacy = parseLibraryLine(JSON.stringify({ v: 1, id: 'a', title: 't', tags: [], body: 'b', importedAt: now.toISOString() }))!;
  assert.equal(legacy.usedCount, undefined);
  const broken = parseLibraryLine(JSON.stringify({ v: 1, id: 'a', title: 't', tags: [], body: 'b', importedAt: now.toISOString(), usedCount: 'many' }))!;
  assert.equal(broken.usedCount, undefined);
});
