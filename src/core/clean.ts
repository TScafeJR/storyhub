import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { git, gitTry } from './git.js';
import { realpath, sanitizeId } from './paths.js';
import { EXCLUDE_KEY, INCLUDE_KEY, readSelection, unmatchedPatterns, unsetExact } from './selection.js';
import { gitCommonDir, listServers } from './servers.js';
import { type Batch, doom, ignoredNodeModules, putBack, recover, setAside, sweep, trashDir } from './trash.js';
import { parseWorktreeList } from './worktrees.js';

/**
 * Finds worktrees that are safe to remove, and removes them on request. Detection is read-only:
 * no objects or refs are written. Removal uses `git worktree remove` without --force, so git
 * itself refuses anything with local modifications, and branch deletion uses the safe `-d`.
 * Ignored node_modules are moved aside first and deleted in the background (see trash.ts).
 */

export interface CleanCandidate {
    path: string;
    branch: string | null;
    head: string;
    lastCommit: { date: string; subject: string; ageDays: number } | null;
    /** Why it can go (merged, squash-merged, stale). Empty means keep. */
    reasons: string[];
    /** Why it must stay even though it has reasons (uncommitted work, locked, unique commits). */
    blockers: string[];
    removable: boolean;
}

/**
 * A branch name saved in local git config (`storyhub on`) that no worktree matches any more, as
 * when the worktree was removed with plain `git worktree remove`. Left there, it piles up and
 * switches on a later worktree of the same name without anyone asking.
 */
export interface StalePattern {
    key: typeof INCLUDE_KEY | typeof EXCLUDE_KEY;
    pattern: string;
    /** Why it can go, or why it stays. */
    reason: string;
    /** False while a branch of that name has work not in the base: its worktree may come back. */
    removable: boolean;
}

export interface CleanOptions {
    /** Ref branches are considered merged into. Default: origin/HEAD, else main, else master. */
    base?: string;
    /** Also treat worktrees whose last commit is older than this many days as candidates. */
    olderThanDays?: number;
}

