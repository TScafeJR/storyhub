import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { isBareSpec, isNodeModules, realpath, relInside } from './paths.js';
import { resolveFromWorktree } from './resolve.js';
import { getParser, loadParser } from './parser.js';
import type { FileChange, ResolveFn } from './types.js';

/** rel → set of rels it imports (both git-root relative). */
export type Edges = Map<string, Set<string>>;

const SCRIPT_RE = /\.(m|c)?[jt]sx?$/;
const SFC_RE = /\.(vue|svelte|astro)$/;
const MDX_RE = /\.mdx?$/;

/** Extracts runtime import specifiers from a source file. Type-only imports are skipped. */
export function extractSpecs(filename: string, code: string): string[] {
    if (MDX_RE.test(filename)) {
        const specs: string[] = [];
        for (const m of code.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]);
        for (const m of code.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]);
        return specs;
    }
    let source = code;
    let parseName = filename;
    if (SFC_RE.test(filename)) {
        source = [...code.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
        parseName = 'sfc.tsx';
    } else if (!SCRIPT_RE.test(filename)) {
        return [];
    }
    const parseSync = getParser();
    if (!parseSync) return regexSpecs(source);
    const { module, errors } = parseSync(parseName, source);
    if (errors.length && !module.hasModuleSyntax && !module.dynamicImports.length) return [];
    const specs: string[] = [];
    for (const imp of module.staticImports) {
        if (imp.entries.length && imp.entries.every(e => e.isType)) continue;
        specs.push(imp.moduleRequest.value);
    }
    for (const exp of module.staticExports) {
        for (const e of exp.entries) if (e.moduleRequest && !e.isType) specs.push(e.moduleRequest.value);
    }
    for (const dyn of module.dynamicImports) {
        const raw = source.slice(dyn.moduleRequest.start, dyn.moduleRequest.end).trim();
        const m = /^(['"`])([^'"`$]+)\1$/.exec(raw);
        if (m) specs.push(m[2]);
    }
    return [...new Set(specs)];
}

/**
 * Fallback scanner used only when no parser is available. It over-reports (comments and strings
 * can match), which can only make more files dirty: slower sharing, never a wrong render.
 */
export function regexSpecs(code: string): string[] {
    const specs = new Set<string>();
    const re = /\b(?:import|export)\s+(?!type\s)[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const m of code.matchAll(re)) specs.add(m[1] ?? m[2] ?? m[3]);
    return [...specs];
}

interface FileStamp {
    mtimeMs: number;
    size: number;
    ino: number;
    oid: string;
}

/** The id git gives a file's content: sha1 over "blob <size>\0" and the bytes. */
export function blobOid(content: Buffer): string {
    return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

/**
 * Parses files on demand. Results are keyed by content (the file's git blob id), so a file that
 * several worktrees share unchanged, or that an agent saves without changing, is parsed once.
 * A stat stamp per path avoids re-reading files that have not changed since they were last seen.
 */
export class SpecCache {
    private stamps = new Map<string, FileStamp>();
    private byContent = new Map<string, string[]>();

    /** The file's blob id, reading it only when its stat stamp moved. Null when it is missing. */
    async oid(abs: string): Promise<string | null> {
        return (await this.read(abs))?.oid ?? null;
    }

    private async read(abs: string): Promise<{ oid: string; content?: Buffer } | null> {
        let st;
        try {
            st = await stat(abs);
        } catch {
            this.stamps.delete(abs);
            return null;
        }
        const hit = this.stamps.get(abs);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino) return { oid: hit.oid };
        let content: Buffer;
        try {
            content = await readFile(abs);
        } catch {
            this.stamps.delete(abs);
            return null;
        }
        const oid = blobOid(content);
        this.stamps.set(abs, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, oid });
        return { oid, content };
    }

    async specs(abs: string): Promise<string[] | null> {
        const file = await this.read(abs);
        if (!file) return null;
        // the parse depends on the extension as well as the content
        const ext = abs.slice(abs.lastIndexOf('.'));
        const key = `${ext}\0${file.oid}`;
        const known = this.byContent.get(key);
        if (known) return known;
        await loadParser();
        let content = file.content;
        if (!content) {
            try {
                content = await readFile(abs);
            } catch {
                return null;
            }
        }
        let specs: string[] = [];
        try {
            specs = extractSpecs(abs, content.toString('utf8'));
        } catch {
            specs = [];
        }
        if (this.byContent.size > 50_000) this.byContent.clear();
        this.byContent.set(key, specs);
        return specs;
    }

    invalidate(abs?: string): void {
        if (abs) this.stamps.delete(abs);
        else this.stamps.clear();
    }

    /** Forgets stamps of files under `root` (a worktree that went away). */
    forgetUnder(root: string): void {
        for (const abs of this.stamps.keys()) if (relInside(root, abs) !== null) this.stamps.delete(abs);
    }
}

const RESOLVE_TIMEOUT_MS = 15_000;

/** Caches resolutions per (importer directory, specifier, issuer directory). */
/** A path without its extension: the part import specifiers name. */
const stemOf = (path: string) => path.replace(/\.[^./\\]+$/, '');

export class ResolveCache {
    private cache = new Map<string, Promise<string | null>>();
    /** Settled answers, by key (see `invalidateFor`). */
    private settled = new Map<string, string | null>();
    /** Counters for benchmarks: lookups, cache misses, time spent in the resolver, the slowest one. */
    stats = { calls: 0, misses: 0, ms: 0, slowest: 0 };
    constructor(private resolveFn: ResolveFn) {}

    resolve(spec: string, importer: string, issuer?: string): Promise<string | null> {
        const key = `${dirname(importer)}\0${spec}\0${issuer && this.resolveFn.usesIssuer !== false ? dirname(issuer) : ''}`;
        let hit = this.cache.get(key);
        this.stats.calls++;
        if (!hit) {
            this.stats.misses++;
            const t0 = performance.now();
            const pending = this.resolveFn(spec, importer, issuer)
                .finally(() => {
                    const ms = performance.now() - t0;
                    this.stats.ms += ms;
                    if (ms > this.stats.slowest) this.stats.slowest = ms;
                })
                .then(r => (r ? realpath(r) : null))
                .catch(() => null);
            // a resolution that never settles (a stuck plugin) must not stall every later refresh:
            // give up on it, and do not keep the answer
            let timer: NodeJS.Timeout | undefined;
            const timeout = new Promise<null>(res => {
                timer = setTimeout(() => {
                    if (this.cache.get(key) === hit) this.cache.delete(key);
                    res(null);
                }, RESOLVE_TIMEOUT_MS);
                timer.unref?.();
            });
            hit = Promise.race([pending.finally(() => clearTimeout(timer)), timeout]);
            this.cache.set(key, hit);
            const mine = hit;
            void mine.then(r => {
                if (this.cache.get(key) === mine) this.settled.set(key, r);
            });
        }
        return hit;
    }

    clear(): void {
        this.cache.clear();
        this.settled.clear();
    }

    /**
     * Forgets the resolutions a file or directory appearing or disappearing at `path` can change:
     * those that failed, and those that found a file with the same name but another extension or
     * the `index` file of a directory of that name (`./Button` finds `Button.tsx` before
     * `Button/index.tsx`). Every other answer still stands, as it does in Vite's own module graph.
     * With `root`, only resolutions made from inside that checkout or into it are considered.
     */
    invalidateFor(path: string, root?: string): void {
        const stem = stemOf(path);
        const prefix = root ? (root.endsWith(sep) ? root : root + sep) : '';
        for (const key of this.cache.keys()) {
            if (root) {
                const [importerDir, spec, issuerDir] = key.split('\0');
                const inside = importerDir === root || importerDir.startsWith(prefix) || issuerDir === root || issuerDir.startsWith(prefix) || spec.startsWith(prefix);
                if (!inside) continue;
            }
            if (!this.settled.has(key)) {
                // still resolving: it may or may not have seen the file
                this.cache.delete(key);
                continue;
            }
            const r = this.settled.get(key);
            if (r === null || r === undefined || r === path || stemOf(r) === stem || dirname(r) === stem || dirname(r) === path) {
                this.cache.delete(key);
                this.settled.delete(key);
            }
        }
    }

    /**
     * Forgets resolutions made from inside `root` (a worktree), and any that resolved a spec
     * pointing into it. A file appearing or disappearing in one worktree can change only those.
     */
    clearUnder(root: string): void {
        const prefix = root.endsWith(sep) ? root : root + sep;
        for (const key of this.cache.keys()) {
            const [importerDir, spec, issuerDir] = key.split('\0');
            if (importerDir === root || importerDir.startsWith(prefix) || issuerDir === root || issuerDir.startsWith(prefix) || spec.startsWith(prefix)) {
                this.cache.delete(key);
                this.settled.delete(key);
            }
        }
    }
}

export interface GraphContext {
    hubRoot: string;
    specs: SpecCache;
    resolver: ResolveCache;
}

/** Edges of one hub file (hub semantics). */
async function hubEdgesOf(ctx: GraphContext, rel: string): Promise<Set<string>> {
    const abs = join(ctx.hubRoot, rel);
    const out = new Set<string>();
    const specs = (await ctx.specs.specs(abs)) ?? [];
    await Promise.all(
        specs.map(async spec => {
            const r = await ctx.resolver.resolve(spec, abs);
            if (!r || isNodeModules(r)) return;
            const target = relInside(ctx.hubRoot, r);
            if (target && target !== rel) out.add(target);
        })
    );
    return out;
}

/** Walks the hub's import graph from the given entry files (git-root relative). */
export async function buildHubGraph(ctx: GraphContext, entries: string[], into: Edges = new Map()): Promise<Edges> {
    const queue = [...entries];
    const seen = new Set<string>();
    while (queue.length) {
        const batch = queue.splice(0, 64).filter(rel => !seen.has(rel));
        batch.forEach(rel => seen.add(rel));
        const results = await Promise.all(batch.map(async rel => [rel, await hubEdgesOf(ctx, rel)] as const));
        for (const [rel, edges] of results) {
            into.set(rel, edges);
            for (const t of edges) if (!seen.has(t)) queue.push(t);
        }
    }
    return into;
}

export interface BranchGraph {
    edges: Edges;
    missingDeps: string[];
}

/**
 * Builds a branch's graph copy-on-write over the hub graph: unchanged files reuse hub edges
 * (their content, and so their imports, are identical); changed files are parsed from the worktree.
 */
export async function buildBranchGraph(ctx: GraphContext, hubEdges: Edges, branchRoot: string, changes: FileChange[], entries: string[]): Promise<BranchGraph> {
    const changed = new Map(changes.map(c => [c.rel, c.kind]));
    const edges: Edges = new Map();
    const missing = new Set<string>();

    const edgesOf = async (rel: string): Promise<Set<string>> => {
        const kind = changed.get(rel);
        if (kind === 'D') return new Set();
        if (!kind) {
            let e = hubEdges.get(rel);
            if (!e) {
                e = await hubEdgesOf(ctx, rel);
                hubEdges.set(rel, e);
            }
            return e;
        }
        const abs = join(branchRoot, rel);
        const out = new Set<string>();
        for (const spec of (await ctx.specs.specs(abs)) ?? []) {
            const r = await resolveFromWorktree((s, imp, issuer) => ctx.resolver.resolve(s, imp, issuer), p => p, spec, abs, ctx.hubRoot, branchRoot);
            if (!r) {
                if (isBareSpec(spec)) missing.add(spec);
                continue;
            }
            if (isNodeModules(r)) continue;
            const target = relInside(ctx.hubRoot, r) ?? relInside(branchRoot, r);
            if (target && target !== rel) out.add(target);
        }
        return out;
    };

    const queue = [...entries];
    const seen = new Set<string>();
    while (queue.length) {
        const batch = queue.splice(0, 64).filter(rel => !seen.has(rel));
        batch.forEach(rel => seen.add(rel));
        const results = await Promise.all(batch.map(async rel => [rel, await edgesOf(rel)] as const));
        for (const [rel, e] of results) {
            edges.set(rel, e);
            for (const t of e) if (!seen.has(t)) queue.push(t);
        }
    }
    return { edges, missingDeps: [...missing].sort() };
}

/** Seeds plus every node that can reach a seed (reverse reachability). */
export function reverseClosure(edges: Edges, seeds: Iterable<string>): Set<string> {
    const reverse = new Map<string, string[]>();
    for (const [from, tos] of edges) {
        for (const to of tos) {
            let list = reverse.get(to);
            if (!list) reverse.set(to, (list = []));
            list.push(from);
        }
    }
    const out = new Set<string>(seeds);
    const queue = [...out];
    while (queue.length) {
        const cur = queue.pop()!;
        for (const from of reverse.get(cur) ?? []) {
            if (!out.has(from)) {
                out.add(from);
                queue.push(from);
            }
        }
    }
    return out;
}

/** Shortest import chain from `start` to any file in `targets` (inclusive), or null. */
export function importChain(edges: Edges, start: string, targets: Set<string>): string[] | null {
    if (targets.has(start)) return [start];
    const prev = new Map<string, string>();
    const queue = [start];
    const seen = new Set([start]);
    while (queue.length) {
        const cur = queue.shift()!;
        for (const next of edges.get(cur) ?? []) {
            if (seen.has(next)) continue;
            seen.add(next);
            prev.set(next, cur);
            if (targets.has(next)) {
                const chain = [next];
                let p = cur;
                while (p !== undefined) {
                    chain.unshift(p);
                    p = prev.get(p)!;
                }
                return chain;
            }
            queue.push(next);
        }
    }
    return null;
}
