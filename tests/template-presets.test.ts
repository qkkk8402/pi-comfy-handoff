import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { listComfyPresets, prepareComfyPreset } from '../src/presets.js';
import { parseApiWorkflow } from '../src/workflow.js';

const overrides = {
  prompt: 'Preset test prompt',
  negativePrompt: 'Preset test negative prompt',
  image: 'preset-test.png',
  width: 640,
  height: 768,
  batchSize: 2,
  seed: 1234,
  steps: 12,
  cfg: 2.5,
  samplerName: 'dpmpp_2m',
  scheduler: 'normal',
  denoise: 0.75,
};

test('Hermes presets cover every bundled template and write overrides into its connected nodes', async t => {
  const filenames = (await readdir('templates')).filter(name => name.endsWith('.api.json')).sort();
  assert.equal(filenames.length, 16);

  await mkdir('work', { recursive: true });
  const project = await mkdtemp(join(process.cwd(), 'work', 'hermes-presets-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, '.comfy-handoff'));
  await mkdir(join(project, 'templates'));
  await copyFile('examples/hermes-presets.json', join(project, '.comfy-handoff', 'presets.json'));
  await Promise.all(filenames.map(filename =>
    copyFile(join('templates', filename), join(project, 'templates', filename)),
  ));

  const presets = await listComfyPresets(project);
  assert.deepEqual(presets.map(({ name }) => name).sort(), filenames.map(file => file.replace(/\.api\.json$/, '')));
  for (const { name, inputs } of presets) {
    await t.test(name, async () => {
      assert.deepEqual(inputs.prompt, { type: 'string', required: true });
      await assert.rejects(prepareComfyPreset(project, name, {}), /Missing required input.*prompt/);

      const filename = join(project, 'templates', `${name}.api.json`);
      const original = await readFile(filename, 'utf8');
      const expected = parseApiWorkflow(JSON.parse(original));
      const sampler = Object.values(expected).find(node => node.class_type === 'KSampler');
      assert.ok(sampler);
      const connectedNode = (socket: string) => {
        const connection = sampler.inputs[socket];
        assert.ok(Array.isArray(connection), socket);
        const [id] = connection;
        assert.ok(typeof id === 'string', socket);
        const node = expected[id];
        assert.ok(node, socket);
        return node;
      };

      const positive = connectedNode('positive');
      const negative = connectedNode('negative');
      const latent = connectedNode('latent_image');
      const h3 = positive.class_type === 'MiniMaxH3ImageConditioning';
      positive.inputs[h3 ? 'prompt' : 'text'] = overrides.prompt;
      if (!h3) {
        negative.inputs.text = overrides.negativePrompt;
        latent.inputs.batch_size = overrides.batchSize;
      }
      latent.inputs.width = overrides.width;
      latent.inputs.height = overrides.height;
      if (name === 'h3-anime-edit-banzai') {
        assert.deepEqual(inputs.image, { type: 'string', required: true });
        await assert.rejects(prepareComfyPreset(project, name, { prompt: overrides.prompt }), /Missing required input.*image/);
        const imageLoader = Object.values(expected).find(node => node.class_type === 'LoadImage');
        assert.ok(imageLoader);
        imageLoader.inputs.image = overrides.image;
      }
      Object.assign(sampler.inputs, {
        seed: overrides.seed,
        steps: overrides.steps,
        cfg: overrides.cfg,
        sampler_name: overrides.samplerName,
        scheduler: overrides.scheduler,
        denoise: overrides.denoise,
      });

      const parameters = Object.fromEntries(Object.entries(overrides).filter(([key]) => Object.hasOwn(inputs, key)));
      assert.equal(Object.hasOwn(parameters, 'negativePrompt'), !h3);
      assert.equal(Object.hasOwn(parameters, 'batchSize'), !h3);
      assert.equal(Object.hasOwn(parameters, 'image'), name === 'h3-anime-edit-banzai');
      assert.equal(Object.keys(parameters).length, Object.keys(inputs).length);
      const prepared = await prepareComfyPreset(project, name, parameters);
      assert.deepEqual(prepared, expected);
      assert.equal(await readFile(filename, 'utf8'), original);
    });
  }
});
