/** Serves the frame for a scene or a line of dialogue at /image/:fileName. The caller checks auth. */
import type http from 'node:http';
import {
    parseImageFileName,
    videoKeysMatchingSlug,
} from './image-name.js';
import {
    extractAndCacheFrame,
    readCachedFrame,
} from './pipeline/frame-cache.js';
import type { LanceDBClient } from './pipeline/lancedb.js';
import type { DialogueStore } from './subtitles/dialogue-store.js';
import type { Cue } from './subtitles/parse.js';

const SAFE_NAME = /^[A-Za-z0-9_.-]+$/;
/** `dlg_<uuid>_<line>`: legacy dialogue ids. */
const LEGACY_DIALOGUE_ID = /^(dlg_[0-9a-f-]+)_(\d+)$/;

interface FrameTarget {
    videoKey: string;
    offsetSeconds: number;
    exact: boolean;
}

async function collectVideoKeys(
    db: LanceDBClient,
    dialogue: DialogueStore | null,
): Promise<string[]> {
    const keys = new Set((await db.listVideos()).map((video) => video.videoPath));
    if (dialogue) {
        for (const status of (await dialogue.listStatus()).values()) {
            keys.add(status.videoPath);
        }
    }
    return [...keys];
}

async function findTargetByFileName(
    fileName: string,
    db: LanceDBClient,
    dialogue: DialogueStore | null,
): Promise<FrameTarget | null> {
    const parsed = parseImageFileName(fileName);
    if (!parsed) {
        return null;
    }
    await db.refreshTable();
    await dialogue?.refresh();
    const matches = videoKeysMatchingSlug(
        await collectVideoKeys(db, dialogue),
        parsed.slug,
    );
    if (matches.length !== 1) {
        return null;
    }
    const videoKey = matches[0];
    const scene = await db.findSceneByImageFileName(fileName);
    if (scene) {
        return {
            videoKey: scene.video_path as string,
            offsetSeconds: scene.offset_seconds as number,
            exact: false,
        };
    }
    const dialogueOffset = await dialogue?.findFrameOffset(
        videoKey,
        parsed.seconds,
    );
    return dialogueOffset != null
        ? { videoKey, offsetSeconds: dialogueOffset, exact: true }
        : null;
}

async function findTarget(
    id: string,
    db: LanceDBClient,
    dialogue: DialogueStore | null,
): Promise<FrameTarget | null> {
    const byName = await findTargetByFileName(id, db, dialogue);
    if (byName) {
        return byName;
    }
    const legacyDialogue = LEGACY_DIALOGUE_ID.exec(id);
    if (legacyDialogue) {
        await dialogue?.refresh();
        const row = await dialogue?.getById(legacyDialogue[1]);
        const cue = row
            ? (JSON.parse(row.cues_json) as Cue[])[Number(legacyDialogue[2])]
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

function sendJpeg(res: http.ServerResponse, frame: Buffer, fileName: string) {
    res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': frame.length,
        'Content-Disposition': `inline; filename="${fileName}"`,
    });
    res.end(frame);
}

export async function handleImageRequest(
    id: string,
    res: http.ServerResponse,
    db: LanceDBClient,
    dialogue: DialogueStore | null,
) {
    const fileName = decodeURIComponent(id);
    if (!SAFE_NAME.test(fileName)) {
        res.writeHead(400).end('Invalid id');
        return;
    }
    try {
        const cached = await readCachedFrame(fileName);
        if (cached) {
            sendJpeg(res, cached, fileName);
            return;
        }
        const target = await findTarget(fileName, db, dialogue);
        if (!target) {
            res.writeHead(404).end('Scene not found');
            return;
        }
        sendJpeg(
            res,
            await extractAndCacheFrame(
                fileName,
                target.videoKey,
                target.offsetSeconds,
                target.exact,
            ),
            fileName,
        );
    } catch (err) {
        console.error(
            `Failed to serve frame for ${fileName}:`,
            err instanceof Error ? err.message : String(err),
        );
        res.writeHead(500).end('Failed to extract frame');
    }
}