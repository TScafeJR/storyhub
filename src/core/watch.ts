import { existsSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';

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
export function watchTree(root: string, onEvent: (event: TreeEvent, abs: string) => void, ignored: (abs: string) => boolean, recursive = process.platform === 'darwin' || process.platform === 'win32'): TreeWatcher {
    return recursive ? watchRecursive(root, onEvent, ignored) : watchByDirectory(root, onEvent, ignored);
}

function kindOf(abs: string, existed: boolean | undefined): TreeEvent {
    try {
        const st = statSync(abs);
        return st.isDirectory() ? 'addDir' : existed ? 'change' : 'add';
    } catch {
        return 'unlink';
    }
}

function watchRecursive(root: string, onEvent: (event: TreeEvent, abs: string) => void, ignored: (abs: string) => boolean): TreeWatcher {
    let w: FSWatcher | null = null;
    try {
        w = watch(root, { recursive: true }, (event, file) => {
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

function watchByDirectory(root: string, onEvent: (event: TreeEvent, abs: string) => void, ignored: (abs: string) => boolean): TreeWatcher {
    const dirs = new Map<string, FSWatcher>();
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
            const w = watch(dir, (_event, name) => {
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
