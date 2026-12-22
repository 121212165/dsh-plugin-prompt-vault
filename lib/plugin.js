import Schema from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { brandString } from '@deepseek-ai/dsh-brand';
import { importMarkdown, markUsed, parseLibrary, parseLibraryLine, renderList, renderBody, matchItem, slugify } from './library.js';
export const name = 'prompt-vault';
export const inject = ['commands', 'llm', 'agents', 'tools'];
export const Config = Schema.object({
    enabled: Schema.boolean().default(true),
    libraryPath: Schema.string(),
});
export function expandHome(path) {
    if (path === '~')
        return homedir();
    if (path.startsWith('~/') || path.startsWith('~\\'))
        return join(homedir(), path.slice(2));
    return path;
}
export const LOCK_TIMEOUT_MS = 4000;
export const LOCK_STALE_MS = 5000;
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function isMissingEntry(error) {
    const code = error?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
}
/** Validate that the library target is a file (or missing) and that no existing
 * ancestor blocks directory creation. Throws readable errors instead of raw
 * EISDIR/ENOTDIR/EEXIST leaking from fs calls. */
function ensureUsableLibraryPath(filePath) {
    try {
        const st = statSync(filePath);
        if (!st.isFile())
            throw new Error(`libraryPath 不是文件: ${filePath}`);
        return;
    }
    catch (error) {
        if (!isMissingEntry(error))
            throw error;
    }
    let dir = dirname(filePath);
    for (;;) {
        try {
            const st = statSync(dir);
            if (!st.isDirectory())
                throw new Error(`libraryPath 路径被文件占用: ${dir}`);
            return;
        }
        catch (error) {
            if (!isMissingEntry(error))
                throw error;
            const parent = dirname(dir);
            if (parent === dir)
                return;
            dir = parent;
        }
    }
}
/** Read the library, retrying briefly if it is transiently missing.
 * On Windows a concurrent temp+rename makes the path vanish for a few ms; a
 * reader that hits that window must not fail with ENOENT. */
function readTextRetry(path) {
    for (let attempt = 0;; attempt++) {
        try {
            return readFileSync(path, 'utf8');
        }
        catch (error) {
            if (error?.code === 'ENOENT' && attempt < 5) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
                continue;
            }
            throw error;
        }
    }
}
/** Exclusive-create advisory lock, the pinboard family's mutate pattern: spin
 * until the deadline, take over a stale older than LOCK_STALE_MS. Never
 * "proceed unlocked" — a lock that cannot be acquired or cannot be created
 * fails the operation instead of silently losing other writers' data. */
