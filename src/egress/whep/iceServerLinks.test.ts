import { iceServersToLinkHeaders } from "./iceServerLinks";

describe("iceServersToLinkHeaders", () => {
  test("STUN-only server produces a bare ice-server link", () => {
    expect(
      iceServersToLinkHeaders([{ urls: "stun:stun.example.net:19302" }]),
    ).toEqual(['<stun:stun.example.net:19302>; rel="ice-server"']);
  });

  test("TURN server with username and credential", () => {
    expect(
      iceServersToLinkHeaders([
        {
          urls: "turn:turn.example.net:3478?transport=udp",
          username: "user",
          credential: "myPassword",
        },
      ]),
    ).toEqual([
      '<turn:turn.example.net:3478?transport=udp>; rel="ice-server"; username="user"; credential="myPassword"; credential-type="password"',
    ]);
  });

  test("TURN server without credentials has no credential params", () => {
    expect(
      iceServersToLinkHeaders([{ urls: "turns:turn.example.net:443" }]),
    ).toEqual(['<turns:turn.example.net:443>; rel="ice-server"']);
  });

  test("array of urls produces one link per url", () => {
    expect(
      iceServersToLinkHeaders([
        {
          urls: [
            "stun:turn.example.net:3478",
            "turn:turn.example.net:3478?transport=udp",
            "turns:turn.example.net:443?transport=tcp",
          ],
          username: "user",
          credential: "pw",
        },
      ]),
    ).toEqual([
      '<stun:turn.example.net:3478>; rel="ice-server"',
      '<turn:turn.example.net:3478?transport=udp>; rel="ice-server"; username="user"; credential="pw"; credential-type="password"',
      '<turns:turn.example.net:443?transport=tcp>; rel="ice-server"; username="user"; credential="pw"; credential-type="password"',
    ]);
  });

  test("escapes quotes and backslashes in quoted-string values", () => {
    expect(
      iceServersToLinkHeaders([
        {
          urls: "turn:turn.example.net",
          username: 'us"er',
          credential: 'p"a\\ss',
        },
      ]),
    ).toEqual([
      '<turn:turn.example.net>; rel="ice-server"; username="us\\"er"; credential="p\\"a\\\\ss"; credential-type="password"',
    ]);
  });

  test("empty list produces no values", () => {
    expect(iceServersToLinkHeaders([])).toEqual([]);
    expect(iceServersToLinkHeaders(undefined)).toEqual([]);
  });
});
