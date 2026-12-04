import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workingChanges } from '../../src/core/diff.js';
import { git } from '../../src/core/git.js';
import { CatFile, ChangeDetector } from '../../src/core/gitstore.js';
import { SpecCache } from '../../src/core/graph.js';
import { HeadReader } from '../../src/core/heads.js';
import { createWatchHost, directWatch, watchTree, type TreeEvent } from '../../src/core/watch.js';
// @ts-expect-error untyped fixture script
import { runGit } from '../fixtures/create-fixture.mjs';

const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
};

/** A hub with one commit and a worktree `wt` on branch `feat`. */
function makeRepo() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'storyhub-gs-')));
    const hub = join(dir, 'hub');
    write(join(hub, '.gitignore'), 'ignored/\n*.log\n');
    write(join(hub, 'src/a.ts'), 'export const a = 1;\n');
    write(join(hub, 'src/b.ts'), 'export const b = 1;\n');
    write(join(hub, 'src/run.sh'), 'echo hi\n');
    symlinkSync('a.ts', join(hub, 'src/link.ts'));
    runGit(hub, 'init', '-q', '-b', 'main');
    runGit(hub, 'add', '-A');
    runGit(hub, 'commit', '-q', '-m', 'init');
    const wt = join(dir, 'wt');
    runGit(hub, 'worktree', 'add', '-q', '-b', 'feat', wt);
    return { dir, hub, wt };
}

describe('ChangeDetector', () => {
    let repo: ReturnType<typeof makeRepo>;
    let detector: ChangeDetector;
    let base: string;

    beforeAll(async () => {
        repo = makeRepo();
        base = (await git(repo.hub, ['rev-parse', 'HEAD'])).trim();
        detector = new ChangeDetector(repo.hub, new SpecCache());
        await detector.init(['.gitignore', 'src/a.ts']);
    });

    it('agrees with git diff for every kind of change it handles', async () => {
        expect(detector.enabled).toBe(true);
        const { wt } = repo;
        write(join(wt, 'src/a.ts'), 'export const a = 2;\n'); // modified
        rmSync(join(wt, 'src/b.ts')); // deleted
        write(join(wt, 'src/new.ts'), 'export {};\n'); // untracked, visible
        write(join(wt, 'ignored/x.ts'), 'export {};\n'); // ignored directory
        write(join(wt, 'debug.log'), 'noise\n'); // ignored pattern
        chmodSync(join(wt, 'src/run.sh'), 0o755); // mode change
        rmSync(join(wt, 'src/link.ts'));
        symlinkSync('new.ts', join(wt, 'src/link.ts')); // retargeted symlink
        write(join(wt, 'src/staged.ts'), 'export {};\n');
        runGit(wt, 'add', 'src/staged.ts'); // tracked, not in the base
        const rels = ['src/a.ts', 'src/b.ts', 'src/new.ts', 'ignored/x.ts', 'debug.log', 'src/run.sh', 'src/link.ts', 'src/staged.ts', 'src/absent.ts', '.gitignore'];
        const fast = new Map<string, string>();
        for (const rel of rels) {
            const kind = await detector.classify(wt, base, rel);
            if (kind) fast.set(rel, kind);
        }
        const slow = new Map((await workingChanges(wt, base)).map(c => [c.rel, c.kind]));
        expect(Object.fromEntries(fast)).toEqual(Object.fromEntries(slow));
        // and back: a file restored to the base's content is no longer a change
        write(join(wt, 'src/a.ts'), 'export const a = 1;\n');
        expect(await detector.classify(wt, base, 'src/a.ts')).toBeNull();
    });

    it('turns itself off where git converts file contents', async () => {
        write(join(repo.hub, '.gitattributes'), '# comment: filter=lfs\n*.ts text eol=crlf\n');
        const d = new ChangeDetector(repo.hub, new SpecCache());
        await d.init(['.gitattributes']);
        expect(d.enabled).toBe(false);
        write(join(repo.hub, '.gitattributes'), '# only a comment: filter=lfs\n*.png binary-ish\n');
        await d.init(['.gitattributes']);
        expect(d.enabled).toBe(true);
        rmSync(join(repo.hub, '.gitattributes'));
    });
});

const rev = async (cwd: string) => (await git(cwd, ['rev-parse', 'HEAD'])).trim();

