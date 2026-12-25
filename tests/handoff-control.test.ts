import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectHandoff, monitor, repair, waitReady } from '../src/handoff-control.js';
import { ManagerClient, type RunState } from '../src/manager-client.js';
import { parseConfig } from '../src/config.js';

const idle: RunState = { state: 'idle', managerPhase: 'llm_ready', inferenceRequests: 0 };

test('lease expiry is checked for held and running offloads, not normal cancellation grace', () => {
  for (const mode of ['running', 'held'] as const) {
    const offload = { id: 'lease', modelId: 'model', mode, state: 'offloaded' as const, expiresAt: 200 };
    assert.equal(inspectHandoff({ ...idle, offload }, 201).stalled, true);
    assert.equal(inspectHandoff({ ...idle, offload }, 199).idle, false);
    assert.equal(inspectHandoff({ ...idle, offload: { ...offload, state: 'cancelling' } }, 201).stalled, false);
  }
});

test('wait-ready checks residency and rechecks the gate before completing', async () => {
  let reads = 0;
  let probes = 0;
  const manager = new ManagerClient(parseConfig({ timeouts: { pollMs: 1 } }), async url => {
    if (String(url).endsWith('/status')) return Response.json(++reads === 3 ? { ...idle, inferenceRequests: 1 } : idle);
    return Response.json([{ name: 'test', status: ++probes === 1 ? 'unloaded' : 'loaded' }]);
  });
  assert.deepEqual(await waitReady(manager, 2), { ready: true, loaded: ['test'] });
  assert.equal(probes, 3);
});

test('repair refuses active leases and only reconnects an idle unloaded model', async () => {
  let state: RunState = { ...idle, offload: { id: 'lease', modelId: 'model', state: 'offloaded', expiresAt: 100 } };
  const manager = new ManagerClient(parseConfig({}), async url =>
    Response.json(String(url).endsWith('/status') ? state : [{ name: 'test', status: 'unloaded' }]));
  let calls = 0;
  const connect = async () => ++calls;
  await assert.rejects(repair(manager, connect), /busy/);
  assert.equal(calls, 0);
  state = idle;
  assert.equal(await repair(manager, connect), 1);
});

test('monitor is read-only by default and automatic recovery is ID-bound and rate limited', async () => {
  const state: RunState = { state: 'recovery_required', id: 'run', managerPhase: 'paused', inferenceRequests: 0 };
  const posts: unknown[] = [];
  const manager = new ManagerClient(parseConfig({}), async (url, options) => {
    if (options?.method === 'POST') {
      assert.ok(String(url).endsWith('/recover'));
      posts.push(JSON.parse(String(options.body)));
    }
    return Response.json(state);
  });
  assert.equal((await monitor(manager)).unhealthy, true);
  await monitor(manager, async () => false);
  assert.deepEqual(posts, []);
  await monitor(manager, async () => true);
  assert.deepEqual(posts, [{ id: 'run' }]);
  state.managerPhase = 'generation';
  await monitor(manager, async () => assert.fail('another recovery already owns the GPU'));
});
