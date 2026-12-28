/**
 * Minimal encoder and strict, bounded parser for the text-based reply
 * protocol (RESP version 2) spoken by common key-value stores.
 *
 * Only the five RESP2 reply types are accepted: simple string (+), error (-),
 * integer (:), bulk string ($) and array (*). Anything else, a missing CRLF
 * terminator, a length outside the configured limits or a nesting depth
 * beyond the limit is a protocol error. Callers must treat a protocol error
 * as fatal for the connection.
 */

export type RespValue = string | number | null | RespError | RespValue[];

/** An error reply sent by the server. Returned as a value, not thrown. */
export class RespError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RespError";
  }
}

/** Malformed, oversized or otherwise unacceptable input from the server. */
export class RespProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RespProtocolError";
  }
}

export interface RespParserLimits {
  /** Max bytes of a bulk string payload. */
  maxBulkLength?: number;
  /** Max number of elements of an array. */
  maxArrayLength?: number;
  /** Max nesting depth of arrays (1 = flat array, no nested arrays). */
  maxDepth?: number;
  /** Max bytes of a simple string, error or integer line (excluding CRLF). */
  maxLineLength?: number;
  /** Max bytes of wire data making up a single reply (complete or not). */
  maxBufferedBytes?: number;
}

/**
 * Defaults sized to what the client actually issues: SCAN with COUNT 200 and
 * MGET in batches of 500 keys holding small JSON records.
 */
export const DEFAULT_PARSER_LIMITS: Required<RespParserLimits> = {
  maxBulkLength: 1024 * 1024,
  maxArrayLength: 10_000,
  maxDepth: 4,
  maxLineLength: 64 * 1024,
  maxBufferedBytes: 8 * 1024 * 1024,
};

const CR = 0x0d;
const LF = 0x0a;
/** Decimal integer without leading zeros, `+` or `-0`. */
const INTEGER_RE = /^(0|-?[1-9][0-9]*)$/;
const EMPTY = Buffer.alloc(0);

interface ArrayFrame {
  items: RespValue[];
  length: number;
}

interface PendingBulk {
  length: number;
  chunks: Buffer[];
  have: number;
}

/**
 * Incremental parser. Every input byte is examined a bounded number of times:
 * completed elements are decoded once and kept on a stack of partially filled
 * arrays, a bulk payload is collected as a list of chunk slices and joined
 * once, and only an incomplete header line (at most maxLineLength bytes) is
 * carried over between chunks. The work per feed() is therefore linear in the
 * size of the chunk, however a reply is split.
 */
export class RespParser {
  private limits: Required<RespParserLimits>;
  /** Unparsed bytes of an incomplete header line. */
  private tail: Buffer = EMPTY;
  private stack: ArrayFrame[] = [];
  private bulk?: PendingBulk;
  /** Wire bytes consumed so far by the current, incomplete top-level reply. */
  private replyBytes = 0;

  constructor(limits: RespParserLimits = {}) {
    this.limits = { ...DEFAULT_PARSER_LIMITS, ...limits };
  }

  /**
   * Appends a chunk and returns every complete reply it finished. Throws
   * RespProtocolError on malformed or oversized input; the parser must then
   * be discarded.
   */
  feed(chunk: Buffer): RespValue[] {
    const replies: RespValue[] = [];
    const buf =
      this.tail.length === 0 ? chunk : Buffer.concat([this.tail, chunk]);
    this.tail = EMPTY;
    let off = 0;
    for (;;) {
      const bulk = this.bulk;
      if (bulk) {
        const take = Math.min(bulk.length + 2 - bulk.have, buf.length - off);
        if (take > 0) {
          bulk.chunks.push(buf.subarray(off, off + take));
          bulk.have += take;
          off += take;
          this.consume(take);
        }
        if (bulk.have < bulk.length + 2) {
          break;
        }
        const whole =
          bulk.chunks.length === 1
            ? bulk.chunks[0]
            : Buffer.concat(bulk.chunks, bulk.have);
        if (whole[bulk.length] !== CR || whole[bulk.length + 1] !== LF) {
          throw new RespProtocolError("Bulk string not terminated by CRLF");
        }
        this.bulk = undefined;
        this.complete(whole.toString("utf8", 0, bulk.length), replies);
        continue;
      }
      if (off >= buf.length) {
        break;
      }
      const lineEnd = this.findLineEnd(buf, off + 1);
      if (lineEnd === -1) {
        // Copy so a large chunk is not retained for a few header bytes.
        this.tail = Buffer.from(buf.subarray(off));
        break;
      }
      const type = buf[off];
      const line = buf.toString("utf8", off + 1, lineEnd);
      this.consume(lineEnd + 2 - off);
      off = lineEnd + 2;
      this.handleLine(type, line, replies);
    }
    return replies;
  }

