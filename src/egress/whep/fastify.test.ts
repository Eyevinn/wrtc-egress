import fastify from "fastify";
import api, { getSessionPath } from "./fastify";
import managementApi from "../../core/api";
import { ChannelManager } from "../../core/channelManager";
import { WhepViewer } from "./viewer";
import { CORS_OPTIONS } from "../base";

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
      getIceServers: () => [],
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

describe("WHEP viewer routing by instance id", () => {
  let app;
  let adapter;
  let viewer;
  let warnSpy;

  const makeApp = (routing?) => {
    app = fastify({ ignoreTrailingSlash: true });
    app.register(api, { prefix: "/whep", adapter, routing });
  };

  const post = () =>
    app.inject({
      method: "POST",
      url: "/whep/channel/abc",
      headers: { "content-type": "application/sdp" },
      payload: "",
    });

  const loggedEvents = () =>
    warnSpy.mock.calls
      .map((args) => {
        try {
          return JSON.parse(args[0]);
        } catch {
          return undefined;
        }
      })
      .filter((entry) => entry && entry.event === "viewer_not_local");

  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    // Like the real WhepViewer (#50), destroy() emits "disconnect", whose
    // handler registered on POST removes the viewer from the channel.
    const handlers: Record<string, () => void> = {};
    viewer = {
      on: jest.fn((event: string, handler: () => void) => {
        handlers[event] = handler;
      }),
      getId: () => "viewer-uuid",
      generateOfferResponse: jest.fn().mockResolvedValue("v=0\r\n"),
      handleAnswerRequest: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn(() => handlers["disconnect"]?.()),
    };
    adapter = {
      getResourceIdForChannel: () => "resource-1",
      getMediaStreamsForChannel: () => ({}),
      createViewer: jest.fn(() => viewer),
      addViewerToChannel: jest.fn(),
      removeViewerFromChannel: jest.fn().mockResolvedValue(undefined),
      getViewerForChannel: jest.fn((channelId, viewerId) =>
        channelId === "abc" && viewerId === "viewer-uuid" ? viewer : undefined,
      ),
      touchChannel: jest.fn(),
      getIceServers: () => [],
    };
  });

  afterEach(() => {
    app.close();
    jest.restoreAllMocks();
  });

  test("without a configured instance id the Location keeps the single-instance shape", async () => {
    makeApp({ instanceId: "random-startup-id", inPath: false });
    const response = await post();
    expect(response.statusCode).toEqual(201);
    expect(response.headers["location"]).toEqual(
      "/whep/channel/abc/viewer-uuid",
    );
  });

  test("with a configured instance id the Location contains it", async () => {
    makeApp({ instanceId: "edge-1", inPath: true });
    const response = await post();
    expect(response.statusCode).toEqual(201);
    expect(response.headers["location"]).toEqual(
      "/whep/channel/abc/edge-1/viewer-uuid",
    );
  });

  test("PATCH and DELETE on the instance-id Location are served by the owning instance", async () => {
    makeApp({ instanceId: "edge-1", inPath: true });
    const location = <string>(await post()).headers["location"];

    const patch = await app.inject({
      method: "PATCH",
      url: location,
      headers: { "content-type": "application/sdp" },
      payload: "answer-sdp",
    });
    expect(patch.statusCode).toEqual(204);
    expect(viewer.handleAnswerRequest).toHaveBeenCalledWith("answer-sdp");

    const del = await app.inject({ method: "DELETE", url: location });
    expect(del.statusCode).toEqual(200);
    expect(viewer.destroy).toHaveBeenCalled();
    expect(adapter.removeViewerFromChannel).toHaveBeenCalledWith("abc", viewer);
    expect(loggedEvents()).toEqual([]);
  });

  test("DELETE on the single-instance Location ends the session", async () => {
    makeApp({ instanceId: "random-startup-id", inPath: false });
    const location = <string>(await post()).headers["location"];
    const del = await app.inject({ method: "DELETE", url: location });
    expect(del.statusCode).toEqual(200);
    expect(adapter.removeViewerFromChannel).toHaveBeenCalledWith("abc", viewer);
  });

  test.each(["PATCH", "DELETE"])(
    "%s naming another instance returns 404 and logs viewer_not_local",
    async (method) => {
      makeApp({ instanceId: "edge-1", inPath: true });
      const response = await app.inject({
        method,
        url: "/whep/channel/abc/edge-2/viewer-uuid",
        headers: { "content-type": "application/sdp" },
        payload: "answer-sdp",
      });
      expect(response.statusCode).toEqual(404);
      expect(viewer.handleAnswerRequest).not.toHaveBeenCalled();
      expect(viewer.destroy).not.toHaveBeenCalled();
      expect(loggedEvents()).toEqual([
        expect.objectContaining({
          event: "viewer_not_local",
          method,
          channelId: "abc",
          viewerId: "viewer-uuid",
          instanceId: "edge-1",
          requestedInstanceId: "edge-2",
        }),
      ]);
    },
  );

  test.each([
    ["PATCH", "/whep/channel/abc/unknown-viewer"],
    ["DELETE", "/whep/channel/abc/unknown-viewer"],
    ["PATCH", "/whep/channel/abc/edge-1/unknown-viewer"],
    ["DELETE", "/whep/channel/abc/edge-1/unknown-viewer"],
  ])(
    "%s %s for an unknown viewer returns 404 and logs viewer_not_local",
    async (method, url) => {
      makeApp({ instanceId: "edge-1", inPath: true });
      const response = await app.inject({
        method,
        url,
        headers: { "content-type": "application/sdp" },
        payload: "answer-sdp",
      });
      expect(response.statusCode).toEqual(404);
      expect(loggedEvents()).toEqual([
        expect.objectContaining({
          event: "viewer_not_local",
          method,
          channelId: "abc",
          viewerId: "unknown-viewer",
          instanceId: "edge-1",
        }),
      ]);
    },
  );
});

