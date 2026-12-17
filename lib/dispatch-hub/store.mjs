// Local storage for dispatch events plus an incremental JSONL reader.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeEvent, sanitizeId } from './schema.mjs';

export function homeDir(env = process.env) {
  return env.ORCHESTRA_KIT_HOME || path.join(os.homedir(), '.orchestra-kit');
}

export function eventsDir(env = process.env) {
  return path.join(homeDir(env), 'telemetry', 'events');
}

export function defaultSession(env = process.env) {
  return sanitizeId(env.ANTIGRAVITY_CONVERSATION_ID) || sanitizeId(env.ORCHESTRA_KIT_SESSION) || 'default';
}

/** Append one validated event. Returns the stored event or null if invalid. */
export function emitEvent(raw, { env = process.env } = {}) {
  const ev = normalizeEvent({ session: defaultSession(env), ...raw });
  if (!ev) return null;
  const dir = eventsDir(env);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${ev.session}.ndjson`), `${JSON.stringify(ev)}\n`, 'utf8');
  return ev;
}

const MAX_FIRST_LOAD = 64 * 1024 * 1024;
const FIRST_LOAD_TAIL = 8 * 1024 * 1024;
const MAX_PER_POLL = 16 * 1024 * 1024;

/** Reads only newly appended, complete lines of a JSONL file. */
export class JsonlTail {
  constructor(file, onRecord, onReset = () => {}) {
    this.file = file;
    this.onRecord = onRecord;
    this.onReset = onReset;
    this.offset = 0;
    this.rest = Buffer.alloc(0);
    this.started = false;
  }

  poll() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      return 0;
    }
    if (st.size < this.offset) {
      this.offset = 0;
      this.rest = Buffer.alloc(0);
      this.started = false;
      this.onReset();
    }
    if (!this.started) {
      this.started = true;
      if (st.size > MAX_FIRST_LOAD) {
        this.offset = st.size - FIRST_LOAD_TAIL;
        this.skipPartial = true;
      }
    }
    if (st.size === this.offset) return 0;
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
    } catch {
      return 0;
    }
    let count = 0;
    try {
      let budget = MAX_PER_POLL;
      while (this.offset < st.size && budget > 0) {
        const len = Math.min(st.size - this.offset, 4 * 1024 * 1024, budget);
        const buf = Buffer.alloc(len);
        const n = fs.readSync(fd, buf, 0, len, this.offset);
        if (n <= 0) break;
        this.offset += n;
        budget -= n;
        let data = this.rest.length ? Buffer.concat([this.rest, buf.subarray(0, n)]) : buf.subarray(0, n);
        let start = 0;
        let nl;
        while ((nl = data.indexOf(0x0a, start)) !== -1) {
          const line = data.subarray(start, nl).toString('utf8').trim();
          start = nl + 1;
          if (this.skipPartial) {
            this.skipPartial = false;
            continue;
          }
          if (!line) continue;
          let rec;
          try {
            rec = JSON.parse(line);
          } catch {
            continue;
          }
          this.onRecord(rec);
          count += 1;
        }
        this.rest = Buffer.from(data.subarray(start));
      }
    } finally {
      fs.closeSync(fd);
    }
    return count;
  }
}
