import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { StoryHub } from './core/state.js';

/** Branch story import paths are `storyhub:<absolute worktree path>`. */
export const IMPORT_PREFIX = 'storyhub:';

/** JS expression evaluating to the branch id of the current iframe (`/__storyhub/<id>/...`), or null. */
export const BRANCH_FROM_LOCATION = `(typeof location !== 'undefined' && (location.pathname.match(/\\/__storyhub\\/([^/]+)\\//) || [])[1]) || null`;

/**
 * Code appended to webpack's generated stories module (which exports `importFn`) so the preview
 * can import branch stories, by static `import()` of absolute paths. Vite uses
 * `viteBranchImportFnCode` instead.
 */
export function branchImportersCode(hub: StoryHub | undefined): string {
    const entries: string[] = [];
    for (const b of hub?.branches.values() ?? []) {
        for (const rel of b.affectedStories) {
            const abs = join(b.worktree.path, rel);
            // a missing path would fail the whole module, hub stories included
            if (!existsSync(abs)) continue;
            entries.push(`  ${JSON.stringify(IMPORT_PREFIX + abs)}: () => import(${JSON.stringify(abs)})`);
        }
    }
    return `
// --- storyhub: branch story importers ---
const __storyhubImporters = {
${entries.join(',\n')}
};
const __storyhubOriginalImportFn = importFn;
importFn = async function storyhubImportFn(path) {
  if (typeof path === 'string' && path.startsWith(${JSON.stringify(IMPORT_PREFIX)})) {
    const load = __storyhubImporters[path];
    if (load) return await load();
    throw new Error('storyhub: ' + path + ' is not built yet; reload in a moment');
  }
  return await __storyhubOriginalImportFn(path);
};
`;
}

/** Where a preview loads a branch's story importers (Vite): the module id after the prefix is `<branch id>`. */
export const BRANCH_MODULE = 'storyhub-branch:';

/** The per-branch module behind BRANCH_MODULE: `importers`, one static import per affected story. */
export function branchModuleCode(hub: StoryHub | undefined, id: string): string {
    const b = hub?.branches.get(id);
    const entries: string[] = [];
    for (const rel of b?.affectedStories ?? []) {
        const abs = join(b!.worktree.path, rel);
        if (!existsSync(abs)) continue;
        entries.push(`  ${JSON.stringify(IMPORT_PREFIX + abs)}: () => import(${JSON.stringify(abs)})`);
    }
    return `export const importers = {\n${entries.join(',\n')}\n};\n`;
}

/**
 * Code appended to Vite's generated stories module. Unlike `branchImportersCode`, it names no
 * branch: a preview loads its own branch's importers from a module of their own, under the
 * branch's generation (set by the page, see the preset). The stories module, which every open
 * preview shares, then never changes when one branch does, and no other preview hears of it.
 * Branch story files accept their own hot updates (see the Vite plugin); new versions wait in
 * `__storyhubHot` until the next generation, whose imports are newer.
 */
export function viteBranchImportFnCode(): string {
    return `
// --- storyhub: branch story importers ---
const __storyhubBranch = ${BRANCH_FROM_LOCATION};
globalThis.__storyhubHot = globalThis.__storyhubHot || {};
async function __storyhubImporters() {
  const gen = String(globalThis.__storyhubGen == null ? 0 : globalThis.__storyhubGen);
  const loaded = globalThis.__storyhubLoaded;
  if (loaded && loaded.gen === gen) return loaded.importers;
  const mod = await import(/* @vite-ignore */ '/@id/__x00__${BRANCH_MODULE}' + encodeURIComponent(__storyhubBranch || '') + '?v=' + gen);
  if (!globalThis.__storyhubLoaded || globalThis.__storyhubLoaded.gen !== gen) {
    globalThis.__storyhubLoaded = { gen, importers: mod.importers };
    globalThis.__storyhubHot = {};
  }
  return globalThis.__storyhubLoaded.importers;
}
let __storyhubHotQueued = false;
globalThis.__storyhubHotStory = function (path, mod) {
  const preview = typeof window !== 'undefined' ? window.__STORYBOOK_PREVIEW__ : undefined;
  const loaded = globalThis.__storyhubLoaded;
  if (!loaded || !loaded.importers[path] || !preview || typeof preview.onStoriesChanged !== 'function') return location.reload();
  globalThis.__storyhubHot[path] = mod;
  if (__storyhubHotQueued) return;
  __storyhubHotQueued = true;
  setTimeout(function () {
    __storyhubHotQueued = false;
    preview.onStoriesChanged({ importFn: preview.storyStoreValue ? preview.storyStoreValue.importFn : importFn });
  }, 0);
};
const __storyhubOriginalImportFn = importFn;
importFn = async function storyhubImportFn(path) {
  if (typeof path === 'string' && path.startsWith(${JSON.stringify(IMPORT_PREFIX)})) {
    for (let waited = 0; ; waited += 50) {
      const importers = await __storyhubImporters();
      const hot = globalThis.__storyhubHot[path];
      if (hot) return hot;
      if (importers[path]) return await importers[path]();
      if (waited >= 3000) break;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('storyhub: ' + path + ' is not built yet; reload in a moment');
  }
  return await __storyhubOriginalImportFn(path);
};
`;
}
