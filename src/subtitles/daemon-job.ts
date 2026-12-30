/** Runs subtitle passes under a lock, so the daemon and the command line never overlap. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/index.js';
import type { DialogueStore } from './dialogue-store.js';
import { runSubtitlePass } from './pass.js';

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/** Run `work` holding the subtitle lock; throws when another live process (or pass) holds it. */
export async function withSubtitleLock<T>(work: () => Promise<T>): Promise<T> {
    const lockPath = path.resolve(config.subtitles.lockFile);
    try {
        await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw error;
        }
        const pid = Number(await fs.readFile(lockPath, 'utf-8'));
        if (pid > 0 && isAlive(pid)) {
            throw new Error(`A subtitle pass is already running (pid ${pid}).`);
        }
        // Left by a process that crashed.
        await fs.writeFile(lockPath, String(process.pid));
    }
    try {
        return await work();
    } finally {
        await fs.rm(lockPath, { force: true });
    }
}

/** Start a pass for the daemon. Never rejects: a failure is logged and the next pass retries. */
export async function startSubtitlePass(
    store: DialogueStore,
    libraryPath: string,
    signal: AbortSignal,
): Promise<void> {
    try {
        const result = await withSubtitleLock(() =>
            runSubtitlePass(store, libraryPath, { signal }),
        );
        console.log(
            `[subtitles] Pass finished: ${result.indexed} indexed, ${result.notFound} without subtitles, ${result.failed} failed.`,
        );
    } catch (error) {
        console.error(
            '[subtitles] Pass failed:',
            error instanceof Error ? error.message : String(error),
        );
    }
}
