/**
 * In-process fake of a RESP-compatible key-value store, for tests only.
 * Implements the handful of commands SharedChannelStore uses, with key
 * expiry driven by a controllable clock.
 */
import * as net from "net";
import { RespParser, RespValue } from "../resp";

interface Entry {
  value: string;
  expiresAt?: number;
}

export class FakeStoreServer {
  private server: net.Server;
  private sockets = new Set<net.Socket>();
  private data = new Map<string, Entry>();
  private clockOffset = 0;
  /** When set, AUTH must be sent with this password before other commands. */
  password?: string;
  /** When true, commands are read but never answered. */
  stalled = false;
  /**
   * Raw replies that replace the normal handling of a command, by command
   * name (e.g. `{ MGET: ":1\r\n" }`). `*` matches every command but AUTH.
   */
  overrides: Record<string, string> = {};
  /** Count of commands received, by command name. */
  commandCounts: Record<string, number> = {};
  port = 0;

  constructor() {
    this.server = net.createServer((socket) => this.onConnection(socket));
  }

  async start(port = 0): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as net.AddressInfo).port;
    return this.port;
  }

  url(): string {
    return `resp://127.0.0.1:${this.port}`;
  }

  /** Stops accepting and drops every connection. Data is kept. */
  async stop(): Promise<void> {
    this.dropConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Restarts on the same port after stop(). */
  async restart(): Promise<void> {
    this.server = net.createServer((socket) => this.onConnection(socket));
    await this.start(this.port);
  }

  dropConnections(): void {
    for (const s of this.sockets) {
      s.destroy();
    }
    this.sockets.clear();
  }

  /** Moves the fake clock forward, expiring keys. */
  advance(ms: number): void {
    this.clockOffset += ms;
  }

  has(key: string): boolean {
    return this.lookup(key) !== undefined;
  }

  private now(): number {
    return Date.now() + this.clockOffset;
  }

  private lookup(key: string): Entry | undefined {
    const e = this.data.get(key);
    if (e && e.expiresAt !== undefined && e.expiresAt <= this.now()) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }

  private onConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    const parser = new RespParser();
    let authed = this.password === undefined;
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      let cmds: RespValue[];
      try {
        cmds = parser.feed(chunk);
      } catch (e) {
        socket.destroy();
        return;
      }
      for (const cmd of cmds) {
        if (this.stalled) {
          continue;
        }
        const args = (cmd as string[]).map(String);
        const name = args[0].toUpperCase();
        this.commandCounts[name] = (this.commandCounts[name] || 0) + 1;
        if (name === "AUTH") {
          const pw = args[args.length - 1];
          if (this.password !== undefined && pw === this.password) {
            authed = true;
            socket.write("+OK\r\n");
          } else {
            socket.write("-WRONGPASS invalid password\r\n");
          }
          continue;
        }
        const override = this.overrides[name] ?? this.overrides["*"];
        if (override !== undefined) {
          socket.write(override);
          continue;
        }
        if (!authed) {
          socket.write("-NOAUTH Authentication required.\r\n");
          continue;
        }
        socket.write(this.exec(name, args.slice(1)));
      }
    });
  }

  private exec(name: string, a: string[]): string {
    switch (name) {
      case "PING":
        return "+PONG\r\n";
      case "SELECT":
        return "+OK\r\n";
      case "GET":
        return bulk(this.lookup(a[0])?.value);
      case "MGET":
        return `*${a.length}\r\n` + a.map((k) => bulk(this.lookup(k)?.value)).join("");
      case "SET": {
        const [key, value, ...opts] = a;
        const upper = opts.map((o) => o.toUpperCase());
        const exists = this.lookup(key) !== undefined;
        if (upper.includes("NX") && exists) return "$-1\r\n";
        if (upper.includes("XX") && !exists) return "$-1\r\n";
        const px = upper.indexOf("PX");
        const entry: Entry = { value };
        if (px >= 0) entry.expiresAt = this.now() + parseInt(opts[px + 1]);
        this.data.set(key, entry);
        return "+OK\r\n";
      }
      case "PEXPIRE": {
        const e = this.lookup(a[0]);
        if (!e) return ":0\r\n";
        e.expiresAt = this.now() + parseInt(a[1]);
        return ":1\r\n";
      }
      case "PTTL": {
        const e = this.lookup(a[0]);
        if (!e) return ":-2\r\n";
        if (e.expiresAt === undefined) return ":-1\r\n";
        return `:${e.expiresAt - this.now()}\r\n`;
      }
      case "DEL": {
        let n = 0;
        for (const k of a) {
          if (this.lookup(k)) {
            this.data.delete(k);
            n++;
          }
        }
        return `:${n}\r\n`;
      }
      case "SCAN": {
        const cursor = parseInt(a[0]);
        const upper = a.map((o) => o.toUpperCase());
        const mi = upper.indexOf("MATCH");
        const ci = upper.indexOf("COUNT");
        const re = mi >= 0 ? globToRegExp(a[mi + 1]) : /.*/;
        const count = ci >= 0 ? parseInt(a[ci + 1]) : 10;
        const all = Array.from(this.data.keys()).filter((k) => this.lookup(k));
        const page = all.slice(cursor, cursor + count).filter((k) => re.test(k));
        const next = cursor + count >= all.length ? 0 : cursor + count;
        return `*2\r\n${bulk(String(next))}*${page.length}\r\n` + page.map((k) => bulk(k)).join("");
      }
      default:
        return `-ERR unknown command '${name}'\r\n`;
    }
  }
}

function bulk(v: string | undefined): string {
  if (v === undefined) return "$-1\r\n";
  return `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
}

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "\\" && i + 1 < glob.length) {
      re += glob[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (c === "*") {
      re += ".*";
    } else if (c === "?") {
      re += ".";
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`, "s");
}
