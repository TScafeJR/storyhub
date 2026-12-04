#!/usr/bin/env node
// pnpm swarm <command> [options]
//
//   bench     run the agent-swarm benchmark
//             --agents 5,20,50   agent counts (default 8,50)
//             --runs 3           runs per agent count (default 1)
//             --schedule windowed|free|single   (default windowed; single: one save at a time)
//             --actions 10       actions per agent
//             --lib current|<snapshot>|<git ref>   storyhub build to test (default current)
//             --label name       name for the results
//             --save             also write benchmarks/baseline.json
//             --echo             show the server's log
//   snapshot <name>   keep the current build under .swarm/builds/<name>, to compare later
//   report [files]    summarize result files (default: the latest run of each label)
//   chart <label>     draw the memory chart of a label's runs (median per agent count)
//             --out benchmarks/memory.svg   where to write it (default)
//             --title "..."                 chart title
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runBench, saveRecord } from './bench.mjs';
import { libRoot, resolveBuild, snapshotBuild } from './builds.mjs';
import { createProject } from './project.mjs';
import { aggregate, printTable } from './report.mjs';

const resultsDir = join(libRoot, '.swarm/results');
const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        agents: { type: 'string', default: '8,50' },
        runs: { type: 'string', default: '1' },
        schedule: { type: 'string', default: 'windowed' },
        actions: { type: 'string', default: '10' },
        composites: { type: 'string', default: '80' },
        seed: { type: 'string', default: '1' },
        lib: { type: 'string', default: 'current' },
        label: { type: 'string' },
        save: { type: 'boolean', default: false },
        echo: { type: 'boolean', default: false },
        quiet: { type: 'boolean', default: false },
        out: { type: 'string', default: 'benchmarks/memory.svg' },
        title: { type: 'string' }
    }
});

const [command = 'bench', ...rest] = positionals;

if (command === 'snapshot') {
    console.log(snapshotBuild(rest[0] ?? 'snapshot'));
} else if (command === 'report') {
    const files = rest.length ? rest : readdirSync(resultsDir).filter(f => f.endsWith('.json')).map(f => join(resultsDir, f));
    const records = files.map(f => JSON.parse(readFileSync(f, 'utf8'))).filter(r => r.ok);
    printTable(aggregate(records));
} else if (command === 'chart') {
    const { memoryChart } = await import('./chart.mjs');
    const label = rest[0];
    if (!label) throw new Error('usage: pnpm swarm chart <label> [--out file] [--title text]');
    const records = readdirSync(resultsDir)
        .filter(f => f.endsWith('.json'))
        .map(f => JSON.parse(readFileSync(join(resultsDir, f), 'utf8')))
        .filter(r => r.ok && r.label === label && r.schedule === values.schedule);
    if (!records.length) throw new Error(`no ${values.schedule} runs labelled ${label} in ${resultsDir}`);
    const m = records[0].machine ?? {};
    const memory = records.every(r => r.memory?.idle?.footprintMB != null) ? 'physical footprint' : 'RSS';
    const subtitle = [`${values.schedule} schedule`, `process memory = ${memory}`, m.cpu, m.platform && `${m.platform} ${m.release ?? ''}`.trim(), m.node && `Node ${m.node}`].filter(Boolean).join(' · ');
    const svg = memoryChart(records, { title: values.title ?? `Dev server memory: ${label}`, subtitle });
    mkdirSync(join(libRoot, values.out, '..'), { recursive: true });
    writeFileSync(join(libRoot, values.out), svg);
    console.log(`wrote ${values.out} from ${records.length} runs`);
} else if (command === 'bench') {
    // one benchmark at a time: two would share (and reset) the same project and machine
    const lock = join(libRoot, '.swarm/bench.lock');
    mkdirSync(join(libRoot, '.swarm'), { recursive: true });
    if (existsSync(lock)) {
        const pid = Number(readFileSync(lock, 'utf8'));
        let alive = false;
        try {
            process.kill(pid, 0);
            alive = true;
        } catch {
            alive = false;
        }
        if (alive && pid !== process.pid) {
            console.error(`another benchmark (pid ${pid}) is running; wait for it to finish`);
            process.exit(1);
        }
    }
    writeFileSync(lock, String(process.pid));
    process.once('exit', () => rmSync(lock, { force: true }));
    const libDir = resolveBuild(values.lib);
    const label = values.label ?? values.lib;
    const project = createProject({ dir: join(libRoot, '.swarm/project'), composites: Number(values.composites), libDir });
    const counts = values.agents.split(',').map(Number);
    const records = [];
    for (let run = 1; run <= Number(values.runs); run++) {
        for (const agents of counts) {
            const record = await runBench({ project, agents, actions: Number(values.actions), schedule: values.schedule, seed: Number(values.seed) + run - 1, label, echo: values.echo, quiet: values.quiet });
            record.run = run;
            record.lib = values.lib;
            const file = saveRecord(resultsDir, record);
            if (!record.ok) console.error(`run failed, see ${file}`);
            records.push(record);
            // the next run starts from a clean project
            createProject({ dir: join(libRoot, '.swarm/project'), composites: Number(values.composites), libDir });
        }
    }
    const summary = aggregate(records.filter(r => r.ok));
    printTable(summary);
    if (values.save) {
        mkdirSync(join(libRoot, 'benchmarks'), { recursive: true });
        writeFileSync(join(libRoot, 'benchmarks/baseline.json'), JSON.stringify({ label, lib: values.lib, schedule: values.schedule, runs: Number(values.runs), createdAt: new Date().toISOString(), summary }, null, 2) + '\n');
        console.log('saved benchmarks/baseline.json');
    }
} else {
    console.error(`unknown command ${command}`);
    process.exit(1);
}
