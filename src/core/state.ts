import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { classifyDrift, mergeBase, workingChanges } from './diff.js';
import { git } from './git.js';
import { buildBranchGraph, buildHubGraph, importChain, ResolveCache, reverseClosure, SpecCache, type Edges, type GraphContext } from './graph.js';
import { realpath, relInside, toPosix } from './paths.js';
import type { BranchState, BranchSummary, FileChange, ResolveFn, Worktree } from './types.js';
import { isSelected, readSelection, type SelectionOptions } from './selection.js';
import { gitCommonDir } from './servers.js';
import { gitToplevel, listWorktrees } from './worktrees.js';
import { CatFile, ChangeDetector } from './gitstore.js';
import { HeadReader } from './heads.js';
import { logEventDelay, timingLog, timingOn } from './timing.js';
import { createWatchHost, watchTree, type TreeEvent, type TreeWatcher, type Watch, type WatchHost } from './watch.js';

export interface StoryHubOptions {
    /** Any directory inside the checkout that runs Storybook. */
    cwd: string;
    /** Absolute Storybook config dir; changes under it in a branch flag `config-drift`. */
    configDir?: string;
    /** Whether a git-root-relative path is a story file Storybook would index. */
    isStoryFile: (rel: string) => boolean;
    /**
     * Git-root-relative project files Storybook loads into every preview (e.g. .storybook/preview.tsx).
     * They join the import graph so a branch that dirties something they import gets its own copy.
     */
    previewFiles?: string[];
    /** Which worktrees become branches (opt-in by default; see selection.ts). */
    selection?: SelectionOptions;
    resolve: ResolveFn;
    /** URL prefix the branch refs are served from. */
    refBase?: string;
    /** Watch worktrees and git metadata, refreshing automatically. */
    watch?: boolean | { hub?: boolean };
    /**
     * Adds directory trees to an existing watcher whose events reach `notify()` (e.g. Vite's, which
     * already ignores node_modules and .git). Without one, storyhub falls back to fs.watch.
     */
    addWatchRoots?: (roots: string[]) => void;
    debounceMs?: number;
    log?: (msg: string) => void;
}

export interface InternalBranch extends BranchState {
    edges: Edges;
}

/**
 * One published state of the hub. Versions are immutable: a refresh builds a new one and swaps it
 * in, reusing every branch whose inputs did not change (structural sharing). A reader that holds a
 * version (`hub.snapshot()`) sees one consistent state however long it takes, never a mix of two.
 */
export interface GraphVersion {
    /** Increases by one with every published version. */
    readonly id: number;
    readonly hubHead: string;
    readonly hubStories: readonly string[];
    readonly hubEdges: Edges;
    /** The hub plus every selected worktree. */
    readonly worktrees: readonly Worktree[];
    /** Every worktree of the repo, selected or not. */
    readonly allWorktrees: ReadonlyArray<Worktree & { selected: boolean }>;
    readonly branches: ReadonlyMap<string, InternalBranch>;
}

const EMPTY: GraphVersion = Object.freeze({ id: 0, hubHead: '', hubStories: [], hubEdges: new Map(), worktrees: [], allWorktrees: [], branches: new Map() });

/** What changed in git metadata. */
type GitChange = 'heads' | 'config' | 'worktrees' | 'other';

/** Work waiting for the next refresh. */
interface Pending {
    /** Recompute every branch from git (an explicit refresh, or startup). */
    all: boolean;
    git: Set<GitChange>;
    /** With 'heads': which HEADs may have moved: 'all', 'hub', `ref:<refname>` or `wt:<worktree git dir name>`. */
    heads: Set<string>;
    /** Files in the hub checkout changed. */
    hub: boolean;
    /** Branch id → its files that changed (worktree relative), or null to re-read the whole worktree. */
    branches: Map<string, Set<string> | null>;
}
const nothing = (): Pending => ({ all: false, git: new Set(), heads: new Set(), hub: false, branches: new Map() });
const hasWork = (p: Pending) => p.all || p.git.size > 0 || p.hub || p.branches.size > 0;

/** Directories whose files never affect what Storybook renders, relative to a checkout's root. */
const IGNORED = /(^|[\\/])(node_modules|\.git|dist|storybook-static|\.turbo|\.next|coverage)([\\/]|$)/;
/** Git metadata that never changes what a branch shows (objects, logs, our own records, index stat caches). */
const GIT_NOISE = /(^|\/)(objects|logs|hooks|lfs|info|storyhub)(\/|$)|(^|\/)(index|COMMIT_EDITMSG|FETCH_HEAD|ORIG_HEAD|AUTO_MERGE|MERGE_MSG|gc\.pid|gc\.log)$|\.lock$/;

const now = () => performance.timeOrigin + performance.now();
/** A file's modification stamp, or '-' when it is missing. */
const stamp = async (file: string) => {
    const st = await stat(file).catch(() => null);
    return st ? `${st.mtimeMs}:${st.size}` : '-';
};
/** Benchmarks (bench/swarm) observe refreshes through this hook; it costs nothing when unset. */
const PROBE = Symbol.for('storyhub.probe');
type Probe = (type: string, data: unknown) => void;
const probe = (type: string, data: unknown) => (globalThis as { [PROBE]?: Probe })[PROBE]?.(type, data);

/** A branch state computed in this refresh, and whether its worktree's files were (re)read for it. */
interface Outcome {
    state: InternalBranch;
    read: boolean;
}

