import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Every git storyhub runs only reads. GIT_OPTIONAL_LOCKS=0 stops read commands (diff, ls-files,
 * status) from rewriting the index to refresh its stat cache: those writes land in .git, which
 * Storybook watches, and each one would start another of its git scans.
 */
const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0' });

export async function git(cwd: string, args: string[]): Promise<string> {
    const { stdout } = await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env: gitEnv() });
    return stdout;
}

export async function gitTry(cwd: string, args: string[]): Promise<string | null> {
    try {
        return await git(cwd, args);
    } catch {
        return null;
    }
}
