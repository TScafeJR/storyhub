// Memory chart for a benchmark label: the dev server's memory through each phase of a run, for
// each agent count, as a static SVG (it renders on GitHub, in light and dark mode).
//
// Two panels, each with its own axis: process memory (RSS on Linux, physical footprint on macOS)
// and live JS heap after a forced GC. Columns are the median over the label's runs.

const PHASES = [
    { key: 'idle', label: 'idle' },
    { key: 'peak', label: 'peak (work)', peak: true },
    { key: 'settled', label: 'settled' },
    { key: 'stories', label: 'stories open' },
    { key: 'left', label: 'after leave' }
];

// categorical slots 1–3 of the reference palette; the first three pass all-pairs CVD checks
const LIGHT = { surface: '#ffffff', ink: '#191919', ink2: '#666666', grid: '#e7e7e7', axis: '#c2c2c2', series: ['#257de0', '#f47230', '#00b894'] };
const DARK = { surface: '#191919', ink: '#efefef', ink2: '#9c9c9c', grid: '#303030', axis: '#474747', series: ['#338ced', '#e76624', '#00a888'] };

const median = values => {
    const v = values.filter(x => x != null && Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return null;
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A tick step that gives 4–6 gridlines. */
function niceStep(max) {
    const raw = max / 5;
    const mag = 10 ** Math.floor(Math.log10(raw));
    for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * mag) return m * mag;
    return 10 * mag;
}

/** The median of one phase's memory over runs: process memory or heap; peak has no heap reading. */
const phaseValue = (rs, phase, kind) =>
    median(
        rs.map(r => {
            const m = r.memory?.[phase.key];
            if (!m) return null;
            if (kind === 'heap') return phase.peak ? null : m.heapMB;
            return phase.peak ? (m.peakMemMB ?? m.peakRssMB) : (m.memMB ?? m.rssMB);
        })
    );

/**
 * records: run records (see bench.mjs) for one label. Returns the SVG text.
 * opts: { title, subtitle }
 */
export function memoryChart(records, { title = 'Dev server memory', subtitle = '' } = {}) {
    const agentCounts = [...new Set(records.map(r => r.agents))].sort((a, b) => a - b).slice(0, 3);
    const runs = agentCounts.map(n => records.filter(r => r.agents === n && r.ok !== false));
    const panels = [
        { kind: 'mem', title: 'Process memory (MB)', phases: PHASES },
        { kind: 'heap', title: 'Live JS heap after GC (MB)', phases: PHASES.filter(p => !p.peak) }
    ];

    const W = 760;
    const left = 56;
    const right = 24;
    const panelH = 230;
    const top = 92;
    const gap = 44;
    const H = top + panels.length * panelH + (panels.length - 1) * gap + 40;
    const out = [];
    out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-labelledby="t d">`);
    out.push(`<title id="t">${esc(title)}</title>`);
    const desc = [];
    out.push(`<style>
  .bg { fill: ${LIGHT.surface} } .ink { fill: ${LIGHT.ink} } .ink2 { fill: ${LIGHT.ink2} }
  .grid { stroke: ${LIGHT.grid} } .axis { stroke: ${LIGHT.axis} }
  ${LIGHT.series.map((c, i) => `.s${i} { fill: ${c} }`).join(' ')}
  .ring { stroke: ${LIGHT.surface} }
  text { font-family: ui-sans-serif, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif }
  @media (prefers-color-scheme: dark) {
    .bg { fill: ${DARK.surface} } .ink { fill: ${DARK.ink} } .ink2 { fill: ${DARK.ink2} }
    .grid { stroke: ${DARK.grid} } .axis { stroke: ${DARK.axis} }
    ${DARK.series.map((c, i) => `.s${i} { fill: ${c} }`).join(' ')}
    .ring { stroke: ${DARK.surface} }
  }
</style>`);
    out.push(`<rect class="bg" x="0" y="0" width="${W}" height="${H}" rx="8"/>`);
    out.push(`<text class="ink" x="${left - 40}" y="30" font-size="17" font-weight="600">${esc(title)}</text>`);
    if (subtitle) out.push(`<text class="ink2" x="${left - 40}" y="50" font-size="12">${esc(subtitle)}</text>`);
    // legend: one row, swatch + text in ink
    let lx = left - 40;
    agentCounts.forEach((n, i) => {
        const label = `${n} agents${runs[i].length > 1 ? ` (${runs[i].length} runs)` : ''}`;
        out.push(`<rect class="s${i}" x="${lx}" y="64" width="12" height="12" rx="3"/>`);
        out.push(`<text class="ink2" x="${lx + 18}" y="74" font-size="12">${esc(label)}</text>`);
        lx += 18 + label.length * 6.6 + 22;
    });

    panels.forEach((panel, pi) => {
        const y0 = top + pi * (panelH + gap);
        const plotTop = y0 + 26;
        const plotBottom = y0 + panelH - 26;
        const plotH = plotBottom - plotTop;
        const values = panel.phases.map(ph => runs.map(rs => phaseValue(rs, ph, panel.kind)));
        const max = Math.max(1, ...values.flat().filter(v => v != null));
        const step = niceStep(max);
        const yMax = Math.ceil(max / step) * step;
        const y = v => plotBottom - (v / yMax) * plotH;
        out.push(`<text class="ink" x="${left - 40}" y="${y0 + 8}" font-size="13" font-weight="600">${esc(panel.title)}</text>`);
        for (let v = 0; v <= yMax + 1e-9; v += step) {
            const yy = y(v).toFixed(1);
            out.push(`<line class="${v === 0 ? 'axis' : 'grid'}" x1="${left}" x2="${W - right}" y1="${yy}" y2="${yy}" stroke-width="1"/>`);
            out.push(`<text class="ink2" x="${left - 8}" y="${(+yy + 4).toFixed(1)}" font-size="11" text-anchor="end">${Math.round(v)}</text>`);
        }
        const slot = (W - right - left) / panel.phases.length;
        const barW = Math.min(24, (slot - 28) / agentCounts.length - 2);
        panel.phases.forEach((ph, k) => {
            const cx = left + slot * k + slot / 2;
            const groupW = agentCounts.length * barW + (agentCounts.length - 1) * 2;
            values[k].forEach((v, i) => {
                if (v == null) return;
                const x = cx - groupW / 2 + i * (barW + 2);
                const h = Math.max(1, plotBottom - y(v));
                const r = Math.min(4, h / 2);
                // rounded data end, square at the baseline
                const yTop = plotBottom - h;
                out.push(
                    `<path class="s${i}" d="M${x.toFixed(1)},${plotBottom} V${(yTop + r).toFixed(1)} Q${x.toFixed(1)},${yTop.toFixed(1)} ${(x + r).toFixed(1)},${yTop.toFixed(1)} H${(x + barW - r).toFixed(1)} Q${(x + barW).toFixed(1)},${yTop.toFixed(1)} ${(x + barW).toFixed(1)},${(yTop + r).toFixed(1)} V${plotBottom} Z"><title>${esc(`${agentCounts[i]} agents, ${ph.label}: ${v.toFixed(1)} MB`)}</title></path>`
                );
                out.push(`<text class="ink2" x="${(x + barW / 2).toFixed(1)}" y="${(yTop - 4).toFixed(1)}" font-size="9.5" text-anchor="middle">${v >= 100 ? Math.round(v) : v.toFixed(1)}</text>`);
                desc.push(`${panel.title}, ${ph.label}, ${agentCounts[i]} agents: ${v.toFixed(1)}`);
            });
            out.push(`<text class="ink2" x="${cx.toFixed(1)}" y="${plotBottom + 16}" font-size="11" text-anchor="middle">${esc(ph.label)}</text>`);
        });
    });
    out.push(`<desc id="d">${esc(desc.join('; '))}</desc>`);
    out.push('</svg>');
    return out.join('\n');
}