export class StoryHub extends EventEmitter {
    readonly root: string;
    readonly refBase: string;
    private version: GraphVersion = EMPTY;
    private ctx: GraphContext;
    private gitWatchers: Watch[] = [];
    private watchHost: WatchHost = createWatchHost();
    private recheckTimer: NodeJS.Timeout | undefined;
    private pollTimer: NodeJS.Timeout | undefined;
    /** The git metadata as the latest refresh found it (see `pollGit`). */
    private gitSeen: string | null = null;
    /** One watcher per watched checkout (worktrees, and the hub when it is not watched by a builder). */
    private trees = new Map<string, TreeWatcher>();
    /** Worktrees being watched as branches, possibly not yet published: path → branch id. */
    private shown = new Map<string, string>();
    private timer: NodeJS.Timeout | undefined;
    private running: Promise<void> | null = null;
    private pending: Pending = nothing();
    /** Hub working-tree changes per merge base; valid until the hub's files or HEAD change. */
    private hubSide = new Map<string, Promise<FileChange[]>>();
    /** merge-base(hub HEAD, branch HEAD), which only depends on the two commits. */
    private mergeBases = new Map<string, Promise<string | null>>();
    private detector: ChangeDetector;
    private detectorReady = false;
    private catFile: CatFile;
    private heads: HeadReader | null = null;
    private commonDir = '';
    /** The hub's tracked and unignored files, as of the last full refresh. */
    private hubFiles = new Set<string>();
    /** The hub's file list and the HEAD it was read at, reused while neither changes. */
    private hubListing: { head: string; files: string[] } | null = null;
    /**
     * Branches being read for the first time. That read (a git diff of the whole worktree) runs
     * outside the refresh queue, so a joining agent never holds up the others; the branch is
     * published when it is ready. Edits to it meanwhile are noted in `joinEvents`.
     */
    private joining = new Map<string, { path: string; done: Promise<void> }>();
    /** What happened in each joining branch while it was read: file, directory, or "re-read it all". */
    private joinEvents = new Map<string, Map<string, 'file' | 'dir' | 'whole'>>();
    /**
     * Branches read before the refresh that started their read published their worktree: the
     * first version that lists the worktree adopts them (see `publish`).
     */
    private joined = new Map<string, { path: string; head: string; hub: HubInputs; state: InternalBranch }>();
    private closed = false;
    /** Per-branch shape (dirty files + affected stories); a change means rendered modules are stale. */
    private shapes = new Map<string, string>();
    /** Branch id → the graph version its structure last changed in (see `generationOf`). */
    private generations = new Map<string, number>();
    private fingerprints = new WeakMap<InternalBranch, string>();
    private lastFingerprint = '';
    private previewFingerprint: string | undefined;
    private configDirRel: string | null;
    /** Time spent per step of the current refresh, for benchmarks (summed over branches). */
    private steps: Record<string, number> = {};
    /** With STORYHUB_DEBUG=timing: when each branch's oldest unpublished event arrived. */
    private eventAt = new Map<string, number>();
    /** Steps awaited right now, by name: what a stuck refresh is waiting for. */
    private inFlight = new Map<string, number>();
    private async step<T>(name: string, work: Promise<T>): Promise<T> {
        const t0 = now();
        this.inFlight.set(name, (this.inFlight.get(name) ?? 0) + 1);
        try {
            return await work;
        } finally {
            this.steps[name] = (this.steps[name] ?? 0) + (now() - t0);
            const n = (this.inFlight.get(name) ?? 1) - 1;
            if (n) this.inFlight.set(name, n);
            else this.inFlight.delete(name);
        }
    }

    /** The engine's state, for diagnosing a refresh that does not finish. */
    diagnostics(): Record<string, unknown> {
        return {
            version: this.version.id,
            branches: this.version.branches.size,
            running: !!this.running,
            timer: !!this.timer,
            pending: { all: this.pending.all, git: [...this.pending.git], hub: this.pending.hub, branches: [...this.pending.branches.keys()] },
            inFlight: Object.fromEntries(this.inFlight),
            joining: [...this.joining.keys()],
            joined: [...this.joined.keys()],
            deferred: [...this.joinEvents.keys()],
            watchedTrees: this.trees.size,
            watcher: this.watchHost.kind,
            watchHandles: this.watchHandles
        };
    }

    private constructor(root: string, private opts: StoryHubOptions) {
        super();
        this.root = root;
        this.refBase = (opts.refBase ?? '/__storyhub').replace(/\/$/, '');
        this.ctx = { hubRoot: root, specs: new SpecCache(), resolver: new ResolveCache(opts.resolve) };
        this.configDirRel = opts.configDir ? relInside(root, realpath(opts.configDir)) : null;
        this.detector = new ChangeDetector(root, this.ctx.specs);
        this.catFile = new CatFile(root);
    }

    static async create(opts: StoryHubOptions): Promise<StoryHub> {
        const hub = new StoryHub(await gitToplevel(opts.cwd), opts);
        probe('hub', hub);
        hub.commonDir = await gitCommonDir(hub.root);
        hub.heads = new HeadReader(hub.commonDir);
        if (opts.watch) hub.startWatching();
        await hub.refresh();
        return hub;
    }

    /** The current version. Hold on to it to read a consistent state across awaits. */
    snapshot(): GraphVersion {
        return this.version;
    }

    get worktrees(): readonly Worktree[] {
        return this.version.worktrees;
    }
    get allWorktrees(): ReadonlyArray<Worktree & { selected: boolean }> {
        return this.version.allWorktrees;
    }
    get branches(): ReadonlyMap<string, InternalBranch> {
        return this.version.branches;
    }
    get hubEdges(): Edges {
        return this.version.hubEdges;
    }
    /** A copy: callers may sort it. */
    get hubStories(): string[] {
        return [...this.version.hubStories];
    }

    /** Recomputes everything from git. Resolves once a refresh that started after this call has finished. */
    refresh(): Promise<void> {
        this.pending.all = true;
        return this.drain();
    }

    /** Runs refreshes until no work is left. Concurrent callers share the same run. */
    private drain(): Promise<void> {
        if (this.running) return this.running;
        if (!hasWork(this.pending)) return Promise.resolve();
        const run = async () => {
            try {
                while (hasWork(this.pending)) {
                    const work = this.pending;
                    this.pending = nothing();
                    await this.compute(work);
                }
            } finally {
                this.running = null;
            }
        };
        // started after `running` is set: a run that finished synchronously would otherwise clear
        // it first and leave a settled promise behind, and no refresh would ever start again
        this.running = Promise.resolve().then(run);
        return this.running;
    }

    /**
     * One refresh. A branch's state depends on its worktree's files and HEAD, and on the hub's HEAD,
     * stories and files; only branches whose inputs changed are recomputed, and the rest are shared
     * with the previous version. An edit in a worktree updates that branch alone, without git when
     * the file's content can be compared with the merge base directly. A commit that only adds to a
     * branch changes nothing it shows. Re-reading the repo's shape (worktrees, selection, hub HEAD
     * and stories) happens only when git metadata says it moved.
     */
    private async compute(work: Pending): Promise<void> {
        const start = now();
        const prev = this.version;
        const slow = setTimeout(() => this.opts.log?.('storyhub: a refresh has been running for 30s; branches may be out of date'), 30_000);
        slow.unref();
        try {
            await this.computeAndPublish(work, prev, start);
        } finally {
            clearTimeout(slow);
        }
    }

