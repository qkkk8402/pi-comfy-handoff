import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createManager } from '../src/manager.js';
import { parseManagerConfig } from '../src/manager-config.js';
import type { ComfyClient } from '../src/comfy.js';

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (done(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for managed model operation');
}

test('first inference connects an unloaded managed model and later requests cannot switch it', async () => {
  await mkdir('work', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'managed-routing-'));
  const port = await freePort();
  const events: string[] = [];
  const child = `
    const http = require('node:http');
    const model = process.argv[1];
    let loaded = false;
    http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      res.setHeader('content-type', 'application/json');
      if (req.url === '/health') return res.end(JSON.stringify({ service: 'strata', model, loaded }));
      if (req.url === '/v1/status') return res.end(JSON.stringify({ service: 'strata', auto_load: true }));
      if (req.url === '/v1/load') { loaded = true; return res.end('{"success":true}'); }
      if (req.url === '/v1/unload') { loaded = false; return res.end('{"success":true}'); }
      if (req.url === '/v1/chat/completions') return res.end(JSON.stringify({ model, request: JSON.parse(body) }));
      res.statusCode = 404; res.end('{}');
    }).listen(${port}, '127.0.0.1');
  `;
  const config = parseManagerConfig({
    stateDir: cwd, llmBackend: 'strata', llamaServerUrl: `http://127.0.0.1:${port}`,
    logLevel: 'silent', listenHost: '127.0.0.1',
    timeouts: { requestMs: 1_000, modelMs: 2_000, pollMs: 5, settleMs: 100 },
    strata: {
      processManagement: 'managed', command: process.execPath, cwd,
      defaultModel: 'a', startupTimeoutMs: 2_000, stopTimeoutMs: 500,
      args: ['-e'],
      presets: { server: [child] },
      profiles: { second: ['b'] },
      models: {
        a: { preset: 'server', args: ['a'] },
        b: { preset: 'server', profile: 'second' },
        broken: { args: ['process.exit(1)'] },
      },
    },
  }, cwd, {});
  const comfy = {
    async queue() { return { running: [], pending: [] }; },
    async free() { events.push('comfy-free'); },
   } as unknown as ComfyClient;
  const sample = { source: 'nvidia' as const, device: '0', totalMiB: 1000, usedMiB: 100, freeMiB: 900 };
  const manager = createManager({ ...config, listenPort: 0 }, {
    comfy,
    vram: {
      async read() { return sample; },
      async waitForRelease() { events.push('vram-ready'); return sample; },
    },
  });
  try {
    await manager.start();
    const address = manager.server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;

    const connect = (modelId: string) => fetch(`${base}/connect`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelId }),
    });
    // The default profile is configured but not loaded. A first request for a
    // different configured profile should perform the normal Comfy/VRAM handoff.
    const inferB = () => fetch(`${base}/llama/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'b', messages: [] }),
    });
    const initialResponses = await Promise.all([inferB(), inferB()]);
    assert.deepEqual(initialResponses.map(response => response.status), [200, 200]);
    assert.deepEqual(await Promise.all(initialResponses.map(async response => (await response.json() as { model: string }).model)), ['b', 'b']);
    assert.deepEqual(events, ['comfy-free', 'vram-ready']);
    assert.equal((await connect('a')).status, 200);
    events.length = 0;

    const catalog = await (await fetch(`${base}/llama/v1/models`)).json() as { data: Array<{ id: string; status: { value: string } }> };
    assert.deepEqual(catalog.data.map(row => row.id), ['a', 'b', 'broken']);
    assert.deepEqual(catalog.data.map(row => row.status.value), ['loaded', 'unloaded', 'unloaded']);

    const wrongModel = await fetch(`${base}/llama/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'b', messages: [] }),
    });
    assert.equal(wrongModel.status, 409);
    assert.deepEqual(events, [], 'a request for another model must not trigger a switch');

    const switchResponse = await fetch(`${base}/llama/models/load`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'b' }),
    });
    assert.equal(switchResponse.status, 202);
    const status = await waitFor(async () => await (await fetch(`${base}/status`)).json() as any,
      value => value.modelOperation?.state === 'complete');
    assert.equal(status.modelOperation.model, 'b');
    assert.deepEqual(events, ['comfy-free', 'vram-ready']);

    const selected = await (await fetch(`${base}/llama/models`)).json() as { data: Array<{ id: string; status: { value: string } }> };
    assert.deepEqual(selected.data.map(row => row.status.value), ['unloaded', 'loaded', 'unloaded']);
    const inference = await fetch(`${base}/llama/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'b', messages: [] }),
    });
    assert.equal(inference.status, 200);
    assert.equal((await inference.json() as { model: string }).model, 'b');

    const unload = await fetch(`${base}/llama/models/unload`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'b' }),
    });
    assert.ok([200, 202].includes(unload.status));
    await waitFor(async () => await (await fetch(`${base}/status`)).json() as any,
      value => value.modelOperation?.state === 'complete');
    const afterManualUnload = await inferB();
    assert.equal(afterManualUnload.status, 503);
    const catalogAfterUnload = await (await fetch(`${base}/llama/v1/models`)).json() as { data: Array<{ id: string; status: { value: string } }> };
    assert.equal(catalogAfterUnload.data.find(row => row.id === 'b')?.status.value, 'unloaded');

    assert.equal((await connect('unknown')).status, 400);
    assert.equal((await connect('broken')).status, 502);
    const offline = await (await fetch(`${base}/llama/v1/models`)).json();
    assert.deepEqual(offline.data.map((row: { id: string }) => row.id), ['a', 'b', 'broken']);
    assert.equal((await connect('a')).status, 200);
    const restored = await (await fetch(`${base}/llama/health`)).json();
    assert.equal(restored.model, 'a');
    assert.equal(restored.loaded, true);
  } finally {
    await manager.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
