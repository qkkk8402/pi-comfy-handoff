import { Readable } from 'node:stream';
import type { ManagerServer } from '../src/manager.js';

/** Run the manager's normal startup and HTTP handlers without binding a port. */
export async function startInProcess({ server, start }: ManagerServer): Promise<typeof fetch> {
  server.listen = () => {
    queueMicrotask(() => server.emit('listening'));
    return server;
  };
  await start();
  return async (url, init = {}) => new Promise<Response>(resolve => {
    const req = Object.assign(Readable.from([String(init.body ?? '')]), {
      method: init.method ?? 'GET', url: String(url), headers: Object.fromEntries(new Headers(init.headers)),
    });
    const chunks: Buffer[] = [];
    server.emit('request', req, {
      statusCode: 200,
      writeHead(code: number) { this.statusCode = code; },
      write(chunk: Buffer) { chunks.push(Buffer.from(chunk)); return true; },
      end(data?: string) {
        if (data) chunks.push(Buffer.from(data));
        resolve(new Response(Buffer.concat(chunks), { status: this.statusCode }));
      },
    });
  });
}