    private async computeAndPublish(work: Pending, prev: GraphVersion, start: number): Promise<void> {
        // the git metadata this refresh is about to read, for the poll to compare with; a refresh of
        // saved files alone reads none, and keeps the stats off an edit's path
        if (this.watching && this.commonDir && (work.all || work.git.size > 0 || this.gitSeen === null)) this.gitSeen = await this.gitSignature();
        const quick = !work.all && !work.hub && prev !== EMPTY && !work.git.has('worktrees') && !work.git.has('other');
        if (quick && (await this.step('quick', this.computeQuick(work, prev, start)))) return;
        const result = await this.step('full', this.computeFull(work, prev));
        this.publish(this.withJoined(result.next, prev), result.outcomes, start);
        // read for a worktree this refresh did not end up showing (turned off meanwhile)
        for (const id of this.joined.keys()) if (!this.version.worktrees.some(w => w.id === id)) this.joined.delete(id);
    }

    /** Re-reads the repo's shape with git, then updates branches. */
    private async computeFull(work: Pending, prev: GraphVersion): Promise<{ next: GraphVersion; outcomes: Map<string, Outcome> }> {
        // independent reads, side by side
        const [all, selection, hubHead] = await Promise.all([
            this.step('listWorktrees', listWorktrees(this.root)),
            this.step('selection', readSelection(this.root, this.opts.selection)),
            this.step('hubHead', this.readHubHead())
        ]);
        const allWorktrees = all.map(wt => ({ ...wt, selected: isSelected(wt, selection) }));
        const worktrees = allWorktrees.filter(wt => wt.isHub || wt.selected);
        if (timingOn) timingLog(`full refresh lists ${all.length} worktrees, ${worktrees.length - 1} on`);
        // watch new worktrees before reading them, so an edit made meanwhile is not missed
        this.syncWatchers(worktrees);
        this.heads?.forget();
        // the hub's files only change with an edit in the hub or a move of its HEAD
        const reuse = !work.all && !work.hub && this.hubListing?.head === hubHead;
        const files = reuse ? this.hubListing!.files : (await this.step('hubFiles', git(this.root, ['ls-files', '-co', '--exclude-standard', '-z']))).split('\0').filter(Boolean);
        this.hubListing = { head: hubHead, files };
        if (!this.detectorReady) {
            await this.detector.init(files);
            this.detectorReady = true;
        }
        this.hubFiles = new Set(files);
        const hubStories = files.filter(rel => this.opts.isStoryFile(rel));
        const hubChanged = work.all || work.hub || hubHead !== prev.hubHead || !sameList(hubStories, prev.hubStories);
        if (hubChanged) {
            this.hubSide = new Map();
            if (hubHead !== prev.hubHead) this.mergeBases = new Map();
        }
        const previewFiles = this.opts.previewFiles ?? [];
        const hubEdges = hubChanged ? await buildHubGraph(this.ctx, [...hubStories, ...previewFiles]) : prev.hubEdges;
        const hub = { hubHead, hubStories, hubEdges };
        // branches keep what git told them about their own files unless their HEAD or the hub's moved
        const keepChanges = !work.all && hubHead === prev.hubHead;
        const outcomes = new Map<string, Outcome>();
        await Promise.all(
            worktrees
                .filter(wt => !wt.isHub)
                .map(async wt => {
                    const old = prev.branches.get(wt.id);
                    const rels = work.branches.get(wt.id);
                    // a full re-read (startup, refresh()) returns complete; only live joins run apart
                    if (!old && !work.all && this.join(wt, rels, hub)) return;
                    const same = old && !old.error && old.worktree.path === wt.path && old.worktree.branch === wt.branch;
                    if (!same || !keepChanges || rels === null) return outcomes.set(wt.id, { state: await this.computeBranch(wt, hub), read: true });
                    let state = old;
                    if (old.worktree.head !== wt.head) {
                        if (!(await this.onlyAdds(old, wt.head, hubHead))) return outcomes.set(wt.id, { state: await this.computeBranch(wt, hub), read: true });
                        state = { ...old, worktree: wt };
                    }
                    if (rels || hubChanged) return outcomes.set(wt.id, { state: await this.updateBranch(state, rels ?? new Set(), hub), read: !!rels });
                    outcomes.set(wt.id, { state, read: false });
                })
        );
        for (const old of prev.worktrees) {
            if (!old.isHub && !worktrees.some(w => w.path === old.path)) this.forgetWorktree(old.path);
        }
        const branches = new Map<string, InternalBranch>();
        for (const [id, o] of outcomes) branches.set(id, o.state);
        // outcomes that only carried the old state over are not news
        for (const [id, o] of outcomes) if (o.state === prev.branches.get(id)) outcomes.delete(id);
        return { next: { id: prev.id + 1, hubHead, hubStories, hubEdges, worktrees, allWorktrees, branches: sortById(branches) }, outcomes };
    }

