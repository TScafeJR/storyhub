import { beforeAll, describe, expect, it } from 'vitest';
import { classifyDrift } from '../../src/core/diff.js';
import { extractSpecs, importChain, regexSpecs, reverseClosure, ResolveCache } from '../../src/core/graph.js';
import { loadParser } from '../../src/core/parser.js';
import { parseWorktreeList } from '../../src/core/worktrees.js';

describe('extractSpecs', () => {
    beforeAll(async () => {
        await loadParser();
    });

    it('loads the oxc parser through Storybook', async () => {
        expect(await loadParser()).toBeTypeOf('function');
    });

    it('collects runtime imports, re-exports and literal dynamic imports, skipping type-only imports', () => {
        const code = `import type { X } from './types';
import { type Y, z } from './z';
import './side.css';
export { b } from './b';
export type { T } from './t';
export * from './c';
const C = () => <div>{String(import('./lazy'))}</div>;
import(variable);
const t: Array<number> = [];`;
        expect(extractSpecs('a.tsx', code).sort()).toEqual(['./b', './c', './lazy', './side.css', './z']);
    });

    it('reads script blocks from single-file components', () => {
        const vue = `<template><Foo/></template>\n<script setup lang="ts">import Foo from './Foo.vue';\nimport { ref } from 'vue';</script>`;
        expect(extractSpecs('Comp.vue', vue).sort()).toEqual(['./Foo.vue', 'vue']);
    });

    it('reads imports from MDX', () => {
        const mdx = `import { Meta } from '@storybook/addon-docs/blocks';\nimport * as Stories from './Button.stories';\n\n# Hello`;
        expect(extractSpecs('Button.mdx', mdx).sort()).toEqual(['./Button.stories', '@storybook/addon-docs/blocks']);
    });

    it('ignores non-script assets', () => {
        expect(extractSpecs('a.css', '@import "./b.css";')).toEqual([]);
    });
});

describe('regexSpecs fallback', () => {
    it('finds static, side-effect and dynamic imports without a parser', () => {
        const code = `import a from './a';\nimport type { T } from './t';\nimport './side.css';\nexport * from './c';\nconst l = import('./lazy');`;
        expect(regexSpecs(code).sort()).toEqual(['./a', './c', './lazy', './side.css']);
    });
});

describe('graph algorithms', () => {
    const edges = new Map([
        ['story.tsx', new Set(['card.tsx'])],
        ['card.tsx', new Set(['button.tsx', 'label.tsx'])],
        ['button.tsx', new Set<string>()],
        ['label.tsx', new Set<string>()],
        ['other.stories.tsx', new Set(['label.tsx'])]
    ]);

    it('reverseClosure returns everything that can reach a seed', () => {
        expect([...reverseClosure(edges, ['button.tsx'])].sort()).toEqual(['button.tsx', 'card.tsx', 'story.tsx']);
    });

    it('importChain finds the shortest path to a changed file', () => {
        expect(importChain(edges, 'story.tsx', new Set(['button.tsx']))).toEqual(['story.tsx', 'card.tsx', 'button.tsx']);
        expect(importChain(edges, 'other.stories.tsx', new Set(['button.tsx']))).toBeNull();
    });
});

describe('parseWorktreeList', () => {
    it('parses porcelain output', () => {
        const out = `worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo-feat\nHEAD def\ndetached\n\nworktree /bare\nbare\n\nworktree /gone\nHEAD 123\nbranch refs/heads/gone\nprunable gitdir file points to non-existent location\n`;
        expect(parseWorktreeList(out)).toEqual([
            { path: '/repo', head: 'abc', branch: 'main', bare: false, prunable: false, locked: false, initializing: false },
            { path: '/repo-feat', head: 'def', branch: null, bare: false, prunable: false, locked: false, initializing: false },
            { path: '/bare', head: '', branch: null, bare: true, prunable: false, locked: false, initializing: false },
            { path: '/gone', head: '123', branch: 'gone', bare: false, prunable: true, locked: false, initializing: false }
        ]);
    });

    it('tells a checkout git is still writing from one a person locked', () => {
        const out = `worktree /new\nHEAD abc\nbranch refs/heads/agent\nlocked initializing\n\nworktree /kept\nHEAD def\nbranch refs/heads/kept\nlocked on a USB drive\n`;
        expect(parseWorktreeList(out).map(e => [e.path, e.locked, e.initializing])).toEqual([
            ['/new', true, true],
            ['/kept', true, false]
        ]);
    });
});

describe('classifyDrift', () => {
    it('flags dependency, config and divergence drift', () => {
        expect(classifyDrift([{ rel: 'apps/web/package.json', kind: 'M' }], 'apps/web/.storybook', [])).toEqual(['deps-drift']);
        expect(classifyDrift([{ rel: 'apps/web/.storybook/preview.tsx', kind: 'M' }], 'apps/web/.storybook', [])).toEqual(['config-drift']);
        expect(classifyDrift([{ rel: 'src/a.ts', kind: 'M' }], null, ['src/a.ts'])).toEqual(['diverged']);
        expect(classifyDrift([{ rel: 'src/a.ts', kind: 'M' }], null, [])).toEqual([]);
        // preview files are rendered per branch, so changing them is not drift
        expect(classifyDrift([{ rel: '.storybook/preview.tsx', kind: 'M' }], '.storybook', [], new Set(['.storybook/preview.tsx']))).toEqual([]);
    });
});

describe('ResolveCache.invalidateFor', () => {
    it('forgets only the answers a new or removed file can change', async () => {
        let calls = 0;
        const answers: Record<string, string | null> = { './Button': '/r/src/Button/index.tsx', './Card': '/r/src/Card.tsx', './Missing': null, './Icon': '/r/src/Icon.ts' };
        const cache = new ResolveCache(async spec => {
            calls++;
            return answers[spec] ?? null;
        });
        const ask = () => Promise.all(Object.keys(answers).map(spec => cache.resolve(spec, '/r/src/App.tsx')));
        await ask();
        expect(calls).toBe(4);
        // Button.tsx appears: './Button' may now find it first, and './Missing' may now resolve
        cache.invalidateFor('/r/src/Button.tsx');
        await ask();
        expect(calls).toBe(6);
        // Icon.tsx appears next to Icon.ts: the answer may change
        cache.invalidateFor('/r/src/Icon.tsx');
        await ask();
        expect(calls).toBe(8);
        // a file in another checkout, with root given, changes nothing here
        cache.invalidateFor('/w/src/Card.tsx', '/w');
        await ask();
        expect(calls).toBe(8);
        // removing the file an answer pointed to forgets that answer
        cache.invalidateFor('/r/src/Card.tsx');
        await ask();
        expect(calls).toBe(10);
    });
});
