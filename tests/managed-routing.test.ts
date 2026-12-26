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

test('first inference connects an unloaded managed Strata model and opt-out blocks later switches', async () => {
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
      if (req.url === '/v1/load' && model === 'broken') process.exit(139);
      if (req.url === '/v1/load') { loaded = true; return res.end('{"success":true}'); }
      if (req.url === '/v1/unload') { loaded = false; return res.end('{"success":true}'); }
      if (req.url === '/v1/chat/completions') return res.end(JSON.stringify({ model, request: JSON.parse(body) }));
      res.statusCode = 404; res.end('{}');
    }).listen(${port}, '127.0.0.1');
  `;
  const config = parseManagerConfig({
    stateDir: cwd, llmBackend: 'strata', llamaServerUrl: `http://127.0.0.1:${port}`,
    logLevel: 'silent', listenHost: '127.0.0.1', autoSwitchModels: false,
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
        broken: { preset: 'server', args: ['broken'] },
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
    assert.match(await wrongModel.text(), /Loaded model: a.*switch b/);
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

    const failedLoad = await fetch(base + '/llama/models/load', {
      method: 'POST', body: JSON.stringify({ model: 'broken' }),
    });
    assert.equal(failedLoad.status, 202);
    const rollback = await waitFor(async () => await (await fetch(base + '/status')).json() as any,
      state => state.modelOperation?.state === 'failed');
    assert.equal(rollback.modelOperation.restoredModel, 'b');
    assert.equal(rollback.modelOperation.phase, 'previous_model_restored');
    assert.equal(rollback.autoSwitchModels, false);
    assert.ok(rollback.ram.totalMiB > 0 && rollback.ram.freeMiB >= 0);
    assert.equal((await inferB()).status, 200);

    // Process exits while /v1/load is in flight, after the health probe.
    const crashed = await connect('broken');
    assert.equal(crashed.status, 502);
    assert.match(await crashed.text(), /Restored previous model b/);
    assert.equal((await inferB()).status, 200);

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

