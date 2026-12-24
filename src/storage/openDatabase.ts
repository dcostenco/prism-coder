import { createClient, type Client } from "@libsql/client";

/**
 * Opens a local database file. A PRAGMA holds for one connection only, and the library opens a new one after a
 * transaction. After "database is locked" a connection accepts writes that it never commits, so it is replaced before
 * anything else runs on it; the failed call is not repeated. `pragmas` must be settings that need no lock on the file.
 */
export function openDatabase(path: string, pragmas: string[]): Client {
  const client = createClient({ url: `file:${path}` });
  const execute = client.execute.bind(client);
  // The local client does its work before execute() returns, so nobody has to wait for these.
  const setUp = () => { for (const pragma of pragmas) void execute(`PRAGMA ${pragma}`).catch(() => {}); };
  setUp();
  let broken = false;
  const replace = async () => { await client.reconnect(); broken = false; setUp(); };

  let waiting = 0;
  let last: Promise<unknown> = Promise.resolve();
  const done = () => { waiting--; };
  const methods = client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of ["execute", "batch", "migrate", "executeMultiple", "transaction"]) {
    const original = methods[name].bind(client);
    const call = async (args: unknown[]) => {
      try {
        if (broken && !client.closed) await replace();
        const result = await original(...args);
        // The transaction keeps the connection. The next call opens a new one here, with its settings.
        if (name === "transaction") broken = true;
        return result;
      } catch (error) {
        // reconnect() would also reopen a client that was closed in the meantime.
        if (!client.closed && String((error as { code?: unknown }).code).startsWith("SQLITE_BUSY")) {
          broken = true;
          // The caller has to learn of the lock, also if the file cannot be reopened now: the next call tries again.
          await replace().catch(() => {});
        }
        throw error;
      }
    };
    methods[name] = (...args) => {
      // A call on its own runs at once. One made while another is open waits, until a locked connection is replaced.
      const result = waiting++ ? last.then(() => call(args)) : call(args);
      last = result.then(done, done);
      return result;
    };
  }
  return client;
}
