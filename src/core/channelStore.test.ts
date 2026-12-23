import { ChannelMeta, InMemoryChannelStore } from "./channelStore";

const meta = (channelId: string, now = Date.now()): ChannelMeta => ({
  channelId,
  resourceId: `res-${channelId}`,
  mediaStreams: { audio: { ssrcs: [] }, video: { ssrcs: [], ssrcGroups: [] } },
  createdAt: now,
  lastActivityAt: now,
});

describe("InMemoryChannelStore", () => {
  let store: InMemoryChannelStore;

  afterEach(() => {
    store?.close();
  });

  describe("without a TTL", () => {
    beforeEach(() => {
      store = new InMemoryChannelStore();
    });

    it("creates a channel if absent and returns true", async () => {
      expect(await store.create(meta("ch1"))).toBe(true);
      const stored = await store.get("ch1");
      expect(stored?.channelId).toEqual("ch1");
      expect(stored?.resourceId).toEqual("res-ch1");
    });

    it("returns false and keeps the existing entry on duplicate create", async () => {
      await store.create(meta("ch1"));
      const duplicate = { ...meta("ch1"), resourceId: "other" };
      expect(await store.create(duplicate)).toBe(false);
      expect((await store.get("ch1"))?.resourceId).toEqual("res-ch1");
    });

    it("returns undefined for an unknown channel", async () => {
      expect(await store.get("missing")).toBeUndefined();
    });

    it("returns copies that do not alias the stored entry", async () => {
      await store.create(meta("ch1"));
      const copy = await store.get("ch1");
      copy.resourceId = "mutated";
      expect((await store.get("ch1"))?.resourceId).toEqual("res-ch1");
    });

    it("touch() refreshes lastActivityAt", async () => {
      jest.useFakeTimers();
      try {
        jest.setSystemTime(new Date(1_000_000));
        await store.create(meta("ch1"));
        jest.setSystemTime(new Date(1_005_000));
        await store.touch("ch1");
        const stored = await store.get("ch1");
        expect(stored?.lastActivityAt).toEqual(1_005_000);
        expect(stored?.createdAt).toEqual(1_000_000);
      } finally {
        jest.useRealTimers();
      }
    });

    it("touch() on an unknown channel is a no-op", async () => {
      await expect(store.touch("missing")).resolves.toBeUndefined();
      expect(await store.list()).toEqual([]);
    });

    it("delete() removes the channel", async () => {
      await store.create(meta("ch1"));
      await store.delete("ch1");
      expect(await store.get("ch1")).toBeUndefined();
      expect(await store.create(meta("ch1"))).toBe(true);
    });

    it("list() returns all channels", async () => {
      expect(await store.list()).toEqual([]);
      await store.create(meta("ch1"));
      await store.create(meta("ch2"));
      const ids = (await store.list()).map((m) => m.channelId).sort();
      expect(ids).toEqual(["ch1", "ch2"]);
    });
  });

  describe("with an idle TTL", () => {
    const ttlMs = 5000;

    beforeEach(() => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date());
      store = new InMemoryChannelStore({ idleTtlMs: ttlMs });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("expires an idle channel and notifies listeners", async () => {
      const expired: string[] = [];
      store.onExpired((id) => expired.push(id));
      await store.create(meta("stale"));

      // First sweep at ttlMs sees age === ttlMs (not expired), the second
      // sweep at 2 * ttlMs sees age > ttlMs.
      jest.advanceTimersByTime(ttlMs * 2 + 1);

      expect(await store.get("stale")).toBeUndefined();
      expect(await store.list()).toHaveLength(0);
      expect(expired).toEqual(["stale"]);
    });

    it("does not expire a channel that was touched recently", async () => {
      const expired: string[] = [];
      store.onExpired((id) => expired.push(id));
      await store.create(meta("active"));

      jest.advanceTimersByTime(ttlMs - 1000);
      await store.touch("active");
      jest.advanceTimersByTime(ttlMs - 1000);

      expect(await store.get("active")).toBeDefined();
      expect(expired).toEqual([]);
    });

    it("stops sweeping after close()", async () => {
      await store.create(meta("ch1"));
      store.close();
      jest.advanceTimersByTime(ttlMs * 4);
      expect(await store.get("ch1")).toBeDefined();
    });
  });
});