test('named models switch protocols on one port and restart a direct server after offload', async () => {
  await mkdir('work', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), 'work', 'managed-backends-'));
  const port = await freePort();
  const upstream = `http://127.0.0.1:${port}`;
  const child = `
    const http = require('node:http');
    const [backend, model] = process.argv.slice(1);
    let loaded = backend === 'openai';
    http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const json = value => res.end(JSON.stringify(value));
      res.setHeader('content-type', 'application/json');
      if (backend === 'llama.cpp' && req.url === '/props?model=native-citri&autoload=false') return json({ chat_template: 'test-template' });
      if (backend === 'llama.cpp' && req.url === '/props') return json({ models_autoload: false });
      if (backend === 'llama.cpp' && req.url === '/models') {
        return json({ data: [{ id: model, status: { value: loaded ? 'loaded' : 'unloaded' } }] });
      }
      if (backend === 'strata' && req.url === '/health') return json({ service: 'strata', model, loaded });
      if (backend === 'strata' && req.url === '/v1/status') return json({ service: 'strata', auto_load: true });
      if (backend === 'openai' && req.url === '/v1/models') return json({ data: [{ id: model }] });
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      if (body.model !== model) { res.statusCode = 400; return json({ error: 'wrong native model' }); }
      if (backend !== 'openai' && ['/models/load', '/v1/load', '/models/unload', '/v1/unload'].includes(req.url)) {
        loaded = !req.url.endsWith('/unload'); return json({ success: true });
      }
      if (loaded && req.url === '/v1/chat/completions') return json({ backend, model, marker: process.env.TEST_PRESET });
      res.statusCode = 404; json({});
    }).listen(${port}, '127.0.0.1');
  `;
  const preset = (backend: string, native: string) => ({
    backend, model: native, command: process.execPath, args: ['-e', child, backend, native],
    env: { TEST_PRESET: backend },
  });
  const config = parseManagerConfig({
    stateDir: cwd, llamaServerUrl: upstream, logLevel: 'debug',
    timeouts: { requestMs: 1_000, modelMs: 2_000, pollMs: 5, settleMs: 100 },
    managedLlm: {
      defaultModel: 'citri', startupTimeoutMs: 2_000, stopTimeoutMs: 500,
      models: {
        citri: preset('llama.cpp', 'native-citri'), strata: preset('strata', 'native-strata'), direct: preset('openai', 'native-direct'),
        broken: { backend: 'openai', command: process.execPath, args: ['-e', 'process.exit(1)'] },
      },
    },
  }, cwd, { CIVITAI_API_KEY: 'fixture-manager-key' });
  const sample = { source: 'nvidia' as const, device: '0', totalMiB: 1000, usedMiB: 100, freeMiB: 900 };
  let switchGate: Promise<void> | undefined;
  const lines: string[] = [];
  const manager = createManager({ ...config, listenPort: 0 }, {
    logSink: line => lines.push(line),
    comfy: { async queue() { return { running: [], pending: [] }; }, async free() {} } as unknown as ComfyClient,
    vram: { async read() { return sample; }, async waitForRelease() { await switchGate; return sample; } },
  });
  try {
    await manager.start();
    const address = manager.server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: object) => fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const catalog = async () => (await (await fetch(base + '/llama/v1/models')).json() as {
      data: Array<{ id: string; status: { value: string } }>;
    }).data.map(row => [row.id, row.status.value]);
    const infer = (model?: string) => post('/llama/v1/chat/completions', { model, messages: [] });

    const props = async (suffix = '') => (await fetch(base + '/llama/props' + suffix)).json();
    assert.deepEqual(await props(), { role: 'router', models_autoload: true });
    const initial = await (await fetch(base + '/llama/models')).json();
    assert.ok(initial.data.every((row: { source: string }) => row.source === 'preset'));
    assert.equal((await fetch(base + '/v1/models?key=private-query')).status, 404);
    assert.ok(lines.some(line => line.includes('GET /v1/models status=404')));
    assert.ok(lines.every(line => !line.includes('private-query')));
    assert.equal((await infer('native-citri')).status, 400);
    assert.ok(lines.some(line => line.includes('nativeIdMatches=["citri"]')));
    await assert.rejects(fetch(upstream + '/props'));
    assert.deepEqual(await catalog(), [['citri', 'unloaded'], ['strata', 'unloaded'], ['direct', 'unloaded'], ['broken', 'unloaded']]);
    // Rejecting a premature generation must leave the first chat free to auto-connect.
    assert.equal((await post('/generate', { id: 'before-chat', workflows: [{}] })).status, 409);
    assert.deepEqual(await (await infer()).json(), { backend: 'llama.cpp', model: 'native-citri', marker: 'llama.cpp' });
    assert.equal((await props()).models_autoload, true);
    assert.deepEqual(await props('?model=citri&autoload=false'), { chat_template: 'test-template' });
    assert.deepEqual(await props('?model=strata'), {});
    const unknown = 'mistyped\n"\u202e-model-fixture-manager-key?token=other-token' + 'x'.repeat(150) + 'omitted-suffix';
    assert.equal((await post('/llama/v1/chat/completions', {
      model: unknown, messages: [{ role: 'user', content: 'hidden-prompt-text' }],
    })).status, 400);
    assert.equal((await post('/connect', { modelId: 'wrong-connect' })).status, 400);
    assert.equal((await post('/llama/models/load', { model: 'wrong-load' })).status, 400);
    const badInference = lines.find(line => line.includes('model infer rejected') && line.includes('mistyped'));
    assert.ok(badInference?.includes('requested="mistyped\\n\\"\\u{202e}-model-[redacted]?token=[redacted]"'));
    assert.ok(badInference?.includes('available=["citri", "strata", "direct", "broken"]'));
    assert.ok(lines.some(line => line.includes('model connect rejected') && line.includes('requested="wrong-connect"')));
    assert.ok(lines.some(line => line.includes('model load rejected') && line.includes('requested="wrong-load"')));
    assert.ok(lines.some(line => line.includes('model registered public="citri" native="native-citri" backend=llama.cpp default=true')));
    assert.ok(lines.some(line => line.includes('model infer resolved requested=<default> public="citri" native="native-citri" backend=llama.cpp')));
    assert.ok(lines.every(line => !/fixture-manager-key|other-token|hidden-prompt-text|omitted-suffix|[\r\n\u202e]/.test(line)));
    assert.equal((await infer('x'.repeat(150) + 'truncated-model-suffix')).status, 400);
    assert.ok(lines.some(line => line.includes(`requested="${'x'.repeat(96)}…"`)));
    assert.ok(lines.every(line => !line.includes('truncated-model-suffix')));
    assert.deepEqual(await (await infer('strata')).json(), { backend: 'strata', model: 'native-strata', marker: 'strata' });

    assert.deepEqual(await props('?model=strata&autoload=false'), {});
    assert.equal((await props()).models_autoload, true);
    let releaseSwitch!: () => void;
    switchGate = new Promise<void>(resolve => { releaseSwitch = resolve; });
    const switching = infer('direct');
    try {
      await waitFor(async () => await (await fetch(base + '/status')).json(), state =>
        state.modelOperation?.model === 'direct' && state.modelOperation?.phase === 'waiting_for_vram');
      const joining = infer('direct');
      assert.equal((await infer('citri')).status, 409);
      assert.equal((await post('/offload', { id: 'blocked', modelId: 'direct', durationSeconds: 90 })).status, 409);
      releaseSwitch();
      for (const response of await Promise.all([switching, joining])) {
        assert.deepEqual(await response.json(), { backend: 'openai', model: 'native-direct', marker: 'openai' });
      }
    } finally {
      releaseSwitch();
    }
    assert.deepEqual(await catalog(), [['citri', 'unloaded'], ['strata', 'unloaded'], ['direct', 'loaded'], ['broken', 'unloaded']]);

    assert.deepEqual(await props('?model=direct&autoload=false'), {});
    const lease = await post('/offload', { id: 'direct-lease', modelId: 'direct', durationSeconds: 90 });
    assert.equal(lease.status, 200);
    assert.equal((await lease.json()).state, 'offloaded');
    assert.equal((await infer('citri')).status, 503);
    await assert.rejects(fetch(upstream + '/v1/models'));
    assert.equal((await post('/offload/finish', { id: 'direct-lease' })).status, 200);
    await waitFor(catalog, rows => rows.some(([id, status]) => id === 'direct' && status === 'loaded'));
    assert.equal((await infer('direct')).status, 200);

    const direct = config.managedLlm!.models.direct!;
    const original = direct.model;
    direct.model = 'wrong-native';
    try {
      assert.equal((await infer('direct')).status, 502);
      assert.ok(lines.some(line => line.includes('model upstream mismatch public="direct" native="wrong-native" backend=openai reported=["native-direct"]')));
    } finally { direct.model = original; }
    const failedSwitch = await post('/connect', { modelId: 'broken', operationId: 'failed-switch' });
    assert.equal(failedSwitch.status, 202);
    await waitFor(async () => (await fetch(base + '/status?operationId=failed-switch')).json(), state =>
      state.modelOperation?.state === 'failed');
    const restored = await (await fetch(base + '/status?operationId=failed-switch')).json();
    assert.equal(restored.modelOperation.model, 'broken');
    assert.equal(restored.modelOperation.phase, 'previous_model_restored');
    assert.match(restored.modelOperation.error, /Restored previous model direct/);
    assert.equal(restored.managerPhase, 'llm_ready');
    assert.equal((await infer('direct')).status, 200);
    assert.equal((await infer('broken')).status, 502);
    assert.ok(lines.some(line => line.includes('managed process exited unexpectedly model="broken" code=1')));
    assert.equal((await infer('direct')).status, 200);
    assert.equal((await post('/connect', { modelId: 'citri' })).status, 200);
    assert.equal((await post('/llama/models/unload', { model: 'citri' })).status, 200);
    assert.equal((await props()).models_autoload, false);
    assert.equal((await infer('direct')).status, 503);
  } finally {
    await manager.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