    /**
     * Handles commits, selection changes and file edits without re-listing the repo. Returns false
     * when it cannot (the hub's HEAD moved, a branch was renamed, HEAD files are unreadable), and
     * the caller does a full refresh instead.
     *
     * Each branch is published as soon as it is ready: with many agents saving at once, one slow
     * branch must not hold back what the others show.
     */
    private async computeQuick(work: Pending, prev: GraphVersion, start: number): Promise<boolean> {
        let allWorktrees = prev.allWorktrees;
        if (work.git.has('heads')) {
            if (!this.heads) return false;
            const reader = this.heads;
            const wanted = (w: Worktree) => {
                if (work.heads.has('all')) return true;
                if (w.isHub && work.heads.has('hub')) return true;
                // file systems may report the ref's directory rather than the ref itself
                const ref = w.branch && `refs/heads/${w.branch}`;
                if (ref && [...work.heads].some(h => h.startsWith('ref:') && (ref === h.slice(4) || ref.startsWith(`${h.slice(4)}/`)))) return true;
                const name = reader.gitDirName(w.path);
                return name === undefined ? [...work.heads].some(h => h.startsWith('wt:')) : work.heads.has(`wt:${name}`);
            };
            const targets = allWorktrees.filter(wanted);
            const heads = await this.step('heads', Promise.all(targets.map(w => reader.read(w.path))));
            const moved = new Map<string, string>();
            for (let i = 0; i < targets.length; i++) {
                const h = heads[i];
                const w = targets[i];
                if (!h || h.branch !== w.branch || (w.isHub && h.head !== w.head)) return false;
                if (h.head !== w.head) moved.set(w.path, h.head);
            }
            if (moved.size) allWorktrees = allWorktrees.map(w => (moved.has(w.path) ? { ...w, head: moved.get(w.path)! } : w));
        }
        if (work.git.has('config')) {
            const selection = await this.step('selection', readSelection(this.root, this.opts.selection));
            allWorktrees = allWorktrees.map(w => ({ ...w, selected: isSelected(w, selection) }));
        }
        const worktrees = allWorktrees.filter(w => w.isHub || w.selected);
        this.syncWatchers(worktrees);
        for (const old of prev.worktrees) {
            if (!old.isHub && !worktrees.some(w => w.path === old.path)) this.forgetWorktree(old.path);
        }
        // the repo's shape first (branches turned off disappear), then each branch as it is ready
        if (allWorktrees !== prev.allWorktrees) {
            // on top of the current version: a branch may have joined since this refresh started
            const cur = this.version;
            const branches = new Map([...cur.branches].filter(([id, b]) => worktrees.some(w => w.id === id && w.path === b.worktree.path)));
            this.publish({ ...cur, id: cur.id + 1, worktrees, allWorktrees, branches }, new Map(), start);
        }
        const hub = { hubHead: prev.hubHead, hubStories: prev.hubStories, hubEdges: prev.hubEdges };
        await Promise.all(
            worktrees
                .filter(wt => !wt.isHub)
                .map(async wt => {
                    const old = this.version.branches.get(wt.id) ?? prev.branches.get(wt.id);
                    const rels = work.branches.get(wt.id);
                    if (!old && this.join(wt, rels, hub)) return;
                    let outcome: Outcome | null = null;
                    if (!old || old.error || old.worktree.path !== wt.path || rels === null) outcome = { state: await this.computeBranch(wt, hub), read: true };
                    else {
                        let state = old;
                        if (old.worktree.head !== wt.head) {
                            if (await this.onlyAdds(old, wt.head, prev.hubHead)) state = { ...old, worktree: wt };
                            else outcome = { state: await this.computeBranch(wt, hub), read: true };
                        }
                        if (!outcome && rels) outcome = { state: await this.updateBranch(state, rels, hub), read: true };
                        else if (!outcome && state !== old) outcome = { state, read: false };
                    }
                    if (outcome) this.publishBranch(wt.id, outcome, start);
                })
        );
        return true;
    }

    /** Publishes a version with one branch's new state, on top of whatever is current. */
    private publishBranch(id: string, outcome: Outcome, start: number): void {
        const cur = this.version;
        // turned off meanwhile: nothing to show
        if (!cur.worktrees.some(w => w.id === id)) return;
        const isNew = !cur.branches.has(id);
        const branches = new Map(cur.branches).set(id, outcome.state);
        this.publish({ ...cur, id: cur.id + 1, branches: isNew ? sortById(branches) : branches }, new Map([[id, outcome]]), start);
    }

    /**
     * Whether moving a branch from its old HEAD to `head` leaves what it shows unchanged: `head` is a
     * new commit on top of the old one (a plain `git commit`), so the merge base stays put and the
     * working tree, which is what branches show, did not move. A commit already in the hub's
     * history (a fast-forward to main) moves the merge base, and does not count.
     */
    private async onlyAdds(old: InternalBranch, head: string, hubHead: string): Promise<boolean> {
        const parents = await this.step('catFile', this.catFile.parents(head));
        if (!parents || parents.length !== 1 || parents[0] !== old.worktree.head || !old.mergeBase) return false;
        // the old HEAD has commits of its own: the hub contains neither it nor anything built on it
        if (old.worktree.head !== old.mergeBase) return true;
        return !(await this.reachableFromHub(head, hubHead, old.mergeBase));
    }

    /** Whether `commit` (a child of `base`) is in the hub's history; walks back from the hub's HEAD to `base`. */
    private async reachableFromHub(commit: string, hubHead: string, base: string): Promise<boolean> {
        const queue = [hubHead];
        const seen = new Set<string>(queue);
        while (queue.length) {
            const c = queue.shift()!;
            if (c === commit) return true;
            if (c === base) continue; // nothing behind the base can be its child
            if (seen.size > 2000) return true; // too far to walk: assume the worst
            const parents = await this.catFile.parents(c);
            if (!parents) return true;
            for (const p of parents) {
                if (seen.has(p)) continue;
                seen.add(p);
                queue.push(p);
            }
        }
        return false;
    }

    /** Makes `next` the current version and tells listeners what changed. */
    private publish(next: GraphVersion, outcomes: Map<string, Outcome>, start: number): void {
        const adopted = this.adoptJoined(next);
        if (adopted !== next) for (const id of adopted.branches.keys()) if (!next.branches.has(id)) outcomes = new Map(outcomes).set(id, { state: adopted.branches.get(id)!, read: true });
        next = adopted;
        this.version = next;
        const resolver = this.ctx.resolver.stats;
        probe('refresh', { start, end: now(), version: next.id, branches: [...outcomes.keys()], read: [...outcomes].filter(([, o]) => o.read).map(([id]) => id), resolver: { ...resolver }, steps: this.steps });
        if (timingOn) this.logTiming(next, outcomes, start);
        this.ctx.resolver.stats = { calls: 0, misses: 0, ms: 0, slowest: 0 };
        this.steps = {};

        // 'structure': branches whose dirty set or story list changed since the last refresh. Their
        // already-built modules may resolve imports the old way, so builders rebuild them and
        // their iframes reload. Branches seen for the first time need no reload.
        const restructured: string[] = [];
        for (const id of outcomes.keys()) {
            const b = next.branches.get(id);
            if (!b) continue;
            const shape = JSON.stringify([[...b.dirty].sort(), b.affectedStories]);
            if (this.shapes.has(id) && this.shapes.get(id) !== shape) restructured.push(id);
            if (this.shapes.get(id) !== shape) this.generations.set(id, next.id);
            this.shapes.set(id, shape);
        }
        for (const id of this.shapes.keys()) {
            if (next.branches.has(id)) continue;
            this.shapes.delete(id);
            this.generations.delete(id);
        }
        // 'previews': which branches load their own preview files changed
        const previewFingerprint = JSON.stringify([...next.branches.values()].filter(b => b.previewOverrides.length).map(b => [b.worktree.id, b.previewOverrides]));
        const previewsChanged = this.previewFingerprint !== undefined && this.previewFingerprint !== previewFingerprint;
        this.previewFingerprint = previewFingerprint;

        const fingerprint = [...next.branches.values()].map(b => this.fingerprintOf(b)).join('\n');
        if (fingerprint !== this.lastFingerprint) {
            this.lastFingerprint = fingerprint;
            this.opts.log?.(`storyhub: ${next.branches.size} branch(es) refreshed in ${Math.round(now() - start)}ms`);
            this.emit('change', this.summaries());
        }
        if (previewsChanged) this.emit('previews');
        if (restructured.length) this.emit('structure', restructured);
    }

