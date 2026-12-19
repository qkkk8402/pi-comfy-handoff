import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createManager } from '../src/manager.js';
import { parseManagerConfig } from '../src/manager-config.js';
import type { ComfyClient } from '../src/comfy.js';
import type { LlamaRouterClient } from '../src/llama.js';

// A process restart must never turn a persisted job into another submission.
test('host restart blocks inference and model changes until the persisted job is recovered', async () => {
  await mkdir('work', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'host-restart-'));
  const config = { ...parseManagerConfig({ stateDir: cwd, timeouts: { pollMs: 1 } }, cwd, {}), listenPort: 0 };
  let submitted = 0; let loaded = false; const operations: string[] = [];
  const workflow = { '1': { class_type: 'Fixture', inputs: {} } };
  await writeFile(join(cwd, 'runner-state.json'), JSON.stringify({
    version: 1, id: 'persisted-job', phase: 'generating', state: 'running', model: 'fixture', completed: [],
    updatedAt: Date.now(), comfyuiUrl: config.comfyuiUrl, llamaServerUrl: config.llamaServerUrl,
    snapshot: [{ name: 'fixture', status: 'loaded' }], workflows: [workflow], index: 0, promptId: 'existing-prompt',
  }));
  const manager = createManager(config, {
    comfy: {
      async queue() { return { running: [], pending: [] }; },
      async submit() { submitted++; return 'unexpected'; },
      async wait(promptId: string) { operations.push('wait'); return { promptId, outputs: [] }; },
      async free() { operations.push('free'); }, async cancel() {},
    } as unknown as ComfyClient,
    llama: {
      async listModels() { return [{ name: 'fixture', status: loaded ? 'loaded' : 'unloaded' }]; },
      async load() { loaded = true; operations.push('load'); }, async unload() { loaded = false; },
    } as unknown as LlamaRouterClient,
    vram: {
      async read() { return { source: 'amdgpu', device: 'fixture', totalMiB: 24000, usedMiB: 1000, freeMiB: 23000 }; },
      async waitForRelease() { operations.push('memory'); return { source: 'amdgpu', device: 'fixture', totalMiB: 24000, usedMiB: 1000, freeMiB: 23000 }; },
    },
    fetchImpl: async () => new Response(JSON.stringify({ models_autoload: false }), { status: 200 }),
  });
  try {
    await manager.start();
    const address = manager.server.address(); assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await (await fetch(base + '/status')).json()).state, 'recovery_required');
    assert.equal((await post('/llama/v1/chat/completions', {})).status, 503);
    assert.equal((await post('/llama/models/load', { model: 'fixture' })).status, 409);
    assert.equal(loaded, false);
    assert.equal((await post('/cancel', { id: 'another-job' })).status, 409);
    assert.equal((await post('/recover', { id: 'another-job' })).status, 409);
    assert.equal((await post('/recover', { id: 'persisted-job' })).status, 202);
    let state;
    for (let i = 0; i < 100; i++) {
      state = await (await fetch(base + '/status')).json();
      if (state.state === 'complete') break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(state.state, 'complete');
    assert.equal(submitted, 0);
    assert.equal(loaded, true);
    assert.deepEqual(operations, ['wait', 'free', 'memory', 'load']);
    const stored = JSON.parse(await readFile(join(cwd, 'runner-state.json'), 'utf8'));
    assert.equal(stored.state, 'complete');
  } finally { await manager.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('standalone cancellation of a recovered prompt reopens inference after cleanup', async () => {
  await mkdir('work', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'host-cancel-recovery-'));
  const config = { ...parseManagerConfig({ stateDir: cwd, timeouts: { pollMs: 1 } }, cwd, {}), listenPort: 0 };
  let running = true;
  let loaded = false;
  await writeFile(join(cwd, 'runner-state.json'), JSON.stringify({
    version: 1, id: 'cancel-job', phase: 'recovery_required', state: 'recovery_required', model: 'fixture', completed: [],
    updatedAt: Date.now(), comfyuiUrl: config.comfyuiUrl, llamaServerUrl: config.llamaServerUrl,
    snapshot: [{ name: 'fixture', status: 'loaded' }], workflows: [{ '1': { class_type: 'Fixture', inputs: {} } }],
    index: 0, promptId: 'active-prompt',
  }));
  const manager = createManager(config, {
    verifyAutoload: false,
    fetchImpl: async url => String(url).endsWith('/props')
      ? new Response('{"models_autoload":false}', { status: 200 })
      : new Response('{}', { status: 200 }),
    comfy: {
      async queue() { return { running: running ? ['active-prompt'] : [], pending: [] }; },
      async cancel() { running = false; }, async free() {},
    } as unknown as ComfyClient,
    llama: {
      async listModels() { return [{ name: 'fixture', status: loaded ? 'loaded' : 'unloaded' }]; },
      async load() { loaded = true; }, async unload() { loaded = false; },
    } as unknown as LlamaRouterClient,
    vram: {
      async read() { return { source: 'amdgpu', device: 'fixture', totalMiB: 24000, usedMiB: 1000, freeMiB: 23000 }; },
      async waitForRelease() { return { source: 'amdgpu', device: 'fixture', totalMiB: 24000, usedMiB: 1000, freeMiB: 23000 }; },
    },
  });
  try {
    await manager.start();
    const address = manager.server.address(); assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    assert.equal((await fetch(`${base}/llama/v1/chat/completions`, { method: 'POST', body: '{}' })).status, 503);
    assert.equal((await fetch(`${base}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'cancel-job' }) })).status, 202);
    let state: any;
    for (let i = 0; i < 100; i++) {
      state = await (await fetch(`${base}/status`)).json();
      if (state.state === 'cancelled' && state.managerPhase === 'llm_ready') break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(state.state, 'cancelled');
    assert.equal(state.managerPhase, 'llm_ready');
    assert.equal(loaded, true);
    assert.equal((await fetch(`${base}/llama/v1/chat/completions`, { method: 'POST', body: '{}' })).status, 200);
  } finally { await manager.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('managed Strata starts the interrupted model instead of the default for recovery', async () => {
  await mkdir('work', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'managed-restart-'));
  const { createServer } = await import('node:net');
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address(); assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const program = `
    let loaded = false;
    require('node:http').createServer((req, res) => {
      if (req.url === '/v1/load') loaded = true;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({service:'strata', auto_load:true, model:process.argv[1], loaded}));
    }).listen(${address.port}, '127.0.0.1');
  `;
  const config = parseManagerConfig({
    stateDir: cwd, llmBackend: 'strata', llamaServerUrl: `http://127.0.0.1:${address.port}`,
    logLevel: 'silent', timeouts: { pollMs: 5 },
    strata: {
      processManagement: 'managed', command: process.execPath, defaultModel: 'a',
      args: ['-e', program], startupTimeoutMs: 5000, stopTimeoutMs: 1000,
      models: { a: { args: ['a'] }, b: { args: ['b'] } },
    },
  }, cwd, {});
  await writeFile(join(cwd, 'runner-state.json'), JSON.stringify({
    version: 1, id: 'interrupted', phase: 'generating', state: 'running', model: 'b', completed: [],
    updatedAt: Date.now(), comfyuiUrl: config.comfyuiUrl, llamaServerUrl: config.llamaServerUrl,
    snapshot: [{ name: 'b', status: 'loaded' }], workflows: [{ '1': { class_type: 'Fixture', inputs: {} } }],
    index: 0, promptId: 'existing',
  }));
  const manager = createManager({ ...config, listenPort: 0 }, {
    comfy: {
      async queue() { return { running: [], pending: [] }; },
      async wait(promptId: string) { return { promptId, outputs: [] }; },
      async free() {},
    } as unknown as ComfyClient,
    vram: { async read() { return undefined; }, async waitForRelease() { throw new Error('unexpected'); } },
  });
  try {
    await manager.start();
    const bound = manager.server.address(); assert.ok(bound && typeof bound !== 'string');
    const base = `http://127.0.0.1:${bound.port}`;
    const health = async () => (await fetch(config.llamaServerUrl + '/health')).json();
    assert.equal((await health()).model, 'b');
    assert.equal((await health()).loaded, false);
    const response = await fetch(base + '/recover', { method: 'POST', body: JSON.stringify({ id: 'interrupted' }) });
    assert.equal(response.status, 202);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await (await fetch(base + '/status')).json()).state !== 'complete') {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal((await health()).loaded, true);
    assert.equal((await (await fetch(base + '/status')).json()).state, 'complete');
  } finally { await manager.close(); await rm(cwd, { recursive: true, force: true }); }
});
