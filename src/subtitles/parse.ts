/** Turns subtitle file bytes into clean, timed lines of dialogue, and writes them back as SRT. */

export interface Cue {
    startSeconds: number;
    endSeconds: number;
    text: string;
}

const TIMING =
    /(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})/;

/** Lines added by subtitle sites and uploaders rather than spoken in the movie. */
const ADVERT =
    /opensubtitles|subscene|subsource|addic7ed|podnapisi|\byts\b|\byify\b|www\.|https?:|\.(com|org|net)\b|(subtitles?|captions?|captioned|subbed|transcript|sync(ed|hroni[sz]ed)?)\b[^.]{0,30}\bby\b|sync(ed)? (and|&) correct/i;

/** Decode bytes as UTF-8 or UTF-16, falling back to Windows-1252, the usual encoding of old files. */
export function decodeSubtitle(bytes: Uint8Array): string {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(bytes);
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(bytes);
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder('windows-1252').decode(bytes);
    }
}

/** Remove markup, sound descriptions, speaker labels and lyric marks from one cue's lines. */
export function cleanText(raw: string): string {
    return raw
        .replace(/<[^>]*>/g, '')
        .replace(/\{\\[^}]*\}/g, '')
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/[♪♫#]+/g, ' ')
        .split(/\r?\n/)
        .map((line) =>
            line
                .trim()
                .replace(/^[-–—]\s*/, '')
                .replace(/^[A-Z][A-Z0-9 .'#&-]{1,30}:(\s+|$)/, '')
                .trim(),
        )
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function seconds(h: string, m: string, s: string, ms: string): number {
    return (
        Number(h) * 3600 +
        Number(m) * 60 +
        Number(s) +
        Number(ms.padEnd(3, '0')) / 1000
    );
}

/** Parse SRT text into cleaned cues in time order. Cues with nothing spoken are dropped. */
export function parseSrt(text: string): Cue[] {
    const cues: Cue[] = [];
    const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    let current: { start: number; end: number; lines: string[] } | null = null;
    const finish = () => {
        if (!current) {
            return;
        }
        const cleaned = cleanText(current.lines.join('\n'));
        if (/[\p{L}\p{N}]/u.test(cleaned) && !ADVERT.test(cleaned)) {
            cues.push({
                startSeconds: current.start,
                endSeconds: Math.max(current.start, current.end),
                text: cleaned,
            });
        }
        current = null;
    };
    for (const line of lines) {
        const m = TIMING.exec(line);
        if (m) {
            // The cue number sits on the line before the timing; when no blank line separated the
            // cues, it was collected as text of the previous one.
            const previous = current as { lines: string[] } | null;
            if (previous && /^\d+$/.test(previous.lines.at(-1)?.trim() ?? '')) {
                previous.lines.pop();
            }
            finish();
            current = {
                start: seconds(m[1], m[2], m[3], m[4]),
                end: seconds(m[5], m[6], m[7], m[8]),
                lines: [],
            };
        } else if (line.trim() === '') {
            finish();
        } else {
            current?.lines.push(line);
        }
    }
    finish();
    return cues.sort((a, b) => a.startSeconds - b.startSeconds);
}

function srtTime(total: number): string {
    const ms = Math.round(total * 1000);
    const pad = (n: number, width = 2) => String(n).padStart(width, '0');
    return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

/** Write cues as SRT text. */
export function toSrt(cues: Cue[]): string {
    return cues
        .map(
            (cue, i) =>
                `${i + 1}\n${srtTime(cue.startSeconds)} --> ${srtTime(cue.endSeconds)}\n${cue.text}\n`,
        )
        .join('\n');
}
