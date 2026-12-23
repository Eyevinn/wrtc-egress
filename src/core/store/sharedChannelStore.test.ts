import { ChannelMeta } from "../channelStore";
import { StoreUnavailableError } from "./errors";
import {
  SharedChannelStore,
  sharedChannelStoreFromEnv,
} from "./sharedChannelStore";
import { FakeStoreServer } from "./__fixtures__/fakeStoreServer";

const meta = (channelId: string, now = Date.now()): ChannelMeta => ({
  channelId,
  resourceId: "res-" + channelId,
  mediaStreams: { audio: { ssrcs: [] }, video: { ssrcs: [], ssrcGroups: [] } },
  createdAt: now,
  lastActivityAt: now,
});

describe("SharedChannelStore", () => {
  let server: FakeStoreServer;
  let stores: SharedChannelStore[];
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;

  const newStore = async (opts: Partial<{ idleTtlMs: number; keyPrefix: string }> = {}) => {
    const store = new SharedChannelStore({
      url: server.url(),
      idleTtlMs: 1000,
      client: { minBackoffMs: 10, maxBackoffMs: 50 },
      ...opts,
    });
    stores.push(store);
    await store.waitUntilReady();
    return store;
  };

  beforeEach(async () => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    stores = [];
    server = new FakeStoreServer();
    await server.start();
  });

  afterEach(async () => {
    for (const s of stores) {
      await s.close();
    }
    await server.stop();
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("stores channel metadata as JSON under the prefixed key", async () => {
    const store = await newStore();
    expect(await store.create(meta("ch1"))).toBe(true);
    expect(server.has("wrtc-egress:channel:ch1")).toBe(true);
    const got = await store.get("ch1");
    expect(got).toMatchObject({ channelId: "ch1", resourceId: "res-ch1" });
    expect(got.mediaStreams).toEqual(meta("ch1").mediaStreams);
    expect(await store.get("missing")).toBeUndefined();
  });

  it("shares channels between instances: create, list, delete", async () => {
    const a = await newStore();
    const b = await newStore();
    await a.create(meta("ch1"));
    await a.create(meta("ch2"));
    expect((await b.list()).map((m) => m.channelId).sort()).toEqual([
      "ch1",
      "ch2",
    ]);
    await b.delete("ch1");
    expect(await a.get("ch1")).toBeUndefined();
    expect((await a.list()).map((m) => m.channelId)).toEqual(["ch2"]);
  });

  it("create is atomic across instances: exactly one wins", async () => {
    const a = await newStore();
    const b = await newStore();
    const ids = Array.from({ length: 50 }, (_, i) => `race-${i}`);
    const results = await Promise.all(
      ids.flatMap((id) => [a.create(meta(id)), b.create(meta(id))]),
    );
    for (let i = 0; i < ids.length; i++) {
      expect([results[2 * i], results[2 * i + 1]].filter(Boolean)).toHaveLength(1);
    }
    expect(await a.list()).toHaveLength(ids.length);
  });

  it("does not overwrite an existing channel on a failed create", async () => {
    const a = await newStore();
    await a.create(meta("ch1"));
    const other = { ...meta("ch1"), resourceId: "other" };
    expect(await a.create(other)).toBe(false);
    expect((await a.get("ch1")).resourceId).toBe("res-ch1");
  });

  it("expires idle channels through the key TTL, refreshed by touch", async () => {
    const a = await newStore({ idleTtlMs: 1000 });
    const b = await newStore({ idleTtlMs: 1000 });
    await a.create(meta("ch1"));

    server.advance(600);
    await b.touch("ch1"); // viewer activity on the other instance
    server.advance(600);
    expect(await a.get("ch1")).toBeDefined();

    server.advance(1001);
    expect(await a.get("ch1")).toBeUndefined();
    expect(await b.list()).toEqual([]);
    expect(server.commandCounts.PEXPIRE).toBe(1);
  });

  it("derives lastActivityAt from the remaining TTL", async () => {
    const a = await newStore({ idleTtlMs: 10_000 });
    const created = Date.now();
    await a.create(meta("ch1", created));
    server.advance(4000);
    await a.touch("ch1");
    const got = await a.get("ch1");
    expect(got.createdAt).toBe(created);
    expect(got.lastActivityAt).toBeGreaterThanOrEqual(created);
    // touched "4 s later" on the store clock: within a few ms of now
    expect(Math.abs(got.lastActivityAt - Date.now())).toBeLessThan(100);
  });

  it("never expires without a TTL and keeps lastActivityAt in the record", async () => {
    const a = await newStore({ idleTtlMs: 0 });
    await a.create(meta("ch1", 1000));
    server.advance(10 * 60 * 60 * 1000);
    await a.touch("ch1");
    const got = await a.get("ch1");
    expect(got.lastActivityAt).toBeGreaterThan(1000);
    // touch does not resurrect a deleted channel
    await a.delete("ch1");
    await a.touch("ch1");
    expect(await a.get("ch1")).toBeUndefined();
  });

  it("lists across several SCAN pages and only inside its prefix", async () => {
    const a = await newStore({ keyPrefix: "ns[1]:" });
    const other = await newStore({ keyPrefix: "ns1:" });
    for (let i = 0; i < 450; i++) {
      await a.create(meta(`ch-${i}`));
    }
    await other.create(meta("foreign"));
    const listed = await a.list();
    expect(listed).toHaveLength(450);
    expect(listed.find((m) => m.channelId === "foreign")).toBeUndefined();
    expect(server.commandCounts.SCAN).toBeGreaterThan(1);
  });

  it("ignores malformed records", async () => {
    const a = await newStore();
    // write a non-JSON value under a channel key through the raw client
    await (a as any).client.command(["SET", "wrtc-egress:channel:bad", "{nope"]);
    await a.create(meta("good"));
    expect(await a.get("bad")).toBeUndefined();
    expect((await a.list()).map((m) => m.channelId)).toEqual(["good"]);
  });

  it("reports unhealthy and fails with StoreUnavailableError while unreachable, then recovers", async () => {
    const a = await newStore();
    await a.create(meta("ch1"));
    expect(a.isHealthy()).toBe(true);
    await server.stop();
    const start = Date.now();
    while (a.isHealthy() && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(a.isHealthy()).toBe(false);
    await expect(a.get("ch1")).rejects.toBeInstanceOf(StoreUnavailableError);
    await expect(a.create(meta("ch2"))).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
    await server.restart();
    await a.waitUntilReady(2000);
    expect(a.isHealthy()).toBe(true);
    expect((await a.get("ch1")).channelId).toBe("ch1");
  });

  describe("sharedChannelStoreFromEnv", () => {
    it("returns undefined when CHANNEL_STORE_URL is unset", () => {
      expect(sharedChannelStoreFromEnv({})).toBeUndefined();
    });

    it("builds a store from CHANNEL_STORE_URL and CHANNEL_STORE_KEY_PREFIX", async () => {
      const store = sharedChannelStoreFromEnv({
        CHANNEL_STORE_URL: server.url(),
        CHANNEL_STORE_KEY_PREFIX: "env:",
        CHANNEL_IDLE_TTL_MS: "5000",
      });
      stores.push(store);
      await store.waitUntilReady();
      await store.create(meta("ch1"));
      expect(server.has("env:channel:ch1")).toBe(true);
    });
  });
});
