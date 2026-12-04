import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { gitTry } from './git.js';
import { blobOid, type SpecCache } from './graph.js';
import type { ChangeKind } from './types.js';

/**
 * Answers the git questions storyhub asks on every edit without starting a git process per
 * question. Starting processes is what made git expensive with many agents: each one blocks the
 * server while it is created and costs several milliseconds of CPU before git does any work.
 */

interface Waiter {
    resolve: (v: { type: string; content: Buffer } | null) => void;
    reject: (err: Error) => void;
}

/** One long-running `git cat-file --batch`: reads objects by id, one round trip each. */
export class CatFile {
    private proc: ChildProcessWithoutNullStreams | null = null;
    private waiting: Waiter[] = [];
    private buf: Buffer = Buffer.alloc(0);

    constructor(private cwd: string) {}

    private start(): ChildProcessWithoutNullStreams {
        const proc = spawn('git', ['cat-file', '--batch'], { cwd: this.cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
        proc.stdout.on('data', (d: Buffer) => {
            this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
            this.parse();
        });
        const fail = () => {
            if (this.proc === proc) this.proc = null;
            this.buf = Buffer.alloc(0);
            for (const w of this.waiting.splice(0)) w.reject(new Error('git cat-file exited'));
        };
        proc.on('exit', fail);
        proc.on('error', fail);
        proc.stdin.on('error', fail);
        proc.stderr.resume();
        // an idle helper must never keep the process alive
        proc.unref();
        (proc.stdout as unknown as { unref?: () => void }).unref?.();
        (proc.stdin as unknown as { unref?: () => void }).unref?.();
        (proc.stderr as unknown as { unref?: () => void }).unref?.();
        return proc;
    }

    private parse(): void {
        while (this.waiting.length) {
            const nl = this.buf.indexOf(10);
            if (nl === -1) return;
            const header = this.buf.subarray(0, nl).toString('utf8');
            if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
                this.buf = this.buf.subarray(nl + 1);
                this.waiting.shift()!.resolve(null);
                continue;
            }
            const [, type, size] = header.split(' ');
            const len = Number(size);
            if (this.buf.length < nl + 1 + len + 1) return;
            const content = this.buf.subarray(nl + 1, nl + 1 + len);
            this.buf = this.buf.subarray(nl + 1 + len + 1);
            this.waiting.shift()!.resolve({ type, content: Buffer.from(content) });
        }
    }

    read(rev: string): Promise<{ type: string; content: Buffer } | null> {
        if (!/^[0-9a-f]{4,64}$/i.test(rev)) return Promise.resolve(null);
        return new Promise((resolve, reject) => {
            const proc = (this.proc ??= this.start());
            // an answer that never comes (a wedged git) fails every request waiting on this process
            const timer = setTimeout(() => {
                if (this.proc === proc) this.proc = null;
                proc.kill();
                this.buf = Buffer.alloc(0);
                for (const w of this.waiting.splice(0)) w.reject(new Error('git cat-file timed out'));
            }, 10_000);
            timer.unref();
            const done = () => clearTimeout(timer);
            this.waiting.push({
                resolve: v => (done(), resolve(v)),
                reject: e => (done(), reject(e))
            });
            proc.stdin.write(`${rev}\n`);
        });
    }

    /** A commit's parents, or null when it cannot be read. */
    async parents(commit: string): Promise<string[] | null> {
        try {
            const obj = await this.read(commit);
            if (!obj || obj.type !== 'commit') return null;
            const out: string[] = [];
            for (const line of obj.content.toString('utf8').split('\n')) {
                if (!line) break; // headers end at the first blank line
                if (line.startsWith('parent ')) out.push(line.slice(7).trim());
            }
            return out;
        } catch {
            return null;
        }
    }

    close(): void {
        this.proc?.kill();
        this.proc = null;
    }
}

export interface TreeEntry {
    mode: string;
    oid: string;
}

/** `git ls-tree -r` of a commit: path → mode and blob id. */
export async function readTree(cwd: string, commit: string): Promise<Map<string, TreeEntry> | null> {
    const out = await gitTry(cwd, ['ls-tree', '-r', '-z', '--full-tree', commit]);
    if (out === null) return null;
    const tree = new Map<string, TreeEntry>();
    for (const record of out.split('\0')) {
        if (!record) continue;
        const tab = record.indexOf('\t');
        const [mode, type, oid] = record.slice(0, tab).split(' ');
        if (type === 'blob') tree.set(record.slice(tab + 1), { mode, oid });
    }
    return tree;
}

/** Attributes that make git's view of a file differ from its bytes on disk. */
const CONTENT_ATTRIBUTES = /(^|\s)(-?text|eol|crlf|filter|ident|working-tree-encoding)(=|\s|$)/m;

/**
 * Says whether one file differs from a branch's merge base the way `git diff --name-status <base>`
 * would, without running git for the common case: a file in the base tree changed when its blob
 * id (or executable bit) differs. Only a file that is not in the base tree needs git, to know
 * whether it is ignored; that answer is cached per worktree and path.
 *
 * It switches itself off (`enabled` false) where file bytes and git's blobs can legitimately
 * differ: line-ending conversion, clean/smudge filters and the like. Callers then fall back to
 * running git.
 */
export class ChangeDetector {
    enabled = false;
    private fileMode = true;
    private trees = new Map<string, Promise<Map<string, TreeEntry> | null>>();
    private visible = new Map<string, Promise<boolean>>();

