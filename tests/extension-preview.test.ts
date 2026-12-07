import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { readProjectImagePreview } from '../src/extension-preview.js';

test('previews only bounded, recognized image files in the project', async () => {
  await mkdir('work', { recursive: true });
  const directory = await mkdtemp(join(process.cwd(), 'work', 'preview-'));
  const project = join(directory, 'project');
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  try {
    await mkdir(project);
    await writeFile(join(directory, 'external.png'), png);
    await writeFile(join(project, 'image.png'), png);
    await writeFile(join(project, 'oversized.png'), Buffer.concat([png, Buffer.alloc(1024 * 1024)]));
    await writeFile(join(project, 'wrong-type.png'), 'plain text');
    await symlink(join(directory, 'external.png'), join(project, 'link.png'));

    assert.deepEqual(await readProjectImagePreview(project, join(project, 'image.png')), {
      data: png.toString('base64'), mimeType: 'image/png',
    });
    for (const name of ['oversized.png', 'wrong-type.png', 'link.png', '../external.png']) {
      assert.equal(await readProjectImagePreview(project, join(project, name)), undefined, name);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
