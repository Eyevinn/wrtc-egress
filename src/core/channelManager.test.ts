import { ChannelManager } from "./channelManager";
import { ChannelMeta, ChannelStore, InMemoryChannelStore } from "./channelStore";
import { Viewer } from "./interface";
import { MediaStreamsInfo } from "./mediaStreamsInfo";

const mockMediaStreams: MediaStreamsInfo = {
  audio: { ssrcs: [] },
  video: { ssrcs: [], ssrcGroups: [] },
};

const mockViewer = (id: string): Viewer & { destroy: jest.Mock } =>
  ({
    getId: () => id,
    getResourceId: () => "res",
    getSfuProtocol: () => undefined,
    generateOfferResponse: async () => undefined,
    handleAnswerRequest: async () => undefined,
    handleIceCandidateRequest: async () => undefined,
    supportIceTrickle: () => false,
    destroy: jest.fn(),
  }) as any;

describe("ChannelManager", () => {
  let manager: ChannelManager;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    manager = new ChannelManager();
  });

  afterEach(async () => {
    await manager.close();
    logSpy.mockRestore();
  });

  describe("getAllChannels()", () => {
    it("returns an empty array when no channels exist", async () => {
      expect(await manager.getAllChannels()).toEqual([]);
    });

    it("returns all created channels", async () => {
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      await manager.createChannel("ch2", "res2", mockMediaStreams);
      const channels = await manager.getAllChannels();
      expect(channels).toHaveLength(2);
      expect(channels.map((c) => c.channelId).sort()).toEqual(["ch1", "ch2"]);
      expect((await manager.getChannelIds()).sort()).toEqual(["ch1", "ch2"]);
    });
  });

  describe("createChannel()", () => {
    it("rejects when the channel already exists", async () => {
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      await expect(
        manager.createChannel("ch1", "res2", mockMediaStreams),
      ).rejects.toThrow("Channel with Id ch1 already exists");
      expect((await manager.getChannel("ch1"))?.resourceId).toEqual("res1");
    });
  });

  describe("metadata and local viewers", () => {
    it("stores only serializable metadata in the store", async () => {
      const store = new InMemoryChannelStore();
      manager = new ChannelManager(store);
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      await manager.addViewer("ch1", mockViewer("v1"));

      const stored = await store.get("ch1");
      expect(Object.keys(stored).sort()).toEqual(
        [
          "channelId",
          "createdAt",
          "lastActivityAt",
          "mediaStreams",
          "resourceId",
        ].sort(),
      );
      expect(JSON.parse(JSON.stringify(stored))).toEqual(stored);
    });

    it("keeps viewers in a local map, separate per channel", async () => {
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      await manager.createChannel("ch2", "res2", mockMediaStreams);
      const v1 = mockViewer("v1");
      const v2 = mockViewer("v2");
      expect(await manager.addViewer("ch1", v1)).toBe(true);
      expect(await manager.addViewer("ch2", v2)).toBe(true);

      expect(await manager.getViewer("ch1", "v1")).toBe(v1);
      expect(await manager.getViewer("ch1", "v2")).toBeUndefined();
      expect(manager.getLocalViewers("ch2")).toEqual([v2]);

      expect(manager.removeViewer("ch1", v1)).toBe(true);
      expect(await manager.getViewer("ch1", "v1")).toBeUndefined();
      expect(v1.destroy).not.toHaveBeenCalled();
    });

    it("does not add a viewer to an unknown channel", async () => {
      expect(await manager.addViewer("missing", mockViewer("v1"))).toBe(false);
      expect(manager.getLocalViewers("missing")).toEqual([]);
    });

    it("destroys local viewers when the channel is removed", async () => {
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      const v1 = mockViewer("v1");
      await manager.addViewer("ch1", v1);

      await manager.removeChannel("ch1");

      expect(v1.destroy).toHaveBeenCalledTimes(1);
      expect(await manager.getChannel("ch1")).toBeUndefined();
      expect(manager.getLocalViewers("ch1")).toEqual([]);
    });

    it("destroys local viewers when the store loses the channel without notifying", async () => {
      // A store without onExpired, e.g. a shared backend with native key expiry
      const backing = new InMemoryChannelStore();
      const store: ChannelStore = {
        create: (m: ChannelMeta) => backing.create(m),
        get: (id) => backing.get(id),
        touch: (id) => backing.touch(id),
        delete: (id) => backing.delete(id),
        list: () => backing.list(),
      };
      manager = new ChannelManager(store);
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      const v1 = mockViewer("v1");
      await manager.addViewer("ch1", v1);

      await backing.delete("ch1");

      expect(await manager.getViewer("ch1", "v1")).toBeUndefined();
      expect(v1.destroy).toHaveBeenCalledTimes(1);
    });
  });

  describe("local sweep", () => {
    const remoteStore = (backing: InMemoryChannelStore): ChannelStore => ({
      create: (m: ChannelMeta) => backing.create(m),
      get: (id) => backing.get(id),
      touch: (id) => backing.touch(id),
      delete: (id) => backing.delete(id),
      list: () => backing.list(),
    });

    it("uses one getMany call when the store offers it", async () => {
      const backing = new InMemoryChannelStore();
      const store = remoteStore(backing);
      const get = jest.spyOn(store, "get");
      store.getMany = jest.fn((ids: string[]) =>
        Promise.all(ids.map((id) => backing.get(id))),
      );
      manager = new ChannelManager(store, { localSweepIntervalMs: 0 });
      for (const id of ["ch1", "ch2", "ch3"]) {
        await manager.createChannel(id, "res", mockMediaStreams);
      }
      const viewers = ["ch1", "ch2", "ch3"].map((id) => mockViewer("v-" + id));
      for (const [i, id] of ["ch1", "ch2", "ch3"].entries()) {
        await manager.addViewer(id, viewers[i]);
      }
      get.mockClear();
      await backing.delete("ch2");

      await manager.sweepLocalViewers();

      expect(store.getMany).toHaveBeenCalledTimes(1);
      expect(store.getMany).toHaveBeenCalledWith(["ch1", "ch2", "ch3"]);
      expect(get).not.toHaveBeenCalled();
      expect(viewers.map((v) => v.destroy.mock.calls.length)).toEqual([0, 1, 0]);
    });

    it("skips a sweep while the previous one is still running", async () => {
      const backing = new InMemoryChannelStore();
      const store = remoteStore(backing);
      let release: () => void = () => undefined;
      store.getMany = jest.fn(
        (ids: string[]) =>
          new Promise<(ChannelMeta | undefined)[]>((resolve) => {
            release = () => resolve(ids.map(() => undefined));
          }),
      );
      manager = new ChannelManager(store, { localSweepIntervalMs: 0 });
      await manager.createChannel("ch1", "res", mockMediaStreams);
      const v1 = mockViewer("v1");
      await manager.addViewer("ch1", v1);

      const first = manager.sweepLocalViewers();
      await manager.sweepLocalViewers();
      await manager.sweepLocalViewers();
      expect(store.getMany).toHaveBeenCalledTimes(1);

      release();
      await first;
      expect(v1.destroy).toHaveBeenCalledTimes(1);
      await manager.sweepLocalViewers(); // runs again once the first is done
      expect(store.getMany).toHaveBeenCalledTimes(1); // no local viewers left
    });

    it("keeps viewers when the store fails during a sweep", async () => {
      const backing = new InMemoryChannelStore();
      const store = remoteStore(backing);
      store.getMany = jest.fn().mockRejectedValue(new Error("down"));
      manager = new ChannelManager(store, { localSweepIntervalMs: 0 });
      await manager.createChannel("ch1", "res", mockMediaStreams);
      const v1 = mockViewer("v1");
      await manager.addViewer("ch1", v1);
      await manager.sweepLocalViewers();
      expect(v1.destroy).not.toHaveBeenCalled();
    });
  });

  describe("idle reaping", () => {
    beforeEach(() => {
      jest.useFakeTimers();
      // Anchor the fake clock so Date.now() returns fake time.
      jest.setSystemTime(new Date());
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("removes a channel whose lastActivityAt exceeds the TTL and destroys its viewers", async () => {
      const ttlMs = 5000;
      manager = new ChannelManager(
        new InMemoryChannelStore({ idleTtlMs: ttlMs }),
      );
      await manager.createChannel("stale", "res1", mockMediaStreams);
      const v1 = mockViewer("v1");
      await manager.addViewer("stale", v1);

      // The sweep interval equals ttlMs: the first tick sees age === ttlMs
      // (not strictly greater), the second tick at 2 * ttlMs reaps it.
      jest.advanceTimersByTime(ttlMs * 2 + 1);

      expect(v1.destroy).toHaveBeenCalledTimes(1);
      expect(manager.getLocalViewers("stale")).toEqual([]);
      expect(await manager.getChannel("stale")).toBeUndefined();
      expect(await manager.getAllChannels()).toHaveLength(0);
    });

    it("does NOT remove a channel that was touched recently", async () => {
      const ttlMs = 5000;
      manager = new ChannelManager(
        new InMemoryChannelStore({ idleTtlMs: ttlMs }),
      );
      await manager.createChannel("active", "res1", mockMediaStreams);

      jest.advanceTimersByTime(ttlMs - 1000);
      await manager.touchChannel("active");
      jest.advanceTimersByTime(ttlMs - 1000);

      expect(await manager.getChannel("active")).toBeDefined();
      expect(await manager.getAllChannels()).toHaveLength(1);
    });
  });

  describe("removeChannel()", () => {
    it("calls destroy() on every viewer in the channel", async () => {
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      const v1 = mockViewer("v1");
      const v2 = mockViewer("v2");
      await manager.addViewer("ch1", v1);
      await manager.addViewer("ch1", v2);
      await manager.removeChannel("ch1");
      expect(v1.destroy).toHaveBeenCalledTimes(1);
      expect(v2.destroy).toHaveBeenCalledTimes(1);
      expect(manager.getLocalViewers("ch1")).toHaveLength(0);
      expect(await manager.getChannel("ch1")).toBeUndefined();
    });

    it("tolerates a viewer that removes itself from the channel on destroy", async () => {
      await manager.createChannel("ch1", "res1", mockMediaStreams);
      const v1 = mockViewer("v1");
      const v2 = mockViewer("v2");
      v1.destroy.mockImplementation(() => manager.removeViewer("ch1", v1));
      await manager.addViewer("ch1", v1);
      await manager.addViewer("ch1", v2);
      await manager.removeChannel("ch1");
      expect(v1.destroy).toHaveBeenCalledTimes(1);
      expect(v2.destroy).toHaveBeenCalledTimes(1);
    });
  });
});
