import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverLoraDirectory } from '../src/lora-directory.js';
import { parseManagerConfig } from '../src/manager-config.js';

async function inWork(run: (root: string) => Promise<void>): Promise<void> {
  await mkdir('work', { recursive: true });
  const root = await mkdtemp(join(process.cwd(), 'work', 'lora-directory-'));
  try { await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

const config = (comfyuiUrl = 'http://127.0.0.1:8188') => ({
  ...parseManagerConfig({ comfyuiUrl, timeouts: { requestMs: 250 }, comfyApiKey: 'api-key' }, process.cwd(), {}),
  comfyApiKey: 'comfy-secret-key',
});

test('uses the first existing absolute loras path from the trusted internal folder_paths endpoint', async () => {
  await inWork(async (root) => {
    const first = join(root, 'first');
    const second = join(root, 'second');
    await mkdir(first); await mkdir(second);
    const calls: string[] = [];
    const fetchImpl = (async (input, init) => {
      calls.push(String(input));
      assert.equal(init?.method, 'GET');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer comfy-secret-key');
      assert.ok(init?.signal);
      return Response.json({ loras: [first, second] });
    }) as typeof fetch;
    assert.equal(await discoverLoraDirectory(config(), fetchImpl), first);
    assert.deepEqual(calls, ['http://127.0.0.1:8188/internal/folder_paths']);
  });
});

test('falls back to experiment/models when the internal endpoint is unavailable', async () => {
  await inWork(async (root) => {
    const directory = join(root, 'loras');
    await mkdir(directory);
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return calls === 1 ? new Response(null, { status: 404 }) : Response.json([
        { name: 'checkpoints', folders: [root] },
        { name: 'loras', folders: [directory] },
      ]);
    }) as typeof fetch;
    assert.equal(await discoverLoraDirectory(config(), fetchImpl), directory);
    assert.equal(calls, 2);
  });
});

test('refuses remote ComfyUI hosts and throws when both endpoints report invalid paths', async () => {
  let calls = 0;
  const fetchImpl = (async () => { calls++; return Response.json({ loras: ['relative/path'] }); }) as typeof fetch;
  await assert.rejects(discoverLoraDirectory(config('http://comfy.example:8188'), fetchImpl), /trusted local/);
  assert.equal(calls, 0);
  await assert.rejects(discoverLoraDirectory(config(), fetchImpl), /existing absolute/);
  assert.equal(calls, 2);
});
