import fastify from "fastify";
import api, { getSessionPath } from "./fastify";
import managementApi from "../../core/api";
import { ChannelManager } from "../../core/channelManager";

describe("WHEP API", () => {
  let app;

  afterEach(() => {
    app.close();
  });

  test("returns accept-post header with application/sdp", async () => {
    app = fastify({
      ignoreTrailingSlash: true,
    });
    app.register(api);
    const response = await app.inject({
      method: "OPTIONS",
      url: "/channel/test",
    });
    expect(response.statusCode).toEqual(204);
    const acceptPost = <string[]>response.headers["accept-post"];
    expect(acceptPost).toBeDefined();
    expect(acceptPost.includes("application/sdp")).toBeTruthy();
  });

  test("handles empty POST body", async () => {
    app = fastify({
      ignoreTrailingSlash: true,
    });
    app.register(api);
    const response = await app.inject({
      method: "POST",
      url: "/channel/test",
    });
    expect(response.statusCode).toEqual(400);
  });
});

describe("WHEP session Location", () => {
  let app;
  let adapter;
  let viewer;

  beforeEach(() => {
    viewer = {
      on: jest.fn(),
      getId: () => "viewer-uuid",
      generateOfferResponse: jest.fn().mockResolvedValue("v=0\r\n"),
      handleAnswerRequest: jest.fn().mockResolvedValue(undefined),
    };
    // Stub adapter as configured with hostname and extPort: getBaseUrl()
    // names the internal host, which must not leak into the Location.
    adapter = {
      getBaseUrl: () => "http://internal-host:8300/whep",
      getResourceIdForChannel: () => "resource-1",
      getMediaStreamsForChannel: () => ({}),
      createViewer: jest.fn(() => viewer),
      addViewerToChannel: jest.fn(),
      removeViewerFromChannel: jest.fn(),
      getViewerForChannel: jest.fn((channelId, viewerId) =>
        channelId === "abc" && viewerId === "viewer-uuid" ? viewer : undefined,
      ),
      touchChannel: jest.fn(),
    };
    app = fastify({ ignoreTrailingSlash: true });
    app.register(api, { prefix: "/whep", adapter });
  });

  afterEach(() => {
    app.close();
  });

  test("POST returns an origin-relative Location without scheme or host", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/whep/channel/abc",
      headers: { "content-type": "application/sdp" },
      payload: "",
    });
    expect(response.statusCode).toEqual(201);
    expect(response.headers["location"]).toEqual(
      "/whep/channel/abc/viewer-uuid",
    );
    expect(response.headers["location"]).not.toMatch(/^[a-z]+:\/\//i);
    expect(response.headers["location"]).not.toContain("internal-host");
  });

  test("PATCH to the returned Location reaches the viewer", async () => {
    const post = await app.inject({
      method: "POST",
      url: "/whep/channel/abc",
      headers: { "content-type": "application/sdp" },
      payload: "",
    });
    const sessionUrl = new URL(
      <string>post.headers["location"],
      "http://public.example/whep/channel/abc",
    );
    expect(sessionUrl.pathname).toEqual("/whep/channel/abc/viewer-uuid");

    const response = await app.inject({
      method: "PATCH",
      url: sessionUrl.pathname,
      headers: { "content-type": "application/sdp" },
      payload: "answer-sdp",
    });
    expect(response.statusCode).toEqual(204);
    expect(viewer.handleAnswerRequest).toHaveBeenCalledWith("answer-sdp");
    expect(adapter.touchChannel).toHaveBeenCalledWith("abc");
  });
});

describe("getSessionPath", () => {
  test("joins prefix, channel and viewer", () => {
    expect(getSessionPath("/whep", "abc", "uuid")).toEqual(
      "/whep/channel/abc/uuid",
    );
  });

  test("tolerates an empty or trailing-slash prefix", () => {
    expect(getSessionPath("", "abc", "uuid")).toEqual("/channel/abc/uuid");
    expect(getSessionPath("/whep/", "abc", "uuid")).toEqual(
      "/whep/channel/abc/uuid",
    );
  });

  test("encodes path segments", () => {
    expect(getSessionPath("/whep", "a b/c", "uuid")).toEqual(
      "/whep/channel/a%20b%2Fc/uuid",
    );
  });
});

describe("Management API GET /channels", () => {
  let app;
  let channelManager: ChannelManager;

  beforeEach(() => {
    channelManager = new ChannelManager();
    app = fastify({ ignoreTrailingSlash: true });
    app.register(managementApi, { channelManager });
  });

  afterEach(() => {
    app.close();
  });

  test("returns empty array when no channels exist", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/channels",
    });
    expect(response.statusCode).toEqual(200);
    const body = JSON.parse(response.body);
    expect(body).toEqual([]);
  });

  test("returns channel with metadata after POST /channel/:channelId", async () => {
    const mediaStreams = {
      audio: { ssrcs: [] },
      video: { ssrcs: [], ssrcGroups: [] },
    };
    channelManager.createChannel("test-channel", "resource-1", mediaStreams);

    const response = await app.inject({
      method: "GET",
      url: "/channels",
    });
    expect(response.statusCode).toEqual(200);
    const body = JSON.parse(response.body);
    expect(body).toHaveLength(1);
    expect(body[0].channelId).toEqual("test-channel");
    expect(body[0].status).toEqual("active");
    expect(body[0].createdAt).toBeDefined();
    expect(body[0].lastActivityAt).toBeDefined();
  });

  test("POST /channel/:channelId round-trips mediaStreams.audio.fmtp", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const dirSpy = jest.spyOn(console, "dir").mockImplementation(() => undefined);
    const fmtp = "minptime=10;sprop-stereo=1;stereo=1;useinbandfec=1";
    try {
      const response = await app.inject({
        method: "POST",
        url: "/channel/stereo-channel",
        payload: {
          resourceId: "resource-1",
          mediaStreams: {
            audio: { ssrcs: [], fmtp },
            video: { ssrcs: [], ssrcGroups: [] },
          },
        },
      });
      expect(response.statusCode).toEqual(200);
      const body = JSON.parse(response.body);
      expect(body.mediaStreams.audio.fmtp).toEqual(fmtp);
    } finally {
      logSpy.mockRestore();
      dirSpy.mockRestore();
    }
  });
});
