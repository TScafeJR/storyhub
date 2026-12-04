// The mock UI project the swarm works on: a Vite + React + Tailwind 4 design system with a
// Storybook, shaped like a real component library. Primitives (Button, Text, Icon, ...) are
// imported by many composites, so an edit to one fans out across stories the way it does in an
// app. Every component's root element carries data-v="<Name>:<edit>", which is how the benchmark
// sees an edit reach the screen.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cloneDir, ensureDeps, installLibrary } from '../../test/fixtures/create-fixture.mjs';
import { rng } from './rng.mjs';

export const git = (cwd, ...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=swarm', '-c', 'user.email=swarm@example.com', '-c', 'commit.gpgsign=false', ...args], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8'
    });

const write = (root, files) => {
    for (const [rel, content] of Object.entries(files)) {
        const file = join(root, rel);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
    }
};

export const PRIMITIVES = ['Box', 'Text', 'Icon', 'Spinner', 'Button', 'Input', 'Badge', 'Avatar', 'Stack', 'Divider', 'Link', 'Tooltip'];
/** Which primitives each primitive builds on (kept acyclic: only earlier entries). */
const PRIMITIVE_DEPS = { Button: ['Icon', 'Spinner', 'Text'], Input: ['Icon', 'Text'], Badge: ['Text'], Avatar: ['Box', 'Text'], Stack: ['Box'], Link: ['Text'], Tooltip: ['Box', 'Text'] };

const AREAS = ['Account', 'Billing', 'Cart', 'Checkout', 'Dashboard', 'Feed', 'Inbox', 'Invoice', 'Order', 'Profile', 'Search', 'Settings', 'Team', 'Project', 'Report', 'Calendar'];
const KINDS = ['Card', 'Panel', 'List', 'Header', 'Summary', 'Table', 'Form', 'Toolbar'];

/** Tailwind classes edits rotate through, so branch edits need classes the hub never generated. */
export const PALETTE = ['bg-sky-100', 'bg-rose-100', 'bg-amber-100', 'bg-emerald-100', 'bg-violet-100', 'bg-lime-100', 'bg-cyan-100', 'bg-fuchsia-100', 'bg-orange-100', 'bg-teal-100', 'bg-indigo-100', 'bg-pink-100'];

export function compositeNames(count) {
    const names = [];
    for (let i = 0; names.length < count; i++) names.push(`${AREAS[i % AREAS.length]}${KINDS[Math.floor(i / AREAS.length) % KINDS.length]}${i >= AREAS.length * KINDS.length ? Math.floor(i / (AREAS.length * KINDS.length)) + 1 : ''}`);
    return names;
}

export const componentFile = (name, primitive = PRIMITIVES.includes(name)) => `src/${primitive ? 'primitives' : 'components'}/${name}/${name}.tsx`;
export const storyFile = (name, primitive = PRIMITIVES.includes(name)) => componentFile(name, primitive).replace(/\.tsx$/, '.stories.tsx');
/** Storybook's id for a story: title and export name, lowercased, non-alphanumerics as '-'. */
export const storyId = (name, story = 'Default', primitive = PRIMITIVES.includes(name)) => `${primitive ? 'primitives' : 'components'}-${name.toLowerCase()}--${story.toLowerCase()}`;

/** Source of one component. `imports` are the components it renders; `edit` and `tone` vary per edit. */
export function componentSource(name, { imports, edit = 0, tone = PALETTE[0], primitive = PRIMITIVES.includes(name) }) {
    const lines = [`import React from 'react';`, `import { cn } from '@/utils/cn';`, `import { tokens } from '@/tokens';`];
    for (const dep of imports) {
        const from = PRIMITIVES.includes(dep) ? (primitive ? `../${dep}/${dep}` : `@/primitives/${dep}/${dep}`) : `../${dep}/${dep}`;
        lines.push(`import { ${dep} } from '${from}';`);
    }
    const children = imports.map(dep => `<${dep} label="${name}" />`).join('');
    lines.push(
        '',
        `export interface ${name}Props {`,
        '    label?: string;',
        '    children?: React.ReactNode;',
        '}',
        '',
        `export function ${name}({ label = '${name}', children }: ${name}Props) {`,
        `    return (`,
        `        <div data-v="${name}:${edit}" className={cn('${tone} p-2 rounded', tokens.radius)}>`,
        `            <span className="text-sm">{label}</span>`,
        `            ${children}`,
        '            {children}',
        '        </div>',
        '    );',
        '}',
        ''
    );
    return lines.join('\n');
}

export function storySource(name, primitive = PRIMITIVES.includes(name), variants = ['Default', 'Empty', 'Loading']) {
    return [
        `import { ${name} } from './${name}';`,
        '',
        `export default { title: '${primitive ? 'Primitives' : 'Components'}/${name}', component: ${name} };`,
        '',
        ...variants.map((v, i) => `export const ${v} = { args: { label: '${name} ${v.toLowerCase()}${i ? '' : ''}' } };`),
        ''
    ].join('\n');
}

