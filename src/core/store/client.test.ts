import * as net from "net";
import { KvClient, parseStoreUrl } from "./client";
import { StoreUnavailableError } from "./errors";
import { FakeStoreServer } from "./__fixtures__/fakeStoreServer";

const waitFor = async (cond: () => boolean, timeoutMs = 2000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("parseStoreUrl", () => {
  it("parses host, port, password and db", () => {
    expect(parseStoreUrl("resp://:s%40cret@store.local:7000/3")).toEqual({
      host: "store.local",
      port: 7000,
      tls: false,
      username: undefined,
      password: "s@cret",
      db: 3,
    });
  });

  it("defaults the port and db, accepts a username", () => {
    expect(parseStoreUrl("tcp://user:pw@10.0.0.1")).toEqual({
      host: "10.0.0.1",
      port: 6379,
      tls: false,
      username: "user",
      password: "pw",
      db: undefined,
    });
  });

  it("strips brackets from IPv6 hosts", () => {
    expect(parseStoreUrl("resp://[::1]:6380").host).toBe("::1");
  });

  it.each([
    ["resps://h", true],
    ["tls://h", true],
    ["fooss://h", true],
    ["resp://h?tls=true", true],
    ["resp://h", false],
    ["tcp://h", false],
    ["foos://h?tls=true", true],
    ["foos://h?tls=false", false],
    ["kv://h?tls=false", false],
    ["resps://h?tls=true", true],
  ])("detects TLS for %s", (url, expected) => {
    expect(parseStoreUrl(url).tls).toBe(expected);
  });

  it.each([
    // Unrecognised schemes never fall back to plaintext silently
    "foos://:pw@h",
    "kv://h",
    "resp-tls://h",
    // tls must be exactly true or false
    "resp://h?tls=1",
    "foos://h?tls=yes",
    // contradiction: TLS scheme with tls=false
    "resps://h?tls=false",
    "fooss://h?tls=false",
  ])("fails closed for %s", (url) => {
    expect(() => parseStoreUrl(url)).toThrow(/Channel store URL/);
  });

  it("does not echo credentials in the unrecognised-scheme error", () => {
    expect(() => parseStoreUrl("foos://user:s3cret@h")).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("s3cret"),
      }),
    );
  });

  it.each(["not a url", "resp://h:0", "resp://h/abc", "resp://"])(
    "rejects %s",
    (url) => {
      expect(() => parseStoreUrl(url)).toThrow();
    },
  );
});

describe("KvClient", () => {
  let server: FakeStoreServer;
  let client: KvClient;
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  beforeEach(async () => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    server = new FakeStoreServer();
    await server.start();
  });

  afterEach(async () => {
    await client?.close();
    await server.stop();
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  const newClient = (extra = {}) =>
    new KvClient({
      host: "127.0.0.1",
      port: server.port,
      minBackoffMs: 10,
      maxBackoffMs: 50,
      ...extra,
    });

  it("connects, authenticates and runs commands", async () => {
    server.password = "pw";
    client = newClient({ password: "pw", db: 2 });
    await client.waitUntilReady();
    expect(await client.command(["SET", "k", "v"])).toBe("OK");
    expect(await client.command(["GET", "k"])).toBe("v");
    expect(server.commandCounts.AUTH).toBe(1);
    expect(server.commandCounts.SELECT).toBe(1);
  });

  it("does not become ready with a wrong password", async () => {
    server.password = "pw";
    client = newClient({ password: "nope" });
    await expect(client.waitUntilReady(200)).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
    expect(client.isReady()).toBe(false);
  });

  it("fails fast with StoreUnavailableError while not connected", async () => {
    client = newClient();
    await expect(client.command(["PING"])).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
  });

  it("reconnects with backoff after the connection drops", async () => {
    client = newClient();
    await client.waitUntilReady();
    await server.stop();
    await waitFor(() => !client.isReady());
    await expect(client.command(["PING"])).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
    await server.restart();
    await client.waitUntilReady(2000);
    expect(await client.command(["PING"])).toBe("PONG");
  });

  it("treats a reply timeout as a connection failure", async () => {
    client = newClient({ commandTimeoutMs: 100 });
    await client.waitUntilReady();
    server.stalled = true;
    await expect(client.command(["PING"])).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
    expect(client.isReady()).toBe(false);
    server.stalled = false;
    await client.waitUntilReady(2000);
  });

  it("invalidate() drops the connection and reconnects", async () => {
    client = newClient();
    await client.waitUntilReady();
    client.invalidate("test");
    expect(client.isReady()).toBe(false);
    await client.waitUntilReady(2000);
    expect(await client.command(["PING"])).toBe("PONG");
  });

  it("close() rejects a pending waitUntilReady and clears its timer", async () => {
    server.stalled = true;
    client = newClient();
    const waiting = client.waitUntilReady(60_000);
    await client.close();
    await expect(waiting).rejects.toBeInstanceOf(StoreUnavailableError);
    expect(client.listenerCount("ready")).toBe(0);
    await expect(client.waitUntilReady()).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
  });

  describe("against a misbehaving server", () => {
    let raw: net.Server;
    let rawPort: number;
    let reply: string;
    let connections: number;

    beforeEach(async () => {
      connections = 0;
      raw = net.createServer((socket) => {
        connections++;
        socket.on("error", () => undefined);
        let n = 0;
        socket.on("data", () => {
          // First command is the handshake PING, the rest get `reply`
          socket.write(n++ === 0 ? "+PONG\r\n" : reply);
        });
      });
      await new Promise<void>((r) => raw.listen(0, "127.0.0.1", () => r()));
      rawPort = (raw.address() as net.AddressInfo).port;
    });

    afterEach(async () => {
      await client?.close();
      await new Promise((r) => raw.close(r));
    });

    it.each([
      ["malformed", "?garbage\r\n"],
      ["oversized", "$999999999\r\n"],
      ["unsolicited extra", "+OK\r\n+EXTRA\r\n"],
    ])(
      "drops the connection and fails in-flight commands on a %s reply",
      async (_name, bytes) => {
        reply = bytes;
        client = newClient({ port: rawPort });
        await client.waitUntilReady();
        const result = client.command(["GET", "k"]).catch((e) => e);
        const settled = await result;
        if (bytes.startsWith("+OK")) {
          // The first reply is legitimate, the extra one kills the connection
          expect(settled).toBe("OK");
        } else {
          expect(settled).toBeInstanceOf(StoreUnavailableError);
        }
        await waitFor(() => connections >= 2);
      },
    );
  });
});
