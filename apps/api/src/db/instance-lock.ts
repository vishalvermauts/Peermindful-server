import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";
import { resolve } from "node:path";

/*
 * PGlite lets one process use a data directory; two would corrupt it. Holding a local socket named after the directory
 * enforces that, and the operating system releases it when the process dies, so there is no stale lock to clear.
 * Linux: an abstract socket. Windows: a named pipe.
 */
export async function lockDataDir(dir: string): Promise<() => Promise<void>> {
  const id = createHash("sha256").update(resolve(dir)).digest("hex").slice(0, 32);
  const name = process.platform === "win32" ? `\\\\.\\pipe\\peermindful-db-${id}` : `\0peermindful-db-${id}`;
  const server: Server = createServer((socket) => socket.destroy());
  await new Promise<void>((ok, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) =>
      fail(e.code === "EADDRINUSE" ? new Error("another process is using DATABASE_DIR: stop it first (one instance only)") : e),
    );
    server.listen(name, () => ok());
  });
  server.unref();
  return () => new Promise<void>((ok) => server.close(() => ok()));
}
