// Preloaded into the Storybook dev server (`node --expose-gc --import probe.mjs ...`) by the swarm
// benchmark. It measures the server from the inside and answers the benchmark over the IPC channel:
//  - every child process the server starts: command, who started it (storyhub, Storybook, Vite),
//    how long the spawn call blocked the event loop, and how long the process ran;
//  - memory, after forced garbage collection when asked, and the peak RSS between samples;
//  - open file-watch handles and event-loop delay;
//  - storyhub's own refresh events, through the globalThis[Symbol.for('storyhub.probe')] hook.
import childProcess from 'node:child_process';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const PROBE = Symbol.for('storyhub.probe');
const INSTALLED = Symbol.for('storyhub.swarm-probe');
const now = () => performance.timeOrigin + performance.now();
const send = msg => {
    try {
        process.send(msg);
    } catch {
        // the benchmark went away
    }
};

/** Who asked for a process, from the stack of the spawn call. */
const callerOf = stack => {
    const frames = stack.split('\n').slice(2);
    for (const f of frames) {
        if (f.includes('bench/swarm/probe')) continue;
        if (/[\\/]node_modules[\\/]storyhub[\\/]/.test(f)) return 'storyhub';
        if (/[\\/]node_modules[\\/](@storybook[\\/]|storybook[\\/])/.test(f)) return 'storybook';
        if (/[\\/]node_modules[\\/]vite[\\/]/.test(f)) return 'vite';
        if (/[\\/]node_modules[\\/]@tailwindcss[\\/]/.test(f)) return 'tailwind';
    }
    return 'other';
};

const gcNow = async () => {
    if (typeof globalThis.gc !== 'function') return false;
    // several passes: weak refs and finalizers free more on the second and third
    for (let i = 0; i < 4; i++) {
        globalThis.gc();
        await new Promise(r => setImmediate(r));
    }
    return true;
};

if (process.send && !globalThis[INSTALLED]) {
    globalThis[INSTALLED] = true;

    let spawns = [];
    const record = (file, args, t0, blockedMs, caller, child) => {
        const entry = { cmd: String(file).split('/').pop(), args: (args ?? []).slice(0, 4).map(String), caller, start: t0, blockedMs, end: null };
        spawns.push(entry);
        child?.once?.('exit', () => (entry.end = now()));
        return entry;
    };

    const proto = childProcess.ChildProcess.prototype;
    const origSpawn = proto.spawn;
    proto.spawn = function spawn(options) {
        const caller = callerOf(new Error().stack ?? '');
        const t0 = now();
        try {
            return origSpawn.call(this, options);
        } finally {
            const t1 = now();
            const argv = options?.args ?? [];
            record(options?.file, argv.slice(1), t0, t1 - t0, caller, this);
        }
    };
    for (const name of ['spawnSync', 'execSync', 'execFileSync']) {
        const orig = childProcess[name];
        childProcess[name] = function (...a) {
            const caller = callerOf(new Error().stack ?? '');
            const t0 = now();
            try {
                return orig.apply(this, a);
            } finally {
                const t1 = now();
                const e = record(name === 'execSync' ? String(a[0]).split(' ')[0] : a[0], name === 'execSync' ? String(a[0]).split(' ').slice(1) : Array.isArray(a[1]) ? a[1] : [], t0, t1 - t0, caller, null);
                e.end = t1;
                e.sync = true;
            }
        };
    }
    syncBuiltinESMExports();

    // peak RSS between samples, read every 50 ms
    let peakRss = 0;
    const sampler = setInterval(() => {
        const rss = process.memoryUsage.rss();
        if (rss > peakRss) peakRss = rss;
    }, 50);
    sampler.unref();

    let loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();

    const refreshes = [];
    let vite;
    let watcherEvents = new Map();
    let hub = null;
    // the hub's .git and refs/heads, watched the way Storybook's change detection watches them:
    // each event there starts one of its git scans
    let gitDirEvents = new Map();
    for (const dir of ['.git', '.git/refs/heads']) {
        try {
            watch(join(process.cwd(), dir), { persistent: false }, (event, file) => {
                const key = `${dir}/${file}`;
                gitDirEvents.set(key, (gitDirEvents.get(key) ?? 0) + 1);
            });
        } catch {
            // not a main checkout
        }
    }
    globalThis[PROBE] = (type, data) => {
        if (type === 'hub') hub = data;
        else if (type === 'vite') {
            vite = data;
            // what makes the watcher fire: every event also starts a Storybook change-detection scan
            vite.watcher.on('all', (event, file) => {
                const key = `${event} ${file}`;
                watcherEvents.set(key, (watcherEvents.get(key) ?? 0) + 1);
            });
        }
        else if (type === 'refresh') {
            refreshes.push(data);
            send({ event: 'refresh', data });
        }
    };

    /** fs.watch handles, plus the paths Vite's chokidar tracks (on macOS through fsevents, not fs.watch). */
    const watches = () => {
        const handles = process.getActiveResourcesInfo().filter(r => r === 'FSEventWrap').length;
        let viteFiles = 0;
        let viteDirs = 0;
        try {
            for (const names of Object.values(vite?.watcher?.getWatched?.() ?? {})) {
                viteDirs++;
                viteFiles += names.length;
            }
        } catch {
            // watcher closed
        }
        return { handles, viteDirs, viteFiles, total: handles + viteFiles };
    };

    const handlers = {
        async mem({ gc = false } = {}) {
            const collected = gc ? await gcNow() : false;
            const m = process.memoryUsage();
            const out = { at: now(), gc: collected, rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers, peakRss: Math.max(peakRss, m.rss), watches: watches() };
            return out;
        },
        hub() {
            return hub?.diagnostics?.() ?? null;
        },
        /** Writes a heap snapshot (after a GC) to `file`, for finding what a phase leaves behind. */
        async heapSnapshot({ file }) {
            await gcNow();
            const { writeHeapSnapshot } = await import('node:v8');
            return { file: writeHeapSnapshot(file) };
        },
        resetPeak() {
            peakRss = process.memoryUsage.rss();
            return { peakRss };
        },
        /** Everything recorded since the last drain, then forget it. */
        drain() {
            const out = {
                spawns,
                loop: { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6, mean: loop.mean / 1e6 },
                cpu: process.cpuUsage(),
                watches: watches(),
                watcherEvents: [...watcherEvents].sort((x, y) => y[1] - x[1]).slice(0, 30),
                gitDirEvents: [...gitDirEvents].sort((x, y) => y[1] - x[1]).slice(0, 30)
            };
            watcherEvents = new Map();
            gitDirEvents = new Map();
            spawns = [];
            loop.disable();
            loop = monitorEventLoopDelay({ resolution: 10 });
            loop.enable();
            return out;
        },
        pid() {
            return { pid: process.pid };
        }
    };

    process.on('message', async msg => {
        if (!msg || typeof msg !== 'object' || !msg.cmd) return;
        try {
            send({ id: msg.id, result: await handlers[msg.cmd]?.(msg.args) });
        } catch (err) {
            send({ id: msg.id, error: String(err?.stack ?? err) });
        }
    });
    // the IPC channel must not keep a finished server alive, and a server whose benchmark went
    // away (killed, crashed) must not outlive it
    process.channel?.unref?.();
    process.once('disconnect', () => process.exit(0));
}
