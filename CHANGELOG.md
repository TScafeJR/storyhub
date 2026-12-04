# Changelog

## 0.9.1 (2026-12-04)

- Maintenance release.

## 0.9.0 (2026-12-04)

- Multi-agent fixes: per-branch previews, no lost joins on macOS, concurrent storyhub on

## Unreleased

  - Never lose a worktree or an edit to macOS dropping file events:
  storyhub watches from a worker thread, which has an FSEvents stream of
  its own, and checks git metadata every second as a safety net. Before,
  a worktree that finished `git worktree add` while another watch was
  added or closed could stay unlisted until the next restart
  - Send each edit only to the previews showing that branch (Vite): each
  branch loads its stories from a module of its own, and its story files
  take their own hot updates. Before, every save had every open preview
  fetch the shared stories module again. At 50 worktrees saving one at a
  time, saves reach the screen in 290 ms p95 (868 ms in 0.8.0) and the
  graph in 151 ms (407 ms); with 50 agents saving at once, in 3.3 s
  (20 s) and 0.6 s (4.2 s)
  - Show a branch's first edit without reloading its preview: with Vite,
  the modules whose imports moved arrive as a hot update and the preview
  takes the branch's new index in place
  - Let `storyhub on` and `off` run in many worktrees at once: they wait
  for a `.git/config` lock held by another one instead of failing (or,
  for `off`, adding an exclude instead of removing the include)
  - Join new worktrees in the background, so a slow checkout doesn't hold
  back edits in the rest, and skip worktrees git is still checking out
  - Keep import resolutions that a new or removed file can't change,
  instead of dropping them all
  - Add `STORYHUB_DEBUG=timing`, which logs where each refresh spent its
  time

## 0.8.0 (2026-12-04)

  - Keep up with dozens of agents at once: at 50 agents, saves reach the
  graph in 4 s p95 instead of 92 s, and peak memory drops from 1.4 GB to
  533 MB
  - Work out what an edit changed without starting git, and read branch
  heads straight from .git
  - Watch worktrees in storyhub (one watch per worktree on macOS and
  Windows) instead of through Vite, so edits no longer set off
  Storybook's git rescans
  - Update each branch as soon as it's ready, so one busy branch doesn't
  hold back the rest
  - Drop a worktree's modules from Vite's module graph when it goes away
  - Fix a refresh that could stop for good, and an edit right after a
  branch joined being missed
  - Add `pnpm swarm bench`, with results in benchmarks/

## 0.7.0 (2026-11-25)

- improve cleanup behavior
- "update cleanup behavior"
- docs: update wording in documentation

## 0.6.1 (2026-11-21)

- Release script: create a GitHub release for each version, marked as latest with the changelog entry as its notes, and add `--github` to create the missing ones for tags already pushed
- Release script: fix the terminal freezing at the pending-changes step, and ask for the commit message in the terminal instead of opening an editor
- Release script: read flags typed as `npm run release --dry-run` (without `--`), which used to run a real release

## 0.6.0 (2026-11-13)

- Generate Tailwind classes used only in branches (Tailwind 3 and 4)
- Fix imports of branch-only files through path aliases

## 0.5.2 (2026-11-12)

- Keep storyhub's dev-server routes for local use

## 0.5.1 (2026-11-12)

- Add a logo, banner, how-it-works diagram and real screenshots to the README
- Prepare for a public repo: security policy, credential ignores, roadmap for frameworks and TypeScript 7
- Roadmap: long-term direction, 0.6 to 1.0 milestones and post-1.0 horizons

## 0.5.0 (2026-11-12)

- Make storyhub the one MCP server agents need for Storybook

## 0.4.0 (2026-11-12)

- Detect which checkout Storybook actually runs from
- Fix a race that could crash the sidebar when a branch is added live
- Watch git metadata when Storybook runs from a linked worktree

## 0.3.0 (2026-11-12)

- Restore oxlint and fix what it found in the webpack work
- Add ROADMAP.md
- Add webpack 5 support
- Make change signalling builder-agnostic
- release: pick the version with arrow keys

## 0.2.1 (2026-11-12)

- Add oxlint and harden the release script

## 0.2.0 (2026-11-12)

- Add an interactive release script (npm run release)
- Rewrite docs for npm users; doctor and --version for installed setups

## 0.1.0

First release.

- Storybook addon that shows opted-in git worktrees as branch sections above the main checkout's stories ("Common"). Each section lists only the stories that branch's changes affect.
- Branches render from the worktree's changed files (and the files that import them) layered over the main checkout's modules, in one dev server. Preview files are swapped per branch when a branch changes something they import, so context providers keep working.
- Drift notes on branch titles: deps changed, .storybook changed, diverged, behind main, missing deps.
- CLI: `storyhub on`, `off`, `list` (opt-in selection in local git config), `clean` (remove merged or idle worktrees, dry run by default), `status`, `doctor`.
- MCP endpoint at `/storyhub/mcp`: `list-worktrees`, `list-branches`, `get-branch-changes`, `get-story-variants`.
- No runtime dependencies.
- Requires Storybook 10.5+ with a Vite-based framework and Node 20.19+. Tested with `@storybook/react-vite` on Vite 6 and 8.