/** The component graph: name → names it imports. Deterministic for a seed. */
export function designSystem({ composites = 80, seed = 7 } = {}) {
    const r = rng(seed);
    const names = compositeNames(composites);
    const imports = new Map(PRIMITIVES.map(p => [p, PRIMITIVE_DEPS[p] ?? []]));
    names.forEach((name, i) => {
        const deps = new Set(r.shuffle(PRIMITIVES).slice(0, r.int(2, 4)));
        // some composites nest an earlier one, giving the graph depth
        if (i > 4 && r.chance(0.35)) deps.add(names[r.int(0, i - 1)]);
        imports.set(name, [...deps]);
    });
    return { primitives: PRIMITIVES, composites: names, imports };
}

function hubFiles(ds, libVersion) {
    const files = {
        '.gitignore': 'node_modules\nstorybook-static\n*.log\n',
        'package.json': JSON.stringify({ name: 'swarm-app', private: true, type: 'module', devDependencies: { storyhub: libVersion } }, null, 2) + '\n',
        'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx', baseUrl: '.', paths: { '@/*': ['src/*'] } } }, null, 2) + '\n',
        '.storybook/main.ts': `import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import type { StorybookConfig } from '@storybook/react-vite';

const config: StorybookConfig = {
    stories: ['../src/**/*.stories.tsx'],
    addons: ['storyhub'],
    framework: '@storybook/react-vite',
    core: { disableTelemetry: true, disableWhatsNewNotifications: true },
    viteFinal: async vite => {
        vite.plugins = [...(vite.plugins ?? []), tailwindcss()];
        vite.resolve ??= {};
        vite.resolve.alias = { ...(vite.resolve.alias as object), '@': fileURLToPath(new URL('../src', import.meta.url)) };
        return vite;
    }
};
export default config;
`,
        '.storybook/preview.tsx': `import React from 'react';
import type { Preview } from '@storybook/react-vite';
import '../src/styles.css';
import { ThemeProvider } from '../src/theme';

const preview: Preview = {
    decorators: [Story => <ThemeProvider><Story /></ThemeProvider>]
};
export default preview;
`,
        'src/styles.css': `@import "tailwindcss";\n`,
        'src/tokens.ts': `export const tokens = { radius: 'rounded-md', space: 'p-2', accent: 'text-sky-700' } as const;\n`,
        'src/utils/cn.ts': `export const cn = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');\n`,
        'src/theme.tsx': `import React, { createContext, useContext } from 'react';
export const ThemeContext = createContext('light');
export const useTheme = () => useContext(ThemeContext);
export const ThemeProvider = ({ children }: { children: React.ReactNode }) => <ThemeContext.Provider value="light">{children}</ThemeContext.Provider>;
`
    };
    for (const [name, deps] of ds.imports) {
        files[componentFile(name)] = componentSource(name, { imports: deps });
        files[storyFile(name)] = storySource(name);
    }
    return files;
}

/**
 * Creates (or reuses) the hub checkout under `dir/hub`. Agents' worktrees are made later, when
 * they join, under `dir/wt`. Selection is opt-in, with `agent/*` switched on once, so every agent
 * worktree joins the hub as soon as git knows about it.
 */
export function createProject({ dir, composites = 80, seed = 7, library = true, libDir }) {
    const hub = join(dir, 'hub');
    const ds = designSystem({ composites, seed });
    const libPkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const stamp = join(dir, 'project.json');
    const want = JSON.stringify({ composites, seed });
    if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== want) {
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(hub, { recursive: true });
        write(hub, hubFiles(ds, libPkg.version));
        git(hub, 'init', '-q', '-b', 'main');
        git(hub, 'add', '-A');
        git(hub, 'commit', '-q', '-m', 'design system');
        git(hub, 'config', '--add', 'storyhub.include', 'agent/*');
        const deps = ensureDeps('swarm');
        cloneDir(join(deps, 'node_modules'), join(hub, 'node_modules'));
        writeFileSync(stamp, want);
    }
    resetProject(dir);
    if (library) installLibrary(hub, libDir);
    return { dir, hub, ds };
}

/** Removes every agent worktree and branch left by an earlier (possibly interrupted) run. */
export function resetProject(dir) {
    const hub = join(dir, 'hub');
    rmSync(join(dir, 'wt'), { recursive: true, force: true });
    git(hub, 'worktree', 'prune');
    git(hub, 'reset', '-q', '--hard');
    git(hub, 'clean', '-qfd', '-e', 'node_modules');
    for (const b of git(hub, 'branch', '--format=%(refname:short)').split('\n').filter(n => n.startsWith('agent/'))) git(hub, 'branch', '-q', '-D', b);
    mkdirSync(join(dir, 'wt'), { recursive: true });
}

export { symlinkSync };
