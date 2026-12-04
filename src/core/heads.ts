import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Reads where each worktree's HEAD points from the files git keeps (HEAD, loose refs,
 * packed-refs), so a commit in one worktree can be told apart without running git. Anything
 * unusual (reftable, a symbolic ref chain, an unreadable file) returns null and callers ask git.
 */
export class HeadReader {
    private gitDirs = new Map<string, string | null>();
    private packed: { mtimeMs: number; size: number; refs: Map<string, string> } | null = null;

    constructor(private commonDir: string) {}

    private async gitDirOf(worktree: string): Promise<string | null> {
        if (this.gitDirs.has(worktree)) return this.gitDirs.get(worktree)!;
        const dotGit = join(worktree, '.git');
        let dir: string | null = null;
        try {
            const st = await stat(dotGit);
            if (st.isDirectory()) dir = dotGit;
            else {
                const m = /^gitdir:\s*(.+)\s*$/m.exec(await readFile(dotGit, 'utf8'));
                if (m) dir = isAbsolute(m[1]) ? m[1] : resolve(worktree, m[1]);
            }
        } catch {
            dir = null;
        }
        this.gitDirs.set(worktree, dir);
        return dir;
    }

    private async packedRef(ref: string): Promise<string | null> {
        const file = join(this.commonDir, 'packed-refs');
        let st;
        try {
            st = await stat(file);
        } catch {
            return null;
        }
        if (!this.packed || this.packed.mtimeMs !== st.mtimeMs || this.packed.size !== st.size) {
            const refs = new Map<string, string>();
            for (const line of (await readFile(file, 'utf8')).split('\n')) {
                if (!line || line.startsWith('#') || line.startsWith('^')) continue;
                const [oid, name] = line.split(' ');
                if (name) refs.set(name.trim(), oid);
            }
            this.packed = { mtimeMs: st.mtimeMs, size: st.size, refs };
        }
        return this.packed.refs.get(ref) ?? null;
    }

    /** The commit `worktree` has checked out and its branch, or null when the files cannot tell. */
    async read(worktree: string): Promise<{ head: string; branch: string | null } | null> {
        const gitDir = await this.gitDirOf(worktree);
        if (!gitDir) return null;
        try {
            const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
            if (OID.test(head)) return { head, branch: null };
            const m = /^ref:\s*(refs\/\S+)$/.exec(head);
            if (!m) return null;
            const ref = m[1];
            let oid: string | null = null;
            try {
                oid = (await readFile(join(this.commonDir, ref), 'utf8')).trim();
            } catch {
                oid = await this.packedRef(ref);
            }
            if (!oid || !OID.test(oid)) return null;
            return { head: oid, branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null };
        } catch {
            return null;
        }
    }

    /** The name of a worktree's directory under .git/worktrees, once read (the main checkout has none). */
    gitDirName(worktree: string): string | undefined {
        const dir = this.gitDirs.get(worktree);
        if (!dir) return undefined;
        const m = /[\\/]worktrees[\\/]([^\\/]+)[\\/]?$/.exec(dir);
        return m ? m[1] : '';
    }

    /** Forgets the git directory of worktrees that may have moved or gone. */
    forget(worktree?: string): void {
        if (worktree) this.gitDirs.delete(worktree);
        else this.gitDirs.clear();
    }
}