    private logTiming(next: GraphVersion, outcomes: Map<string, Outcome>, start: number): void {
        const end = now();
        const steps = Object.entries(this.steps)
            .filter(([name, ms]) => ms >= 1 && name !== 'quick' && name !== 'full')
            .map(([name, ms]) => `${name} ${ms.toFixed(0)}`)
            .join(', ');
        const r = this.ctx.resolver.stats;
        const ids = outcomes.size ? [...outcomes.keys()] : [...this.eventAt.keys()].filter(k => k === '(hub)');
        for (const id of ids) {
            const first = this.eventAt.get(id);
            this.eventAt.delete(id);
            const waited = first === undefined ? '' : `waited ${Math.max(0, start - first).toFixed(0)}ms, `;
            timingLog(`${id} published v${next.id}: ${waited}refresh ${(end - start).toFixed(0)}ms (${steps || 'no steps'}; resolves ${r.calls}, ${r.misses} new, ${r.ms.toFixed(0)}ms)`);
        }
    }

    private fingerprintOf(b: InternalBranch): string {
        let fp = this.fingerprints.get(b);
        if (fp === undefined) {
            fp = JSON.stringify([b.worktree, b.mergeBase, b.changes, b.drift, b.affectedStories, b.previewOverrides, b.error]);
            this.fingerprints.set(b, fp);
        }
        return fp;
    }

    private mergeBaseOf(hubHead: string, head: string): Promise<string | null> {
        const key = `${hubHead}\0${head}`;
        let hit = this.mergeBases.get(key);
        if (!hit) this.mergeBases.set(key, (hit = mergeBase(this.root, hubHead, head)));
        return hit;
    }

    private hubSideOf(base: string): Promise<FileChange[]> {
        let hit = this.hubSide.get(base);
        if (!hit) {
            hit = workingChanges(this.root, base);
            hit.catch(() => this.hubSide.delete(base));
            this.hubSide.set(base, hit);
        }
        return hit;
    }

    /**
     * Starts reading a branch seen for the first time, outside the refresh queue (see `joining`).
     * Returns false when the branch cannot join that way, and the caller reads it inline.
     * `rels`: edits to it that this refresh was asked to handle; they wait for the join.
     */
    private join(wt: Worktree, rels: Set<string> | null | undefined, hub: HubInputs): boolean {
        if (this.closed) return false;
        const current = this.joining.get(wt.id);
        if (current && current.path !== wt.path) return false;
        let noted = this.joinEvents.get(wt.id);
        if (!noted) this.joinEvents.set(wt.id, (noted = new Map()));
        if (rels === null) noted.set('', 'whole');
        else if (rels) for (const rel of rels) if (noted.get(rel) !== 'whole') noted.set(rel, 'file');
        if (current) return true;
        const done = (async () => {
            // watching first (the worker confirms), then the read, which sees every earlier write
            await this.watchHost.flush();
            const startedAt = Date.now();
            const state = await this.computeBranch(wt, hub);
            const events = this.joinEvents.get(wt.id) ?? new Map<string, 'file' | 'dir' | 'whole'>();
            const checked = new Map(events);
            let after = await this.writtenSince(wt.path, checked, startedAt);
            // noted while those were checked: certainly after the read started
            for (const [rel, kind] of events) {
                if (checked.get(rel) === kind || after === null) continue;
                if (kind !== 'file') after = null;
                else (after ??= new Set()).add(rel);
            }
            this.joining.delete(wt.id);
            this.joinEvents.delete(wt.id);
            if (this.closed) return;
            const cur = this.version;
            const still = cur.worktrees.find(w => w.id === wt.id);
            if (!still) {
                // the refresh that started this read has not published the worktree yet
                if (this.running) this.joined.set(wt.id, { path: wt.path, head: wt.head, hub, state });
                if (after !== undefined) this.redo(wt.id, after);
                return;
            }
            if (still.path !== wt.path) return;
            // the hub moved, or the branch's HEAD, while it was read: read it again
            const stale = cur.hubHead !== hub.hubHead || cur.hubEdges !== hub.hubEdges || still.head !== wt.head;
            if (!stale) this.publishBranch(wt.id, { state, read: true }, now());
            const redo = stale ? null : after;
            if (redo !== undefined) this.redo(wt.id, redo);
        })();
        this.joining.set(wt.id, { path: wt.path, done });
        done.catch(err => this.opts.log?.(`storyhub: reading ${wt.id} failed: ${err}`));
        return true;
    }

    /** Asks the next refresh to look at `files` of a branch again (null: all of it). */
    private redo(id: string, files: Set<string> | null): void {
        const held = this.pending.branches.get(id);
        if (files === null || held === null) this.pending.branches.set(id, null);
        else this.pending.branches.set(id, new Set([...(held ?? []), ...files]));
        this.schedule();
    }

    /** `next` with the branches in `joined` whose worktree it lists, read against the same hub. */
    private adoptJoined(next: GraphVersion): GraphVersion {
        if (!this.joined.size) return next;
        let branches: Map<string, InternalBranch> | null = null;
        for (const [id, j] of this.joined) {
            const w = next.worktrees.find(x => x.id === id);
            if (!w) continue;
            this.joined.delete(id);
            if (next.branches.has(id) || w.path !== j.path) continue;
            if (w.head !== j.head || next.hubHead !== j.hub.hubHead || next.hubEdges !== j.hub.hubEdges) {
                this.redo(id, null);
                continue;
            }
            (branches ??= new Map(next.branches)).set(id, j.state);
        }
        return branches ? { ...next, branches: sortById(branches) } : next;
    }

