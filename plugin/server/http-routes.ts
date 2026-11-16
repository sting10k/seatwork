import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** The room's loopback server: plain POST routes at `/<name>/<token>`, which the room's hooks call from a seat's shell. */

/** A route's handler: the body and the request's query and headers in, the answer's type and text out. */
export type Route = (
  body: string,
  request: { query: URLSearchParams; header(name: string): string | undefined },
) => Promise<{ type: string; text: string }>;

const MAX_BODY = 4 * 1024 * 1024;

/** A request's body as text, joined as bytes so a letter split between two chunks stays one; past the cap, or if the client goes away first, it is answered 413 and null is returned. */
async function bodyOf(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      if ((size += chunk.length) > MAX_BODY) throw new RangeError("body past the cap");
      chunks.push(chunk);
    }
  } catch {
    res.writeHead(413).end();
    req.destroy();
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The server's bearer token, made once and kept, so an address a seat was given holds across the room's restarts. */
export function serverToken(file: string): string {
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) return existing;
  }
  const token = randomBytes(18).toString("base64url");
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}

/** Answers POSTs to `/<name>/<token>` on 127.0.0.1, one handler per name. */
export class RouteServer {
  private server: Server | null = null;
  private readonly routes = new Map<string, Route>();

  constructor(private readonly token: string) {}

  /** Answers POSTs to `/<name>/<token>`. */
  route(name: string, handler: Route): void {
    this.routes.set(name, handler);
  }

  routeUrl(port: number, name: string): string {
    return `http://127.0.0.1:${port}/${name}/${this.token}`;
  }

  /** Listens on 127.0.0.1:port (0 = random) and resolves the bound port; a request that fails where nothing caught it ends in a 500, never as an unhandled rejection. */
  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) =>
        this.handle(req, res).catch((error) => {
          console.error("seatwork: a request to the room's server failed", error);
          if (!res.headersSent) res.writeHead(500);
          res.end();
        }),
      );
      server.on("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const address = server.address();
        this.server = server;
        resolve(typeof address === "object" && address ? address.port : port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
      this.server = null;
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const plain = /^\/([a-z]+)\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
    const route = plain ? this.routes.get(plain[1]) : undefined;
    if (!plain || !route || plain[2] !== this.token || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const body = await bodyOf(req, res);
    if (body === null) return;
    try {
      const answer = await route(body, {
        query: url.searchParams,
        header: (header) => [req.headers[header.toLowerCase()]].flat()[0],
      });
      res.writeHead(200, { "Content-Type": answer.type }).end(answer.text);
    } catch (error) {
      console.error(`seatwork: /${plain[1]} failed`, error);
      res.writeHead(500).end();
    }
  }
}
