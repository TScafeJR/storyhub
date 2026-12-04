// Summaries across runs: the median of each metric per (build label, agent count).

const median = values => {
    const v = values.filter(x => x != null && Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return null;
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

/** The numbers each run contributes, flat. */
export function metricsOf(r) {
    const w = r.phases.work;
    return {
        graphP50: r.latency.graph.p50,
        graphP95: r.latency.graph.p95,
        graphUnseen: r.latency.graph.unseen,
        screenP50: r.latency.screen.p50,
        screenP95: r.latency.screen.p95,
        screenUnseen: r.latency.screen.unseen,
        firstEditGraphP95: r.latency.graphFirstEdit?.p95 ?? null,
        refreshMsP95: r.latency.refreshes.duration.p95,
        pagesReadyMs: r.pagesReadyMs ?? null,
        gitPerEdit: w.git.perEdit,
        gitProcesses: w.git.processes,
        gitStorybook: w.git.byCaller.storybook ?? 0,
        gitStoryhub: w.git.byCaller.storyhub ?? 0,
        gitBlockedMs: w.git.blockedMs,
        gitCpuPct: w.childCpuPct,
        serverCpuPct: w.serverCpuPct,
        loopP99: w.eventLoop.p99,
        workMs: w.wallMs,
        idleRssMB: r.memory.idle.rssMB,
        idleMemMB: r.memory.idle.memMB ?? r.memory.idle.rssMB,
        peakMemMB: r.memory.peak.peakMemMB ?? r.memory.peak.peakRssMB,
        settledMemMB: r.memory.settled.memMB ?? r.memory.settled.rssMB,
        leftMemMB: r.memory.left?.memMB ?? r.memory.left?.rssMB ?? null,
        perAgentMemMB: r.memory.perAgent.memMB ?? r.memory.perAgent.rssMB,
        perAgentPeakMemMB: r.memory.perAgent.peakMemMB ?? null,
        retainedMemMB: r.memory.retainedAfterLeave.memMB ?? r.memory.retainedAfterLeave.rssMB,
        idleHeapMB: r.memory.idle.heapMB,
        peakRssMB: r.memory.peak.peakRssMB,
        settledRssMB: r.memory.settled.rssMB,
        perAgentRssMB: r.memory.perAgent.rssMB,
        perAgentHeapMB: r.memory.perAgent.heapMB,
        retainedHeapMB: r.memory.retainedAfterLeave.heapMB,
        retainedRssMB: r.memory.retainedAfterLeave.rssMB,
        watchesSettled: r.memory.settled.watches,
        watchesIdle: r.memory.idle.watches,
        idleCpuPct: r.idleCpuPct,
        joinGit: r.phases.join.git.processes
    };
}

export function aggregate(records) {
    const groups = new Map();
    for (const r of records) {
        const key = `${r.label}|${r.agents}|${r.schedule}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
    }
    return [...groups.entries()].map(([key, rs]) => {
        const [label, agents, schedule] = key.split('|');
        const ms = rs.map(metricsOf);
        const out = { label, agents: Number(agents), schedule, runs: rs.length, metrics: {} };
        for (const k of Object.keys(ms[0])) out.metrics[k] = median(ms.map(m => m[k]));
        // git subcommands summed over runs, for the profile
        out.gitBySubcommand = {};
        for (const r of rs) for (const [k, v] of Object.entries(r.phases.work.git.bySubcommand)) out.gitBySubcommand[k] = (out.gitBySubcommand[k] ?? 0) + v / rs.length;
        return out;
    }).sort((a, b) => a.label.localeCompare(b.label) || a.agents - b.agents);
}

const f = (v, unit = '', digits = 0) => (v == null ? 'n/a' : `${v.toFixed(digits)}${unit}`);
const ms = v => (v == null ? 'n/a' : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);

export function printTable(summary) {
    const rows = [
        ['graph p50', m => ms(m.graphP50)],
        ['graph p95', m => ms(m.graphP95)],
        ['graph unseen', m => f(m.graphUnseen)],
        ['screen p50', m => ms(m.screenP50)],
        ['screen p95', m => ms(m.screenP95)],
        ['screen unseen', m => f(m.screenUnseen)],
        ['refresh p95', m => ms(m.refreshMsP95)],
        ['previews rendered', m => (m.pagesReadyMs == null ? 'n/a' : ms(m.pagesReadyMs))],
        ['git / edit', m => f(m.gitPerEdit, '', 2)],
        ['git (storybook)', m => f(m.gitStorybook)],
        ['git (storyhub)', m => f(m.gitStoryhub)],
        ['git blocked', m => ms(m.gitBlockedMs)],
        ['git CPU', m => f(m.gitCpuPct, '%', 1)],
        ['server CPU', m => f(m.serverCpuPct, '%', 0)],
        ['loop delay p99', m => ms(m.loopP99)],
        // memory: RSS on Linux, physical footprint on macOS (see memOf in bench.mjs)
        ['idle memory', m => f(m.idleMemMB, ' MB')],
        ['idle heap', m => f(m.idleHeapMB, ' MB', 1)],
        ['peak memory', m => f(m.peakMemMB, ' MB')],
        ['per agent (settled)', m => f(m.perAgentMemMB, ' MB', 1)],
        ['per agent (peak)', m => f(m.perAgentPeakMemMB, ' MB', 1)],
        ['per agent heap', m => f(m.perAgentHeapMB, ' MB', 2)],
        ['kept after leave', m => f(m.retainedMemMB, ' MB', 1)],
        ['heap kept after leave', m => f(m.retainedHeapMB, ' MB', 1)],
        ['watches (settled)', m => f(m.watchesSettled)],
        ['idle CPU after', m => f(m.idleCpuPct, '%', 1)]
    ];
    const cols = summary.map(s => `${s.label} ${s.agents}a${s.runs > 1 ? ` ×${s.runs}` : ''}`);
    const width = Math.max(...rows.map(r => r[0].length)) + 2;
    const colW = Math.max(12, ...cols.map(c => c.length + 2));
    console.log(''.padEnd(width) + cols.map(c => c.padStart(colW)).join(''));
    for (const [name, get] of rows) console.log(name.padEnd(width) + summary.map(s => get(s.metrics).padStart(colW)).join(''));
}
