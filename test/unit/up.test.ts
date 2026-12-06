import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findStorybookPackage, isStorybookProcess, portOf } from '../../src/core/up.js';

const repo = (files: Record<string, string>) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'storyhub-up-')));
    for (const [rel, text] of Object.entries(files)) {
        mkdirSync(join(dir, rel, '..'), { recursive: true });
        writeFileSync(join(dir, rel), text);
    }
    execFileSync('git', ['init', '-q'], { cwd: dir });
    return dir;
};

describe('storyhub up: finding the Storybook package', () => {
    it('finds the one package with a .storybook config from the repo root or anywhere else', async () => {
        const dir = repo({ 'frontend/.storybook/main.ts': "export default { addons: ['storyhub'] }", 'backend/main.go': '' });
        expect(await findStorybookPackage(dir, dir)).toBe(join(dir, 'frontend'));
        expect(await findStorybookPackage(dir, join(dir, 'backend'))).toBe(join(dir, 'frontend'));
    });

    it('prefers the package you are in, then the one config that registers storyhub', async () => {
        const dir = repo({
            'apps/web/.storybook/main.ts': "export default { addons: ['storyhub'] }",
            'packages/ui/.storybook/main.js': 'export default { addons: [] }'
        });
        expect(await findStorybookPackage(dir, join(dir, 'packages/ui/src'))).toBe(join(dir, 'packages/ui'));
        expect(await findStorybookPackage(dir, dir)).toBe(join(dir, 'apps/web'));
    });

    it('asks for --dir when it cannot choose, and says when there is no config', async () => {
        const two = repo({ 'a/.storybook/main.ts': "addons: ['storyhub']", 'b/.storybook/main.ts': "addons: ['storyhub']" });
        await expect(findStorybookPackage(two, two)).rejects.toThrow(/--dir[\s\S]*\ba\b[\s\S]*\bb\b/);
        const none = repo({ 'README.md': '' });
        await expect(findStorybookPackage(none, none)).rejects.toThrow(/no .storybook\/main/);
    });

    it('reads ports from registered URLs and never takes an unrelated process for Storybook', () => {
        expect(portOf({ url: 'http://localhost:61000' } as never)).toBe(61000);
        expect(portOf({ url: 'not a url' } as never)).toBeUndefined();
        // this test runner is alive but is not a Storybook: a stale record's reused pid
        expect(isStorybookProcess(process.pid)).toBe(process.platform === 'win32');
        expect(isStorybookProcess(2 ** 22 + 12345)).toBe(false);
    });
});
