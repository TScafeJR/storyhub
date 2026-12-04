import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Every git storyhub runs only reads. GIT_OPTIONAL_LOCKS=0 stops read commands (diff, ls-files,
 * status) from rewriting the index to refresh its stat cache: those writes land in .git, which
 * Storybook watches, and each one would start another of its git scans.
 */
const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0' });

/** Another git process holds a lock file (`.git/config.lock`, ...): worth waiting for. */
const LOCKED = /could not lock config file|Unable to create '[^']*\.lock'/;

export async function git(cwd: string, args: string[]): Promise<string> {
    // agents set up side by side run `storyhub on` (or git config) at the same moment, and git
    // gives up at once on a lock another one holds: retry for up to about two seconds
    for (let attempt = 0; ; attempt++) {
        try {
            const { stdout } = await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env: gitEnv() });
            return stdout;
        } catch (err) {
            const stderr = String((err as { stderr?: unknown }).stderr ?? '');
            if (attempt >= 20 || !LOCKED.test(stderr)) throw err;
            await new Promise(r => setTimeout(r, 25 + Math.random() * 75));
        }
    }
}

export async function gitTry(cwd: string, args: string[]): Promise<string | null> {
    try {
        return await git(cwd, args);
    } catch {
        return null;
    }
}
