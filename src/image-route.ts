/** Serves the frame for a scene or a line of dialogue at /image/:id. The caller checks auth. */
import type http from 'node:http';
import {
    extractAndCacheFrame,
    readCachedFrame,
} from './pipeline/frame-cache.js';
import type { LanceDBClient } from './pipeline/lancedb.js';
import type { DialogueStore } from './subtitles/dialogue-store.js';
import type { Cue } from './subtitles/parse.js';

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
/** `dlg_<uuid>_<line>`: a passage of dialogue and which of its lines to show. */
const DIALOGUE_ID = /^(dlg_[0-9a-f-]+)_(\d+)$/;

interface FrameTarget {
    videoKey: string;
    offsetSeconds: number;
    exact: boolean;
}

export function dialogueImageId(rowId: string, cueIndex: number): string {
    return `${rowId}_${cueIndex}`;
}

async function findTarget(
    id: string,
    db: LanceDBClient,
    dialogue: DialogueStore | null,
): Promise<FrameTarget | null> {
    const match = DIALOGUE_ID.exec(id);
    // Rows indexed after startup must be servable without a restart, hence the refreshes.
    if (match) {
        await dialogue?.refresh();
        const row = await dialogue?.getById(match[1]);
        const cue = row
            ? (JSON.parse(row.cues_json) as Cue[])[Number(match[2])]
            : undefined;
        return row && cue
            ? {
                  videoKey: row.video_path,
                  offsetSeconds: (cue.startSeconds + cue.endSeconds) / 2,
                  exact: true,
              }
            : null;
    }
    await db.refreshTable();
    const row = await db.getSceneById(id);
    return row
        ? {
              videoKey: row.video_path as string,
              offsetSeconds: row.offset_seconds as number,
              exact: false,
          }
        : null;
}

function sendJpeg(res: http.ServerResponse, frame: Buffer) {
    res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': frame.length,
    });
    res.end(frame);
}

export async function handleImageRequest(
    id: string,
    res: http.ServerResponse,
    db: LanceDBClient,
    dialogue: DialogueStore | null,
) {
    if (!SAFE_ID.test(id)) {
        res.writeHead(400).end('Invalid id');
        return;
    }
    try {
        const cached = await readCachedFrame(id);
        if (cached) {
            sendJpeg(res, cached);
            return;
        }
        const target = await findTarget(id, db, dialogue);
        if (!target) {
            res.writeHead(404).end('Scene not found');
            return;
        }
        sendJpeg(
            res,
            await extractAndCacheFrame(
                id,
                target.videoKey,
                target.offsetSeconds,
                target.exact,
            ),
        );
    } catch (err) {
        console.error(
            `Failed to serve frame for ${id}:`,
            err instanceof Error ? err.message : String(err),
        );
        res.writeHead(500).end('Failed to extract frame');
    }
}
