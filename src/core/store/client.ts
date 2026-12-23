import { EventEmitter } from "events";
import * as net from "net";
import * as tls from "tls";
import {
  encodeCommand,
  RespError,
  RespParser,
  RespParserLimits,
  RespValue,
} from "./resp";
import { StoreUnavailableError } from "./errors";

export interface KvClientOptions {
  host: string;
  port: number;
  tls?: boolean;
  /** Extra options for tls.connect, e.g. a custom CA. */
  tlsOptions?: tls.ConnectionOptions;
  username?: string;
  password?: string;
  db?: number;
  /** Max time for TCP/TLS connect plus handshake. Default 5000 ms. */
  connectTimeoutMs?: number;
  /** Max time to wait for a reply. Default 5000 ms. */
  commandTimeoutMs?: number;
  /** First reconnect delay. Default 100 ms. */
  minBackoffMs?: number;
  /** Max reconnect delay. Default 10000 ms. */
  maxBackoffMs?: number;
  parserLimits?: RespParserLimits;
}

export interface ParsedStoreUrl {
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  db?: number;
}

const DEFAULT_PORT = 6379;
/** Schemes that always mean TLS, besides the "doubled trailing s" rule. */
const TLS_SCHEMES = new Set(["resps", "tls"]);

/**
 * Parses `<scheme>://[[username]:password@]host[:port][/db]`.
 *
 * TLS is used when the scheme is `resps` or `tls`, or when the scheme ends
 * in a doubled `s` (the store's standard TLS scheme is its plain scheme with
 * one more `s` appended), or when the query has `tls=true`.
 */
export function parseStoreUrl(raw: string): ParsedStoreUrl {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (e) {
    throw new Error("Invalid channel store URL");
  }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!host) {
    throw new Error("Channel store URL has no host");
  }
  const port = url.port ? parseInt(url.port, 10) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("Invalid channel store port");
  }
  const path = url.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  let db: number | undefined;
  if (path !== "") {
    if (!/^[0-9]+$/.test(path)) {
      throw new Error("Invalid channel store database number");
    }
    db = parseInt(path, 10);
  }
  const useTls =
    TLS_SCHEMES.has(scheme) ||
    /ss$/.test(scheme) ||
    url.searchParams.get("tls") === "true";
  return {
    host,
    port,
    tls: useTls,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db,
  };
}

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type State = "idle" | "connecting" | "ready" | "backoff" | "closed";

/**
 * Minimal client for a RESP-speaking key-value store. One connection,
 * pipelined commands matched to replies in FIFO order, AUTH / SELECT on
 * connect and reconnect with exponential backoff.
 *
 * Commands issued while the connection is not ready fail immediately with
 * StoreUnavailableError instead of being queued. Any protocol error, reply
 * timeout or socket error tears the connection down, fails every in-flight
 * command and schedules a reconnect.
 *
 * Events: "ready", "down" (err).
 */
export class KvClient extends EventEmitter {
  private opts: Required<
    Omit<KvClientOptions, "username" | "password" | "db" | "tlsOptions">
  > &
    KvClientOptions;
  private socket?: net.Socket;
  private parser?: RespParser;
  private pending: PendingCommand[] = [];
  private state: State = "idle";
  private backoffMs: number;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;

  constructor(opts: KvClientOptions) {
    super();
    this.opts = {
      tls: false,
      connectTimeoutMs: 5000,
      commandTimeoutMs: 5000,
      minBackoffMs: 100,
      maxBackoffMs: 10000,
      parserLimits: {},
      ...opts,
    };
    this.backoffMs = this.opts.minBackoffMs;
  }

  isReady(): boolean {
    return this.state === "ready";
  }

  connect(): void {
    if (this.state !== "idle" && this.state !== "backoff") {
      return;
    }
    this.state = "connecting";
    const { host, port } = this.opts;
    const socket = this.opts.tls
      ? tls.connect({
          host,
          port,
          servername: net.isIP(host) ? undefined : host,
          ...this.opts.tlsOptions,
        })
      : net.connect({ host, port });
    this.socket = socket;
    this.parser = new RespParser(this.opts.parserLimits);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);