export function acquireLock(lockPath) {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
        try {
            closeSync(openSync(lockPath, 'wx'));
            return true;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
            if (Date.now() >= deadline)
                return false;
            try {
                if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS)
                    unlinkSync(lockPath);
            }
            catch {
                // vanished or lost the takeover race — retry the create instead
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        }
    }
}
function releaseLock(lockPath) {
    try {
        unlinkSync(lockPath);
    }
    catch {
        // nothing to clean or a concurrent releaser got there first
    }
}
export class LibraryStore {
    path;
    /** set by apply() so lock degradation is visible in the plugin log */
    warn;
    constructor(libraryPath) {
        this.path = libraryPath ? expandHome(libraryPath) : join(homedir(), '.dsh', 'prompt-vault', 'library.jsonl');
    }
    load() {
        try {
            ensureUsableLibraryPath(this.path);
            return parseLibrary(readTextRetry(this.path)).items;
        }
        catch (error) {
            if (error?.code === 'ENOENT')
                return [];
            throw error;
        }
    }
    save(items) {
        // dirname() handles both separators and relative filenames where a raw
        // lastIndexOf(sep) would produce '' and crash mkdirSync.
        const dir = dirname(this.path);
        try {
            mkdirSync(dir, { recursive: true });
        }
        catch (error) {
            throw new Error(`无法创建提示词库目录（${dir}）：${errorMessage(error)}`);
        }
        ensureUsableLibraryPath(this.path);
        const lines = items.map((item) => JSON.stringify(item));
        // lines that fail to parse are still the user's data: append them verbatim
        // (byte-identical lines deduped) instead of dropping them on rewrite
        let existing;
        try {
            existing = readTextRetry(this.path);
        }
        catch (error) {
            if (error?.code !== 'ENOENT')
                throw error;
        }
        if (existing !== undefined) {
            const known = new Set(lines);
            for (const raw of existing.split(/\r?\n/)) {
                if (!raw.trim() || known.has(raw) || parseLibraryLine(raw))
                    continue;
                known.add(raw);
                lines.push(raw);
            }
        }
        // temp+rename: a crash or a concurrent reader never sees a torn library
        const tmp = join(dir, `.library-${process.pid}-${Date.now()}.tmp`);
        writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
        try {
            renameSync(tmp, this.path);
        }
        catch (error) {
            try {
                unlinkSync(tmp);
            }
            catch {
                // temp cleanup is best-effort; preserve the original failure
            }
            throw error;
        }
    }
    /** Unparseable-line count, so the UI can warn instead of hiding the loss. */
    skippedCount() {
        try {
            ensureUsableLibraryPath(this.path);
            return parseLibrary(readTextRetry(this.path)).skipped;
        }
        catch (error) {
            if (error?.code === 'ENOENT')
                return 0;
            throw error;
        }
    }
    /** The one write path: load-modify-write under the advisory lock, per family
     * convention (pinboard FactStore/PinStore), so concurrent processes each
     * keep their line. A busy lock fails the call — no unlocked write. */
    mutate(fn) {
        const dir = dirname(this.path);
        try {
            mkdirSync(dir, { recursive: true });
        }
        catch (error) {
            throw new Error(`无法创建提示词库目录（${dir}）：${errorMessage(error)}`);
        }
        ensureUsableLibraryPath(this.path);
        const lockPath = `${this.path}.lock`;
        if (!acquireLock(lockPath))
            throw new Error(`prompt-vault: library is locked (${lockPath}) — change was NOT saved, please retry`);
        try {
            return fn({ load: () => this.load(), save: (items) => this.save(items) });
        }
        finally {
            releaseLock(lockPath);
        }
    }
}
export function apply(ctx, config) {
    const log = ctx.logger('prompt-vault');
    if (!config.enabled)
        return void log.info('disabled by config');
    const store = new LibraryStore(config.libraryPath);
    store.warn = (message) => log.warn(message);
    // Zero-config: an empty library seeds itself with the bundled starter set,
    // so /pv list is never an empty screen on first run. A blocked library path
    // must not crash plugin activation; commands/tools surface the read error.
    let seedNeeded = false;
    try {
        seedNeeded = store.load().length === 0;
    }
    catch (error) {
        log.warn(`library unavailable: ${errorMessage(error)}`);
    }
    if (seedNeeded) {
        try {
            const seedPath = new URL('../seed/seed-prompts.md', import.meta.url);
            const seedContent = readFileSync(seedPath, 'utf8');
            const seeded = importMarkdown(seedContent, new Set());
            if (seeded.items.length) {
                const now = new Date().toISOString();
                const library = seeded.items.map((item) => ({ v: 1, ...item, importedAt: now }));
                store.mutate((view) => view.save([...view.load(), ...library]));
                log.info(`seeded ${library.length} starter prompts`);
            }
        }
        catch (error) {
            log.warn(`seed skipped: ${String(error)}`);
        }
    }
    const items = () => store.load();
    ctx.commands.register({
        name: 'pv',
        description: '提示词弹药库：/pv [过滤词] 列表（加 --hot 按使用热度排序） · /pv show <id> · /pv send <id> · /pv import <markdown文件>',
        input: { hint: '[过滤词|--hot|show <id>|send <id>|import <file>]' },
        handler: ({ rawInput, agent: invokingAgent }) => {
            try {
                const input = String(rawInput ?? '').trim();
                const hot = /\s--hot\b|^--hot\b/.test(input);
                const cleaned = input.replace(/\s--hot\b|^--hot\b/, '').trim();
                const [verb, ...rest] = cleaned.split(/\s+/);
                const argument = rest.join(' ');
                // `/pv 周报` used to fail with 「看不懂 "周报"」. Anything that is not a
                // known verb is a list filter, exactly as the command contract says.
                const KNOWN = new Set(['list', 'show', 'send', 'import', 'tag']);
                if (!verb || verb === 'list' || !KNOWN.has(verb)) {
                    const filter = verb === 'list' ? (argument || undefined) : (cleaned || undefined);
                    // surface unparseable lines instead of silently skipping them
                    const list = renderList(items(), filter, hot);
                    const skipped = store.skippedCount();
                    return { kind: 'success', text: skipped ? `${list}\n⚠ ${skipped} 行无法解析，已原样保留（修好再操作，保存不会再抹掉）` : list };
                }
                if (verb === 'show') {
                    // empty target used to give 「没有叫  的提示词。」
                    if (!argument)
                        return { kind: 'error', text: '用法：/pv show <id>（先 /pv 看列表）' };
                    const match = matchItem(items(), argument);
                    if (match === 'missing')
                        return { kind: 'error', text: `没有叫 ${argument} 的提示词。/pv 先看列表。` };
                    if (match === 'ambiguous')
                        return { kind: 'error', text: `"${argument}" 匹配到多条，用更完整的 id。` };
                    return { kind: 'success', text: renderBody(match) };
                }
                if (verb === 'send') {
                    if (!argument)
                        return { kind: 'error', text: '用法：/pv send <id>（先 /pv 看列表）' };
                    const match = matchItem(items(), argument);
                    if (match === 'missing')
                        return { kind: 'error', text: `没有叫 ${argument} 的提示词。` };
                    if (match === 'ambiguous')
                        return { kind: 'error', text: `"${argument}" 匹配到多条，用更完整的 id。` };
                    // the invocation already names the exact receiving agent; prefer it over
                    // a global session lookup, which sent templates to the oldest session
                    const session = ctx.agents?.get?.(brandString('client-session')) ?? undefined;
                    const agent = invokingAgent ?? session ?? (ctx.agents?.list?.() ?? [])[0];
                    if (!agent)
                        return { kind: 'error', text: '当前没有活跃会话可以注入。' };
                    agent.followup(createUserMessage({
                        // Session format v4 retired the {kind:'plugin', plugin:<name>} wrapper and
                        // throws on it, so this aborted the session the moment a template was
                        // sent. Producers own their kind as `plugin:<name>` — the shape the
                        // official v3->v4 producerKind() migrates to — which keeps the "the
                        // plugin injected this, the human did not type it" attribution.
                        // dsh-llm's source union predates that and is narrower than its runtime.
                        content: [{ type: 'text', text: match.body }],
                        source: { kind: `plugin:${name}`, form: 'notice', summary: match.title },
                    }));
                    let tallyNote = '';
                    try {
                        store.mutate((view) => view.save(markUsed(view.load(), match.id)));
                    }
                    catch (error) {
                        // the message is already injected; never throw and invite a retry
                        tallyNote = `（注：使用次数未能写入——${errorMessage(error)}）`;
                    }
                    return { kind: 'success', text: `已把 #${match.id}「${match.title}」作为用户消息注入会话 ${agent.session?.id ?? '(未知会话)'}${tallyNote || '（使用 +1）'}。` };
                }
                if (verb === 'import') {
                    const file = expandHome(argument);
                    if (!argument)
                        return { kind: 'error', text: '用法：/pv import <markdown文件>' };
                    let fileContent;
                    try {
                        if (statSync(file).isDirectory())
                            return { kind: 'error', text: `${file} 是文件夹，请给一个 .md 文件路径（如 /pv import ./prompts.md）。` };
                        fileContent = readFileSync(file, 'utf8');
                    }
                    catch (error) {
                        if (error?.code === 'ENOENT')
                            return { kind: 'error', text: `文件不存在: ${file}` };
                        return { kind: 'error', text: `读取导入文件失败（${file}）：${errorMessage(error)}` };
                    }
                    const used = new Set(items().map((item) => item.id));
                    const result = importMarkdown(fileContent, used);
                    if (!result.items.length)
                        return { kind: 'error', text: `没有解析出 "## 标题 + 正文" 的块（跳过 ${result.skippedHeadings} 个）。` };
                    const now = new Date().toISOString();
                    // id-only dedup let the same document be imported over and over; skip
                    // identical title+body too
                    let added = 0;
                    let duplicates = 0;
                    store.mutate((view) => {
                        const onDisk = view.load();
                        const used = new Set(onDisk.map((item) => item.id));
                        const seen = new Set(onDisk.map((item) => `${item.title}\u0000${item.body}`));
                        for (const item of result.items) {
                            const key = `${item.title}\u0000${item.body}`;
                            if (used.has(item.id) || seen.has(key)) {
                                duplicates++;
                                continue;
                            }
                            onDisk.push({ v: 1, ...item, importedAt: now });
                            used.add(item.id);
                            seen.add(key);
                            added++;
                        }
                        view.save(onDisk);
                    });
                    return { kind: 'success', text: `导入 ${added} 条（重复跳过 ${duplicates} 条 · 空块 ${result.skippedHeadings} 个），弹药库共 ${items().length} 条。` };
                }
                if (verb === 'tag') {
                    const [id, ...tags] = rest;
                    // no id gave 「定位不到 undefined」; no tags was a silent no-op
                    if (!id)
                        return { kind: 'error', text: '用法：/pv tag <id> <标签...>（如 /pv tag 周报生成 周报）' };
                    const cleanTags = tags.map((tag) => tag.replace(/^#+/, '')).filter(Boolean);
                    if (!cleanTags.length)
                        return { kind: 'error', text: `用法：/pv tag <id> <标签...>：至少给一个标签（如 /pv tag ${id} 周报）。` };
                    const library = items();
                    const match = matchItem(library, id);
                    if (match === 'missing')
                        return { kind: 'error', text: `定位不到 ${id}：没有匹配的提示词，/pv 看列表。` };
                    if (match === 'ambiguous')
                        return { kind: 'error', text: `"${id}" 匹配到多条，用更完整的 id。` };
                    const fresh = [...new Set([...match.tags, ...cleanTags])];
                    store.mutate((view) => view.save(view.load().map((item) => (item.id === match.id ? { ...item, tags: fresh } : item))));
                    return { kind: 'success', text: renderBody({ ...match, tags: fresh }) };
                }
                return { kind: 'error', text: `看不懂 "${verb}"。用法：/pv [过滤词] · show <id> · send <id> · import <file> · tag <id> <tag...>` };
            }
            catch (error) {
                return { kind: 'error', text: `提示词库操作失败（libraryPath: ${store.path}）：${errorMessage(error)}` };
            }
        },
    });
    ctx.tools.register(defineTool({
        name: 'prompt_save',
        description: '把一条可复用的提示词存进提示词弹药库（跨会话，供 prompt_get 取回）。用户说"把这个提示词存档/复用"时用它。',
        parameters: {
            title: { type: 'string', required: true, description: '短标题，入库 id 由它生成' },
            body: { type: 'string', required: true, description: '提示词正文，可多行' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
        },
        output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
        },
        presentCall: () => ({ card: 'generic', title: '存提示词', kind: 'edit' }),
        presentResult: (_args, value) => ({
            card: 'generic',
            title: String(value).split('\n')[0].slice(0, 60),
            kind: 'edit',
            rawInput: value,
        }),
        async execute(args) {
            const title = String(args.title ?? '').replace(/\s+/g, ' ').trim();
            const body = String(args.body ?? '').trim();
            if (!title || !body)
                return '标题或正文为空，未入库。各给一句 title 和 body。';
            const tags = [...new Set((args.tags ?? []).map((tag) => String(tag).replace(/^#/, '').trim()).filter(Boolean))];
            let id = '';
            let outcome = { kind: 'added', sameTitle: null, mergedTags: [], inheritedTags: [] };
            try {
                store.mutate((view) => {
                    const library = view.load();
                    // Match the exact title+body anywhere in the library, not only the
                    // first entry sharing the title: once a same-title variant (`-2`)
                    // exists, re-saving that variant must dedupe against `-2` instead
                    // of minting `-3`, `-4`, ...
                    const sameTitle = library.find((item) => item.title === title);
                    const exact = library.find((item) => item.title === title && item.body === body);
                    if (exact) {
                        const added = tags.filter((tag) => !exact.tags.includes(tag));
                        if (added.length)
                            view.save(library.map((item) => (item.id === exact.id ? { ...item, tags: [...exact.tags, ...added] } : item)));
                        outcome = { kind: 'duplicate', item: exact, sameTitle: exact.id, mergedTags: added, inheritedTags: [] };
                        return;
                    }
                    // same-title/different-body save inherits the original entry's tags
                    // when the caller passed none (previously the `-2` had no tags)
                    const inheritedTags = tags.length === 0 && sameTitle?.tags?.length ? sameTitle.tags : [];
                    const finalTags = [...new Set([...tags, ...inheritedTags])];
                    id = slugify(title, new Set(library.map((item) => item.id)));
                    view.save([...library, { v: 1, id, title, tags: finalTags, body, importedAt: new Date().toISOString() }]);
                    outcome.sameTitle = sameTitle?.id ?? null;
                    outcome.inheritedTags = inheritedTags;
                });
            }
            catch (error) {
                return `保存提示词失败（libraryPath: ${store.path}）：${errorMessage(error)}`;
            }
            if (outcome.kind === 'duplicate') {
                const merged = outcome.mergedTags.length ? `，已合并新标签 ${outcome.mergedTags.map((tag) => `#${tag}`).join(' ')}` : '';
                return `已存在 #${outcome.item.id}「${title}」（标题和正文都相同，未重复入库${merged}）`;
            }
            const inherit = outcome.inheritedTags.length ? `，已继承原条标签 ${outcome.inheritedTags.map((tag) => `#${tag}`).join(' ')}` : '';
            const note = outcome.sameTitle ? `（已存在同名 #${outcome.sameTitle}，正文不同，本条另存为 #${id}${inherit}）` : '';
            return `已存档 #${id}「${title}」${note}（取回用 prompt_get ${id}）`;
        },
    }));
    ctx.tools.register(defineTool({
        name: 'prompt_get',
        description: '取回存档的提示词（id 或唯一前缀/子串定位）。拿到的是全文，直接按它执行或转给用户。',
        parameters: {
            id: { type: 'string', required: true, description: 'id、id 前缀或标题子串' },
        },
        output: {
            schema: { type: 'string' },
            render: (_args, value) => [{ type: 'text', text: value }],
        },
        presentCall: () => ({ card: 'generic', title: '取提示词', kind: 'search' }),
        presentResult: (_args, value) => ({
            card: 'generic',
            title: String(value).split('\n')[0].slice(0, 60),
            kind: 'search',
            rawInput: value,
        }),
        async execute(args) {
            let library;
            try {
                library = store.load();
            }
            catch (error) {
                return `读取提示词库失败（libraryPath: ${store.path}）：${errorMessage(error)}`;
            }
            const match = matchItem(library, String(args.id ?? ''));
            if (match === 'missing')
                return '没有这条提示词。用更完整的 id 或标题子串再取。';
            if (match === 'ambiguous')
                return '匹配到多条，用一个更长的唯一前缀。';
            // taking a template via prompt_get also counts as a use, so `--hot`
            // reflects what the model actually pulls, not only /pv send
            try {
                store.mutate((view) => view.save(markUsed(view.load(), match.id)));
            }
            catch (error) {
                // a busy/failed tally write must never block reading the template,
                // but it must not vanish silently either
                return `${renderBody(match)}\n\n（注：使用次数未能写入——${errorMessage(error)}）`;
            }
            return renderBody(match);
        },
    }));
    log.info(`mounted · ${store.path}`);
}
export { slugify };
//# sourceMappingURL=plugin.js.map