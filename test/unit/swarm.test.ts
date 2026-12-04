import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StoryHub, type GraphVersion, type InternalBranch } from '../../src/core/state.js';
import { viteResolver } from '../../src/vite/resolver.js';
// @ts-expect-error untyped fixture script
import { runGit } from '../fixtures/create-fixture.mjs';
import { makeFixture, resolverServer, type Fixture } from '../helpers.js';

/**
 * Seeded swarm checker: scripted agents edit, add, delete, revert and commit in their worktrees
 * (and someone edits the hub) while a watching hub refreshes incrementally. After every few steps,
 * every branch of the hub's pinned snapshot must equal a from-scratch rebuild. On a mismatch the
 * seed and the steps so far are printed, so the failure replays exactly.
 */

let fx: Fixture;
let server: ViteDevServer;
const agents = ['agent-a', 'agent-b', 'agent-c'];

const options = () => ({
    cwd: fx.hub,
    configDir: join(fx.hub, '.storybook'),
    isStoryFile: (rel: string) => rel.endsWith('.stories.tsx'),
    previewFiles: ['.storybook/preview.tsx'],
    resolve: viteResolver(server)
});

beforeAll(async () => {
    fx = makeFixture({ install: false });
    for (const name of agents) {
        runGit(fx.hub, 'worktree', 'add', '-q', '-b', name, join(fx.dir, name));
        runGit(fx.hub, 'config', '--add', 'storyhub.include', name);
        fx.worktrees[name] = join(fx.dir, name);
    }
    server = await resolverServer(fx.hub);
});

afterAll(async () => {
    await server?.close();
});

/** mulberry32 */
function rng(seed: number) {
    let a = seed >>> 0;
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { next, pick: <T>(list: T[]): T => list[Math.floor(next() * list.length)] };
}

const view = (b: InternalBranch) => ({
    head: b.worktree.head,
    mergeBase: b.mergeBase,
    changes: b.changes,
    drift: [...b.drift].sort(),
    diverged: b.diverged,
    dirty: [...b.dirty].sort(),
    affectedStories: b.affectedStories,
    staleFiles: b.staleFiles,
    previewOverrides: b.previewOverrides,
    missingDeps: b.missingDeps,
    error: b.error ?? null
});
const viewAll = (v: GraphVersion) => Object.fromEntries([...v.branches].map(([id, b]) => [id, view(b)]));

const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
};

/** One scripted step by an agent in worktree `wt` (or by someone in the hub). Returns the new-file count. */
function act(op: string, wt: string, step: number, added: number, r: ReturnType<typeof rng>): number {
    if (op === 'touch') {
        const file = join(wt, r.pick(['src/components/Button.tsx', 'src/components/Label.tsx', 'src/components/Badge.tsx']));
        if (existsSync(file)) writeFileSync(file, readFileSync(file, 'utf8').replace(/(\/\/ edit \d+\n)?$/, `// edit ${step}\n`));
    } else if (op === 'import') {
        const file = join(wt, 'src/components/Badge.tsx');
        const withLabel = `import React from 'react';\nimport { Label } from './Label';\nexport const Badge = () => <em data-testid="badge"><Label text="b" />badge ${step}</em>;\n`;
        const plain = `import React from 'react';\nexport const Badge = () => <em data-testid="badge">badge ${step}</em>;\n`;
        writeFileSync(file, existsSync(file) && readFileSync(file, 'utf8').includes('./Label') ? plain : withLabel);
    } else if (op === 'add') {
        added++;
        write(join(wt, `src/components/Gen${added}.tsx`), `import React from 'react';\nimport { Button } from './Button';\nexport const Gen${added} = () => <div><Button label="g" /></div>;\n`);
        write(join(wt, `src/components/Gen${added}.stories.tsx`), `import { Gen${added} } from './Gen${added}';\nexport default { title: 'Gen/${added}', component: Gen${added} };\nexport const Default = {};\n`);
    } else if (op === 'delete') {
        rmSync(join(wt, r.pick(['src/components/Badge.stories.tsx', `src/components/Gen${Math.max(1, added)}.stories.tsx`])), { force: true });
    } else if (op === 'revert') {
        try {
            runGit(wt, 'checkout', '--', 'src/components');
        } catch {
            // nothing to revert
        }
    } else if (op === 'commit') {
        runGit(wt, 'add', '-A');
        runGit(wt, 'commit', '-q', '--allow-empty', '-m', `step ${step}`);
    } else if (op === 'mkdir') {
        // a new directory whose files exist before anything could watch it
        write(join(wt, `src/components/dir${step}/Nested.tsx`), `import React from 'react';\nimport { Label } from '../Label';\nexport const Nested = () => <Label text="n${step}" />;\n`);
        write(join(wt, `src/components/dir${step}/Nested.stories.tsx`), `import { Nested } from './Nested';\nexport default { title: 'Nested/${step}', component: Nested };\nexport const Default = {};\n`);
    } else if (op === 'rmdir') {
        for (const name of readdirSync(join(wt, 'src/components'))) if (name.startsWith('dir')) rmSync(join(wt, 'src/components', name), { recursive: true, force: true });
    } else if (op === 'amend') {
        // a new HEAD whose parent is not the old one: what the branch shows must be recomputed
        runGit(wt, 'commit', '-q', '--amend', '--allow-empty', '-m', `amended ${step}`);
    } else if (op === 'merge') {
        try {
            runGit(wt, 'merge', '-q', '--no-edit', 'main');
        } catch {
            try {
                runGit(wt, 'merge', '--abort');
            } catch {
                // nothing to abort: the merge refused to start
            }
        }
    } else if (op === 'hubcommit') {
        runGit(fx.hub, 'add', '-A', 'src');
        runGit(fx.hub, 'commit', '-q', '--allow-empty', '-m', `hub ${step}`);
    } else if (op === 'toggle') {
        const id = wt.slice(wt.lastIndexOf('/') + 1);
        // only the agents' own worktrees: other tests expect the fixture's branches on
        if (!agents.includes(id)) return added;
        try {
            runGit(fx.hub, 'config', '--unset-all', 'storyhub.include', `^${id}$`);
        } catch {
            runGit(fx.hub, 'config', '--add', 'storyhub.include', id);
        }
    } else {
        const file = join(fx.hub, 'src/components/Label.tsx');
        writeFileSync(file, readFileSync(file, 'utf8').replace(/(\/\/ hub \d+\n)?$/, `// hub ${step}\n`));
    }
    return added;
}

