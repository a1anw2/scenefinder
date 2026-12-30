/** SubSource API client: movie search, subtitle listing and download, paced under the free limits. */
import { setTimeout as sleep } from 'node:timers/promises';

const BASE_URL = 'https://api.subsource.net/api/v1';
/** 60 a minute and 1,800 an hour are allowed; one every 2.1 s stays under both. */
const REQUEST_SPACING_MS = 2100;
/** Pause after a server or network error; doubles with each one in a row, up to MAX_WAIT_MS. */
const ERROR_BACKOFF_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** Longest wait for a limit to reset; a longer one (the daily limit) ends the pass instead. */
const MAX_WAIT_MS = 5 * 60_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export interface SubSourceMovie {
    movieId: number;
    title: string;
    alternateTitle?: string | null;
    type: string;
    releaseYear: number | null;
    tmdbId?: string | number | null;
}

export interface SubSourceSubtitle {
    subtitleId: number;
    files?: number;
    hearingImpaired?: boolean;
    foreignParts?: boolean;
    framerate?: string | null;
    productionType?: string | null;
    downloads?: number;
    rating?: { good: number; bad: number } | null;
}

/** No more requests can succeed in this pass: the key was refused or the daily limit is used up. */
export class SubSourceStopError extends Error {}

export interface SubSourceOptions {
    signal?: AbortSignal;
    fetch?: typeof fetch;
    spacingMs?: number;
    errorBackoffMs?: number;
}

export class SubSourceClient {
    private nextRequestAt = 0;
    private errorsInARow = 0;

    constructor(
        private readonly apiKey: string,
        private readonly options: SubSourceOptions = {},
    ) {}

    async searchMovies(title: string): Promise<SubSourceMovie[]> {
        const query = new URLSearchParams({ searchType: 'text', q: title });
        return this.getList<SubSourceMovie>(`/movies/search?${query}`);
    }

    async listSubtitles(
        movieId: number,
        language: string,
    ): Promise<SubSourceSubtitle[]> {
        const query = new URLSearchParams({
            movieId: String(movieId),
            language,
            limit: '100',
        });
        return this.getList<SubSourceSubtitle>(`/subtitles?${query}`);
    }

    /** The zip archive holding one subtitle. */
    async download(subtitleId: number): Promise<Buffer> {
        const res = await this.request(`/subtitles/${subtitleId}/download`);
        if (!res) {
            throw new Error(`Subtitle ${subtitleId} no longer exists`);
        }
        return this.readBody(res);
    }

    private async getList<T>(path: string): Promise<T[]> {
        const res = await this.request(path);
        if (!res) {
            return [];
        }
        const body = JSON.parse(
            (await this.readBody(res)).toString('utf-8'),
        ) as {
            data?: unknown;
        };
        if (!Array.isArray(body.data)) {
            throw new Error('Unexpected answer from SubSource');
        }
        return body.data as T[];
    }

    private async readBody(res: Response): Promise<Buffer> {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of res.body ?? []) {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
                throw new Error('SubSource answer is too large');
            }
            chunks.push(chunk);
        }
        return Buffer.concat(chunks);
    }

    /** One paced GET; null on 404. Waits once for a short rate limit to reset. */
    private async request(
        path: string,
        retried = false,
    ): Promise<Response | null> {
        const { signal } = this.options;
        const wait = this.nextRequestAt - Date.now();
        if (wait > 0) {
            await sleep(wait, undefined, { signal });
        }
        this.nextRequestAt =
            Date.now() + (this.options.spacingMs ?? REQUEST_SPACING_MS);
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const send = this.options.fetch ?? fetch;
        const res = await send(BASE_URL + path, {
            headers: { 'X-API-Key': this.apiKey, Accept: 'application/json' },
            // A redirect to another host would take the key along with it.
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        }).catch((error: unknown) => {
            this.backOff();
            throw error;
        });
        if (res.ok) {
            this.errorsInARow = 0;
            return res;
        }
        await res.body?.cancel();
        if (res.status === 404) {
            return null;
        }
        if (res.status === 401 || res.status === 403) {
            throw new SubSourceStopError(
                `SubSource refused the request: bad API key, or blocked (${res.status})`,
            );
        }
        if (res.status === 429) {
            const delay = this.limitDelay(res.headers);
            if (retried || delay > MAX_WAIT_MS) {
                throw new SubSourceStopError('SubSource limit reached');
            }
            this.nextRequestAt = Date.now() + delay;
            return this.request(path, true);
        }
        this.backOff();
        throw new Error(`SubSource answered ${res.status}`);
    }

    private backOff(): void {
        const base = this.options.errorBackoffMs ?? ERROR_BACKOFF_MS;
        const delay = Math.min(base * 2 ** this.errorsInARow++, MAX_WAIT_MS);
        this.nextRequestAt = Date.now() + delay;
    }

    private limitDelay(headers: Headers): number {
        if (headers.get('x-ratelimit-remaining-day') === '0') {
            return Infinity;
        }
        const retryAfter = Number(headers.get('retry-after'));
        if (retryAfter > 0) {
            return retryAfter * 1000;
        }
        const reset = Date.parse(headers.get('x-ratelimit-reset') ?? '');
        return Number.isNaN(reset)
            ? 60_000
            : Math.max(1000, reset - Date.now() + 1000);
    }
}