    /**
     * Of the events noted while a branch was read, those the read may have missed: files written
     * (or gone) since `since`. A worktree's own checkout reports every file it wrote just after
     * storyhub starts watching it, and the read already saw all of those. Returns null for "read
     * it all again" and undefined for nothing.
     */
    private async writtenSince(root: string, events: Map<string, 'file' | 'dir' | 'whole'>, since: number): Promise<Set<string> | null | undefined> {
        if ([...events.values()].includes('whole')) return null;
        const kept = new Set<string>();
        let dirs = false;
        await Promise.all(
            [...events].map(async ([rel, kind]) => {
                const st = await stat(join(root, rel)).catch(() => null);
                // gone, or written since: the read may not have seen it
                if (st && st.mtimeMs < since - 1) return;
                if (kind === 'dir') dirs = true;
                else kept.add(rel);
            })
        );
        if (dirs) return null;
        return kept.size ? kept : undefined;
    }

    /** `next`, plus branches that joined (were published) after `prev` while `next` was computed. */
    private withJoined(next: GraphVersion, prev: GraphVersion): GraphVersion {
        let branches: Map<string, InternalBranch> | null = null;
        for (const [id, b] of this.version.branches) {
            if (next.branches.has(id) || prev.branches.has(id)) continue;
            if (!next.worktrees.some(w => w.id === id && w.path === b.worktree.path)) continue;
            if (b.worktree.head !== next.worktrees.find(w => w.id === id)!.head || next.hubHead !== this.version.hubHead) continue;
            (branches ??= new Map(next.branches)).set(id, b);
        }
        return branches ? { ...next, branches: sortById(branches) } : next;
    }

    /** The hub's HEAD commit, from .git when it can be read there. */
    private async readHubHead(): Promise<string> {
        const h = await this.heads?.read(this.root).catch(() => null);
        if (h?.head) return h.head;
        return (await git(this.root, ['rev-parse', 'HEAD'])).trim();
    }

    /** A branch from scratch: its merge base and changed files from git, then its graph. */
    private async computeBranch(wt: Worktree, hub: HubInputs): Promise<InternalBranch> {
        try {
            // a worktree at the hub's commit (an agent that just started from main) is its own merge base
            const base = wt.head === hub.hubHead ? wt.head : await this.step('mergeBase', this.mergeBaseOf(hub.hubHead, wt.head));
            if (!base) return { ...emptyBranch(wt), error: 'no common history with the hub checkout' };
            return await this.derive(wt, base, await this.step('gitDiff', workingChanges(wt.path, base)), hub);
        } catch (err) {
            return { ...emptyBranch(wt), error: err instanceof Error ? err.message : String(err) };
        }
    }

    /**
     * A branch after some of its files changed: each one is compared with the merge base directly
     * (see ChangeDetector), and the graph is rebuilt from the cached parse of every other file.
     * Anything the detector cannot settle falls back to asking git about the whole worktree.
     */
    private async updateBranch(prev: InternalBranch, rels: Set<string>, hub: HubInputs): Promise<InternalBranch> {
        // a branch's own .gitattributes may convert line endings or filter content: ask git
        if (!this.detector.enabled || [...rels, ...prev.changes.map(c => c.rel)].some(rel => rel.endsWith('.gitattributes'))) return this.computeBranch(prev.worktree, hub);
        try {
            const kinds = new Map(prev.changes.map(c => [c.rel, c.kind]));
            await Promise.all(
                [...rels].map(async rel => {
                    const kind = await this.step('classify', this.detector.classify(prev.worktree.path, prev.mergeBase, rel));
                    // a path that is gone may have been a directory: its files changed too
                    if (kind === null && !existsSync(join(prev.worktree.path, rel)) && prev.changes.some(c => c.rel.startsWith(`${rel}/`))) throw new Error(`${rel} was a directory`);
                    if (kind) kinds.set(rel, kind);
                    else kinds.delete(rel);
                })
            );
            const changes = [...kinds].map(([rel, kind]) => ({ rel, kind })).sort((x, y) => x.rel.localeCompare(y.rel));
            return await this.derive(prev.worktree, prev.mergeBase, changes, hub);
        } catch {
            return this.computeBranch(prev.worktree, hub);
        }
    }

    /** Everything a branch shows, from its changed files: graph, dirty set, stories, drift. */
    private async derive(wt: Worktree, base: string, changes: FileChange[], hub: HubInputs): Promise<InternalBranch> {
        const hubChanges = await this.step('hubSide', this.hubSideOf(base));
        const hubChanged = new Set(hubChanges.map(c => c.rel));
        const diverged = changes.filter(c => hubChanged.has(c.rel)).map(c => c.rel);

        const deleted = new Set(changes.filter(c => c.kind === 'D').map(c => c.rel));
        const entries = new Set(hub.hubStories.filter(s => !deleted.has(s)));
        for (const c of changes) if (c.kind !== 'D' && this.opts.isStoryFile(c.rel)) entries.add(c.rel);

        const previewFiles = this.opts.previewFiles ?? [];
        const graph = await this.step('graph', buildBranchGraph(this.ctx, hub.hubEdges, wt.path, changes, [...entries, ...previewFiles]));
        const dirty = reverseClosure(graph.edges, changes.map(c => c.rel));
        // A story main added after this branch split is unchanged here but absent from the
        // worktree; it cannot render in the branch's module namespace, so it is not offered.
        const affectedStories = [...entries].filter(s => dirty.has(s) && existsSync(join(wt.path, s))).sort();
        const drift = classifyDrift(changes, this.configDirRel, diverged, new Set(previewFiles));
        const previewOverrides = previewFiles.filter(f => dirty.has(f) && existsSync(join(wt.path, f)));
        const changedRels = new Set(changes.map(c => c.rel));
        const staleFiles = [...dirty].filter(f => hubChanged.has(f) && !changedRels.has(f) && existsSync(join(wt.path, f))).sort();
        if (staleFiles.length) drift.push('behind');
        if (graph.missingDeps.length) drift.push('missing-dep');
        return { worktree: wt, mergeBase: base, changes, drift, diverged, dirty, affectedStories, staleFiles, previewOverrides, missingDeps: graph.missingDeps, edges: graph.edges };
    }

    summaries(version: GraphVersion = this.version): BranchSummary[] {
        return [...version.branches.values()].map(b => ({
            id: b.worktree.id,
            branch: b.worktree.branch,
            path: b.worktree.path,
            head: b.worktree.head,
            mergeBase: b.mergeBase,
            drift: b.drift,
            changedFiles: b.changes.length,
            affectedStories: b.affectedStories.length,
            refUrl: `${this.refBase}/${b.worktree.id}`,
            ...(b.error ? { error: b.error } : {})
        }));
    }

