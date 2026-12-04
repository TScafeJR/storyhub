// Builds of storyhub to benchmark side by side: the working tree, a snapshot of it, or a git ref.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const libRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const buildsDir = join(libRoot, '.swarm/builds');

/**
 * The only changes made to old releases before benchmarking them, both reports to the swarm probe
 * that the current engine makes on its own: each refresh's start and end, and the Vite server (so
 * the probe can count the paths its watcher tracks). Nothing else differs from the release.
 */
const VITE_HOOK = [`        configureServer(s) {\n            server = s;`, `        configureServer(s) {\n            server = s;\n            (globalThis as unknown as Record<symbol, ((type: string, data: unknown) => void) | undefined>)[Symbol.for('storyhub.probe')]?.('vite', s);`];
const PROBE_HOOK = [
    `                    await this.compute();`,
    `                    const probeStart = performance.timeOrigin + performance.now();
                    await this.compute();
                    (globalThis as unknown as Record<symbol, ((type: string, data: unknown) => void) | undefined>)[Symbol.for('storyhub.probe')]?.('refresh', { scope: 'all', start: probeStart, end: performance.timeOrigin + performance.now() });`
];

/** Builds `ref` (e.g. v0.7.0) with the probe hook into .swarm/builds/<name>. Returns the dir. */
export function buildRef(ref, name = ref) {
    const dir = join(buildsDir, name);
    if (existsSync(join(dir, 'dist/preset.js'))) return dir;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    execFileSync('sh', ['-c', `git archive ${JSON.stringify(ref)} | tar -x -C ${JSON.stringify(dir)}`], { cwd: libRoot });
    const state = join(dir, 'src/core/state.ts');
    const src = readFileSync(state, 'utf8');
    if (!src.includes(PROBE_HOOK[0])) throw new Error(`${ref}: cannot place the probe hook in src/core/state.ts`);
    writeFileSync(state, src.replace(PROBE_HOOK[0], PROBE_HOOK[1]));
    const plugin = join(dir, 'src/vite/plugin.ts');
    const psrc = readFileSync(plugin, 'utf8');
    if (!psrc.includes(VITE_HOOK[0])) throw new Error(`${ref}: cannot place the Vite hook in src/vite/plugin.ts`);
    writeFileSync(plugin, psrc.replace(VITE_HOOK[0], VITE_HOOK[1]));
    symlinkSync(join(libRoot, 'node_modules'), join(dir, 'node_modules'));
    execFileSync(join(libRoot, 'node_modules/.bin/tsup'), { cwd: dir, stdio: 'ignore' });
    return dir;
}

/** Copies the working tree's current build to .swarm/builds/<name>, to compare with later. */
export function snapshotBuild(name) {
    if (!existsSync(join(libRoot, 'dist/preset.js'))) throw new Error('storyhub is not built; run `pnpm build` first');
    const dir = join(buildsDir, name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const entry of ['package.json', 'preset.js', 'dist']) cpSync(join(libRoot, entry), join(dir, entry), { recursive: true });
    return dir;
}

/** `current` (the working tree's dist), a snapshot name, or a git ref to build. */
export function resolveBuild(spec = 'current') {
    if (spec === 'current') return libRoot;
    if (existsSync(join(buildsDir, spec, 'dist/preset.js'))) return join(buildsDir, spec);
    return buildRef(spec);
}
