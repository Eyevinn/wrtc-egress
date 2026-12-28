import { Viewer } from "../core/interface";

/**
 * How viewer session resources are addressed on this instance.
 *
 * Viewer sessions are live objects in the process that created them: the SFU
 * endpoint and the m-line (mid) allocation they hold cannot be moved to another
 * instance. When several instances serve the same channels, each one is given an
 * `instanceId` that is put into the viewer resource path, for example
 * `/whep/channel/:channelId/:instanceId/:viewerId`, so that a load balancer can
 * route PATCH/DELETE requests to the instance that owns the viewer.
 */
export interface ViewerRouting {
  /** This instance's id. Always set, a random id if none was configured. */
  instanceId: string;
  /**
   * True when the instance id was configured explicitly. Only then is it put
   * into the viewer resource path; otherwise the path keeps the single-instance
   * shape `/channel/:channelId/:viewerId`.
   */
  inPath: boolean;
}

export interface ViewerParams {
  channelId: string;
  viewerId: string;
  instanceId?: string;
}

interface ViewerLookup {
  getViewerForChannel(
    channelId: string,
    viewerId: string,
  ): Promise<Viewer | undefined>;
}

/**
 * Segments of a viewer resource path after the prefix:
 * `/channel/<channelId>[/<instanceId>]/<viewerId>`, each segment URI-encoded.
 */
export function getViewerResourceSuffix(
  channelId: string,
  viewerId: string,
  instanceId?: string,
): string {
  return (
    "/channel/" +
    encodeURIComponent(channelId) +
    (instanceId ? "/" + encodeURIComponent(instanceId) : "") +
    "/" +
    encodeURIComponent(viewerId)
  );
}

/** Instance id to put in a new viewer's resource path, if any. */
export function getPathInstanceId(routing?: ViewerRouting): string | undefined {
  return routing && routing.inPath ? routing.instanceId : undefined;
}

/**
 * Find a viewer held by this instance for a viewer resource request.
 *
 * Returns undefined, and logs one structured `viewer_not_local` line, when the
 * path names another instance or the viewer is not held here. The caller must
 * then answer 404: the session is either gone or owned by another instance.
 */
export async function findLocalViewer(
  adapter: ViewerLookup,
  routing: ViewerRouting | undefined,
  params: ViewerParams,
  method: string,
): Promise<Viewer | undefined> {
  const { channelId, viewerId } = params;
  const localInstanceId = routing ? routing.instanceId : undefined;
  const otherInstance =
    params.instanceId !== undefined && params.instanceId !== localInstanceId;

  const viewer = otherInstance
    ? undefined
    : await adapter.getViewerForChannel(channelId, viewerId);
  if (!viewer) {
    console.warn(
      JSON.stringify({
        event: "viewer_not_local",
        method,
        channelId,
        viewerId,
        instanceId: localInstanceId,
        requestedInstanceId: params.instanceId,
        reason: otherInstance ? "other_instance" : "unknown_viewer",
      }),
    );
  }
  return viewer;
}