    this.connectTimer = setTimeout(
      () => this.fail(socket, new Error("Connect timeout")),
      this.opts.connectTimeoutMs,
    );
    this.connectTimer.unref?.();

    socket.on(this.opts.tls ? "secureConnect" : "connect", () =>
      this.handshake(socket),
    );
    socket.on("data", (chunk: Buffer) => this.onData(socket, chunk));
    socket.on("error", (err) => this.fail(socket, err));
    socket.on("close", () =>
      this.fail(socket, new Error("Connection closed")),
    );
  }

  /** Resolves when ready, rejects after timeoutMs. */
  waitUntilReady(timeoutMs = 5000): Promise<void> {
    if (this.isReady()) {
      return Promise.resolve();
    }
    this.connect();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off("ready", onReady);
        reject(new StoreUnavailableError("Timed out waiting for channel store"));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this.once("ready", onReady);
    });
  }

  command(args: (string | number)[]): Promise<RespValue> {
    if (this.state !== "ready" || !this.socket) {
      return Promise.reject(new StoreUnavailableError());
    }
    return this.send(this.socket, args);
  }

  async close(): Promise<void> {
    this.state = "closed";
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.teardown(new StoreUnavailableError("Client closed"));
  }

  private send(socket: net.Socket, args: (string | number)[]): Promise<RespValue> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(socket, new Error("Command timeout")),
        this.opts.commandTimeoutMs,
      );
      timer.unref?.();
      this.pending.push({ resolve, reject, timer });
      socket.write(encodeCommand(args));
    });
  }

  private async handshake(socket: net.Socket): Promise<void> {
    try {
      const steps: (string | number)[][] = [];
      if (this.opts.password !== undefined) {
        steps.push(
          this.opts.username
            ? ["AUTH", this.opts.username, this.opts.password]
            : ["AUTH", this.opts.password],
        );
      }
      if (this.opts.db !== undefined && this.opts.db !== 0) {
        steps.push(["SELECT", this.opts.db]);
      }
      steps.push(["PING"]);
      for (const step of steps) {
        const reply = await this.send(socket, step);
        if (reply instanceof RespError) {
          throw new Error(`Channel store handshake failed: ${reply.message}`);
        }
      }
      if (socket !== this.socket || this.state !== "connecting") {
        return;
      }
      clearTimeout(this.connectTimer);
      this.state = "ready";
      this.backoffMs = this.opts.minBackoffMs;
      console.log(JSON.stringify({ event: "channel_store_connected" }));
      this.emit("ready");
    } catch (e) {
      this.fail(socket, e as Error);
    }
  }

  private onData(socket: net.Socket, chunk: Buffer): void {
    if (socket !== this.socket || !this.parser) {
      return;
    }
    let replies: RespValue[];
    try {
      replies = this.parser.feed(chunk);
    } catch (e) {
      this.fail(socket, e as Error);
      return;
    }
    for (const reply of replies) {
      const cmd = this.pending.shift();
      if (!cmd) {
        this.fail(socket, new Error("Unexpected reply from channel store"));
        return;
      }
      clearTimeout(cmd.timer);
      cmd.resolve(reply);
    }
  }

  /** Connection failure: tear down and schedule a reconnect. */
  private fail(socket: net.Socket, err: Error): void {
    if (socket !== this.socket) {
      return;
    }
    const wasReady = this.state === "ready";
    this.teardown(new StoreUnavailableError(err.message));
    if (this.state === "closed") {
      return;
    }
    console.error(
      JSON.stringify({
        event: "channel_store_down",
        error: err.message,
        retryInMs: this.backoffMs,
      }),
    );
    if (wasReady) {
      this.emit("down", err);
    }
    this.state = "backoff";
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, this.backoffMs);
    this.reconnectTimer.unref?.();
    this.backoffMs = Math.min(this.backoffMs * 2, this.opts.maxBackoffMs);
  }

  private teardown(err: Error): void {
    clearTimeout(this.connectTimer);
    const socket = this.socket;
    this.socket = undefined;
    this.parser = undefined;
    if (socket) {
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.destroy();
    }
    const pending = this.pending;
    this.pending = [];
    for (const cmd of pending) {
      clearTimeout(cmd.timer);
      cmd.reject(err);
    }
  }
}
