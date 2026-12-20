import assert from 'node:assert/strict';
import test from 'node:test';
import { parseConfig } from '../src/config.js';
import { ManagerClient } from '../src/manager-client.js';
import { preferLoadedModel } from '../src/hermes.js';
import type { ClientToolContext } from '../src/client-tools.js';

type ModelEntry = { name: string; status: string };

function createManager(models: ModelEntry[] | 'unreachable') {
  const client = new ManagerClient(
    parseConfig({ managerUrl: 'http://127.0.0.1:8090', timeouts: { requestMs: 100, pollMs: 1 } }, process.cwd(), {}),
    async (input) => {
      if (new URL(String(input)).pathname !== '/llama/models') return Response.json({ error: { message: 'unexpected path' } }, { status: 404 });
      if (models === 'unreachable') throw new TypeError('manager is down');
      return Response.json({ object: 'list', data: models.map(model => ({ ...model, status: { value: model.status } })) });
    },
  );
  return client;
}

function context(configured?: string): ClientToolContext {
  return {
    cwd: process.cwd(),
    model: configured ? { id: configured } : undefined,
    abort() { /* no turn to abort */ },
    ui: { notify() { /* progress lines are not asserted */ }, setStatus() { /* unused */ } },
  };
}

test('a stale configured id is replaced by the single loaded model', async () => {
  const ctx = context('model-old');
  await preferLoadedModel(createManager([{ name: 'model-new', status: 'loaded' }, { name: 'model-old', status: 'unloaded' }]), ctx);
  assert.equal(ctx.model?.id, 'model-new');
});

test('a loaded configured id is kept', async () => {
  const ctx = context('model-a');
  await preferLoadedModel(createManager([{ name: 'model-a', status: 'loaded' }]), ctx);
  assert.equal(ctx.model?.id, 'model-a');
});

test('no loaded model keeps the configured id for connect and auto-connect', async () => {
  const ctx = context('model-a');
  await preferLoadedModel(createManager([{ name: 'model-a', status: 'unloaded' }]), ctx);
  assert.equal(ctx.model?.id, 'model-a');
});

test('multiple loaded models without a match keep the configured id so the manager errors precisely', async () => {
  const ctx = context('model-old');
  await preferLoadedModel(createManager([{ name: 'model-a', status: 'loaded' }, { name: 'model-b', status: 'loaded' }]), ctx);
  assert.equal(ctx.model?.id, 'model-old');
});

test('an unset id resolves to the single loaded model', async () => {
  const ctx = context();
  await preferLoadedModel(createManager([{ name: 'model-new', status: 'loaded' }]), ctx);
  assert.equal(ctx.model?.id, 'model-new');
});

test('an unreachable manager keeps the configured id', async () => {
  const ctx = context('model-old');
  await preferLoadedModel(createManager('unreachable'), ctx);
  assert.equal(ctx.model?.id, 'model-old');
});
