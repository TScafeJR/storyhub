// One benchmark run: a fresh Storybook (with storyhub) over the mock project, N agents that join as
// git worktrees, work through a schedule of edits and commits, open every story, and leave.
//
// Measured, per edit:
//  - save to graph: from the moment the file is written until storyhub has refreshed with it;
//  - save to screen: until the agent's open story shows the edit (React's DOM, via a
//    MutationObserver in the page).
// Measured in the server (probe.mjs): every process it starts, the time those spawn calls blocked
// it, the CPU those processes used, memory after forced GC at each phase, peak RSS, file watches.
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { agentPlans, freeTimes, windowedTimes } from './schedule.mjs';
import { componentFile, componentSource, PALETTE, PRIMITIVES, storyId } from './project.mjs';

const execFileP = promisify(execFile);
const here = fileURLToPath(new URL('.', import.meta.url));
const now = () => performance.timeOrigin + performance.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MB = 1024 * 1024;

const agentGit = (cwd, ...args) => execFileP('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=agent', '-c', 'user.email=agent@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd });

const freePort = () =>
    new Promise((resolve, reject) => {
        const srv = createServer();
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
        srv.on('error', reject);
    });

async function until(fn, what, timeout = 60_000, every = 100) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
        try {
            const v = await fn();
            if (v) return v;
        } catch (err) {
            last = err;
        }
        await sleep(every);
    }
    throw new Error(`timed out waiting for ${what}${last ? `: ${last}` : ''}`);
}

/** CPU seconds of a process and of its exited children. */
async function rusage(pid) {
    if (process.platform === 'linux') {
        const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
        const hz = 100;
        return { user: Number(f[11]) / hz, sys: Number(f[12]) / hz, childUser: Number(f[13]) / hz, childSys: Number(f[14]) / hz };
    }
    const { stdout } = await execFileP('python3', [join(here, 'rusage.py'), String(pid)]);
    return JSON.parse(stdout);
}

