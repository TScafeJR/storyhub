// What each agent does, and when.
//
// Two schedules:
//  - free: every agent works at its own pace from the start (a short random pause between
//    actions), so 50 agents make one large burst. This is how the first benchmark ran.
//  - windowed: at most `perWindow` agents act in each `windowMs` window, taking turns. Their
//    actions are spread across the window, except `together` of them that land at the same
//    instant, to see how the hub handles requests that really are concurrent.
import { rng } from './rng.mjs';

export const KINDS = { edit: 0.6, import: 0.1, shared: 0.1, story: 0.1, commit: 0.1 };

/** Each agent's actions, in order. The first is always an edit, so its story shows up at once. */
export function agentPlans({ agents, actions = 10, seed = 1 }) {
    return Array.from({ length: agents }, (_, i) => {
        const r = rng(seed * 1000 + i + 1);
        const kinds = Object.entries(KINDS);
        return Array.from({ length: actions }, (_unused, k) => {
            if (k === 0) return 'edit';
            let x = r.next();
            for (const [kind, p] of kinds) {
                if ((x -= p) < 0) return kind;
            }
            return 'edit';
        });
    });
}

/**
 * Start times (ms from the start of work) for every action: [{ agent, step, at }], sorted by time.
 * `plans` comes from agentPlans.
 */
export function windowedTimes(plans, { windowMs = 1500, perWindow = 10, together = 3, seed = 1 } = {}) {
    const r = rng(seed * 7919 + 17);
    const next = plans.map(() => 0);
    const out = [];
    let cursor = 0; // round-robin position
    for (let w = 0; next.some((n, i) => n < plans[i].length); w++) {
        const turn = [];
        for (let scanned = 0; turn.length < perWindow && scanned < plans.length; scanned++) {
            const a = (cursor + scanned) % plans.length;
            if (next[a] < plans[a].length) turn.push(a);
        }
        cursor = (cursor + perWindow) % plans.length;
        const start = w * windowMs;
        const instant = start + r.next() * windowMs * 0.9;
        const shared = new Set(r.shuffle(turn).slice(0, Math.min(together, turn.length)));
        for (const a of turn) {
            const at = shared.has(a) ? instant : start + r.next() * windowMs;
            out.push({ agent: a, step: next[a]++, at });
        }
    }
    return out.sort((x, y) => x.at - y.at);
}

/** Free-running: each agent pauses `minPause`..`maxPause` ms before every action. */
export function freeTimes(plans, { minPause = 100, maxPause = 600, seed = 1 } = {}) {
    const r = rng(seed * 104729 + 3);
    const out = [];
    plans.forEach((plan, a) => {
        let t = 0;
        plan.forEach((_, step) => {
            t += minPause + r.next() * (maxPause - minPause);
            out.push({ agent: a, step, at: t });
        });
    });
    return out.sort((x, y) => x.at - y.at);
}
