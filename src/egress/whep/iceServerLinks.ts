import { ICEServer } from "../interface";

/**
 * Serialize a value as an RFC 8288 / RFC 9110 quoted-string: wrap in double
 * quotes and backslash-escape any `"` or `\` inside it.
 */
function quote(value: string): string {
  return '"' + value.replace(/(["\\])/g, "\\$1") + '"';
}

/**
 * Turn configured ICE servers into `Link` header values for the
 * `201 Created` response, as described in RFC 9725 sec. 4.6 (STUN/TURN Server
 * Configuration), which WHEP reuses. One value per server URL, e.g.
 *
 *   <stun:stun.example.net>; rel="ice-server"
 *   <turn:turn.example.net?transport=udp>; rel="ice-server"; username="user"; credential="pass"; credential-type="password"
 *
 * Credentials are only attached to TURN/TURNS URLs that have both a username
 * and a credential.
 */
export function iceServersToLinkHeaders(
  iceServers: ICEServer[] = [],
): string[] {
  const links: string[] = [];
  for (const server of iceServers) {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    for (const url of urls) {
      if (!url) continue;
      let link = `<${url}>; rel="ice-server"`;
      const isTurn = /^turns?:/i.test(url);
      if (
        isTurn &&
        server.username !== undefined &&
        server.credential !== undefined
      ) {
        link +=
          `; username=${quote(server.username)}` +
          `; credential=${quote(server.credential)}` +
          `; credential-type="password"`;
      }
      links.push(link);
    }
  }
  return links;
}