    /** The branch whose worktree contains `abs`, if any (in `version`, by default the current one). */
    /**
     * A number that changes whenever the branch's structure (dirty files, affected stories) does:
     * previews load the branch's story importers under it, so a new structure is a new module.
     */
    generationOf(id: string): number {
        return this.generations.get(id) ?? 0;
    }

    branchForPath(abs: string, version: GraphVersion = this.version): InternalBranch | undefined {
        for (const b of version.branches.values()) if (relInside(b.worktree.path, abs) !== null) return b;
        return undefined;
    }

    /** Import chain from a story to the nearest changed file, explaining why it is affected. */
    reason(branchId: string, storyRel: string, version: GraphVersion = this.version): string[] | null {
        const b = version.branches.get(branchId);
        if (!b) return null;
        return importChain(b.edges, storyRel, new Set(b.changes.map(c => c.rel)));
    }

    /**
     * Feed file events from an existing watcher (e.g. Vite's) instead of watching the hub twice.
     * An event in a branch's worktree refreshes that branch only; one in the hub refreshes them all.
     */
    notify(event: string, abs: string): void {
        const owner = this.ownerOf(abs);
        if (!owner) return;
        const rel = relInside(owner.root, abs);
        if (rel === null || IGNORED.test(rel)) return;
        if (timingOn) {
            const key = owner.id ?? '(hub)';
            if (!this.eventAt.has(key)) this.eventAt.set(key, now());
            logEventDelay(event, abs, `${key} ${rel}`);
        }
        // the stat stamp could miss a rewrite within its resolution; the event cannot
        this.ctx.specs.invalidate(abs);
        // macOS reports most saves as renames, which watchers pass on as adds; a file that already
        // existed changes no import resolution, so its "add" is an edit
        const added = event === 'add' && !this.existed(owner.id, rel);
        const structural = added || event === 'unlink' || event === 'addDir' || event === 'unlinkDir';
        if (!owner.id) {
            if (structural) this.ctx.resolver.invalidateFor(realpath(abs));
            if (rel.endsWith('.gitattributes')) this.detectorReady = false;
            this.pending.hub = true;
        } else {
            if (structural) this.ctx.resolver.invalidateFor(realpath(abs), owner.root);
            const id = owner.id;
            const whole = event === 'addDir' || event === 'unlinkDir' || rel.endsWith('.gitignore') || rel.endsWith('.gitattributes');
            if (rel.endsWith('.gitignore')) this.detector.forgetVisible(owner.root);
            // a branch being read for the first time: note it for when that read is done
            const noted = this.joinEvents.get(id);
            if (noted) {
                const kind = rel.endsWith('.gitignore') || rel.endsWith('.gitattributes') ? 'whole' : event === 'addDir' || event === 'unlinkDir' ? 'dir' : 'file';
                if (noted.get(rel) !== 'whole') noted.set(rel, kind);
                return;
            }
            const files = this.pending.branches.get(id);
            if (whole || files === null) this.pending.branches.set(id, null);
            else if (files) files.add(rel);
            else this.pending.branches.set(id, new Set([rel]));
        }
        this.schedule();
    }

    /** Whether `rel` existed in a checkout before this event, as far as the last refresh knows. */
    private existed(id: string | null, rel: string): boolean {
        const change = id ? this.version.branches.get(id)?.changes.find(c => c.rel === rel) : undefined;
        if (change) return change.kind !== 'D';
        return this.hubFiles.has(rel);
    }

    /**
     * Which checkout holds `abs`: a shown worktree (the innermost, when checkouts nest) or the hub.
     * Worktrees count from the moment they are watched, before their first refresh is published,
     * so an edit made right after an agent joins is not dropped.
     */
    private ownerOf(abs: string): { root: string; id: string | null } | null {
        let best: { root: string; id: string } | null = null;
        for (const [path, id] of this.shown) {
            if ((!best || path.length > best.root.length) && relInside(path, abs) !== null) best = { root: path, id };
        }
        if (best && best.root.length > this.root.length) return best;
        if (relInside(this.root, abs) !== null) return { root: this.root, id: null };
        return best;
    }

    /** Events from storyhub's own watchers: refresh, and pass worktree edits on (builders reload modules). */
    private onTreeEvent(event: TreeEvent, abs: string): void {
        this.notify(event, abs);
        const owner = this.ownerOf(abs);
        if (owner?.id) this.emit('file', event, abs, owner.id);
    }

