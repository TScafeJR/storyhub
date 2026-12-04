// Worker.postMessage (node:worker_threads) has no target origin; that rule is about window.postMessage.
/* oxlint-disable unicorn/require-post-message-target-origin */
import { existsSync, readdirSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

/** What storyhub needs of a file watch: fs.watch's callback, close and an error signal. */
export interface Watch {
    close(): void;
    on(event: 'error', listener: () => void): void;
}
export type WatchFn = (path: string, opts: { recursive: boolean }, listener: (event: string, file: string | null) => void) => Watch;

/** fs.watch in this thread. */
export const directWatch: WatchFn = (path, opts, listener) => {
    const w = watch(path, { recursive: opts.recursive }, (event, file) => listener(event, file == null ? null : String(file)));
    return { close: () => w.close(), on: (_event, fn) => void w.on('error', fn) };
};

export interface WatchHost {
    watch: WatchFn;
    /** Resolves once every watch asked for so far is in place. */
    flush(): Promise<void>;
    close(): void;
    readonly kind: 'thread' | 'worker';
}

// Runs in the worker: one fs.watch per request, events posted back.
const WORKER_CODE = `
const { parentPort } = require('node:worker_threads');
const { watch } = require('node:fs');
const ws = new Map();
parentPort.on('message', m => {
    if (m.op === 'watch') {
        try {
            const w = watch(m.path, { recursive: m.recursive }, (e, f) => parentPort.postMessage({ id: m.id, e, f: f == null ? null : String(f) }));
            w.on('error', () => {
                ws.delete(m.id);
                try { w.close(); } catch {}
                parentPort.postMessage({ id: m.id, error: true });
            });
            ws.set(m.id, w);
        } catch {
            parentPort.postMessage({ id: m.id, error: true });
        }
    } else if (m.op === 'close') {
        const w = ws.get(m.id);
        ws.delete(m.id);
        if (w) w.close();
    } else if (m.op === 'ping') parentPort.postMessage({ pong: m.n });
});
`;

/**
 * On macOS, every directory watch in a process shares one FSEvents stream, which libuv tears down
 * and recreates whenever any watch in the process is added or closed; events in between are lost.
 * Vite, Storybook and addons add and close watches all the time, so storyhub watches from a
 * worker thread, which gets a stream of its own.
 */
export function createWatchHost(useWorker = process.env.STORYHUB_WATCH_WORKER ? process.env.STORYHUB_WATCH_WORKER !== '0' : process.platform === 'darwin'): WatchHost {
    if (!useWorker) return { watch: directWatch, flush: () => Promise.resolve(), close() {}, kind: 'thread' };
    let worker: Worker | null = null;
    let closed = false;
    let next = 1;
    const subs = new Map<number, { path: string; recursive: boolean; listener: (event: string, file: string | null) => void; errors: Array<() => void> }>();
    const pings = new Map<number, () => void>();
    const start = () => {
        const w = new Worker(WORKER_CODE, { eval: true });
        w.unref();
        w.on('message', (m: { id?: number; e?: string; f?: string | null; error?: boolean; pong?: number }) => {
            if (m.pong !== undefined) {
                pings.get(m.pong)?.();
                pings.delete(m.pong);
                return;
            }
            const sub = m.id === undefined ? undefined : subs.get(m.id);
            if (!sub) return;
            if (m.error) {
                subs.delete(m.id!);
                for (const fn of sub.errors) fn();
            } else sub.listener(m.e!, m.f ?? null);
        });
        // a worker that dies is started again, with every watch it held
        w.on('exit', () => {
            if (closed || worker !== w) return;
            worker = start();
            for (const [id, sub] of subs) worker.postMessage({ op: 'watch', id, path: sub.path, recursive: sub.recursive });
            for (const [n] of pings) worker.postMessage({ op: 'ping', n });
        });
        w.on('error', () => {});
        return w;
    };
    return {
        kind: 'worker',
        watch(path, opts, listener) {
            if (closed) throw new Error('storyhub: watcher closed');
            worker ??= start();
            const id = next++;
            const sub = { path, recursive: opts.recursive, listener, errors: [] as Array<() => void> };
            subs.set(id, sub);
            worker.postMessage({ op: 'watch', id, path, recursive: opts.recursive });
            return {
                close() {
                    if (subs.delete(id)) worker?.postMessage({ op: 'close', id });
                },
                on(_event, fn) {
                    sub.errors.push(fn);
                }
            };
        },
        flush() {
            if (!worker || closed) return Promise.resolve();
            const n = next++;
            return new Promise<void>(resolve => {
                pings.set(n, resolve);
                worker!.postMessage({ op: 'ping', n });
            });
        },
        close() {
            closed = true;
            void worker?.terminate();
            worker = null;
            subs.clear();
            for (const resolve of pings.values()) resolve();
            pings.clear();
        }
    };
}

export type TreeEvent = 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';

export interface TreeWatcher {
    /** Open watch handles (one per directory on Linux, one per tree elsewhere). */
    readonly handles: number;
    close(): void;
}

/**
 * Watches a worktree for file changes, by directory rather than by file.
 *
 * macOS and Windows watch a whole tree natively with one handle (FSEvents, ReadDirectoryChangesW).
 * Linux has no recursive watch in the kernel, so each directory gets its own (inotify reports the
 * files inside it); directories that `ignored` rejects, like node_modules, are never entered.
 * Either way the cost follows the number of directories, not files, and nothing is kept per file.
 */
export function watchTree(
    root: string,
    onEvent: (event: TreeEvent, abs: string) => void,
    ignored: (abs: string) => boolean,
    recursive = process.platform === 'darwin' || process.platform === 'win32',
    watchFn: WatchFn = directWatch
): TreeWatcher {
    return recursive ? watchRecursive(root, onEvent, ignored, watchFn) : watchByDirectory(root, onEvent, ignored, watchFn);
}

function kindOf(abs: string, existed: boolean | undefined): TreeEvent {
    try {
        const st = statSync(abs);
        return st.isDirectory() ? 'addDir' : existed ? 'change' : 'add';
    } catch {
        return 'unlink';
    }
}

function watchRecursive(root: string, onEvent: (event: TreeEvent, abs: string) => void, ignored: (abs: string) => boolean, watchFn: WatchFn): TreeWatcher {
    let w: Watch | null = null;
    try {
        w = watchFn(root, { recursive: true }, (event, file) => {
            if (!file) return;
            const abs = join(root, String(file));
            if (ignored(abs)) return;
            // 'rename' covers create, delete and move; the file system says which
            onEvent(event === 'change' ? (existsSync(abs) ? 'change' : 'unlink') : kindOf(abs, false), abs);
        });
        w.on('error', () => {
            w?.close();
            w = null;
        });
    } catch {
        w = null;
    }
    return {
        get handles() {
            return w ? 1 : 0;
        },
        close() {
            w?.close();
            w = null;
        }
    };
}

function watchByDirectory(root: string, onEvent: (event: TreeEvent, abs: string) => void, ignored: (abs: string) => boolean, watchFn: WatchFn): TreeWatcher {
    const dirs = new Map<string, Watch>();
    let closed = false;

    /** Watches `dir` and everything below it; with `announce`, reports the files found as added. */
    const add = (dir: string, announce: boolean) => {
        if (closed || dirs.has(dir) || ignored(dir)) return;
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        try {
            const w = watchFn(dir, { recursive: false }, (_event, name) => {
                if (!name) return;
                const abs = join(dir, String(name));
                if (ignored(abs)) return;
                if (dirs.has(abs)) {
                    if (!existsSync(abs)) {
                        removeUnder(abs);
                        onEvent('unlinkDir', abs);
                    }
                    return;
                }
                const kind = kindOf(abs, true);
                if (kind === 'addDir') {
                    // files written into a new directory before its watch existed are announced
                    add(abs, true);
                    onEvent('addDir', abs);
                } else onEvent(kind, abs);
            });
            w.on('error', () => removeUnder(dir));
            dirs.set(dir, w);
        } catch {
            return;
        }
        for (const e of entries) {
            const abs = join(dir, e.name);
            if (e.isDirectory()) add(abs, announce);
            else if (announce && e.isFile() && !ignored(abs)) onEvent('add', abs);
        }
    };

    const removeUnder = (dir: string) => {
        const prefix = dir + (dir.endsWith('/') || dir.endsWith('\\') ? '' : dir.includes('\\') ? '\\' : '/');
        for (const [d, w] of dirs) {
            if (d === dir || d.startsWith(prefix)) {
                w.close();
                dirs.delete(d);
            }
        }
    };

    add(root, false);
    return {
        get handles() {
            return dirs.size;
        },
        close() {
            closed = true;
            for (const w of dirs.values()) w.close();
            dirs.clear();
        }
    };
}