describe('HeadReader and CatFile', () => {
    let repo: ReturnType<typeof makeRepo>;
    let cat: CatFile;

    beforeAll(() => {
        repo = makeRepo();
        cat = new CatFile(repo.hub);
    });
    afterAll(() => cat.close());

    it('reads each worktree’s HEAD from loose refs, packed refs and detached heads', async () => {
        const reader = new HeadReader(join(repo.hub, '.git'));
        expect(await reader.read(repo.hub)).toEqual({ head: await rev(repo.hub), branch: 'main' });
        expect(await reader.read(repo.wt)).toEqual({ head: await rev(repo.wt), branch: 'feat' });
        runGit(repo.wt, 'commit', '-q', '--allow-empty', '-m', 'one');
        runGit(repo.hub, 'pack-refs', '--all');
        expect(await reader.read(repo.wt)).toEqual({ head: await rev(repo.wt), branch: 'feat' });
        runGit(repo.wt, 'commit', '-q', '--allow-empty', '-m', 'two'); // loose again, newer than packed
        expect(await reader.read(repo.wt)).toEqual({ head: await rev(repo.wt), branch: 'feat' });
        runGit(repo.wt, 'checkout', '-q', '--detach');
        expect(await reader.read(repo.wt)).toEqual({ head: await rev(repo.wt), branch: null });
        expect(await reader.read(join(repo.dir, 'nowhere'))).toBeNull();
    });

    it('reads commit parents through one long-running process', async () => {
        const head = (await git(repo.wt, ['rev-parse', 'HEAD'])).trim();
        const parent = (await git(repo.wt, ['rev-parse', 'HEAD~1'])).trim();
        const [a, b] = await Promise.all([cat.parents(head), cat.parents(parent)]);
        expect(a).toEqual([parent]);
        expect(b).toHaveLength(1);
        expect(await cat.parents('0'.repeat(40))).toBeNull();
        expect(await cat.parents('not-a-sha')).toBeNull();
    });
});

describe('watchTree', () => {
    // macOS and Windows watch recursively with one handle; Linux watches each directory. Both run here.
    for (const recursive of [true, false]) {
        it(`reports adds, changes and deletes ${recursive ? 'with one recursive watch' : 'with a watch per directory'}`, async () => {
            const root = realpathSync(mkdtempSync(join(tmpdir(), 'storyhub-w-')));
            write(join(root, 'src/a.ts'), '1');
            write(join(root, 'node_modules/pkg/index.js'), '1');
            const seen: Array<[TreeEvent, string]> = [];
            const w = watchTree(root, (e, abs) => seen.push([e, abs.slice(root.length + 1)]), abs => abs.includes('node_modules'), recursive);
            try {
                // per directory: root and src (node_modules is never entered)
                expect(w.handles).toBe(recursive ? 1 : 2);
                await new Promise(r => setTimeout(r, 100));
                const wait = async (pred: () => boolean) => {
                    const end = Date.now() + 5000;
                    while (!pred() && Date.now() < end) await new Promise(r => setTimeout(r, 20));
                    if (!pred()) throw new Error(`not seen; events: ${JSON.stringify(seen)}`);
                };
                const has = (e: TreeEvent, rel: string) => seen.some(([se, sr]) => se === e && sr === rel);
                write(join(root, 'src/a.ts'), '2');
                await wait(() => seen.some(([, r]) => r === 'src/a.ts'));
                // a new directory with a file written before its watch could exist
                write(join(root, 'src/deep/b.ts'), '1');
                await wait(() => seen.some(([, r]) => r === 'src/deep/b.ts'));
                expect(w.handles).toBe(recursive ? 1 : 3);
                rmSync(join(root, 'src/deep'), { recursive: true });
                await wait(() => has('unlinkDir', 'src/deep') || has('unlink', 'src/deep'));
                expect(w.handles).toBe(recursive ? 1 : 2);
                write(join(root, 'node_modules/pkg/index.js'), '2');
                await new Promise(r => setTimeout(r, 200));
                expect(seen.some(([, r]) => r.includes('node_modules'))).toBe(false);
            } finally {
                w.close();
            }
            expect(w.handles).toBe(0);
        });
    }
});

describe('WatchHost', () => {
    // macOS shares one FSEvents stream per thread and restarts it whenever a watch is added or
    // closed, losing events meanwhile; the worker's watches must not lose any to other code's churn
    it.runIf(process.platform === 'darwin')('reports every event while the rest of the process adds and closes watches', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'storyhub-host-')));
        mkdirSync(join(root, 'a'));
        for (let i = 0; i < 10; i++) mkdirSync(join(root, `b${i}`));
        const host = createWatchHost(true);
        const seen = new Set<string>();
        try {
            host.watch(join(root, 'a'), { recursive: true }, (_e, f) => f && seen.add(f));
            await host.flush();
            await new Promise(r => setTimeout(r, 300));
            const others: Array<{ close(): void }> = [];
            const churn = setInterval(() => {
                if (others.length > 5) others.shift()!.close();
                others.push(directWatch(join(root, `b${others.length % 10}`), { recursive: true }, () => {}));
            }, 10);
            for (let i = 0; i < 150; i++) {
                writeFileSync(join(root, 'a', `f${i}`), 'x');
                await new Promise(r => setTimeout(r, 4));
            }
            await new Promise(r => setTimeout(r, 1200));
            clearInterval(churn);
            for (const o of others) o.close();
            expect(150 - [...seen].filter(f => /^f\d+$/.test(f)).length).toBe(0);
        } finally {
            host.close();
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('git', () => {
    it('waits out a config lock held by another process instead of failing', async () => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'storyhub-lock-')));
        try {
            runGit(dir, 'init', '-q');
            await Promise.all(Array.from({ length: 20 }, (_, i) => git(dir, ['config', '--add', 'storyhub.include', `agent/${i}`])));
            expect((await git(dir, ['config', '--get-all', 'storyhub.include'])).trim().split('\n').sort()).toEqual(Array.from({ length: 20 }, (_, i) => `agent/${i}`).sort());
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
