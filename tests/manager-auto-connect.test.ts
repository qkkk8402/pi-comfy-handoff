import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createManager } from '../src/manager.js';
import { parseManagerConfig } from '../src/manager-config.js';
import type { LlamaAdapter, ModelState } from '../src/types.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function response() {
  let body = '';
  let resolve!: () => void;
  const ended = new Promise<void>(done => { resolve = done; });
  const value: any = {
    statusCode: 200, headersSent: false, destroyed: false, writableEnded: false,
    writeHead(statusCode: number) { value.statusCode = statusCode; value.headersSent = true; },
    write(chunk: Buffer | string) { body += chunk.toString(); return true; },
    end(chunk?: Buffer | string) { if (chunk) body += chunk.toString(); value.writableEnded = true; resolve(); },
    result: async () => { await ended; return { status: value.statusCode, body }; },
  };
  return value;
}

async function request(manager: ReturnType<typeof createManager>, path: string, body: unknown) {
  const req: any = Readable.from([JSON.stringify(body)]);
  req.url = path; req.method = 'POST'; req.headers = { 'content-type': 'application/json' };
  const res = response();
  manager.server.emit('request', req, res);
  return res.result();
}

for (const backend of ['llama.cpp', 'strata'] as const) {
  test(`${backend} auto-connects one initial model for concurrent inference`, async () => {
    const models: ModelState[] = [{ name: 'model-a', status: 'unloaded' }, { name: 'model-b', status: 'unloaded' }];
    const forwarded: string[] = [];
    const loadStarted = deferred(); const finishLoad = deferred();
    let loads = 0;
    const llama: LlamaAdapter & { verifyStrataLifecycle?: () => Promise<void> } = {
      async listModels() { return models.map(model => ({ ...model })); },
      async load(name) {
        loads++; loadStarted.resolve(); await finishLoad.promise;
        for (const model of models) model.status = model.name === name ? 'loaded' : 'unloaded';
      },
      async unload(name) { const model = models.find(row => row.name === name); if (model) model.status = 'unloaded'; },
      async verifyStrataLifecycle() {},
    };
    const config = parseManagerConfig({
      llmBackend: backend, stateDir: `./work/auto-connect-${backend}`, llamaServerUrl: 'http://fixture.invalid',
      logLevel: 'silent', timeouts: { requestMs: 500, modelMs: 1_000, pollMs: 5, settleMs: 20 },
    }, process.cwd(), {});
    const manager = createManager({ ...config, listenPort: 0 }, {
      llama: llama as any,
      verifyAutoload: false,
      fetchImpl: async (input, init) => {
        if (String(input).endsWith('/props')) return Response.json({ models_autoload: false });
        forwarded.push(String(init?.body));
        return Response.json({ model: 'model-a', choices: [] });
      },
      comfy: { async queue() { return { running: [], pending: [] }; }, async free() {} } as any,
      vram: { async read() { return undefined as any; }, async waitForRelease() { return undefined as any; } },
    });
    const server = manager.server as any;
    const oldListen = server.listen; const oldAddress = server.address;
    server.listen = function () { process.nextTick(() => server.emit('listening')); return server; };
    server.address = () => ({ port: 1, address: '127.0.0.1', family: 'IPv4' });
    try {
      await manager.start();
      const first = request(manager, '/llama/v1/chat/completions', { model: 'model-a', messages: [] });
      await loadStarted.promise;
      const sameModel = request(manager, '/llama/v1/chat/completions', { model: 'model-a', messages: [] });
      const otherModel = request(manager, '/llama/v1/chat/completions', { model: 'model-b', messages: [] });
      assert.equal((await otherModel).status, 409);
      assert.deepEqual(forwarded, []);
      finishLoad.resolve();
      const [one, joined, other] = await Promise.all([first, sameModel, otherModel]);
      assert.deepEqual([one.status, joined.status], [200, 200]);
      assert.ok([409, 503].includes(other.status), `other-model request was unexpectedly accepted: ${other.status}`);
      assert.equal(loads, 1, 'same-model inference must share one connection operation');
      const original = JSON.stringify({ model: 'model-a', messages: [] });
      assert.deepEqual(forwarded, [original, original]);
      assert.equal((await request(manager, '/llama/models/unload', { model: 'model-a' })).status, 200);
      assert.equal((await request(manager, '/llama/completion', { model: 'model-a', prompt: 'test' })).status, 503);
      assert.equal(loads, 1);

    } finally {
      finishLoad.resolve();
      await manager.close();
      server.listen = oldListen; server.address = oldAddress;
    }
  });

  test(`${backend} does not retry a failed initial automatic connection`, async () => {
    const models: ModelState[] = [{ name: 'model-a', status: 'unloaded' }];
    let loads = 0;
    const llama: LlamaAdapter & { verifyStrataLifecycle?: () => Promise<void> } = {
      async listModels() { return models.map(model => ({ ...model })); },
      async load() { loads++; throw new Error('fixture load failure'); },
      async unload() {}, async verifyStrataLifecycle() {},
    };
    const config = parseManagerConfig({ llmBackend: backend, stateDir: `./work/auto-connect-failure-${backend}`, llamaServerUrl: 'http://fixture.invalid', logLevel: 'silent' }, process.cwd(), {});
    const manager = createManager({ ...config, listenPort: 0 }, {
      llama: llama as any, verifyAutoload: false,
      fetchImpl: async () => new Response('{"models_autoload":false}'),
      comfy: { async queue() { return { running: [], pending: [] }; }, async free() {} } as any,
      vram: { async read() { return undefined as any; }, async waitForRelease() { return undefined as any; } },
    });
    const server = manager.server as any;
    const oldListen = server.listen; const oldAddress = server.address;
    server.listen = function () { process.nextTick(() => server.emit('listening')); return server; };
    server.address = () => ({ port: 1, address: '127.0.0.1', family: 'IPv4' });
    try {
      await manager.start();
      const failed = await request(manager, '/llama/v1/chat/completions', { model: 'model-a', messages: [] });
      const retry = await request(manager, '/llama/v1/chat/completions', { model: 'model-a', messages: [] });
      assert.equal(failed.status, 502);
      assert.equal(retry.status, 503);
      assert.equal(loads, 1);
    } finally {
      await manager.close(); server.listen = oldListen; server.address = oldAddress;
    }
  });
}
