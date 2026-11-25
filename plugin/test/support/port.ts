import { execFileSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";

/** The ports Node's fetch refuses before it connects: the Fetch standard's bad ports (fetch.spec.whatwg.org/#port-blocking, Node's undici `badPorts`), port 0 left out as no system hands it out. */
export const BAD_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** A loopback port the system holds for this process until it is let go. */
export interface HeldPort {
  port: number;
  close(): Promise<void>;
}

/** A free loopback port as the system hands one out. */
const systemPort = (): Promise<HeldPort> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((closed) => server.close(() => closed())),
      }),
    );
  });

/** A loopback port free now that Node's fetch reaches, from `offer`: one on BAD_PORTS is held while the next is asked for, so it is not handed back, and all are let go at the end; another process may still take the port between its release here and the listen it is chosen for. */
export async function fetchablePort(offer: () => Promise<HeldPort> = systemPort): Promise<number> {
  const refused: HeldPort[] = [];
  try {
    for (;;) {
      const held = await offer();
      if (!BAD_PORTS.has(held.port)) {
        await held.close();
        return held.port;
      }
      refused.push(held);
    }
  } finally {
    await Promise.all(refused.map((held) => held.close()));
  }
}

/** fetchablePort chosen at once, in a child process of its own that lets every port go as it ends: for a hook that must not wait, since Node starts a file's next root `before` without waiting on one that awaits. */
export function fetchablePortNow(): number {
  const script = `require(${JSON.stringify(__filename)}).fetchablePort().then((port) => process.stdout.write(String(port)))`;
  const printed = execFileSync(process.execPath, ["--require", join(__dirname, "..", "register.cjs"), "-e", script], {
    encoding: "utf8",
    timeout: 30_000,
  });
  const port = Number(printed);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`no port was chosen: ${printed.slice(0, 80)}`);
  return port;
}
