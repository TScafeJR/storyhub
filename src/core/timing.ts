import { stat } from 'node:fs';

/**
 * `STORYHUB_DEBUG=timing` logs how long each stage of a save takes: the file event arriving after
 * the write, waiting for a refresh, the refresh itself and building the branch's story index. It
 * is meant for finding out where the time goes on a real project.
 */
export const timingOn = (process.env.STORYHUB_DEBUG ?? '').split(',').some(s => s.trim() === 'timing' || s.trim() === '*');

export function timingLog(message: string): void {
    process.stderr.write(`storyhub timing: ${message}\n`);
}

/** Logs how long after the file's last write its event arrived: the file watcher's own delay. */
export function logEventDelay(event: string, abs: string, label: string): void {
    const at = Date.now();
    stat(abs, (err, st) => {
        if (err) return timingLog(`${label} ${event} event (file gone)`);
        timingLog(`${label} ${event} event ${Math.max(0, at - st.mtimeMs).toFixed(0)}ms after the write`);
    });
}
