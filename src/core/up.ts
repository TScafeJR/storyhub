import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { dirname, join, relative, sep } from 'node:path';
import { git } from './git.js';
import { alive, type ServerRecord } from './servers.js';

/**
 * `storyhub up` and `storyhub down`: find the package that runs Storybook, stop the Storybooks
 * this repo already runs (they announce themselves, see servers.ts), and start `storybook dev`.
 */

const MAIN_FILES = ['main.ts', 'main.js', 'main.mjs', 'main.cjs', 'main.mts', 'main.cts'];
const MAIN_RE = /(^|\/)\.storybook\/main\.[cm]?[jt]s$/;

export const mainFileIn = (configDir: string): string | undefined => MAIN_FILES.map(f => join(configDir, f)).find(f => existsSync(f));

const inside = (dir: string, path: string) => path === dir || path.startsWith(dir + sep);

/**
 * The package directory Storybook runs from, inside `checkout`: the one holding `cwd` if any,
 * else the only package with a `.storybook/main.*`, preferring packages whose config registers
 * storyhub when there are several.
 */
export async function findStorybookPackage(checkout: string, cwd: string): Promise<string> {
    const files = (await git(checkout, ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.storybook/main.*'])).split('\n').filter(f => MAIN_RE.test(f));
    const packages = [...new Set(files.map(f => join(checkout, dirname(dirname(f)))))];
    const holding = packages.filter(p => inside(p, cwd)).sort((a, b) => b.length - a.length)[0];
    if (holding) return holding;
    if (packages.length === 1) return packages[0];
    const withStoryhub = packages.filter(p => /['"]storyhub['"]/.test(readFileSync(mainFileIn(join(p, '.storybook'))!, 'utf8')));
    if (withStoryhub.length === 1) return withStoryhub[0];
    if (!packages.length) throw new Error(`no .storybook/main.* found in ${checkout}. Pass --dir <package> and -c <config dir> if Storybook's config lives elsewhere.`);
    const list = (withStoryhub.length ? withStoryhub : packages).map(p => `  ${relative(checkout, p) || '.'}`).join('\n');
    throw new Error(`several packages have a Storybook config; run this inside one, or pass --dir:\n${list}`);
}

/** The Storybook CLI script installed for `pkgDir`, run with node so no shell or .bin shim is involved. */
export function storybookBin(pkgDir: string): string {
    let pkgJson: string;
    try {
        pkgJson = createRequire(join(pkgDir, 'package.json')).resolve('storybook/package.json');
    } catch {
        throw new Error(`storybook is not installed for ${pkgDir}. Install your dependencies first.`);
    }
    const bin = (JSON.parse(readFileSync(pkgJson, 'utf8')) as { bin?: string | Record<string, string> }).bin;
    const rel = typeof bin === 'string' ? bin : (bin?.storybook ?? bin?.sb ?? Object.values(bin ?? {})[0]);
    if (!rel) throw new Error(`could not find the storybook CLI in ${pkgJson}`);
    return join(dirname(pkgJson), rel);
}

/** The port a running Storybook was started on, from the URL it registered. */
export const portOf = (record: ServerRecord): number | undefined => {
    try {
        const p = Number(new URL(record.url).port);
        return p > 0 ? p : undefined;
    } catch {
        return undefined;
    }
};

/**
 * Whether `pid` is still the Storybook that wrote the record. A record outlives a process that
 * was killed outright, and its pid can be reused by an unrelated program: never signal that one.
 */
export function isStorybookProcess(pid: number): boolean {
    if (!alive(pid)) return false;
    if (process.platform === 'win32') return true;
    const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    return r.status === 0 && /storybook/i.test(r.stdout);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function until(fn: () => boolean | Promise<boolean>, timeout: number, step = 100): Promise<boolean> {
    const end = Date.now() + timeout;
    for (;;) {
        if (await fn()) return true;
        if (Date.now() >= end) return false;
        await sleep(step);
    }
}

export interface StopResult {
    stopped: ServerRecord[];
    skipped: Array<{ record: ServerRecord; reason: string }>;
}

/** Stops each recorded Storybook: SIGTERM, then SIGKILL if it is still there after `graceMs`. */
export async function stopServers(records: ServerRecord[], graceMs = 10_000): Promise<StopResult> {
    const out: StopResult = { stopped: [], skipped: [] };
    await Promise.all(
        records.map(async record => {
            if (!isStorybookProcess(record.pid)) {
                out.skipped.push({ record, reason: `process ${record.pid} is not that Storybook any more` });
                return;
            }
            try {
                process.kill(record.pid, 'SIGTERM');
            } catch (err) {
                out.skipped.push({ record, reason: `could not stop process ${record.pid}: ${(err as Error).message}` });
                return;
            }
            if (!(await until(() => !alive(record.pid), graceMs))) {
                try {
                    process.kill(record.pid, 'SIGKILL');
                } catch {
                    // exited in between
                }
                await until(() => !alive(record.pid), 2000);
            }
            out.stopped.push(record);
        })
    );
    return out;
}

/** Whether something accepts connections on `port` at `host`. */
export const portInUse = (port: number, host = '127.0.0.1'): Promise<boolean> =>
    new Promise(resolve => {
        const socket = connect({ port, host });
        const done = (used: boolean) => {
            socket.destroy();
            resolve(used);
        };
        socket.setTimeout(500, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });

/** Waits for `port` to be released, as a stopped server's socket can linger briefly. */
export const waitForPortFree = (port: number, timeout = 5000) => until(async () => !(await portInUse(port)) && !(await portInUse(port, '::1')), timeout, 200);

export { until };
