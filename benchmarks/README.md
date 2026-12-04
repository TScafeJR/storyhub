# Benchmarks

These come from `pnpm swarm bench`, which starts a real Storybook with storyhub over a generated Vite and Tailwind project. Agents join as git worktrees, each keeps its own story open in a headless browser, and they edit, add stories and commit on a seeded schedule: at most 10 actions in each window of about 1.5 seconds, some at the same instant. Then every story is opened and the agents leave.

- `baseline.json`: the medians over 3 runs at 5, 20 and 50 agents for this release. It records save-to-graph and save-to-screen latency, git processes and the time spent starting them, CPU, event-loop delay, memory at each phase and file watches.
- `memory.svg`: the dev server's memory through each phase of a run. Process memory is the physical footprint on macOS and RSS on Linux. Next to it is the live JS heap after a forced GC.
- `memory-before.svg`: the same chart for the build before the git and watcher work.

```sh
pnpm build
pnpm swarm bench --agents 5,20,50 --runs 3 --label mine   # results land in .swarm/results
pnpm swarm snapshot before                                # keep a build to compare against later
pnpm swarm bench --agents 50 --lib before --label before
pnpm swarm report                                         # the latest run of each label, side by side
pnpm swarm chart mine --out benchmarks/memory.svg
```

Results vary from run to run, and most of all at 50 agents, where the browsers and the dev server compete for the same cores. Compare medians over several runs on the same machine, and only between builds measured in the same session.
