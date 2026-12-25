import {
  encodeCommand,
  RespError,
  RespParser,
  RespProtocolError,
} from "./resp";

const feed = (input: string | Buffer, parser = new RespParser()) =>
  parser.feed(typeof input === "string" ? Buffer.from(input, "utf8") : input);

describe("RespParser", () => {
  describe("valid replies", () => {
    it("parses simple strings, errors and integers", () => {
      const [ok, err, n, neg] = feed("+OK\r\n-ERR boom\r\n:42\r\n:-7\r\n");
      expect(ok).toBe("OK");
      expect(err).toBeInstanceOf(RespError);
      expect((err as RespError).message).toBe("ERR boom");
      expect(n).toBe(42);
      expect(neg).toBe(-7);
    });

    it("parses bulk strings, including empty, null and binary-ish content", () => {
      expect(feed("$5\r\nhello\r\n")).toEqual(["hello"]);
      expect(feed("$0\r\n\r\n")).toEqual([""]);
      expect(feed("$-1\r\n")).toEqual([null]);
      // CRLF inside a bulk payload is data, not a terminator
      expect(feed("$4\r\na\r\nb\r\n")).toEqual(["a\r\nb"]);
    });

    it("parses arrays, nested arrays, empty and null arrays", () => {
      expect(feed("*2\r\n$1\r\na\r\n:1\r\n")).toEqual([["a", 1]]);
      expect(feed("*2\r\n$1\r\n0\r\n*1\r\n$3\r\nkey\r\n")).toEqual([
        ["0", ["key"]],
      ]);
      expect(feed("*0\r\n")).toEqual([[]]);
      expect(feed("*-1\r\n")).toEqual([null]);
      expect(feed("*3\r\n$-1\r\n$1\r\nx\r\n$-1\r\n")).toEqual([
        [null, "x", null],
      ]);
    });

    it("returns several pipelined replies from one chunk", () => {
      expect(feed("+OK\r\n$-1\r\n:1\r\n")).toEqual(["OK", null, 1]);
    });

    it("handles multi-byte UTF-8 split across chunks", () => {
      const payload = Buffer.from("h\u00e9\u00e9", "utf8"); // 5 bytes
      const frame = Buffer.concat([
        Buffer.from(`$${payload.length}\r\n`),
        payload,
        Buffer.from("\r\n"),
      ]);
      const parser = new RespParser();
      expect(parser.feed(frame.subarray(0, 6))).toEqual([]);
      expect(parser.feed(frame.subarray(6))).toEqual(["h\u00e9\u00e9"]);
    });
  });

  describe("truncated input", () => {
    const frames = [
      "+OK\r\n",
      ":123\r\n",
      "$5\r\nhello\r\n",
      "*2\r\n$1\r\na\r\n*1\r\n:9\r\n",
    ];

    it.each(frames)("waits for more data, byte by byte: %j", (frame) => {
      const parser = new RespParser();
      const bytes = Buffer.from(frame);
      const out = [];
      for (let i = 0; i < bytes.length; i++) {
        const replies = parser.feed(bytes.subarray(i, i + 1));
        if (i < bytes.length - 1) {
          expect(replies).toEqual([]);
        }
        out.push(...replies);
      }
      expect(out).toHaveLength(1);
      expect(parser.pendingBytes()).toBe(0);
    });

    it("keeps an incomplete tail buffered after a complete reply", () => {
      const parser = new RespParser();
      expect(parser.feed(Buffer.from("+OK\r\n$5\r\nhel"))).toEqual(["OK"]);
      expect(parser.pendingBytes()).toBe(7);
      expect(parser.feed(Buffer.from("lo\r\n"))).toEqual(["hello"]);
    });

    it("does not treat a lone CR at the end of a chunk as malformed", () => {
      const parser = new RespParser();
      expect(parser.feed(Buffer.from("+OK\r"))).toEqual([]);
      expect(parser.feed(Buffer.from("\n"))).toEqual(["OK"]);
    });
  });

  describe("malformed input", () => {
    it.each([
      ["unknown type byte", "!oops\r\n"],
      ["RESP3 type byte", "%1\r\n"],
      ["bare LF", "+OK\n"],
      ["CR not followed by LF", "+OK\rX\n"],
      ["non-numeric integer", ":12a\r\n"],
      ["empty integer", ":\r\n"],
      ["leading zero integer", ":012\r\n"],
      ["integer beyond safe range", ":9007199254740993\r\n"],
      ["bulk length below -1", "$-2\r\n"],
      ["non-numeric bulk length", "$x\r\n"],
      ["bulk not terminated by CRLF", "$3\r\nabcXY"],
      ["bulk longer than declared", "$2\r\nabc\r\n"],
      ["array length below -1", "*-5\r\n"],
      ["malformed element in array", "*2\r\n:1\r\n?\r\n"],
      ["negative zero integer", ":-0\r\n"],
      ["negative zero bulk length", "$-0\r\n"],
      ["negative zero array length", "*-0\r\n"],
      ["plus-signed bulk length", "$+5\r\nhello\r\n"],
    ])("rejects %s", (_name, input) => {
      expect(() => feed(input)).toThrow(RespProtocolError);
    });
  });

  describe("limits", () => {
    it("rejects a bulk string above maxBulkLength before reading it", () => {
      const parser = new RespParser({ maxBulkLength: 10 });
      expect(() => parser.feed(Buffer.from("$11\r\n"))).toThrow(
        /Bulk length exceeds limit/,
      );
      expect(new RespParser({ maxBulkLength: 10 }).feed(
        Buffer.from("$10\r\n0123456789\r\n"),
      )).toEqual(["0123456789"]);
    });

    it("rejects an array above maxArrayLength", () => {
      const parser = new RespParser({ maxArrayLength: 3 });
      expect(() => parser.feed(Buffer.from("*4\r\n"))).toThrow(
        /Array length exceeds limit/,
      );
    });

    it("rejects nesting deeper than maxDepth", () => {
      const parser = new RespParser({ maxDepth: 2 });
      expect(parser.feed(Buffer.from("*1\r\n*1\r\n:1\r\n"))).toEqual([[[1]]]);
      expect(() =>
        new RespParser({ maxDepth: 2 }).feed(
          Buffer.from("*1\r\n*1\r\n*1\r\n:1\r\n"),
        ),
      ).toThrow(/nesting exceeds limit/);
    });

    it("rejects deeply nested input with the default limits", () => {
      expect(() => feed("*1\r\n".repeat(1000) + ":1\r\n")).toThrow(
        RespProtocolError,
      );
    });

    it("rejects a line without CRLF longer than maxLineLength", () => {
      const parser = new RespParser({ maxLineLength: 8 });
      expect(parser.feed(Buffer.from("+1234"))).toEqual([]);
      expect(() => parser.feed(Buffer.from("56789"))).toThrow(
        /Line exceeds limit/,
      );
    });

    it("rejects a header line longer than maxLineLength", () => {
      const parser = new RespParser({ maxLineLength: 4 });
      expect(() => parser.feed(Buffer.from("$00000001\r\n"))).toThrow(
        RespProtocolError,
      );
    });

    it("rejects input buffered beyond maxBufferedBytes", () => {
      const parser = new RespParser({
        maxBufferedBytes: 64,
        maxBulkLength: 1000,
      });
      expect(() =>
        parser.feed(Buffer.from("$1000\r\n" + "a".repeat(100))),
      ).toThrow(/Buffered reply exceeds limit/);
    });
  });

  describe("linear work for replies split into small chunks", () => {
    // A large array of bulk strings fed in 16 KiB chunks. Before the parser
    // was made incremental every chunk re-parsed and re-decoded the reply
    // from its first byte, so the work grew with the square of its size.
    const count = 100_000;
    const items = Array.from({ length: count }, (_, i) =>
      `value-${i}`.padEnd(40, "x"),
    );
    const frame = encodeCommand(items);
    const chunkSize = 16 * 1024;
    const limits = {
      maxArrayLength: count,
      maxBufferedBytes: 32 * 1024 * 1024,
    };

    it("decodes and copies each byte a bounded number of times", () => {
      const toStringSpy = jest.spyOn(Buffer.prototype, "toString");
      const concatSpy = jest.spyOn(Buffer, "concat");
      try {
        const parser = new RespParser(limits);
        const out: unknown[] = [];
        for (let i = 0; i < frame.length; i += chunkSize) {
          out.push(...parser.feed(frame.subarray(i, i + chunkSize)));
        }
        expect(out).toEqual([items]);
        expect(parser.pendingBytes()).toBe(0);

        const decoded = toStringSpy.mock.calls.reduce((sum, call) => {
          const [, start = 0, end = 0] = call as unknown as [
            string,
            number,
            number,
          ];
          return sum + Math.max(0, end - start);
        }, 0);
        const copied = concatSpy.mock.results.reduce(
          (sum, r) => sum + (r.value as Buffer).length,
          0,
        );
        // Each payload and header byte is decoded once, and only short
        // carried-over header fragments are ever copied.
        expect(decoded).toBeLessThanOrEqual(frame.length);
        expect(copied).toBeLessThan(frame.length);
      } finally {
        toStringSpy.mockRestore();
        concatSpy.mockRestore();
      }
    });

    it("parses a large bulk string fed in small chunks with one join", () => {
      const payload = "y".repeat(1024 * 1024);
      const bulk = encodeCommand([payload]);
      const concatSpy = jest.spyOn(Buffer, "concat");
      try {
        const parser = new RespParser();
        const out: unknown[] = [];
        for (let i = 0; i < bulk.length; i += 1024) {
          out.push(...parser.feed(bulk.subarray(i, i + 1024)));
        }
        expect(out).toEqual([[payload]]);
        const copied = concatSpy.mock.results.reduce(
          (sum, r) => sum + (r.value as Buffer).length,
          0,
        );
        expect(copied).toBeLessThan(2 * bulk.length);
      } finally {
        concatSpy.mockRestore();
      }
    });
  });
});

describe("encodeCommand", () => {
  it("encodes arguments as an array of bulk strings using byte lengths", () => {
    expect(encodeCommand(["SET", "k\u00e9", 5]).toString("utf8")).toBe(
      "*3\r\n$3\r\nSET\r\n$3\r\nk\u00e9\r\n$1\r\n5\r\n",
    );
  });

  it("round-trips through the parser", () => {
    const args = ["SET", "a\r\nb", "", "x".repeat(1000)];
    expect(feed(encodeCommand(args))).toEqual([args]);
  });
});
