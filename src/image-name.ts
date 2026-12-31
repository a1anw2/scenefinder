/** Human-readable JPEG names and URLs for scene and dialogue frame images. */
import { config } from './config/index.js';
import { parseMovieContext } from './pipeline/video-path.js';

const IMAGE_FILE = /^([A-Za-z0-9]+)-(\d+)secs\.jpg$/;

/** Title words run together in PascalCase, e.g. "A Few Good Men" → "AFewGoodMen". */
export function movieSlugFromTitle(title: string): string {
    const words = title.split(/[^a-zA-Z0-9]+/).filter(Boolean);
    if (words.length === 0) {
        return 'Movie';
    }
    return words
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join('');
}

export function movieSlugFromVideoKey(videoKey: string): string {
    return movieSlugFromTitle(parseMovieContext(videoKey).title);
}

/** Cache key and /image path segment, e.g. `AFewGoodMen-431secs.jpg`. */
export function buildImageFileName(
    videoKey: string,
    offsetSeconds: number,
): string {
    const secs = Math.round(offsetSeconds);
    return `${movieSlugFromVideoKey(videoKey)}-${secs}secs.jpg`;
}

export function parseImageFileName(
    fileName: string,
): { slug: string; seconds: number } | null {
    const match = IMAGE_FILE.exec(fileName);
    if (!match) {
        return null;
    }
    return { slug: match[1], seconds: Number(match[2]) };
}

export function videoKeysMatchingSlug(
    keys: Iterable<string>,
    slug: string,
): string[] {
    return [...keys].filter((key) => movieSlugFromVideoKey(key) === slug);
}

export function buildImageUrl(fileName: string): string {
    const url = new URL(
        `/image/${encodeURIComponent(fileName)}`,
        config.server.publicUrl,
    );
    if (config.server.authToken) {
        url.searchParams.set('token', config.server.authToken);
    }
    return url.toString();
}