describe('seeded swarm checker', () => {
    for (const seed of (process.env.SWARM_SEEDS ?? '1,2,3').split(',').map(Number)) {
        it(`incremental refreshes match a from-scratch rebuild (seed ${seed})`, async () => {
            const r = rng(seed);
            const hub = await StoryHub.create({ ...options(), watch: true, debounceMs: 20 });
            const steps: string[] = [];
            let added = 0;
            const settle = async () => {
                // file events arrive a little after the write (FSEvents can take most of a second
                // when git is busy too); wait for them, then for the refresh
                await new Promise(res => setTimeout(res, 900));
                await hub.whenIdle();
                await new Promise(res => setTimeout(res, 150));
                await hub.whenIdle();
            };
            try {
                const all = Object.keys(fx.worktrees);
                for (let checkpoint = 1, step = 0; checkpoint <= 6; checkpoint++) {
                    for (let k = 0; k < 4; k++) {
                        step++;
                        const id = r.pick(all);
                        const op = r.pick(['touch', 'touch', 'touch', 'import', 'add', 'delete', 'revert', 'commit', 'hub', 'mkdir', 'rmdir', 'amend', 'merge', 'hubcommit', 'toggle']);
                        added = act(op, fx.worktrees[id], step, added, r);
                        steps.push(`${step}: ${op} in ${op === 'hub' || op === 'hubcommit' ? 'hub' : id}`);
                    }
                    await settle();
                    const pinned = hub.snapshot();
                    const scratch = await StoryHub.create({ ...options(), watch: false });
                    try {
                        // the message carries the seed and every step, so a failure replays exactly
                        expect(viewAll(pinned), `seed ${seed}, version ${pinned.id}, after:\n${steps.join('\n')}`).toEqual(viewAll(scratch.snapshot()));
                    } finally {
                        await scratch.close();
                    }
                }
                // nothing above should have needed a full refresh for edits inside one worktree
                expect(hub.snapshot().id).toBeGreaterThan(1);
            } finally {
                await hub.close();
            }
        });
    }

    it('keeps refreshing after a refresh timer fires with nothing to do', async () => {
        // the timer can fire after the previous run already took its work; that empty run once
        // left the hub believing a refresh was still running, and it never refreshed again
        const wt = join(fx.dir, 'agent-idle');
        runGit(fx.hub, 'worktree', 'add', '-q', '-b', 'agent-idle', wt);
        runGit(fx.hub, 'config', '--add', 'storyhub.include', 'agent-idle');
        const hub = await StoryHub.create({ ...options(), watch: false, debounceMs: 5 });
        try {
            hub.schedule();
            await new Promise(r => setTimeout(r, 50));
            writeFileSync(join(wt, 'src/components/Badge.tsx'), `import React from 'react';\nexport const Badge = () => <em>idle</em>;\n`);
            hub.notify('change', join(wt, 'src/components/Badge.tsx'));
            const idle = hub.whenIdle().then(() => 'idle');
            const stuck = new Promise(r => setTimeout(() => r('stuck'), 5000));
            expect(await Promise.race([idle, stuck])).toBe('idle');
            expect(hub.branches.get('agent-idle')!.changes.map(c => c.rel)).toContain('src/components/Badge.tsx');
        } finally {
            await hub.close();
        }
    });

    it('reads a joining branch apart from the queue, and applies edits made while it joins', async () => {
        const hub = await StoryHub.create({ ...options(), watch: true, debounceMs: 5 });
        const wt = join(fx.dir, 'agent-join');
        try {
            const other = Object.keys(fx.worktrees)[0];
            runGit(fx.hub, 'worktree', 'add', '-q', '-b', 'agent-join', wt);
            runGit(fx.hub, 'config', '--add', 'storyhub.include', 'agent-join');
            // an edit right after joining, before storyhub has read the branch
            writeFileSync(join(wt, 'src/components/Badge.tsx'), `import React from 'react';\nexport const Badge = () => <em>joined</em>;\n`);
            // and one in a branch already shown, while the join is under way
            writeFileSync(join(fx.worktrees[other], 'src/components/Badge.tsx'), `import React from 'react';\nexport const Badge = () => <em>other</em>;\n`);
            const deadline = Date.now() + 15_000;
            const done = () => {
                const b = hub.branches.get('agent-join');
                return b?.changes.some(c => c.rel === 'src/components/Badge.tsx') && hub.branches.get(other)?.changes.some(c => c.rel === 'src/components/Badge.tsx');
            };
            while (!done() && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
            await hub.whenIdle();
            expect(hub.branches.get('agent-join')!.changes.map(c => c.rel)).toContain('src/components/Badge.tsx');
            expect(hub.branches.get('agent-join')!.affectedStories).toContain('src/components/Badge.stories.tsx');
            expect(hub.branches.get(other)!.changes.map(c => c.rel)).toContain('src/components/Badge.tsx');
            expect(hub.diagnostics()).toMatchObject({ joining: [], deferred: [] });
        } finally {
            await hub.close();
            runGit(fx.hub, 'config', '--unset', 'storyhub.include', 'agent-join');
            runGit(fx.hub, 'worktree', 'remove', '--force', wt);
            runGit(fx.hub, 'branch', '-q', '-D', 'agent-join');
            runGit(fx.hub, 'checkout', '-q', '--', '.');
            for (const dir of Object.values(fx.worktrees)) runGit(dir, 'checkout', '-q', '--', '.');
        }
    });

    it('shows every worktree of a burst switched on by a pattern', async () => {
        const hub = await StoryHub.create({ ...options(), watch: true, debounceMs: 5 });
        const names = Array.from({ length: 8 }, (_, i) => `burst-${i}`);
        try {
            runGit(fx.hub, 'config', '--add', 'storyhub.include', 'burst-*');
            const { execFile } = await import('node:child_process');
            const add = (name: string) => new Promise<void>((res, rej) => execFile('git', ['worktree', 'add', '-q', '-b', name, join(fx.dir, name)], { cwd: fx.hub }, err => (err ? rej(err) : res())));
            // created side by side, as an orchestrator starting agents would
            await Promise.all(names.map(add));
            const deadline = Date.now() + 20_000;
            while (names.some(n => !hub.branches.has(n)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
            await hub.whenIdle();
            expect(names.filter(n => !hub.branches.has(n))).toEqual([]);
            for (const n of names) expect(hub.branches.get(n)!.changes).toEqual([]);
            expect(hub.diagnostics()).toMatchObject({ joining: [], joined: [], deferred: [] });
        } finally {
            await hub.close();
            runGit(fx.hub, 'config', '--unset', 'storyhub.include', 'burst-\\*');
            for (const n of names) {
                runGit(fx.hub, 'worktree', 'remove', '--force', join(fx.dir, n));
                runGit(fx.hub, 'branch', '-q', '-D', n);
            }
        }
    });

    it('readers holding a version never see it change', async () => {
        // a worktree of its own: the seeded runs above leave theirs in any state
        const wt = join(fx.dir, 'agent-pin');
        runGit(fx.hub, 'worktree', 'add', '-q', '-b', 'agent-pin', wt);
        runGit(fx.hub, 'config', '--add', 'storyhub.include', 'agent-pin');
        const hub = await StoryHub.create({ ...options(), watch: false });
        try {
            const pinned = hub.snapshot();
            const before = JSON.stringify(viewAll(pinned));
            writeFileSync(join(wt, 'src/components/Badge.tsx'), `import React from 'react';\nexport const Badge = () => <em>pinned</em>;\n`);
            // an event in one worktree refreshes that branch alone
            hub.notify('change', join(wt, 'src/components/Badge.tsx'));
            await hub.whenIdle();
            const next = hub.snapshot();
            expect(next.id).toBeGreaterThan(pinned.id);
            expect(JSON.stringify(viewAll(pinned))).toBe(before);
            expect(next.branches.get('agent-pin')!.affectedStories).toContain('src/components/Badge.stories.tsx');
            // the others are shared between the two versions, not recomputed or copied
            expect(next.branches.get('feat-ui')).toBe(pinned.branches.get('feat-ui'));
            expect(next.hubEdges).toBe(pinned.hubEdges);
        } finally {
            await hub.close();
        }
    });
});
