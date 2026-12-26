import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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


test('bundled presets are opt-in and resolve their workflow from the installation without project writes', async t => {
  const cwd = await project();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bundledPresetRoot = process.cwd();
  await mkdir(join(cwd, 'templates'));
  await writeFile(join(cwd, 'templates', 'h3-image-t2i.api.json'), '{}');

  assert.deepEqual(await listComfyPresets(cwd), []);
  await assert.rejects(prepareComfyPreset(cwd, 'h3-image-t2i', { prompt: 'A tree' }), /Unknown ComfyUI preset/);

  const presets = await listComfyPresets(cwd, bundledPresetRoot);
  assert.equal(presets.length, 16);
  assert.ok(presets.some(preset => preset.name === 'h3-image-t2i'));
  const prepared = await prepareComfyPreset(cwd, 'h3-image-t2i', { prompt: 'A tree' }, bundledPresetRoot);
  assert.equal(prepared['4']?.inputs.prompt, 'A tree');
  assert.deepEqual((await readdir(cwd)).sort(), ['.pi', 'templates', 'workflows']);
  assert.deepEqual(await readdir(join(cwd, '.pi')), []);
  assert.equal(await readFile(join(cwd, 'templates', 'h3-image-t2i.api.json'), 'utf8'), '{}');
});

test('bundled presets respect project configuration including empty and unreadable manifests', async t => {
  const cwd = await project();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const bundledPresetRoot = process.cwd();
  const legacy = join(cwd, '.pi', 'comfy-presets.json');
  await writeManifest(cwd, {
    legacy: { workflow: 'workflows/example.json', inputs: {} },
  });
  assert.deepEqual((await listComfyPresets(cwd, bundledPresetRoot)).map(preset => preset.name), ['legacy']);
  assert.equal((await prepareComfyPreset(cwd, 'legacy', {}, bundledPresetRoot))['1']?.class_type, 'FixtureNode');
  await assert.rejects(
    prepareComfyPreset(cwd, 'h3-image-t2i', { prompt: 'A tree' }, bundledPresetRoot),
    /Unknown ComfyUI preset/,
  );

  await writeManifest(cwd, {});
  assert.deepEqual(await listComfyPresets(cwd, bundledPresetRoot), []);
  await writeFile(legacy, '{');
  await assert.rejects(listComfyPresets(cwd, bundledPresetRoot), /invalid JSON/);
  await rm(legacy);
  await symlink(join(cwd, 'missing.json'), legacy);
  await assert.rejects(listComfyPresets(cwd, bundledPresetRoot), { code: 'ENOENT' });

  await mkdir(join(cwd, '.comfy-handoff'));
  await writeProjectJson(cwd, '.comfy-handoff/presets.json', { version: 1, presets: {} });
  assert.deepEqual(await listComfyPresets(cwd, bundledPresetRoot), []);
  await writeFile(join(cwd, '.comfy-handoff', 'presets.json'), '{');
  await assert.rejects(listComfyPresets(cwd, bundledPresetRoot), /invalid JSON/);
});