    constructor(
        private root: string,
        private specs: SpecCache
    ) {}

    /** Reads the settings that decide whether the fast path is safe. `trackedFiles` lists the hub's files. */
    async init(trackedFiles: readonly string[]): Promise<void> {
        const [autocrlf, fileMode] = await Promise.all([gitTry(this.root, ['config', '--get', 'core.autocrlf']), gitTry(this.root, ['config', '--bool', '--get', 'core.filemode'])]);
        this.fileMode = fileMode?.trim() !== 'false';
        let safe = !autocrlf || autocrlf.trim() === 'false';
        for (const rel of trackedFiles) {
            if (!safe) break;
            if (rel === '.gitattributes' || rel.endsWith('/.gitattributes')) {
                const text = await readFile(join(this.root, rel), 'utf8').catch(() => '');
                if (CONTENT_ATTRIBUTES.test(text.replace(/#.*$/gm, ''))) safe = false;
            }
        }
        this.enabled = safe;
    }

    private tree(base: string): Promise<Map<string, TreeEntry> | null> {
        let hit = this.trees.get(base);
        if (!hit) {
            // branches usually share a few bases; keep the most recent ones
            if (this.trees.size >= 16) this.trees.delete(this.trees.keys().next().value!);
            hit = readTree(this.root, base);
            this.trees.set(base, hit);
        }
        return hit;
    }

    /** Whether git lists a file that is not in the base tree: tracked, or untracked and not ignored. */
    private isVisible(worktree: string, rel: string): Promise<boolean> {
        const key = `${worktree}\0${rel}`;
        let hit = this.visible.get(key);
        if (!hit) {
            hit = gitTry(worktree, ['ls-files', '-c', '-o', '--exclude-standard', '-z', '--', `:(literal)${rel}`]).then(out => !!out && out.length > 0);
            this.visible.set(key, hit);
        }
        return hit;
    }

    /** Forgets cached ignore answers (for one worktree, or all), after ignore rules changed. */
    forgetVisible(worktree?: string): void {
        if (!worktree) return void this.visible.clear();
        for (const key of this.visible.keys()) if (key.startsWith(`${worktree}\0`)) this.visible.delete(key);
    }

    /**
     * How `rel` in `worktree` differs from `base`: 'A', 'M', 'D', or null when it does not. Throws
     * when it cannot tell (the caller runs git instead).
     */
    async classify(worktree: string, base: string, rel: string): Promise<ChangeKind | null> {
        const tree = await this.tree(base);
        if (!tree) throw new Error(`cannot read the tree of ${base}`);
        const entry = tree.get(rel);
        const abs = join(worktree, rel);
        let st;
        try {
            st = await lstat(abs);
        } catch {
            return entry ? 'D' : null;
        }
        if (st.isDirectory()) throw new Error(`${rel} is a directory`);
        if (!entry) return (await this.isVisible(worktree, rel)) ? 'A' : null;
        let oid: string | null;
        let mode: string;
        if (st.isSymbolicLink()) {
            oid = blobOid(Buffer.from(await readlink(abs)));
            mode = '120000';
        } else {
            oid = await this.specs.oid(abs);
            mode = st.mode & 0o111 ? '100755' : '100644';
        }
        if (oid === null) return 'D';
        const modeChanged = this.fileMode && entry.mode !== mode && entry.mode !== '160000';
        return oid !== entry.oid || modeChanged ? 'M' : null;
    }
}
