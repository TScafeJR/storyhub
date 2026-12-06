import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitCommonDir, listServers } from '../../src/core/servers.js';
import { makeFixture, type Fixture } from '../helpers.js';

const CLI = resolve(__dirname, '../../dist/cli.js');
const cli = (cwd: string, ...args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, STORYBOOK_DISABLE_TELEMETRY: '1', NO_COLOR: '1' }, timeout: 300_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
};
const freePort = () =>
    new Promise<number>(res => {
        const s = createServer().listen(0, '127.0.0.1', () => {
            const { port } = s.address() as { port: number };
            s.close(() => res(port));
        });
    });
const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

describe('storyhub up / down', () => {
    let fx: Fixture;
    let common: string;
    beforeAll(async () => {
        fx = makeFixture({ builder: 'vite' });
        common = await gitCommonDir(fx.hub);
    });
    afterAll(() => {
        if (fx) cli(fx.hub, 'down');
    });

    it('starts Storybook in the background, replaces it from any worktree, and stops it', async () => {
        const port = await freePort();
        const first = cli(fx.hub, 'up', '-d', '--port', String(port));
        expect({ code: first.code, err: first.err }).toMatchObject({ code: 0 });
        expect(first.out).toContain(`Storybook is up at http://localhost:${port}`);
        const [rec] = listServers(common);
        expect(rec.url).toBe(`http://127.0.0.1:${port}`);
        expect((await fetch(`http://127.0.0.1:${port}/__storyhub/branches.json`)).ok).toBe(true);

        // from an agent's worktree, with no port: stops the running one and starts again from the
        // main checkout on the same port (a relative --dir names the main checkout's package too)
        const again = cli(fx.worktrees['feat-button'], 'up', '-d', '--dir', '.');
        expect({ code: again.code, err: again.err }).toMatchObject({ code: 0 });
        expect(again.out).toContain(`Stopping Storybook at http://127.0.0.1:${port} (pid ${rec.pid}`);
        expect(alive(rec.pid)).toBe(false);
        const now = listServers(common);
        expect(now).toHaveLength(1);
        expect(now[0].root).toBe(fx.hub);
        expect(portOfUrl(now[0].url)).toBe(port);

        const down = cli(fx.hub, 'down');
        expect(down.code).toBe(0);
        expect(alive(now[0].pid)).toBe(false);
        expect(listServers(common)).toEqual([]);
        expect(cli(fx.hub, 'down').out).toContain('No Storybook is running');
    });

    it('refuses a port another program holds, before stopping anything', async () => {
        const port = await freePort();
        expect(cli(fx.hub, 'up', '-d', '--port', String(port)).code).toBe(0);
        const [rec] = listServers(common);
        const blocker: Server = await new Promise(res => {
            const s = createServer().listen(0, '127.0.0.1', () => res(s));
        });
        const taken = (blocker.address() as { port: number }).port;
        const r = cli(fx.hub, 'up', '-d', '--port', String(taken));
        blocker.close();
        expect(r.code).toBe(1);
        expect(r.err).toContain(`port ${taken} is in use`);
        expect(alive(rec.pid)).toBe(true);
        expect(cli(fx.hub, 'down').code).toBe(0);
    });
});

const portOfUrl = (url: string) => Number(new URL(url).port);