/** The dev server, started with the probe and an IPC channel to it. */
async function startServer(hub, { log: echo = false } = {}) {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    // SWARM_CPU_PROF=<dir> writes a V8 CPU profile of the server there when it exits
    const prof = process.env.SWARM_CPU_PROF ? ['--cpu-prof', '--cpu-prof-dir', process.env.SWARM_CPU_PROF] : [];
    const child = spawn(process.execPath, [...prof, '--expose-gc', '--import', join(here, 'probe.mjs'), join(hub, 'node_modules/storybook/dist/bin/dispatcher.js'), 'dev', '-p', String(port), '--host', '127.0.0.1', '--ci', '--no-open', '--quiet'], {
        cwd: hub,
        env: { ...process.env, STORYBOOK_DISABLE_TELEMETRY: '1', NO_COLOR: '1', NODE_OPTIONS: '' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    let log = '';
    const onData = d => {
        log += d;
        if (log.length > 400_000) log = log.slice(-200_000);
        if (echo) process.stderr.write(d);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const pending = new Map();
    const refreshes = [];
    let seq = 0;
    child.on('message', msg => {
        if (msg?.event === 'refresh') refreshes.push(msg.data);
        else if (msg?.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error));
            else resolve(msg.result);
        }
    });
    const exited = new Promise(r => child.once('exit', r));
    const rpc = (cmd, args) =>
        new Promise((resolve, reject) => {
            const id = ++seq;
            pending.set(id, { resolve, reject });
            child.send({ id, cmd, args });
        });
    const server = { child, base, port, rpc, refreshes, log: () => log, exited, pid: child.pid };
    await until(async () => (await fetch(`${base}/__storyhub/branches.json`)).ok, 'Storybook and storyhub to start', 180_000, 250).catch(err => {
        child.kill('SIGKILL');
        throw new Error(`${err.message}\n--- server log ---\n${log.slice(-4000)}`);
    });
    return server;
}

async function stopServer(server) {
    server.child.kill('SIGTERM');
    const t = setTimeout(() => server.child.kill('SIGKILL'), 5000);
    await server.exited;
    clearTimeout(t);
}

const branches = async base => (await (await fetch(`${base}/__storyhub/branches.json`)).json()).branches;

const pct = (values, p) => {
    if (!values.length) return null;
    const s = [...values].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
export const summarize = values => ({ n: values.length, p50: pct(values, 50), p95: pct(values, 95), max: values.length ? Math.max(...values) : null, mean: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null });

const countBy = (list, key) => list.reduce((acc, s) => ((acc[key(s)] = (acc[key(s)] ?? 0) + 1), acc), {});
const blocked = list => list.reduce((a, x) => a + x.blockedMs, 0);

/** Server-process stats from a probe drain plus rusage over a phase. */
function processStats(drain, r0, r1, wallMs, fileEdits) {
    const git = drain.spawns.filter(s => s.cmd === 'git');
    const by = countBy;
    const childCpu = r1.childUser + r1.childSys - (r0.childUser + r0.childSys);
    const selfCpu = r1.user + r1.sys - (r0.user + r0.sys);
    return {
        wallMs,
        processes: drain.spawns.length,
        processesByCommand: by(drain.spawns, s => s.cmd),
        git: {
            processes: git.length,
            perEdit: fileEdits ? git.length / fileEdits : null,
            byCaller: by(git, s => s.caller),
            bySubcommand: by(git, s => `${s.caller}:${s.args.find(a => !a.startsWith('-') && !a.includes('=')) ?? '?'}`),
            blockedMs: blocked(git),
            runMs: git.reduce((a, s) => a + ((s.end ?? s.start) - s.start), 0)
        },
        blockedMsAll: blocked(drain.spawns),
        // children that exited during the phase are almost all git (see processesByCommand)
        childCpuSec: childCpu,
        childCpuPct: (childCpu / (wallMs / 1000)) * 100,
        serverCpuPct: (selfCpu / (wallMs / 1000)) * 100,
        eventLoop: drain.loop,
        watches: drain.watches.total,
        watcherEvents: drain.watcherEvents ?? [],
        gitDirEvents: drain.gitDirEvents ?? []
    };
}

/** An agent's page saw data-v="<name>:<k>" at time t. */
const onSeen = (a, v, t) => {
    const [name, k] = v.split(':');
    const list = a.seen.get(name) ?? [];
    list.push({ k: Number(k), t });
    a.seen.set(name, list);
};

/**
 * One memory reading. `memMB` is the process's memory as the OS accounts it: RSS on Linux, the
 * physical footprint on macOS, where RSS leaves out compressed pages and drops under pressure.
 */
const memOf = (m, r = {}) => {
    const footprintMB = r.footprint != null ? r.footprint / MB : null;
    const peakFootprintMB = r.maxFootprint != null ? r.maxFootprint / MB : null;
    return {
        rssMB: m.rss / MB,
        heapMB: m.heapUsed / MB,
        externalMB: m.external / MB,
        peakRssMB: m.peakRss / MB,
        footprintMB,
        peakFootprintMB,
        memMB: footprintMB ?? m.rss / MB,
        peakMemMB: peakFootprintMB ?? m.peakRss / MB,
        watches: m.watches.total,
        watchDetail: m.watches
    };
};

/**
 * Runs one benchmark. Returns the full record (also written under .swarm/results).
 * opts: { project, agents, actions, schedule, seed, label, pages, quiet }
 */
export async function runBench(opts) {
    const { project, agents: n, actions = 10, schedule = 'windowed', seed = 1, label = 'run', echo = false } = opts;
    const { hub, ds, dir } = project;
    const t0 = Date.now();
    const say = msg => !opts.quiet && console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

    say(`starting Storybook (${label}, ${n} agents, ${schedule})`);
    const server = await startServer(hub, { log: echo });
    const { base, rpc } = server;
    const browser = await chromium.launch({ args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'] });
    const record = { label, agents: n, actions, schedule, seed, startedAt: new Date().toISOString(), machine: machineInfo(), phases: {}, memory: {}, edits: [] };
    try {
        // warm up: the first story load optimizes dependencies and transforms the hub's modules
        say('warming up');
        const warm = await browser.newPage();
        await warm.goto(`${base}/iframe.html?id=${storyId(ds.composites[0])}&viewMode=story`);
        await warm.waitForSelector('[data-v]', { timeout: 120_000 });
        await warm.close();
        await sleep(1000);
        record.memory.idle = memOf(await rpc('mem', { gc: true }), await rusage(server.pid));
        if (process.env.SWARM_HEAP_DIR) await rpc('heapSnapshot', { file: join(process.env.SWARM_HEAP_DIR, `${label}-${n}a-idle.heapsnapshot`) });
        say(`idle: ${record.memory.idle.memMB.toFixed(0)} MB, ${record.memory.idle.heapMB.toFixed(1)} MB heap`);

        // join: each agent gets a worktree on its own branch; `agent/*` is already switched on
        await rpc('drain');
        let r0 = await rusage(server.pid);
        let p0 = Date.now();
        const agents = Array.from({ length: n }, (_, i) => {
            const nn = String(i + 1).padStart(2, '0');
            const owned = ds.composites[i % ds.composites.length];
            return { i, branch: `agent/${nn}`, id: `agent-${nn}`, dir: join(dir, 'wt', `agent-${nn}`), owned, imports: [...ds.imports.get(owned)], edit: 0, tone: 0, shared: {}, extra: 0, seen: new Map(), queue: Promise.resolve() };
        });
        say('agents joining');
        for (const a of agents) await agentGit(hub, 'worktree', 'add', '-q', '-b', a.branch, a.dir, 'main');
        await until(async () => (await branches(base)).length === n, `${n} branches to appear`, 120_000, 100).catch(async err => {
            const shown = new Set((await branches(base).catch(() => [])).map(b => b.id));
            record.hubAtJoinTimeout = { missing: agents.filter(a => !shown.has(a.id)).map(a => a.id), engine: await rpc('hub').catch(e => String(e)) };
            say(`join timed out: ${JSON.stringify(record.hubAtJoinTimeout)}`);
            throw err;
        });
        const joinMs = Date.now() - p0;
        record.phases.join = processStats(await rpc('drain'), r0, await rusage(server.pid), joinMs, 0);
        say(`joined in ${(joinMs / 1000).toFixed(1)}s`);

        // each agent keeps its own story open, in its own browser context (each holds a
        // server-sent-events connection, and Chrome allows six per host per profile)
        await Promise.all(
            agents.map(async a => {
                a.context = await browser.newContext();
                a.page = await a.context.newPage();
                await a.page.exposeFunction('swarmSeen', (v, t) => onSeen(a, v, t));
                await a.page.addInitScript(() => {
                    const seen = new Set();
                    const report = () => {
                        for (const el of document.querySelectorAll('[data-v]')) {
                            const v = el.getAttribute('data-v');
                            if (v && !seen.has(v)) {
                                seen.add(v);
                                window.swarmSeen?.(v, performance.timeOrigin + performance.now());
                            }
                        }
                    };
                    new MutationObserver(report).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-v'] });
                });
                await a.page.goto(`${base}/__storyhub/${a.id}/iframe.html?id=${storyId(a.owned)}&viewMode=story`, { waitUntil: 'domcontentloaded' });
            })
        );
        // work starts once every preview has rendered: an edit racing a page's first load measures
        // the first load, not the edit. Until an agent's first edit its story is not in its branch,
        // so the preview shows Storybook's "not found" error, which counts as rendered.
        const openStart = now();
        const rendered = 'body.sb-show-main, body.sb-show-errordisplay, body.sb-show-nopreview, [data-v]';
        const ready = await Promise.all(agents.map(a => a.page.waitForSelector(rendered, { state: 'attached', timeout: 60_000 }).then(() => true, () => false)));
        const stuck = agents.find((a, i) => !ready[i]);
        if (stuck) say(`a preview that never rendered: ${await stuck.page.evaluate(() => `body.${document.body?.className} ${(document.body?.innerText ?? '').slice(0, 160).replace(/\s+/g, ' ')}`).catch(e => String(e))}`);
        record.pagesReadyMs = now() - openStart;
        say(`previews rendered in ${(record.pagesReadyMs / 1000).toFixed(1)}s${ready.every(Boolean) ? '' : ` (${ready.filter(r => !r).length} timed out)`}`);
        await sleep(1500);

        // work
        const plans = agentPlans({ agents: n, actions, seed });
        const times = schedule === 'free' ? freeTimes(plans, { seed }) : windowedTimes(plans, { seed });
        const fileEdits = times.filter(t => plans[t.agent][t.step] !== 'commit').length;
        say(`working: ${times.length} actions (${fileEdits} file edits) over ~${(times.at(-1).at / 1000).toFixed(1)}s`);
        await rpc('drain');
        await rpc('resetPeak');
        r0 = await rusage(server.pid);
        p0 = Date.now();
        server.refreshes.length = 0;
        const workStart = now();
        const act = async (a, kind) => {
            const rec = { agent: a.id, kind, rel: null, marker: null, writeAt: 0 };
            if (kind === 'commit') {
                rec.writeAt = now();
                await agentGit(a.dir, 'add', '-A');
                await agentGit(a.dir, 'commit', '-q', '-m', `agent ${a.id} work`, '--allow-empty');
                rec.doneAt = now();
                return rec;
            }
            if (kind === 'story') {
                a.extra++;
                rec.rel = componentFile(a.owned).replace(/\.tsx$/, `.Extra${a.extra}.stories.tsx`);
                const content = `import { ${a.owned} } from './${a.owned}';\n\nexport default { title: 'Components/${a.owned}Extra${a.extra}', component: ${a.owned} };\n\nexport const Default = { args: { label: 'extra ${a.extra}' } };\n`;
                writeFileSync(join(a.dir, rec.rel), content);
                rec.writeAt = now();
                return rec;
            }
            if (kind === 'shared') {
                const prims = a.imports.filter(d => PRIMITIVES.includes(d));
                const prim = prims[(a.edit + a.extra) % prims.length] ?? 'Text';
                const k = (a.shared[prim] = (a.shared[prim] ?? 0) + 1);
                rec.rel = componentFile(prim);
                rec.marker = `${prim}:${k}`;
                writeFileSync(join(a.dir, rec.rel), componentSource(prim, { imports: ds.imports.get(prim), edit: k, tone: PALETTE[k % PALETTE.length] }));
                rec.writeAt = now();
                return rec;
            }
            if (kind === 'import') {
                const prims = a.imports.filter(d => PRIMITIVES.includes(d));
                const missing = PRIMITIVES.filter(p => !a.imports.includes(p));
                if (prims.length > 2 && (a.edit % 2 === 0 || !missing.length)) a.imports.splice(a.imports.indexOf(prims.at(-1)), 1);
                else if (missing.length) a.imports.push(missing[a.edit % missing.length]);
            }
            a.edit++;
            a.tone = (a.tone + 1) % PALETTE.length;
            rec.rel = componentFile(a.owned);
            rec.marker = `${a.owned}:${a.edit}`;
            writeFileSync(join(a.dir, rec.rel), componentSource(a.owned, { imports: a.imports, edit: a.edit, tone: PALETTE[a.tone] }));
            rec.writeAt = now();
            return rec;
        };
        const edits = [];
        const visible = e => !e.marker || agents.find(a => a.id === e.agent).seen.get(e.marker.split(':')[0])?.some(s => s.k >= Number(e.marker.split(':')[1]) && s.t >= e.writeAt - 5);
        const inGraph = e => e.kind === 'commit' || server.refreshes.some(r => r.start >= e.writeAt - 0.5 && (r.scope === 'all' || r.branches?.includes(e.agent)));
        if (schedule === 'single') {
            // one save at a time, with every worktree on: each one lands (graph and screen) before
            // the next, which is the one-file edit refresh the targets are about
            for (const { agent, step } of times) {
                const e = { ...(await act(agents[agent], plans[agent][step])), at: now() - workStart, step };
                edits.push(e);
                await until(async () => inGraph(e) && visible(e), 'the edit to land', 10_000, 10).catch(() => {});
                await sleep(300);
            }
        }
        await Promise.all(
            (schedule === 'single' ? [] : times).map(({ agent, step, at }) => {
                const a = agents[agent];
                const run = async () => {
                    const wait = workStart + at - now();
                    if (wait > 0) await sleep(wait);
                    edits.push({ ...(await act(a, plans[agent][step])), at, step });
                };
                // one agent does one thing at a time
                a.queue = a.queue.then(run);
                return a.queue;
            })
        );
        const lastWrite = Math.max(...edits.map(e => e.writeAt));
        // wait until every edit is on screen and in the graph, or 30 s after the last one
        await until(async () => edits.every(visible) && now() - lastWrite > 1500, 'edits to settle', 30_000 + 1500, 200).catch(() => {});
        await sleep(500);
        const workMs = Date.now() - p0;
        const workDrain = await rpc('drain');
        record.hubAfterWork = await rpc('hub').catch(() => null);
        const r1 = await rusage(server.pid);
        const peak = await rpc('mem', { gc: false });
        record.phases.work = processStats(workDrain, r0, r1, workMs, fileEdits);
        record.memory.peak = memOf(peak, r1);

        // latencies
        const refreshes = server.refreshes;
        for (const e of edits) {
            if (e.kind !== 'commit') {
                // a refresh counts once it started after the write and re-read this branch (old
                // releases re-read every branch on every refresh)
                const hit = refreshes.find(r => r.start >= e.writeAt - 0.5 && (r.scope === 'all' || r.branches?.includes(e.agent)));
                e.graphMs = hit ? hit.end - e.writeAt : null;
            }
            if (e.marker) {
                const [name, k] = e.marker.split(':');
                const a = agents.find(x => x.id === e.agent);
                const s = (a.seen.get(name) ?? []).filter(x => x.k >= Number(k) && x.t >= e.writeAt - 5).sort((x, y) => x.t - y.t)[0];
                e.screenMs = s ? Math.max(0, s.t - e.writeAt) : null;
            }
        }
        record.edits = edits;
        const graph = edits.filter(e => e.kind !== 'commit');
        const screen = edits.filter(e => e.marker);
        record.latency = {
            graph: { ...summarize(graph.map(e => e.graphMs).filter(v => v != null)), unseen: graph.filter(e => e.graphMs == null).length },
            screen: { ...summarize(screen.map(e => e.screenMs).filter(v => v != null)), unseen: screen.filter(e => e.screenMs == null).length },
            graphFirstEdit: summarize(graph.filter(e => e.step === 0).map(e => e.graphMs).filter(v => v != null)),
            refreshes: { count: refreshes.length, duration: summarize(refreshes.map(r => r.end - r.start)) },
            // every refresh of the work phase, with the engine's step timings where it reports them
            refreshLog: refreshes.map(r => ({ start: r.start, ms: r.end - r.start, branches: r.branches?.length ?? null, read: r.read?.length ?? null, steps: r.steps, resolver: r.resolver }))
        };
        say(`graph p95 ${fmt(record.latency.graph.p95)} (unseen ${record.latency.graph.unseen}), screen p95 ${fmt(record.latency.screen.p95)} (unseen ${record.latency.screen.unseen}); git ${record.phases.work.git.processes} procs, ${record.phases.work.git.perEdit.toFixed(2)}/edit, blocked ${fmt(record.phases.work.git.blockedMs)}, git CPU ${record.phases.work.childCpuPct.toFixed(1)}%`);

        // settled
        await sleep(2000);
        record.memory.settled = memOf(await rpc('mem', { gc: true }), await rusage(server.pid));

        // open every story each branch offers (then GC)
        say('opening every story');
        p0 = Date.now();
        await rpc('drain');
        r0 = await rusage(server.pid);
        let opened = 0;
        let total = 0;
        const queue = [...agents];
        // a server that cannot keep up would take forever here; give up after a budget, and say so
        const storiesDeadline = Date.now() + 180_000;
        await Promise.all(
            Array.from({ length: 8 }, async () => {
                for (let a = queue.shift(); a; a = queue.shift()) {
                    const index = await (await fetch(`${base}/__storyhub/${a.id}/index.json`)).json();
                    for (const entry of Object.values(index.entries ?? {})) {
                        if (entry.type !== 'story') continue;
                        total++;
                        if (Date.now() > storiesDeadline) continue;
                        await a.page.goto(`${base}/__storyhub/${a.id}/iframe.html?id=${entry.id}&viewMode=story`, { waitUntil: 'domcontentloaded' });
                        await a.page.waitForSelector('[data-v], .sb-errordisplay[style*="block"], #error-message:not(:empty)', { timeout: 15_000 }).catch(() => {});
                        opened++;
                    }
                }
            })
        );
        record.phases.stories = processStats(await rpc('drain'), r0, await rusage(server.pid), Date.now() - p0, 0);
        record.storiesOpened = opened;
        record.storiesTotal = total;
        await Promise.all(agents.map(a => a.context.close()));
        await sleep(1000);
        record.memory.stories = memOf(await rpc('mem', { gc: true }), await rusage(server.pid));

        // everyone leaves
        say('agents leaving');
        p0 = Date.now();
        await rpc('drain');
        r0 = await rusage(server.pid);
        for (const a of agents) {
            await agentGit(hub, 'worktree', 'remove', '--force', a.dir);
            await agentGit(hub, 'branch', '-q', '-D', a.branch);
        }
        const leftAt = Date.now();
        await until(async () => (await branches(base)).length === 0, 'branches to go away', 90_000, 100).catch(async () => {
            record.leaveTimedOut = true;
            record.hubAtTimeout = await rpc('hub').catch(err => String(err));
            say(`leave timed out; engine: ${JSON.stringify(record.hubAtTimeout)}`);
        });
        record.leaveMs = Date.now() - leftAt;
        await sleep(3000);
        record.phases.leave = processStats(await rpc('drain'), r0, await rusage(server.pid), Date.now() - p0, 0);
        record.memory.left = memOf(await rpc('mem', { gc: true }), await rusage(server.pid));
        if (process.env.SWARM_HEAP_DIR) await rpc('heapSnapshot', { file: join(process.env.SWARM_HEAP_DIR, `${label}-${n}a-left.heapsnapshot`) });
        // idle CPU right after the run: what the server keeps doing on its own
        r0 = await rusage(server.pid);
        await sleep(5000);
        const r2 = await rusage(server.pid);
        record.idleCpuPct = ((r2.user + r2.sys + r2.childUser + r2.childSys - (r0.user + r0.sys + r0.childUser + r0.childSys)) / 5) * 100;
        const m = record.memory;
        record.memory.perAgent = { rssMB: (m.settled.rssMB - m.idle.rssMB) / n, memMB: (m.settled.memMB - m.idle.memMB) / n, peakMemMB: (m.peak.peakMemMB - m.idle.memMB) / n, heapMB: (m.settled.heapMB - m.idle.heapMB) / n };
        record.memory.retainedAfterLeave = { rssMB: m.left.rssMB - m.idle.rssMB, memMB: m.left.memMB - m.idle.memMB, heapMB: m.left.heapMB - m.idle.heapMB };
        say(`memory: idle ${m.idle.memMB.toFixed(0)} MB, peak ${m.peak.peakMemMB.toFixed(0)} MB, settled ${m.settled.memMB.toFixed(0)} MB, left ${m.left.memMB.toFixed(0)} MB (heap +${record.memory.retainedAfterLeave.heapMB.toFixed(1)} MB), watches ${m.settled.watches}`);
        record.ok = true;
    } catch (err) {
        record.ok = false;
        record.error = String(err?.stack ?? err);
        record.serverLog = server.log().slice(-6000);
        say(`run failed: ${err.message}`);
    } finally {
        await browser.close().catch(() => {});
        await stopServer(server);
        record.durationMs = Date.now() - t0;
    }
    return record;
}

export const fmt = ms => (ms == null ? 'n/a' : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);

export function machineInfo() {
    const cpus = os.cpus();
    return { platform: process.platform, release: os.release(), arch: process.arch, node: process.version, cpu: cpus[0]?.model.replace(/\s+/g, ' ').trim(), cpus: cpus.length, memGB: Math.round(os.totalmem() / 2 ** 30) };
}

export function saveRecord(dir, record) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${record.startedAt.replace(/[:.]/g, '-')}-${record.label}-${record.agents}a.json`);
    writeFileSync(file, JSON.stringify(record, null, 2));
    return file;
}

export { existsSync };
