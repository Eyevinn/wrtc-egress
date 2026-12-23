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
  /** Max bytes buffered while waiting for a complete reply. */
  maxBufferedBytes?: number;
}

export const DEFAULT_PARSER_LIMITS: Required<RespParserLimits> = {
  maxBulkLength: 4 * 1024 * 1024,
  maxArrayLength: 100_000,
  maxDepth: 4,
  maxLineLength: 64 * 1024,
  maxBufferedBytes: 32 * 1024 * 1024,
};

const CR = 0x0d;
const LF = 0x0a;
const INTEGER_RE = /^-?(0|[1-9][0-9]*)$/;

/** Thrown internally when the buffer does not yet hold a complete reply. */
const INCOMPLETE = Symbol("incomplete");

export class RespParser {
  private buffer: Buffer = Buffer.alloc(0);
  private limits: Required<RespParserLimits>;

  constructor(limits: RespParserLimits = {}) {
    this.limits = { ...DEFAULT_PARSER_LIMITS, ...limits };
  }

  /**
   * Appends a chunk and returns every complete reply it finished. Throws
   * RespProtocolError on malformed or oversized input; the parser must then
   * be discarded.
   */
  feed(chunk: Buffer): RespValue[] {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const replies: RespValue[] = [];
    let offset = 0;
    while (offset < this.buffer.length) {
      let result: { value: RespValue; next: number };
      try {
        result = this.parseValue(offset, 1);
      } catch (e) {
        if (e === INCOMPLETE) {
          break;
        }
        throw e;
      }
      replies.push(result.value);
      offset = result.next;
    }
    this.buffer = this.buffer.subarray(offset);
    if (this.buffer.length > this.limits.maxBufferedBytes) {
      throw new RespProtocolError("Buffered reply exceeds limit");
    }
    return replies;
  }

  /** Bytes received but not yet part of a complete reply. */
  pendingBytes(): number {
    return this.buffer.length;
  }

  private readLine(offset: number): { line: string; next: number } {
    const max = Math.min(
      this.buffer.length,
      offset + this.limits.maxLineLength + 1,
    );
    for (let i = offset; i < max; i++) {
      const byte = this.buffer[i];
      if (byte === CR) {
        if (i + 1 >= this.buffer.length) {
          throw INCOMPLETE;
        }
        if (this.buffer[i + 1] !== LF) {
          throw new RespProtocolError("CR not followed by LF");
        }
        return {
          line: this.buffer.toString("utf8", offset, i),
          next: i + 2,
        };
      }
      if (byte === LF) {
        throw new RespProtocolError("Bare LF in line");
      }
    }
    if (this.buffer.length - offset > this.limits.maxLineLength) {
      throw new RespProtocolError("Line exceeds limit");
    }
    throw INCOMPLETE;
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

  private parseValue(
    offset: number,
    depth: number,
  ): { value: RespValue; next: number } {
    if (offset >= this.buffer.length) {
      throw INCOMPLETE;
    }
    const type = this.buffer[offset];
    const { line, next } = this.readLine(offset + 1);
    switch (type) {
      case 0x2b: // '+'
        return { value: line, next };
      case 0x2d: // '-'
        return { value: new RespError(line), next };
      case 0x3a: {
        // ':'
        if (!INTEGER_RE.test(line)) {
          throw new RespProtocolError("Invalid integer");
        }
        const n = Number(line);
        if (!Number.isSafeInteger(n)) {
          throw new RespProtocolError("Integer out of range");
        }
        return { value: n, next };
      }
      case 0x24: {
        // '$'
        const len = this.parseLength(line, this.limits.maxBulkLength, "Bulk");
        if (len === -1) {
          return { value: null, next };
        }
        if (this.buffer.length < next + len + 2) {
          throw INCOMPLETE;
        }
        if (this.buffer[next + len] !== CR || this.buffer[next + len + 1] !== LF) {
          throw new RespProtocolError("Bulk string not terminated by CRLF");
        }
        return {
          value: this.buffer.toString("utf8", next, next + len),
          next: next + len + 2,
        };
      }
      case 0x2a: {
        // '*'
        const len = this.parseLength(
          line,
          this.limits.maxArrayLength,
          "Array",
        );
        if (len === -1) {
          return { value: null, next };
        }
        if (depth > this.limits.maxDepth) {
          throw new RespProtocolError("Array nesting exceeds limit");
        }
        const items: RespValue[] = [];
        let pos = next;
        for (let i = 0; i < len; i++) {
          const item = this.parseValue(pos, depth + 1);
          items.push(item.value);
          pos = item.next;
        }
        return { value: items, next: pos };
      }
      default:
        throw new RespProtocolError(
          `Unknown reply type 0x${type.toString(16)}`,
        );
    }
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
