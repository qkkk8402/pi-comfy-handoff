import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { writeProjectJson } from '../src/files.js';
import { listComfyPresets, prepareComfyPreset } from '../src/presets.js';

const workflow = {
  '1': { class_type: 'FixtureNode', inputs: { prompt: 'default', seed: 7, enabled: true } },
};

async function project() {
  await mkdir('work', { recursive: true });
  const directory = await mkdtemp(join(process.cwd(), 'work', 'presets-'));
  await mkdir(join(directory, '.pi'));
  await mkdir(join(directory, 'workflows'));
  await writeProjectJson(directory, 'workflows/example.json', workflow);
  return directory;
}

async function writeManifest(directory: string, presets: unknown) {
  await writeProjectJson(directory, '.pi/comfy-presets.json', { version: 1, presets });
}

test('missing manifest lists no presets; valid entries list and patch an in-memory workflow', async () => {
  const directory = await project();
  try {
    assert.deepEqual(await listComfyPresets(directory), []);
    await writeManifest(directory, {
      portrait: {
        workflow: 'workflows/example.json',
        description: 'Portrait prompt',
        inputs: {
          prompt: { nodeId: '1', input: 'prompt', type: 'string', required: true },
          seed: { nodeId: '1', input: 'seed', type: 'integer' },
          enabled: { nodeId: '1', input: 'enabled', type: 'boolean', required: false },
        },
      },
      minimal: { workflow: 'workflows/example.json', inputs: {} },
    });

    assert.deepEqual(await listComfyPresets(directory), [
      {
        name: 'portrait', description: 'Portrait prompt',
        inputs: { prompt: { type: 'string', required: true }, seed: { type: 'integer' }, enabled: { type: 'boolean' } },
      },
      { name: 'minimal', inputs: {} },
    ]);
    const prepared = await prepareComfyPreset(directory, 'portrait', { prompt: 'new prompt', seed: 0 });
    assert.deepEqual({ ...prepared }, {
      '1': { class_type: 'FixtureNode', inputs: { prompt: 'new prompt', seed: 0, enabled: true } },
    });
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'workflows/example.json'), 'utf8')), workflow);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('preset manifest parsing is strict and rejects dangerous names and duplicate targets', async () => {
  const directory = await project();
  try {
    await writeManifest(directory, { 'bad name': { workflow: 'workflows/example.json', inputs: {} } });
    await assert.rejects(listComfyPresets(directory), /invalid name/);

    await writeManifest(directory, { safe: { workflow: 'workflows/example.json', inputs: { constructor: { nodeId: '1', input: 'prompt', type: 'string' } } } });
    await assert.rejects(listComfyPresets(directory), /invalid name/);

    await writeManifest(directory, { safe: { workflow: 'workflows/example.json', inputs: {
      first: { nodeId: '1', input: 'prompt', type: 'string' },
      second: { nodeId: '1', input: 'prompt', type: 'string' },
    } } });
    await assert.rejects(listComfyPresets(directory), /duplicate target/);

    await writeManifest(directory, { safe: { workflow: 'workflows/example.json', inputs: {}, unexpected: true } });
    await assert.rejects(listComfyPresets(directory), /unknown property/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('preset inputs enforce allowlist, required fields, finite numbers and declared targets', async () => {
  const directory = await project();
  try {
    await writeManifest(directory, { safe: { workflow: 'workflows/example.json', inputs: {
      prompt: { nodeId: '1', input: 'prompt', type: 'string', required: true },
      seed: { nodeId: '1', input: 'seed', type: 'integer' },
    } } });

    await assert.rejects(prepareComfyPreset(directory, 'safe', {}), /Missing required input/);
    await assert.rejects(prepareComfyPreset(directory, 'safe', { prompt: 'ok', extra: true }), /Unknown input/);
    await assert.rejects(prepareComfyPreset(directory, 'safe', { prompt: 'ok', seed: 1.5 }), /must be integer/);
    await assert.rejects(prepareComfyPreset(directory, 'safe', { prompt: 'ok', seed: Number.NaN }), /must be integer/);

    await writeManifest(directory, { safe: { workflow: 'workflows/example.json', inputs: {
      bad: { nodeId: '99', input: 'prompt', type: 'string' },
    } } });
    assert.deepEqual(await listComfyPresets(directory), [{ name: 'safe', inputs: { bad: { type: 'string' } } }]);
    await assert.rejects(prepareComfyPreset(directory, 'safe', {}), /targets missing node/);

    await writeManifest(directory, { safe: { workflow: 'workflows/example.json', inputs: {
      bad: { nodeId: '1', input: 'missing', type: 'string' },
    } } });
    await assert.rejects(prepareComfyPreset(directory, 'safe', {}), /targets missing workflow input/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('manifest and workflow paths retain project symlink protections', async () => {
  const directory = await project();
  const outside = join(directory, '..', `${basename(directory)}-outside.json`);
  try {
    await writeFile(outside, JSON.stringify({ version: 1, presets: {} }));
    await rm(join(directory, '.pi/comfy-presets.json'), { force: true });
    await symlink(outside, join(directory, '.pi/comfy-presets.json'));
    await assert.rejects(listComfyPresets(directory), /inside the current project/);

    await rm(join(directory, '.pi/comfy-presets.json'), { force: true });
    await writeManifest(directory, { safe: { workflow: outside, inputs: {} } });
    await assert.rejects(prepareComfyPreset(directory, 'safe', {}), /inside the current project/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test('a dangling preset symlink is not mistaken for an absent manifest', async () => {
  const directory = await project();
  try {
    await symlink(join(directory, 'missing.json'), join(directory, '.pi/comfy-presets.json'));
    await assert.rejects(listComfyPresets(directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('shared manifest takes precedence over legacy Pi presets and errors do not silently fall back', async () => {
  const cwd = await project();
  try {
    await writeManifest(cwd, { legacy: { workflow: 'workflows/example.json', inputs: {} } });
    assert.equal((await listComfyPresets(cwd))[0]?.name, 'legacy');
    await mkdir(join(cwd, '.comfy-handoff'));
    await writeProjectJson(cwd, '.comfy-handoff/presets.json', { version: 1, presets: {} });
    assert.deepEqual(await listComfyPresets(cwd), []);
    await writeFile(join(cwd, '.comfy-handoff/presets.json'), '{');
    await assert.rejects(listComfyPresets(cwd), /invalid JSON/);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