    /**
     * Refreshes `debounceMs` after the first of a burst of events. The timer is not pushed back by
     * later events: with many agents saving, there may never be a quiet moment to wait for.
     * Events that arrive while a refresh runs are handled by the next one, right after it.
     */
    schedule(): void {
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.drain().catch(err => this.opts.log?.(`storyhub: refresh failed: ${err}`));
        }, this.opts.debounceMs ?? 50);
    }

    /** Resolves once no refresh is running, scheduled or waiting for events already received. */
    async whenIdle(): Promise<void> {
        while (this.timer || this.running || hasWork(this.pending) || this.joining.size) {
            if (this.running) await this.running.catch(() => {});
            else if (this.joining.size) await Promise.all([...this.joining.values()].map(j => j.done));
            // always let timers and I/O run between checks: never spin on microtasks
            await new Promise(r => setTimeout(r, 5));
        }
    }

    /** Open file-watch handles for checkouts (git metadata watchers aside). */
    get watchHandles(): number {
        let n = 0;
        for (const t of this.trees.values()) n += t.handles;
        return n;
    }

    private watching = false;

    private startWatching(): void {
        this.watching = true;
        // git metadata: HEAD/packed-refs/config at the top, plus refs/ and worktrees/ (both small trees)
        this.watchGit(
            this.commonDir,
            false,
            name => (name === 'config' ? 'config' : name === 'HEAD' || name === 'packed-refs' ? 'heads' : name === 'worktrees' ? 'worktrees' : 'other'),
            name => (name === 'HEAD' ? 'hub' : 'all')
        );
        // a ref under refs/ moved: only worktrees on that branch need their HEAD read again
        this.watchGit(
            join(this.commonDir, 'refs'),
            true,
            () => 'heads',
            name => `ref:refs/${name}`
        );
        this.watchGit(
            join(this.commonDir, 'worktrees'),
            true,
            name => {
                const [, file] = name.split('/');
                if (file === undefined || file === 'gitdir' || file === 'locked' || file === 'commondir' || file === 'prunable') return 'worktrees';
                return file === 'HEAD' ? 'heads' : null;
            },
            name => `wt:${name.split('/')[0]}`
        );
        const watchHub = typeof this.opts.watch === 'object' ? this.opts.watch.hub !== false : true;
        if (watchHub) this.addTree(this.root);
        this.pollTimer = setInterval(() => void this.pollGit().catch(() => {}), 1000);
        this.pollTimer.unref();
    }

    private watchedGitDirs = new Set<string>();

    private watchGit(dir: string, recursive: boolean, classify: (name: string) => GitChange | null, headOf: (name: string) => string = () => 'all'): void {
        if (this.watchedGitDirs.has(dir) || !existsSync(dir)) return;
        try {
            const w = this.watchHost.watch(dir, { recursive }, (_event, file) => {
                const name = file ? toPosix(file) : '';
                // storyhub/ holds our own server records; writing them must not trigger refreshes
                if (GIT_NOISE.test(name)) return;
                const kind = classify(name);
                if (timingOn) timingLog(`git ${relInside(this.commonDir, join(dir, name)) ?? name} ${_event} -> ${kind ?? 'ignored'}`);
                if (!kind) return;
                if (!recursive && name === 'worktrees') this.watchGit(join(this.commonDir, 'worktrees'), true, () => 'worktrees');
                if (kind === 'worktrees' || kind === 'other') this.ctx.resolver.clear();
                if (kind === 'heads') this.pending.heads.add(headOf(name));
                this.pending.git.add(kind);
                this.schedule();
            });
            w.on('error', () => this.watchedGitDirs.delete(dir));
            this.watchedGitDirs.add(dir);
            this.gitWatchers.push(w);
        } catch {
            // unwatchable (e.g. removed meanwhile); a later refresh retries
        }
    }

    private addTree(root: string): void {
        if (this.trees.has(root)) return;
        if (this.opts.addWatchRoots) {
            this.opts.addWatchRoots([root]);
            this.trees.set(root, { handles: 0, close() {} });
            return;
        }
        this.trees.set(
            root,
            watchTree(
                root,
                (event, abs) => this.onTreeEvent(event, abs),
                abs => {
                    const rel = relInside(root, abs);
                    return rel !== null && IGNORED.test(rel);
                },
                undefined,
                this.watchHost.watch
            )
        );
        this.watchesChanged();
    }

    /**
     * Adding or closing a watch makes the worker's FSEvents stream start over (see WatchHost), and
     * an edit saved in another worktree at that moment can go unreported. Shortly after, the files
     * each branch has changed are compared again; the git poll covers commits and worktrees.
     */
    private watchesChanged(): void {
        if (this.watchHost.kind !== 'worker' || this.recheckTimer) return;
        this.recheckTimer = setTimeout(() => {
            this.recheckTimer = undefined;
            if (this.closed) return;
            for (const [id, b] of this.version.branches) {
                if (this.joining.has(id) || !b.changes.length) continue;
                this.redo(id, new Set(b.changes.map(c => c.rel)));
            }
        }, 300);
        this.recheckTimer.unref();
    }

    /** Git metadata, by file stamps alone: which worktrees exist (and are ready), HEADs, refs, config. */
    private async gitSignature(): Promise<string> {
        const dir = this.commonDir;
        const parts: string[] = await Promise.all([stamp(join(dir, 'config')), stamp(join(dir, 'HEAD')), stamp(join(dir, 'packed-refs'))]);
        const names = (await readdir(join(dir, 'worktrees')).catch(() => [] as string[])).sort();
        for (const name of names) {
            const wt = join(dir, 'worktrees', name);
            parts.push(name, ...(await Promise.all([stamp(join(wt, 'HEAD')), stamp(join(wt, 'locked')), stamp(join(wt, 'gitdir'))])));
        }
        const branches = [...new Set(this.version.worktrees.map(w => w.branch).filter((b): b is string => !!b))].sort();
        for (const b of branches) parts.push(b, await stamp(join(dir, 'refs', 'heads', b)));
        return parts.join('|');
    }

    /**
     * A safety net under the git watchers: a lost event (see WatchHost) must not leave a worktree
     * unlisted or a commit unseen. Compares the metadata with what the latest refresh found.
     */
    private async pollGit(): Promise<void> {
        if (this.closed || !this.commonDir || this.running || this.timer || hasWork(this.pending)) return;
        const sig = await this.gitSignature();
        if (this.closed || this.running || this.timer || hasWork(this.pending)) return;
        if (this.gitSeen !== null && sig !== this.gitSeen) {
            if (timingOn) timingLog('git metadata changed without an event: refreshing');
            this.pending.git.add('worktrees');
            this.schedule();
        }
        this.gitSeen = sig;
    }

    /** Watches the shown worktrees, and stops watching the ones that are no longer shown. */
    private syncWatchers(worktrees: readonly Worktree[]): void {
        this.shown = new Map(worktrees.filter(w => !w.isHub).map(w => [w.path, w.id]));
        if (!this.watching) return;
        this.watchGit(join(this.commonDir, 'worktrees'), true, () => 'worktrees');
        for (const wt of worktrees) if (!wt.isHub) this.addTree(wt.path);
        for (const [root, t] of this.trees) {
            if (root !== this.root && !this.shown.has(root)) {
                t.close();
                this.trees.delete(root);
                this.watchesChanged();
            }
        }
    }

    /** Drops what is cached for a worktree that is no longer shown. */
    private forgetWorktree(path: string): void {
        this.ctx.specs.forgetUnder(path);
        this.ctx.resolver.clearUnder(path);
        this.detector.forgetVisible(path);
        this.heads?.forget(path);
    }

    async close(): Promise<void> {
        this.closed = true;
        clearTimeout(this.timer);
        clearTimeout(this.recheckTimer);
        clearInterval(this.pollTimer);
        for (const w of this.gitWatchers) w.close();
        this.gitWatchers = [];
        this.watchedGitDirs.clear();
        for (const t of this.trees.values()) t.close();
        this.trees.clear();
        this.catFile.close();
        this.watchHost.close();
    }
}

interface HubInputs {
    hubHead: string;
    hubStories: readonly string[];
    hubEdges: Edges;
}

const emptyBranch = (wt: Worktree): InternalBranch => ({ worktree: wt, mergeBase: '', changes: [], drift: [], diverged: [], dirty: new Set(), affectedStories: [], staleFiles: [], previewOverrides: [], missingDeps: [], edges: new Map() });
const sortById = (m: Map<string, InternalBranch>) => new Map([...m].sort(([a], [b]) => a.localeCompare(b)));
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