  /** Bytes received but not yet part of a complete reply. */
  pendingBytes(): number {
    return this.replyBytes + this.tail.length;
  }

  /**
   * Index of the CR ending the line that starts at `start`, or -1 if the
   * line is not complete yet.
   */
  private findLineEnd(buf: Buffer, start: number): number {
    const max = Math.min(buf.length, start + this.limits.maxLineLength + 1);
    for (let i = start; i < max; i++) {
      const byte = buf[i];
      if (byte === CR) {
        if (i + 1 >= buf.length) {
          return -1;
        }
        if (buf[i + 1] !== LF) {
          throw new RespProtocolError("CR not followed by LF");
        }
        return i;
      }
      if (byte === LF) {
        throw new RespProtocolError("Bare LF in line");
      }
    }
    if (buf.length - start > this.limits.maxLineLength) {
      throw new RespProtocolError("Line exceeds limit");
    }
    return -1;
  }

  private handleLine(type: number, line: string, replies: RespValue[]): void {
    switch (type) {
      case 0x2b: // '+'
        this.complete(line, replies);
        return;
      case 0x2d: // '-'
        this.complete(new RespError(line), replies);
        return;
      case 0x3a: {
        // ':'
        if (!INTEGER_RE.test(line)) {
          throw new RespProtocolError("Invalid integer");
        }
        const n = Number(line);
        if (!Number.isSafeInteger(n)) {
          throw new RespProtocolError("Integer out of range");
        }
        this.complete(n, replies);
        return;
      }
      case 0x24: {
        // '$'
        const len = this.parseLength(line, this.limits.maxBulkLength, "Bulk");
        if (len === -1) {
          this.complete(null, replies);
        } else {
          this.bulk = { length: len, chunks: [], have: 0 };
        }
        return;
      }
      case 0x2a: {
        // '*'
        const len = this.parseLength(line, this.limits.maxArrayLength, "Array");
        if (len === -1) {
          this.complete(null, replies);
          return;
        }
        if (this.stack.length + 1 > this.limits.maxDepth) {
          throw new RespProtocolError("Array nesting exceeds limit");
        }
        if (len === 0) {
          this.complete([], replies);
        } else {
          this.stack.push({ items: [], length: len });
        }
        return;
      }
      default:
        throw new RespProtocolError(
          `Unknown reply type 0x${type.toString(16)}`,
        );
    }
  }

  /** Adds a finished value to its parent array, or emits it as a reply. */
  private complete(value: RespValue, replies: RespValue[]): void {
    let v = value;
    while (this.stack.length > 0) {
      const top = this.stack[this.stack.length - 1];
      top.items.push(v);
      if (top.items.length < top.length) {
        return;
      }
      this.stack.pop();
      v = top.items;
    }
    replies.push(v);
    this.replyBytes = 0;
  }

  private consume(n: number): void {
    this.replyBytes += n;
    if (this.replyBytes > this.limits.maxBufferedBytes) {
      throw new RespProtocolError("Buffered reply exceeds limit");
    }
  }

  private parseLength(line: string, max: number, what: string): number {
    if (!INTEGER_RE.test(line)) {
      throw new RespProtocolError(`Invalid ${what} length`);
    }
    const n = Number(line);
    if (n < -1) {
      throw new RespProtocolError(`Invalid ${what} length`);
    }
    if (n > max) {
      throw new RespProtocolError(`${what} length exceeds limit`);
    }
    return n;
  }
}

/** Encodes a command as an array of bulk strings. */
export function encodeCommand(args: (string | number)[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const data = Buffer.from(String(arg), "utf8");
    parts.push(Buffer.from(`$${data.length}\r\n`), data, Buffer.from("\r\n"));
  }
  return Buffer.concat(parts);
}
