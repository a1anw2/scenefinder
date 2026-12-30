/** Reads the subtitle files out of a downloaded zip, in memory and with size limits. */
import { inflateRawSync } from 'node:zlib';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 200;
const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;

export interface ZipFile {
    name: string;
    bytes: Buffer;
}

function findDirectory(zip: Buffer): { count: number; offset: number } {
    // The end record is the last 22 bytes, plus a comment of up to 64 KB.
    const lowest = Math.max(0, zip.length - 22 - 0xffff);
    for (let i = zip.length - 22; i >= lowest; i--) {
        if (zip.readUInt32LE(i) === END_OF_DIRECTORY) {
            return {
                count: zip.readUInt16LE(i + 10),
                offset: zip.readUInt32LE(i + 16),
            };
        }
    }
    throw new Error('Not a zip archive');
}

function readEntry(
    zip: Buffer,
    localOffset: number,
    packedSize: number,
    method: number,
): Buffer {
    if (zip.readUInt32LE(localOffset) !== LOCAL_HEADER) {
        throw new Error('Damaged zip archive');
    }
    const start =
        localOffset +
        30 +
        zip.readUInt16LE(localOffset + 26) +
        zip.readUInt16LE(localOffset + 28);
    const packed = zip.subarray(start, start + packedSize);
    if (method === 0) {
        return packed;
    }
    if (method === 8) {
        return inflateRawSync(packed, { maxOutputLength: MAX_FILE_BYTES });
    }
    throw new Error(`Unsupported zip compression method ${method}`);
}

/** Every .srt in the archive. Names are for display only; nothing is written to disk. */
export function readSrtFiles(zip: Buffer): ZipFile[] {
    const { count, offset } = findDirectory(zip);
    const files: ZipFile[] = [];
    let at = offset;
    for (let i = 0; i < Math.min(count, MAX_ENTRIES); i++) {
        if (zip.readUInt32LE(at) !== DIRECTORY_ENTRY) {
            throw new Error('Damaged zip archive');
        }
        const nameLength = zip.readUInt16LE(at + 28);
        const name = zip.toString('utf-8', at + 46, at + 46 + nameLength);
        const packedSize = zip.readUInt32LE(at + 20);
        if (
            /\.srt$/i.test(name) &&
            !name.startsWith('__MACOSX') &&
            packedSize <= MAX_FILE_BYTES
        ) {
            const bytes = readEntry(
                zip,
                zip.readUInt32LE(at + 42),
                packedSize,
                zip.readUInt16LE(at + 10),
            );
            if (bytes.length <= MAX_FILE_BYTES) {
                files.push({ name, bytes });
            }
        }
        at +=
            46 +
            nameLength +
            zip.readUInt16LE(at + 30) +
            zip.readUInt16LE(at + 32);
    }
    return files;
}