export async function defaultBase(root: string): Promise<string> {
    const originHead = await gitTry(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
    if (originHead?.trim()) return originHead.trim();
    for (const ref of ['main', 'master']) if (await gitTry(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}`])) return ref;
    return 'HEAD';
}

/** How many worktrees are inspected at once. Each runs a few git processes, one after another. */
const CHECK_CONCURRENCY = 8;

/** Like Promise.all over `items.map(fn)`, in order, with at most `limit` calls in flight. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

async function lastCommit(root: string, rev: string) {
    const out = await gitTry(root, ['log', '-1', '--format=%cI%x00%s', rev]);
    if (!out) return null;
    const [date, subject] = out.trim().split('\0');
    return { date, subject, ageDays: Math.floor((Date.now() - Date.parse(date)) / 86_400_000) };
}

/**
 * Why `head` counts as merged into `base`, or null. `mainline` holds the base's first-parent
 * commits: a head on it never diverged (an idle branch or a detached checkout of the base).
 */
async function mergedReason(main: string, base: string, head: string, mainline: Set<string>): Promise<string | null> {
    if ((await gitTry(main, ['merge-base', '--is-ancestor', head, base])) !== null) return mainline.has(head) ? `no commits of its own (sits on ${base})` : `merged into ${base}`;
    const mb = (await gitTry(main, ['merge-base', base, head]))?.trim();
    if (!mb) return null;
    const files = (await git(main, ['diff', '--name-only', '-z', mb, head])).split('\0').filter(Boolean);
    // every file the branch changed already matches the base: squash- or rebase-merged
    if (files.length && (await gitTry(main, ['diff', '--quiet', base, head, '--', ...files])) !== null) return `changes already in ${base} (squash/rebase merged)`;
    return null;
}

/**
 * Exact (non-glob) patterns in local git config that match no worktree. Globs are meant for
 * worktrees to come, so they are never stale. A pattern naming a branch that still has commits
 * not in the base is kept: its worktree may be added again.
 */
async function findStalePatterns(main: string, base: string, mainline: Set<string>, worktrees: Array<{ path: string; branch: string | null }>): Promise<StalePattern[]> {
    // git may list a path through a symlink that `storyhub on` saved resolved: match either
    const present = worktrees.flatMap(w => [...new Set([w.path, realpath(w.path)])].map(path => ({ id: sanitizeId(w.branch ?? basename(path)), path, head: '', branch: w.branch, isHub: false })));
    const unmatched = unmatchedPatterns(await readSelection(main), present);
    const out: StalePattern[] = [];
    for (const [key, patterns] of [[INCLUDE_KEY, unmatched.include], [EXCLUDE_KEY, unmatched.exclude]] as const) {
        for (const pattern of patterns) {
            const head = (await gitTry(main, ['rev-parse', '--verify', '--quiet', `refs/heads/${pattern}^{commit}`]))?.trim();
            if (!head) {
                out.push({ key, pattern, reason: 'no worktree and no branch of that name', removable: true });
                continue;
            }
            const merged = await mergedReason(main, base, head, mainline);
            out.push(
                merged
                    ? { key, pattern, reason: `no worktree; branch ${pattern}: ${merged}`, removable: true }
                    : { key, pattern, reason: `no worktree, but branch ${pattern} has commits not in ${base}; storyhub off ${pattern} removes it`, removable: false }
            );
        }
    }
    return out;
}

/** Unsets the removable stale patterns from local git config. Returns those removed. */
export async function removeStalePatterns(cwd: string, patterns: StalePattern[]): Promise<StalePattern[]> {
    const main = parseWorktreeList(await git(cwd, ['worktree', 'list', '--porcelain']))[0]?.path ?? cwd;
    const removable = patterns.filter(p => p.removable);
    for (const p of removable) await unsetExact(main, p.key, [p.pattern]);
    return removable;
}

export async function findCleanupCandidates(cwd: string, opts: CleanOptions = {}): Promise<{ base: string; candidates: CleanCandidate[]; prunable: string[]; patterns: StalePattern[] }> {
    const entries = parseWorktreeList(await git(cwd, ['worktree', 'list', '--porcelain']));
    const main = entries[0]?.path ?? cwd; // git lists the main working tree first
    const base = opts.base ?? (await defaultBase(main));
    const prunable: string[] = [];
    const running = new Map(listServers(await gitCommonDir(main)).map(s => [s.root, s.url]));

    // commits on the base's mainline: a HEAD here never diverged (an idle branch or a detached
    // checkout of main), as opposed to a feature branch that was merged in from the side
    const mainline = new Set((await git(main, ['rev-list', '--first-parent', '--max-count=20000', base])).split('\n').filter(Boolean));

    const present = entries.slice(1).filter(e => {
        if (e.bare) return false;
        if (!e.prunable && existsSync(e.path)) return true;
        prunable.push(e.path);
        return false;
    });

    const candidates = await mapLimit(present, CHECK_CONCURRENCY, async (e): Promise<CleanCandidate> => {
        const reasons: string[] = [];
        const blockers: string[] = [];
        const commit = await lastCommit(main, e.head);

        const merged = await mergedReason(main, base, e.head, mainline);
        if (merged) reasons.push(merged);
        if (opts.olderThanDays !== undefined && commit && commit.ageDays >= opts.olderThanDays) reasons.push(`last commit ${commit.ageDays} days ago`);

        const dirty = (await gitTry(e.path, ['status', '--porcelain']))?.trim();
        if (dirty) blockers.push(`uncommitted changes (${dirty.split('\n').length} path(s))`);
        if (e.locked) blockers.push('locked (git worktree unlock to allow removal)');
        if (running.has(realpath(e.path))) blockers.push(`Storybook is running from it (${running.get(realpath(e.path))})`);
        if (!e.branch && !merged) {
            // a detached HEAD's commits are only reachable from the worktree itself
            if ((await git(main, ['rev-list', '--count', e.head, `^${base}`])).trim() !== '0') blockers.push('detached HEAD with commits not in the base');
        }
        return { path: e.path, branch: e.branch, head: e.head, lastCommit: commit, reasons, blockers, removable: reasons.length > 0 && blockers.length === 0 };
    });
    // a worktree git is still checking out counts as there; one whose directory is gone does not
    const worktrees = entries.filter(e => !e.bare && (e.initializing || (!e.prunable && existsSync(e.path))));
    const patterns = await findStalePatterns(main, base, mainline, worktrees);
    return { base, candidates, prunable, patterns };
}

export interface CleanResult {
    removed: string[];
    deletedBranches: string[];
    kept: Array<{ path: string; error: string }>;
    pruned: boolean;
    /** Worktrees' worth of node_modules a background process is still deleting. */
    deletingInBackground: number;
}

export interface RemoveOptions {
    deleteBranches?: boolean;
    /** Called before each removal. */
    onProgress?: (candidate: CleanCandidate, index: number, total: number) => void;
}

/**
 * Moves a worktree's node_modules aside, unless git would refuse to remove the worktree anyway: it
 * may have been edited or locked since it was checked. Returns null when nothing was moved.
 */
async function setNodeModulesAside(main: string, trash: string, path: string): Promise<Batch | null> {
    const [status, list] = await Promise.all([gitTry(path, ['status', '--porcelain']), gitTry(main, ['worktree', 'list', '--porcelain'])]);
    const entry = parseWorktreeList(list ?? '').find(e => e.path === path);
    if (status === null || status.trim() || !entry || entry.locked) return null;
    return setAside(trash, path, await ignoredNodeModules(path));
}

export async function removeWorktrees(cwd: string, candidates: CleanCandidate[], opts: RemoveOptions = {}): Promise<CleanResult> {
    const entries = parseWorktreeList(await git(cwd, ['worktree', 'list', '--porcelain']));
    const main = entries[0]?.path ?? cwd;
    const result: CleanResult = { removed: [], deletedBranches: [], kept: [], pruned: false, deletingInBackground: 0 };
    const removable = candidates.filter(x => x.removable);
    const trash = trashDir(await gitCommonDir(main));
    const strand = (path: string, dir: string) => result.kept.push({ path, error: `node_modules could not be put back; it is in ${dir}` });
    for (const s of recover(trash)) strand(s.worktree, s.dir);
    const selection = await readSelection(main);
    const registered = [
        { key: INCLUDE_KEY, values: new Set(selection.include) },
        { key: EXCLUDE_KEY, values: new Set(selection.exclude) }
    ];
    for (const [i, c] of removable.entries()) {
        opts.onProgress?.(c, i, removable.length);
        const aside = await setNodeModulesAside(main, trash, c.path);
        try {
            await git(main, ['worktree', 'remove', c.path]);
            result.removed.push(c.path);
            if (aside) doom(aside);
        } catch (err) {
            result.kept.push({ path: c.path, error: (err as Error).message.split('\n').find(l => l.startsWith('fatal')) ?? 'git refused' });
            if (aside && !existsSync(c.path)) doom(aside);
            else if (aside && !putBack(aside)) strand(c.path, aside.dir);
            continue;
        }
        for (const { key, values } of registered) {
            const own = [c.branch, c.path].filter((v): v is string => v !== null && values.has(v));
            await unsetExact(main, key, own);
        }
        if (opts.deleteBranches && c.branch) {
            if ((await gitTry(main, ['branch', '-d', c.branch])) !== null) result.deletedBranches.push(c.branch);
            else result.kept.push({ path: c.branch, error: 'branch not deleted: git -d refused (not merged by ancestry; delete with git branch -D if intended)' });
        }
    }
    await git(main, ['worktree', 'prune']);
    result.pruned = true;
    result.deletingInBackground = sweep(trash);
    return result;
}
