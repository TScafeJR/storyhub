import { existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { searchForWorkspaceRoot, type DevEnvironment, type EnvironmentModuleNode, type Plugin, type ViteDevServer } from 'vite';
import { cleanId, isNodeModules, realpath, relInside } from '../core/paths.js';
import { resolveFromWorktree } from '../core/resolve.js';
import { StoryHub } from '../core/state.js';
import { CACHE_DIR, isTailwind4Entry, withWorktreeSources } from '../core/tailwind.js';
import { isSelected, readSelection, type SelectionOptions } from '../core/selection.js';
import { listWorktrees } from '../core/worktrees.js';
import { BRANCH_FROM_LOCATION, BRANCH_MODULE, branchModuleCode, IMPORT_PREFIX, viteBranchImportFnCode } from '../codegen.js';
import { viteResolver } from './resolver.js';

const PROBE = Symbol.for('storyhub.probe');
const STORIES_MODULE = 'storybook-stories.js';
const ANNOTATIONS_MODULE = 'project-annotations.js';
const filesKey = (files: Array<{ worktree: string; rel: string }>) => files.map(f => `${f.worktree}\0${f.rel}`).join('\n');
/** What Vite does for a changed file: invalidate its modules and send the HMR update, without a watcher event. */
function reloadModules(env: DevEnvironment, mods: Iterable<EnvironmentModuleNode>) {
    for (const m of mods) {
        env.moduleGraph.invalidateModule(m);
        void env.reloadModule(m);
    }
}
/**
 * Drops a removed worktree's modules from an environment's module graph. Vite keeps a module for
 * every file it ever served, even after the file is gone, so without this every agent that joins
 * and leaves would leave its transformed modules (code and source maps) behind for good. A module
 * dropped here that is asked for again is simply transformed anew.
 */
const UNRESOLVED_URLS = '_unresolvedUrlToModuleMap';
function forgetModulesUnder(env: DevEnvironment, root: string): number {
    const graph = env.moduleGraph;
    const gone = new Set<EnvironmentModuleNode>();
    for (const [file, mods] of graph.fileToModulesMap) {
        if (relInside(root, file) === null) continue;
        for (const m of mods) gone.add(m);
        graph.fileToModulesMap.delete(file);
    }
    for (const m of gone) {
        for (const dep of m.importedModules) dep.importers.delete(m);
        for (const importer of m.importers) {
            importer.importedModules.delete(m);
            if (!gone.has(importer)) graph.invalidateModule(importer);
        }
        if (graph.urlToModuleMap.get(m.url) === m) graph.urlToModuleMap.delete(m.url);
        if (m.id && graph.idToModuleMap.get(m.id) === m) graph.idToModuleMap.delete(m.id);
        const etag = m.transformResult?.etag;
        if (etag && graph.etagToModuleMap.get(etag) === m) graph.etagToModuleMap.delete(etag);
    }
    // internal: URLs not yet resolved, which may point at the dropped modules
    const unresolved = (graph as unknown as Record<string, unknown>)[UNRESOLVED_URLS];
    if (unresolved instanceof Map && gone.size) for (const [url, m] of unresolved) if (gone.has(m as EnvironmentModuleNode)) unresolved.delete(url);
    return gone.size;
}

/** Vite's way of saying a module has no source map (and needs none generated). */
const NO_MAP = { mappings: '' } as const;
/** How long stylesheet updates are gathered before going out together (see `pendingStyles`). */
const STYLE_FLUSH_MS = 300;
/** CSS requests that are not stylesheets (raw text, URLs, workers). */
const SPECIAL_QUERY = /[?&](?:raw|url|worker|sharedworker)\b/;

export interface StoryhubVitePluginOptions {
    gitRoot: string;
    configDir: string;
    isStoryFile: (rel: string) => boolean;
    /** Git-root-relative preview annotation files of the project (see StoryHubOptions.previewFiles). */
    previewFiles?: string[];
    selection?: SelectionOptions;
    refBase?: string;
    /** Called once the hub is ready (the dev server and its resolver exist). */
    onHub?: (hub: StoryHub, server: ViteDevServer) => void;
    log?: (msg: string) => void;
}

/**
 * Code appended to builder-vite's project-annotations module. In a branch iframe it loads that
 * branch's copy of any preview file the branch dirties (for example a preview that provides a
 * context whose module the branch changed) and hands them to getProjectAnnotations through the
 * same override slot builder-vite uses for HMR. The hub iframe is untouched.
 */
export function previewOverridesCode(code: string, hub: StoryHub | undefined, root: string, gitRoot: string): string {
    const specs = [...code.matchAll(/^\s*import \* as \w+ from ['"]([^'"]+)['"];?\s*$/gm)].map(m => m[1]);
    const toRel = (spec: string): string | null => {
        for (const candidate of [spec, join(root, spec)]) {
            if (candidate.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(candidate)) {
                if (existsSync(candidate)) return relInside(gitRoot, realpath(candidate));
            }
        }
        return null;
    };
    const rels = specs.map(toRel);
    const byBranch: string[] = [];
    for (const b of hub?.branches.values() ?? []) {
        const loaders: string[] = [];
        rels.forEach((rel, i) => {
            if (rel && b.previewOverrides.includes(rel)) loaders.push(`${i}: () => import(${JSON.stringify(join(b.worktree.path, rel))})`);
        });
        if (loaders.length) byBranch.push(`  ${JSON.stringify(b.worktree.id)}: { ${loaders.join(', ')} }`);
    }
    if (!byBranch.length) return '';
    return `
// --- storyhub: per-branch preview files ---
const __storyhubPreviewOverrides = {
${byBranch.join(',\n')}
};
const __storyhubBranch = ${BRANCH_FROM_LOCATION};
const __storyhubPreviewModules = [];
if (__storyhubBranch && __storyhubPreviewOverrides[__storyhubBranch]) {
  for (const [i, load] of Object.entries(__storyhubPreviewOverrides[__storyhubBranch])) __storyhubPreviewModules[Number(i)] = await load();
}
if (__storyhubPreviewModules.length) {
  const __storyhubOriginalGetProjectAnnotations = getProjectAnnotations;
  getProjectAnnotations = function storyhubGetProjectAnnotations(hmrPreviewAnnotationModules = []) {
    const merged = [...hmrPreviewAnnotationModules];
    __storyhubPreviewModules.forEach((m, i) => { if (m) merged[i] = m; });
    return __storyhubOriginalGetProjectAnnotations(merged);
  };
}
`;
}

/**
 * Serves each worktree's changed files on top of the hub's modules.
 *
 * Imports made from a worktree module resolve as if made from the hub's twin of that file, so
 * aliases and bare packages behave identically and dependencies come from the hub's node_modules.
 * The resolved file then lands in the worktree only when it is dirty for that branch (changed, or
 * importing something changed); otherwise the hub's module instance is shared.
 *
 * Returns two plugins: the overlay itself, and one that adds the enabled worktrees to Tailwind 4
 * entry stylesheets as `@source` paths, so classes used only in a branch are generated. That one
 * transforms with `order: 'pre'`, ahead of Tailwind's own Vite plugin.
 */
export function storyhubVitePlugin(opts: StoryhubVitePluginOptions): Plugin[] {
    let hub: StoryHub | undefined;
    let hubPromise: Promise<StoryHub> | undefined;
    let server: ViteDevServer | undefined;
    let allow: string[] | undefined;
    let viteRoot = process.cwd();

    const allowRoots = (roots: string[]) => {
        if (!allow) return;
        for (const r of roots) if (!allow.includes(r)) allow.push(r);
    };

    /**
     * Worktrees other than the hub. Vite never watches them: every watcher event makes Storybook
     * rescan git for changed stories, and chokidar would keep a watch per file. storyhub watches
     * them itself, by directory, and passes edits to the module graph (see `reloadFile`).
     */
    const worktreeRoots = new Set<string>();
    const inWorktree = (file: string) => {
        for (const root of worktreeRoots) if (file === root || file.startsWith(root + sep)) return true;
        return false;
    };
    const addWorktreeRoots = (paths: string[]) => {
        for (const p of paths) {
            if (worktreeRoots.has(p)) continue;
            worktreeRoots.add(p);
            // a checkout inside the Vite root may have been picked up before storyhub knew of it
            void server?.watcher.unwatch(p);
        }
    };

    const environments = (): DevEnvironment[] => Object.values(server?.environments ?? {});
    /**
     * Stylesheet updates waiting to go out. Every saved worktree file that Tailwind scans makes it
     * regenerate the whole stylesheet, and every open preview (one per agent) fetch it again, so
     * those updates go out together at most every STYLE_FLUSH_MS. Script updates, which put the
     * edit on screen, are not held back.
     */
    const pendingStyles = new Map<DevEnvironment, Set<EnvironmentModuleNode>>();
    let styleTimer: NodeJS.Timeout | undefined;
    const flushStyles = () => {
        styleTimer = undefined;
        for (const [env, mods] of pendingStyles) {
            const targets = new Set<EnvironmentModuleNode>();
            for (const m of mods) {
                if (m.id) targets.add(m);
                else {
                    // a file a stylesheet depends on (Tailwind's sources): update the stylesheets
                    env.moduleGraph.invalidateModule(m);
                    for (const importer of m.importers) targets.add(importer);
                }
            }
            reloadModules(env, targets);
        }
        pendingStyles.clear();
    };
    const queueStyles = (env: DevEnvironment, mods: Iterable<EnvironmentModuleNode>) => {
        let set = pendingStyles.get(env);
        if (!set) pendingStyles.set(env, (set = new Set()));
        for (const m of mods) set.add(m);
        if (!styleTimer) {
            styleTimer = setTimeout(flushStyles, STYLE_FLUSH_MS);
            styleTimer.unref?.();
        }
    };
    const reloadFile = (file: string) => {
        for (const env of environments()) {
            const mods = env.moduleGraph.getModulesByFile(file);
            if (!mods) continue;
            const code: EnvironmentModuleNode[] = [];
            const styles: EnvironmentModuleNode[] = [];
            // file-only entries (`type: 'asset'`, no id) are what Tailwind's addWatchFile creates
            for (const m of mods) (!m.id && m.type === 'asset' ? styles : code).push(m);
            if (code.length) reloadModules(env, code);
            if (styles.length) queueStyles(env, styles);
        }
    };
    const reloadStylesheet = (file: string) => {
        for (const env of environments()) {
            const mods = env.moduleGraph.getModulesByFile(file);
            if (mods) queueStyles(env, mods);
        }
    };
    /** Rebuilds builder-vite's virtual modules (which accept their own updates). */
    const regenerate = (suffix: string) => {
        for (const env of environments()) reloadModules(env, [...env.moduleGraph.idToModuleMap].filter(([id]) => id.endsWith(suffix)).map(([, m]) => m));
    };

    /** Tailwind 4 entry stylesheets served so far → the branch files their `@source` lines used. */
    const tailwindEntries = new Map<string, string>();
    /** Files the shown branches add or modify: the only branch files Tailwind needs to scan. */
    const branchFiles = () => {
        const out: Array<{ worktree: string; rel: string }> = [];
        for (const b of hub?.branches.values() ?? []) for (const c of b.changes) if (c.kind !== 'D') out.push({ worktree: b.worktree.path, rel: c.rel });
        return out;
    };

    /** A branch adding or changing a file, or turning on or off, changes what Tailwind must scan. */
    const refreshTailwind = () => {
        if (!server) return;
        const key = filesKey(branchFiles());
        for (const [file, used] of tailwindEntries) if (used !== key) reloadStylesheet(file);
    };

    /** Worktrees shown the last time branches changed, to drop the modules of those that left. */
    let shownRoots = new Set<string>();
    const onChange = () => {
        if (!hub) return;
        const shown = new Set(hub.worktrees.filter(w => !w.isHub).map(w => w.path));
        for (const root of shownRoots) if (!shown.has(root)) for (const env of environments()) forgetModulesUnder(env, root);
        shownRoots = shown;
        allowRoots(hub.worktrees.map(w => w.path));
        addWorktreeRoots(hub.allWorktrees.filter(w => !w.isHub).map(w => w.path));
        refreshTailwind();
    };

    /**
     * Resolution decisions baked into transformed worktree modules are stale for these branches.
     * Each is invalidated as a hot update, so it is imported again under a new `?t=` URL (a fresh
     * instance, its imports resolved anew) by the branch's importers module of the new generation,
     * which the branch's preview loads when it takes the new index (see codegen and the preset).
     */
    const onStructure = (ids: string[]) => {
        if (!hub || !server) return;
        const timestamp = Date.now();
        for (const env of environments()) {
            const seen = new Set<EnvironmentModuleNode>();
            for (const id of ids) {
                const b = hub.branches.get(id);
                if (!b) continue;
                for (const [file, mods] of env.moduleGraph.fileToModulesMap) {
                    if (relInside(b.worktree.path, file) !== null) for (const m of mods) env.moduleGraph.invalidateModule(m, seen, timestamp, true);
                }
            }
        }
    };

    const start = (): Promise<StoryHub> => {
        if (!server) return Promise.reject(new Error('storyhub: dev server not ready'));
        hubPromise ??= StoryHub.create({
            cwd: opts.gitRoot,
            configDir: opts.configDir,
            isStoryFile: opts.isStoryFile,
            previewFiles: opts.previewFiles,
            selection: opts.selection,
            resolve: viteResolver(server),
            refBase: opts.refBase,
            // Vite watches the hub; storyhub watches worktrees
            watch: { hub: false },
            log: opts.log
        }).then(h => {
            hub = h;
            allowRoots(h.worktrees.map(w => w.path));
            server!.watcher.on('all', (event, file) => h.notify(event, file));
            // an edit saved in a worktree: hot-update the modules built from that file, if any.
            // A deleted file, or one a branch starts or stops changing, is handled by the refresh.
            h.on('file', (event: string, file: string) => {
                if (event === 'change' || event === 'add') reloadFile(file);
            });
            h.on('change', onChange);
            h.on('structure', onStructure);
            h.on('previews', () => regenerate(ANNOTATIONS_MODULE));
            server!.httpServer?.once('close', () => void h.close());
            opts.onHub?.(h, server!);
            onChange();
            return h;
        });
        return hubPromise;
    };

    const tailwind: Plugin = {
        name: 'storyhub:tailwind',
        apply: 'serve',
        transform: {
            order: 'pre',
            handler(code, id) {
                const file = cleanId(id);
                if (!file.endsWith('.css') || SPECIAL_QUERY.test(id) || isNodeModules(file) || !isTailwind4Entry(code, file)) return null;
                const changed = branchFiles();
                tailwindEntries.set(file, filesKey(changed));
                const worktrees = (hub?.worktrees ?? []).filter(w => !w.isHub).map(w => w.path);
                const out = withWorktreeSources(code, file, { gitRoot: opts.gitRoot, base: viteRoot, worktrees, changed, cacheDir: join(viteRoot, CACHE_DIR) });
                return { code: out, map: null };
            }
        }
    };

    const overlay: Plugin = {
        name: 'storyhub',
        enforce: 'pre',
        apply: 'serve',

        async config(config) {
            const root = config.root ?? process.cwd();
            const selection = await readSelection(opts.gitRoot, opts.selection).catch(() => null);
            const all = await listWorktrees(opts.gitRoot).catch(() => []);
            addWorktreeRoots(all.filter(w => !w.isHub).map(w => w.path));
            const worktrees = selection ? all.filter(w => isSelected(w, selection)) : [];
            const existing = config.server?.fs?.allow;
            const base = existing && existing.length ? [] : [searchForWorkspaceRoot(root)];
            // `watch: null` turns Vite's watcher off; leave that alone. Otherwise the function joins
            // the project's own `ignored` patterns (Vite concatenates them).
            const watch = config.server?.watch === null ? {} : { watch: { ignored: [inWorktree] } };
            return { server: { fs: { allow: [...base, opts.gitRoot, ...worktrees.map(w => w.path)] }, ...watch } };
        },

        configResolved(config) {
            allow = config.server.fs.allow as string[];
            viteRoot = config.root;
        },

        configureServer(s) {
            server = s;
            // benchmarks (bench/swarm) count the files Vite watches through this hook
            (globalThis as { [PROBE]?: (type: string, data: unknown) => void })[PROBE]?.('vite', s);
            // resolution needs a started plugin container; kick off after createServer settles
            setTimeout(() => void start().catch(err => opts.log?.(`storyhub: failed to start: ${err?.stack ?? err}`)), 0);
            const close = s.close.bind(s);
            s.close = async () => {
                clearTimeout(styleTimer);
                pendingStyles.clear();
                await hub?.close();
                return close();
            };
        },

        async resolveId(source, importer, options) {
            if ((options?.custom as { storyhub?: { raw?: boolean } } | undefined)?.storyhub?.raw) return null;
            if (!hub || !importer || source.startsWith('\0') || importer.startsWith('\0')) return null;
            const imp = cleanId(importer);
            const branch = hub.branchForPath(imp);
            if (!branch) return null;
            const wt = branch.worktree.path;
            const resolveOpts = { ...options, skipSelf: true };
            const r = await resolveFromWorktree((s, i) => this.resolve(s, i, resolveOpts), x => x.id, source, imp, hub.root, wt);
            if (!r || r.external) return r;
            const q = r.id.search(/[?#]/);
            const path = q === -1 ? r.id : r.id.slice(0, q);
            const query = q === -1 ? '' : r.id.slice(q);
            if (path.startsWith('\0') || !existsSync(path)) return r;
            const real = realpath(path);
            if (isNodeModules(real)) return r;
            const rel = relInside(hub.root, real) ?? relInside(wt, real);
            if (rel === null) return r;
            const inBranch = join(wt, rel);
            const inHub = join(hub.root, rel);
            if (branch.dirty.has(rel) && existsSync(inBranch)) return { ...r, id: inBranch + query };
            if (existsSync(inHub)) return { ...r, id: inHub + query };
            return { ...r, id: inBranch + query };
        },

        transform(code, id) {
            // Both are generated modules with no source to map back to. An empty map says so; with
            // none at all, Vite would build and inline a full source map on every request, and
            // every open preview requests the stories module again each time it changes.
            if (id.endsWith(STORIES_MODULE) && code.includes('importFn')) return { code: code + viteBranchImportFnCode(), map: NO_MAP };
            if (id.endsWith(ANNOTATIONS_MODULE) && code.includes('getProjectAnnotations')) {
                const extra = previewOverridesCode(code, hub, viteRoot, opts.gitRoot);
                return extra ? { code: code + extra, map: NO_MAP } : null;
            }
            return null;
        }
    };

    /**
     * Makes each branch story file a hot-update boundary of its own. Storybook's builder strips
     * story files' boundaries, so an edit travels up to the stories module, which every open
     * preview shares: with an agent per worktree, each save had every preview fetch it again and
     * re-render. A branch story file is loaded only by that branch's previews; this runs after
     * that strip (`post`, added later), and hands the new version to the preview (see codegen).
     */
    const storyHmr: Plugin = {
        name: 'storyhub:story-hmr',
        apply: 'serve',
        enforce: 'post',
        transform(code, id) {
            if (!hub || id.startsWith('\0')) return null;
            const file = cleanId(id);
            const branch = hub.branchForPath(file);
            if (!branch) return null;
            const rel = relInside(branch.worktree.path, file);
            if (rel === null || !branch.affectedStories.includes(rel.split(sep).join('/'))) return null;
            const key = IMPORT_PREFIX + join(branch.worktree.path, rel);
            return {
                code: `${code}\nif (import.meta.hot) import.meta.hot.accept((m) => { if (m && typeof globalThis.__storyhubHotStory === 'function') globalThis.__storyhubHotStory(${JSON.stringify(key)}, m); });\n`,
                map: null
            };
        }
    };

    /** Serves each branch's story importers as a module of its own (see `viteBranchImportFnCode`). */
    const BRANCH_ID = `\0${BRANCH_MODULE}`;
    const branchModules: Plugin = {
        name: 'storyhub:branch-importers',
        apply: 'serve',
        resolveId(source) {
            return source.startsWith(BRANCH_ID) ? source : null;
        },
        load(id) {
            if (!id.startsWith(BRANCH_ID)) return null;
            const q = id.indexOf('?');
            const branch = decodeURIComponent(id.slice(BRANCH_ID.length, q === -1 ? undefined : q));
            return { code: branchModuleCode(hub, branch), map: NO_MAP };
        }
    };

    return [overlay, tailwind, storyHmr, branchModules];
}
