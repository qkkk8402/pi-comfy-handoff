import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { StrataProcess } from '../src/strata-process.js';
import type { LlamaRouterClient } from '../src/llama.js';
import type { ManagedStrataConfig, ModelState } from '../src/types.js';

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('could not allocate port');
  const port = address.port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

function config(args: string[], startupTimeoutMs = 2_000): ManagedStrataConfig {
  return { processManagement: 'managed', command: process.execPath, cwd: process.cwd(), defaultModel: 'model-a', startupTimeoutMs, stopTimeoutMs: 500, models: { 'model-a': { args } } };
}

function client(url: string): LlamaRouterClient {
  return { async listModels(): Promise<ModelState[]> {
    const response = await fetch(`${url}/health`);
    if (!response.ok) throw new Error('not ready');
    return [{ name: (await response.json() as { model: string }).model, status: 'unloaded' }];
  }, async verifyStrataLifecycle() {} } as unknown as LlamaRouterClient;
}

test('managed Strata starts, verifies its model and stops its owned process', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const program = `const http=require('node:http');http.createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({model:process.argv[1]}))}).listen(${port},'127.0.0.1')`;
  const strata = new StrataProcess(config(['-e', program, 'model-a']), url, client(url));
  await strata.start('model-a');
  assert.equal(strata.currentModel, 'model-a');
  await strata.stop();
  assert.equal(strata.currentModel, undefined);
  await assert.rejects(fetch(`${url}/health`));
});

test('managed Strata refuses to start when a foreign process owns the port', async () => {
  const server: Server = createServer((_request, response) => response.end('foreign'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('could not get port');
  const url = `http://127.0.0.1:${address.port}`;
  const strata = new StrataProcess(config(['-e', 'process.exit(99)']), url, client(url));
  await assert.rejects(strata.start('model-a'), /already listening/);
  assert.equal(strata.currentModel, undefined);
  await new Promise<void>(resolve => server.close(() => resolve()));
});

test('managed Strata startup timeout cleans up the process', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const strata = new StrataProcess(config(['-e', 'setInterval(()=>{},1000)'], 100), url, client(url));
  await assert.rejects(strata.start('model-a'), /did not report model/);
  assert.equal(strata.currentModel, undefined);
});

test('missing executable and premature exit fail without waiting for the startup timeout', async () => {
  const url = `http://127.0.0.1:${await freePort()}`;
  const missing = new StrataProcess({ ...config([]), command: './missing-strata-command' }, url, client(url));
  await assert.rejects(missing.start('model-a'), /ENOENT/);
  const early = new StrataProcess(config(['-e', 'process.exit(7)']), url, client(url));
  await assert.rejects(early.start('model-a'), /exited before readiness/);
  assert.equal(early.currentModel, undefined);
});

test('a mismatched model is stopped and a corrected profile can reuse the port', async () => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const program = `
    require('node:http').createServer((req, res) => {
      res.end(JSON.stringify({ model: process.argv[1], pid: process.pid }));
    }).listen(${port}, '127.0.0.1');
  `;
  const settings = config(['-e', program, 'model-a']);
  settings.models.bad = { args: ['-e', program, 'wrong'] };
  const strata = new StrataProcess(settings, url, client(url));
  try {
    await assert.rejects(strata.start('bad'), /received wrong/);
    assert.equal(strata.currentModel, undefined);
    await strata.start('model-a');
    const pid = async () => (await (await fetch(url + '/health')).json()).pid;
    const original = await pid();
    await strata.start('model-a');
    assert.equal(await pid(), original);
  } finally { await strata.stop(); }
});
