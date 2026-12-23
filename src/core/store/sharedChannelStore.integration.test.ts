import { ChannelMeta } from "../channelStore";
import { SharedChannelStore } from "./sharedChannelStore";

/**
 * Optional integration test against a real RESP-compatible store. Skipped
 * unless CHANNEL_STORE_TEST_URL is set, e.g. with the dev store from
 * docker-compose.store.yml:
 *
 *   CHANNEL_STORE_TEST_URL=resp://localhost:6379 npx jest integration
 */
const url = process.env.CHANNEL_STORE_TEST_URL;
const describeIf = url ? describe : describe.skip;

const meta = (channelId: string): ChannelMeta => ({
  channelId,
  resourceId: "res",
  mediaStreams: { audio: { ssrcs: [] }, video: { ssrcs: [], ssrcGroups: [] } },
  createdAt: Date.now(),
  lastActivityAt: Date.now(),
});

describeIf("SharedChannelStore integration", () => {
  const keyPrefix = `wrtc-egress-test-${process.pid}-${Date.now()}:`;
  let a: SharedChannelStore;
  let b: SharedChannelStore;
  let logSpy: jest.SpyInstance;

  beforeAll(async () => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    a = new SharedChannelStore({ url, keyPrefix, idleTtlMs: 1500 });
    b = new SharedChannelStore({ url, keyPrefix, idleTtlMs: 1500 });
    await Promise.all([a.waitUntilReady(), b.waitUntilReady()]);
  });

  afterAll(async () => {
    for (const ch of await a.list()) {
      await a.delete(ch.channelId);
    }
    await a.close();
    await b.close();
    logSpy.mockRestore();
  });

  it("shares, races, touches, expires and deletes channels", async () => {
    const results = await Promise.all([a.create(meta("x")), b.create(meta("x"))]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await b.list()).map((m) => m.channelId)).toEqual(["x"]);

    await new Promise((r) => setTimeout(r, 1000));
    await b.touch("x");
    await new Promise((r) => setTimeout(r, 1000));
    expect(await a.get("x")).toBeDefined();
    await new Promise((r) => setTimeout(r, 1700));
    expect(await a.get("x")).toBeUndefined();

    await a.create(meta("y"));
    await b.delete("y");
    expect(await a.get("y")).toBeUndefined();
  }, 15000);
});
