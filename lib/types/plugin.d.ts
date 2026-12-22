/**
 * dsh wiring for prompt-vault. Storage is a JSONL file the plugin owns
 * (~/.dsh/prompt-vault/library.jsonl) — same philosophy as the sidecar family.
 * Sending rides the official cookbook's verified UI-plugin surface:
 * ctx.agents.get(...).followup(createUserMessage(...)).
 */
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { slugify, type PromptItem } from './library.ts';
export declare const name = "prompt-vault";
export declare const inject: string[];
export interface Config {
    enabled: boolean;
    libraryPath?: string;
}
export declare const Config: Schema<Schemastery.ObjectS<NoInfer<{
    enabled: Schema<boolean, boolean, "defined">;
    libraryPath: Schema<string, string, "plain">;
}>>, Schemastery.ObjectT<NoInfer<{
    enabled: Schema<boolean, boolean, "defined">;
    libraryPath: Schema<string, string, "plain">;
}>>, "plain">;
export declare function expandHome(path: string): string;
export declare const LOCK_TIMEOUT_MS = 4000;
export declare const LOCK_STALE_MS = 5000;
/** Exclusive-create advisory lock, the pinboard family's mutate pattern: spin
 * until the deadline, take over a stale older than LOCK_STALE_MS. Never
 * "proceed unlocked" — a lock that cannot be acquired or cannot be created
 * fails the operation instead of silently losing other writers' data. */
export declare function acquireLock(lockPath: string): boolean;
export declare class LibraryStore {
    readonly path: string;
    /** set by apply() so lock degradation is visible in the plugin log */
    warn?: (message: string) => void;
    constructor(libraryPath: string | undefined);
    load(): PromptItem[];
    save(items: PromptItem[]): void;
    /** Unparseable-line count, so the UI can warn instead of hiding the loss. */
    skippedCount(): number;
    /** The one write path: load-modify-write under the advisory lock, per family
     * convention (pinboard FactStore/PinStore), so concurrent processes each
     * keep their line. A busy lock fails the call — no unlocked write. */
    mutate<T>(fn: (view: {
        load(): PromptItem[];
        save(items: PromptItem[]): void;
    }) => T): T;
}
export declare function apply(ctx: Context, config: Config): void;
export { slugify };
//# sourceMappingURL=plugin.d.ts.map