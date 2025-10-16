import * as fs from 'fs';
import logger from '../logger';
import config from '../config';

function extractDateFromLogLine(line: string): number | undefined {
  // Extract time from log: "2021-08-31T12:34:56Z" or "2021-08-31T12:34:56.123456Z"
  const dateMatch = line.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{6})?Z/);
  if (!dateMatch) {
    return undefined;
  }

  const dateStr = dateMatch[0];
  const date = new Date(dateStr);
  const timestamp = Math.floor(date.getTime() / 1000); // Remove decimal (microseconds are added later)

  const timePart = dateStr.split('T')[1];
  const microseconds = timePart.split('.')[1] || '';

  if (!microseconds) {
    return timestamp;
  }

  return parseFloat(timestamp + '.' + microseconds);
}

function readLineAt(fd: number, startPos: number, maxChunk = 4096): { line: string; nextPos: number } | null {
  const stat = fs.fstatSync(fd);
  if (startPos >= stat.size) {
    return null;
  }

  const headBuf = Buffer.allocUnsafe(Math.min(maxChunk, stat.size - startPos));
  const headRead = fs.readSync(fd, headBuf, 0, headBuf.length, startPos);
  if (headRead <= 0) {
    return null;
  }

  let nl = headBuf.indexOf(0x0a); // '\n'
  let lineStart = startPos;
  if (nl !== -1) {
    if (startPos !== 0) {
      lineStart = startPos + nl + 1;
    }
  }

  let pos = lineStart;
  let chunks: Buffer[] = [];
  while (pos < stat.size) {
    const toRead = Math.min(maxChunk, stat.size - pos);
    const buf = Buffer.allocUnsafe(toRead);
    const n = fs.readSync(fd, buf, 0, toRead, pos);
    if (n <= 0) {
      break;
    }
    const slice = buf.subarray(0, n);
    const idx = slice.indexOf(0x0a);
    if (idx !== -1) {
      chunks.push(slice.subarray(0, idx));
      const line = Buffer.concat(chunks).toString('utf8');
      const nextPos = pos + idx + 1;
      return { line, nextPos };
    } else {
      chunks.push(slice);
      pos += n;
    }
  }
  if (chunks.length === 0) {
    return null;
  }
  const line = Buffer.concat(chunks).toString('utf8');
  return { line, nextPos: stat.size };
}

function findWindowInLogs(filePath: string, targetTimestamp: number): number {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let low = 0;
    let high = size;

    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const rec = readLineAt(fd, mid);
      if (!rec) {
        high = mid === high ? mid - 1 : mid;
        continue;
      }
      const { line, nextPos } = rec;
      const ts = extractDateFromLogLine(line);
      if (ts === undefined) {
        if (nextPos <= low) {
          low = Math.min(nextPos + 1, size);
        } else {
          low = nextPos;
        }
        continue;
      }
      if (ts < targetTimestamp) {
        if (nextPos <= low) {
          low = Math.min(nextPos + 1, size);
        } else {
          low = nextPos;
        }
      } else {
        high = mid;
      }
    }
    return Math.min(low, size);
  } finally {
    fs.closeSync(fd);
  }
}

function scanWindowForFirstSeen(filePath: string, startOffset: number, endTimestamp: number, hash: string): number | undefined {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    let pos = startOffset;
    let logTimestamp: number | undefined = undefined;

    const needles = [
      `Saw new header hash=${hash}`,
      `Saw new cmpctblock header hash=${hash}`,
      `Initialized PartiallyDownloadedBlock for block ${hash}`,
      `UpdateTip: new best=${hash}`,
    ];

    while (pos < stat.size) {
      const record = readLineAt(fd, pos);
      if (!record) {
        break;
      }
      const { line, nextPos } = record;
      pos = nextPos;

      logTimestamp = extractDateFromLogLine(line);
      if (logTimestamp === undefined) {
        continue;
      }
      if (logTimestamp > endTimestamp) {
        break;
      }

      for (const n of needles) {
        if (line.includes(n)) {
          return logTimestamp;
        }
      }
    }

    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

export function getBlockFirstSeenFromLogs(hash: string, blockTimestamp?: number, oldestLogTimestamp?: number): number | undefined {
  const debugLogPath = config.CORE_RPC.DEBUG_LOG_PATH;
  if (!debugLogPath) {
    return undefined;
  }

  const start = Date.now();

  if (!blockTimestamp) {
    const fd = fs.openSync(debugLogPath, 'r');
    try {
      const startOffset = Math.max(0, fs.fstatSync(fd).size - 4096);
      const firstSeen = scanWindowForFirstSeen(debugLogPath, startOffset, Number.POSITIVE_INFINITY, hash);
      console.log(`Block first seen lookup for ${hash} without timestamp is ${firstSeen} (searched ${Date.now() - start}ms)`);
      return firstSeen;
    } finally {
      fs.closeSync(fd);
    }
  }

  if (oldestLogTimestamp && oldestLogTimestamp < blockTimestamp + 3600) { // Core logs must go back at least 1 hour before the block time
    try {
      // If block timestamp is provided, binary search the time window it could have been seen in
      const startWindow = blockTimestamp - 2 * 60 * 60;
      const endWindow = blockTimestamp + 60 * 60;

      const startOffset = findWindowInLogs(debugLogPath, startWindow);
      const firstSeen = scanWindowForFirstSeen(debugLogPath, startOffset, endWindow, hash);

      console.log(`Block first seen lookup for ${hash} at timestamp ${blockTimestamp} is ${firstSeen} (searched ${Date.now() - start}ms)`);
      return firstSeen;
    } catch (e) {
      logger.err(`Cannot parse block first seen time from Core logs. Reason: ${e instanceof Error ? e.message : e}`);
      return undefined;
    }
  }
  console.log(`Block first seen lookup for ${hash} at timestamp ${blockTimestamp} skipped due to insufficient log history (older than ${oldestLogTimestamp})`);
  return undefined;
}

export function getOldestLogTimestampFromLogs(filePath: string): number | undefined {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size === 0) {
      return undefined;
    }

    let pos = 0;
    for (let i = 0; i < 5 && pos < stat.size; i++) {
      const rec = readLineAt(fd, pos);
      if (!rec) {
        break;
      }
      const ts = extractDateFromLogLine(rec.line);
      if (ts !== undefined) {
        return ts;
      }
      pos = rec.nextPos;
    }
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}