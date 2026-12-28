import fsp from 'node:fs/promises';

/**
 * Keeps the complete lines of append-only JSONL transcripts in memory, so a transcript that grew is read only from
 * where the previous read stopped instead of from the start.
 *
 * A transcript that shrank, or whose bytes just before that point no longer match, was rewritten and is read whole
 * again. A last line with no newline yet may still be half-written, so it is returned but not kept: the next read
 * starts at it again.
 */

type LineCacheEntry = {
  lines: string[];
  /** Byte offset just past the last newline read. */
  offset: number;
  /** The bytes just before `offset`, compared on the next read to tell an append from a rewrite. */
  tail: Buffer;
};

const TAIL_PROBE_BYTES = 256;
const MAX_CACHED_LINE_BYTES = 256 * 1024 * 1024;

async function readAt(handle: fsp.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled === length ? buffer : buffer.subarray(0, filled);
}

function splitLines(text: string, into: string[]): void {
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim()) into.push(line);
  }
}

export function createJsonlLineCache(maxTotalBytes = MAX_CACHED_LINE_BYTES) {
  const entries = new Map<string, LineCacheEntry>();

  function evictOverBudget(): void {
    let totalBytes = 0;
    for (const entry of entries.values()) totalBytes += entry.offset;
    for (const [key, entry] of entries) {
      if (entries.size <= 1 || totalBytes <= maxTotalBytes) break;
      totalBytes -= entry.offset;
      entries.delete(key);
    }
  }

  return {
    /** Returns every non-blank line of the file, reading only what was appended since the last call. */
    async readLines(filePath: string): Promise<string[]> {
      const handle = await fsp.open(filePath, 'r');
      try {
        const { size } = await handle.stat();
        let entry = entries.get(filePath);
        if (entry && (size < entry.offset || !(await readAt(handle, entry.offset - entry.tail.length, entry.tail.length)).equals(entry.tail))) {
          entry = undefined;
        }
        entry ??= { lines: [], offset: 0, tail: Buffer.alloc(0) };

        let unterminated = '';
        if (size > entry.offset) {
          const appended = await readAt(handle, entry.offset, size - entry.offset);
          const end = appended.lastIndexOf(0x0a);
          if (end >= 0) {
            splitLines(appended.toString('utf8', 0, end), entry.lines);
            const probe = Buffer.concat([entry.tail, appended.subarray(0, end + 1)]);
            entry.tail = Buffer.from(probe.subarray(Math.max(0, probe.length - TAIL_PROBE_BYTES)));
            entry.offset += end + 1;
          }
          unterminated = appended.toString('utf8', end + 1).replace(/\r$/, '');
        }

        entries.delete(filePath);
        entries.set(filePath, entry);
        evictOverBudget();
        return unterminated.trim() ? [...entry.lines, unterminated] : entry.lines;
      } finally {
        await handle.close();
      }
    },

    forget(filePath: string): void {
      entries.delete(filePath);
    },
  };
}

export const jsonlLineCache = createJsonlLineCache();