describe("WHEP ICE server Link headers", () => {
  let app;
  let iceServers;

  beforeEach(() => {
    const viewer = {
      on: jest.fn(),
      getId: () => "viewer-uuid",
      generateOfferResponse: jest.fn().mockResolvedValue("v=0\r\n"),
    };
    iceServers = [];
    const adapter = {
      getResourceIdForChannel: () => "resource-1",
      getMediaStreamsForChannel: () => ({}),
      createViewer: jest.fn(() => viewer),
      addViewerToChannel: jest.fn(),
      removeViewerFromChannel: jest.fn(),
      getIceServers: () => iceServers,
    };
    app = fastify({ ignoreTrailingSlash: true });
    app.register(api, { prefix: "/whep", adapter });
  });

  afterEach(() => {
    app.close();
  });

  const post = () =>
    app.inject({
      method: "POST",
      url: "/whep/channel/abc",
      headers: { "content-type": "application/sdp" },
      payload: "",
    });

  test("201 response carries one Link per configured ICE server URL", async () => {
    iceServers.push(
      { urls: "stun:stun.example.net" },
      {
        urls: "turn:turn.example.net?transport=udp",
        username: "user",
        credential: "pw",
      },
    );
    const response = await post();
    expect(response.statusCode).toEqual(201);
    expect(response.headers["link"]).toEqual([
      '<stun:stun.example.net>; rel="ice-server"',
      '<turn:turn.example.net?transport=udp>; rel="ice-server"; username="user"; credential="pw"; credential-type="password"',
    ]);
  });

  test("no Link header when no ICE servers are configured", async () => {
    const response = await post();
    expect(response.statusCode).toEqual(201);
    expect(response.headers["link"]).toBeUndefined();
  });

  test("OPTIONS does not carry Link headers", async () => {
    iceServers.push({ urls: "stun:stun.example.net" });
    const response = await app.inject({
      method: "OPTIONS",
      url: "/whep/channel/abc",
    });
    expect(response.statusCode).toEqual(204);
    expect(response.headers["link"]).toBeUndefined();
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

  test("inserts an instance id segment when given", () => {
    expect(getSessionPath("/whep", "abc", "uuid", "edge 1")).toEqual(
      "/whep/channel/abc/edge%201/uuid",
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
    await channelManager.createChannel("test-channel", "resource-1", mediaStreams);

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

  test("POST /channel/:channelId for an existing channel returns 500", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const dirSpy = jest.spyOn(console, "dir").mockImplementation(() => undefined);
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const payload = {
      resourceId: "resource-1",
      mediaStreams: {
        audio: { ssrcs: [] },
        video: { ssrcs: [], ssrcGroups: [] },
      },
    };
    try {
      const first = await app.inject({ method: "POST", url: "/channel/dup", payload });
      expect(first.statusCode).toEqual(200);
      const second = await app.inject({ method: "POST", url: "/channel/dup", payload });
      expect(second.statusCode).toEqual(500);
    } finally {
      logSpy.mockRestore();
      dirSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  test("DELETE /channel/:channelId removes the channel", async () => {
    const mediaStreams = {
      audio: { ssrcs: [] },
      video: { ssrcs: [], ssrcGroups: [] },
    };
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await channelManager.createChannel("gone", "resource-1", mediaStreams);
      const del = await app.inject({ method: "DELETE", url: "/channel/gone" });
      expect(del.statusCode).toEqual(204);
      const list = await app.inject({ method: "GET", url: "/channels" });
      expect(JSON.parse(list.body)).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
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

describe("WHEP session termination (DELETE)", () => {
  let app;
  let channelManager: ChannelManager;
  let adapter;
  let sfuProtocol;
  let logSpy;
  let errSpy;

  const mediaStreams = {
    audio: { ssrcs: [] },
    video: { ssrcs: [], ssrcGroups: [] },
  };

  beforeEach(async () => {
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    channelManager = new ChannelManager();
    await channelManager.createChannel("abc", "resource-1", mediaStreams);
    sfuProtocol = {
      log: jest.fn(),
      allocateEndpoint: jest.fn(),
      configureEndpoint: jest.fn().mockResolvedValue(undefined),
    };
    // Adapter stub backed by a real ChannelManager and real WhepViewer, so the
    // viewer's own destroy() -> "disconnect" -> removeViewerFromChannel path runs.
    adapter = {
      getBaseUrl: () => "/whep",
      getResourceIdForChannel: async (id) =>
        (await channelManager.getChannel(id))?.resourceId,
      getMediaStreamsForChannel: async (id) =>
        (await channelManager.getChannel(id))?.mediaStreams,
      createViewer: jest.fn((channelId, resourceId, streams) => {
        const viewer = new WhepViewer(
          channelId,
          resourceId,
          sfuProtocol,
          streams,
        );
        // Skip SDP generation; keep the real "connect" emission.
        viewer.generateOfferResponse = jest.fn(async () => {
          viewer.emit("connect");
          return "v=0\r\n";
        });
        jest.spyOn(viewer, "destroy");
        return viewer;
      }),
      addViewerToChannel: async (id, viewer) => {
        await channelManager.addViewer(id, viewer);
      },
      removeViewerFromChannel: async (id, viewer) => {
        channelManager.removeViewer(id, viewer);
      },
      getViewerForChannel: (id, viewerId) =>
        channelManager.getViewer(id, viewerId),
      touchChannel: (id) => channelManager.touchChannel(id),
      getIceServers: () => [],
    };
    app = fastify({ ignoreTrailingSlash: true });
    app.register(require("fastify-cors"), CORS_OPTIONS);
    app.register(api, { prefix: "/whep", adapter });
  });

  afterEach(() => {
    app.close();
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  const createSession = async (): Promise<string> => {
    const post = await app.inject({
      method: "POST",
      url: "/whep/channel/abc",
      headers: { "content-type": "application/sdp" },
      payload: "",
    });
    expect(post.statusCode).toEqual(201);
    return <string>post.headers["location"];
  };

  test("DELETE of an existing session returns 200 and removes the viewer", async () => {
    const location = await createSession();
    const viewerId = location.split("/").pop();
    const viewer = await adapter.getViewerForChannel("abc", viewerId);
    expect(viewer).toBeDefined();

    const response = await app.inject({ method: "DELETE", url: location });
    expect(response.statusCode).toEqual(200);
    expect(viewer.destroy).toHaveBeenCalledTimes(1);
    expect(await adapter.getViewerForChannel("abc", viewerId)).toBeUndefined();
    expect(channelManager.getLocalViewers("abc")).toHaveLength(0);
  });

  test("DELETE for an unknown viewer returns 404", async () => {
    await createSession();
    const response = await app.inject({
      method: "DELETE",
      url: "/whep/channel/abc/no-such-viewer",
    });
    expect(response.statusCode).toEqual(404);
    expect(channelManager.getLocalViewers("abc")).toHaveLength(1);
  });

  test("DELETE for an unknown channel returns 404", async () => {
    const response = await app.inject({
      method: "DELETE",
      url: "/whep/channel/no-such-channel/viewer-uuid",
    });
    expect(response.statusCode).toEqual(404);
  });

  test("second DELETE of the same session returns 404", async () => {
    const location = await createSession();
    expect(
      (await app.inject({ method: "DELETE", url: location })).statusCode,
    ).toEqual(200);
    expect(
      (await app.inject({ method: "DELETE", url: location })).statusCode,
    ).toEqual(404);
  });

  test("PATCH after DELETE returns 404", async () => {
    const location = await createSession();
    await app.inject({ method: "DELETE", url: location });
    const response = await app.inject({
      method: "PATCH",
      url: location,
      headers: { "content-type": "application/sdp" },
      payload: "answer-sdp",
    });
    expect(response.statusCode).toEqual(404);
    expect(sfuProtocol.configureEndpoint).not.toHaveBeenCalled();
  });

  test("OPTIONS on the session URL advertises DELETE in Allow", async () => {
    const location = await createSession();
    const response = await app.inject({ method: "OPTIONS", url: location });
    expect(response.statusCode).toEqual(204);
    expect(String(response.headers["allow"])).toMatch(/\bDELETE\b/);
    expect(String(response.headers["allow"])).toMatch(/\bPATCH\b/);
  });

  test("CORS preflight for DELETE on the session URL succeeds", async () => {
    const location = await createSession();
    const response = await app.inject({
      method: "OPTIONS",
      url: location,
      headers: {
        origin: "https://player.example",
        "access-control-request-method": "DELETE",
      },
    });
    expect(response.statusCode).toBeLessThan(300);
    expect(response.headers["access-control-allow-origin"]).toBeDefined();
    expect(String(response.headers["access-control-allow-methods"])).toMatch(
      /\bDELETE\b/,
    );
    expect(String(response.headers["allow"])).toMatch(/\bDELETE\b/);
  });

  test("removing the channel via the management API destroys its viewers", async () => {
    const mgmt = fastify({ ignoreTrailingSlash: true });
    mgmt.register(managementApi, { prefix: "/api", channelManager });
    try {
      const location = await createSession();
      const viewerId = location.split("/").pop();
      const viewer = await adapter.getViewerForChannel("abc", viewerId);

      const response = await mgmt.inject({
        method: "DELETE",
        url: "/api/channel/abc",
      });
      expect(response.statusCode).toEqual(204);
      expect(viewer.destroy).toHaveBeenCalledTimes(1);
      expect(await channelManager.getChannel("abc")).toBeUndefined();
      expect(
        (await app.inject({ method: "DELETE", url: location })).statusCode,
      ).toEqual(404);
    } finally {
      mgmt.close();
    }
  });
});
