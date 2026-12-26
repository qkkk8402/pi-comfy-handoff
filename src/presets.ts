import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { readProjectJson } from './files.js';
import { parseApiWorkflow } from './workflow.js';
import type { Workflow } from './types.js';

const MANIFESTS = ['.comfy-handoff/presets.json', '.pi/comfy-presets.json'];
const BUNDLED_MANIFEST = 'examples/hermes-presets.json';
const FORBIDDEN_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const INPUT_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

type PresetInput = { nodeId: string; input: string; type: 'string' | 'number' | 'integer' | 'boolean'; required?: boolean };
type Preset = { workflow: string; description?: string; inputs: Record<string, PresetInput> };
type Manifest = { version: 1; presets: Record<string, Preset> };
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return record(error) && error.code === code;
}

function fail(where: string, message: string): never {
  throw new Error(`Invalid ComfyUI preset ${where}: ${message}`);
}

function safeName(value: string, where: string): void {
  if (!SAFE_NAME.test(value) || FORBIDDEN_NAMES.has(value)) {
    fail(where, `invalid name ${JSON.stringify(value)}`);
  }
}

function onlyKeys(value: Record<string, unknown>, keys: string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(where, `unknown property ${JSON.stringify(key)}`);
  }
}

function parseInput(value: unknown, where: string): PresetInput {
  if (!record(value)) fail(where, 'must be an object');
  onlyKeys(value, ['nodeId', 'input', 'type', 'required'], where);
  if (typeof value.nodeId !== 'string' || value.nodeId.length === 0) fail(where, 'nodeId must be a non-empty string');
  if (typeof value.input !== 'string' || !value.input || /[\u0000-\u001f]/.test(value.input) ||
      FORBIDDEN_NAMES.has(value.input)) {
    fail(where, 'input must be a valid workflow input name');
  }
  if (typeof value.type !== 'string' || !INPUT_TYPES.has(value.type)) {
    fail(where, 'type must be string, number, integer, or boolean');
  }
  if (value.required !== undefined && typeof value.required !== 'boolean') fail(where, 'required must be a boolean');
  return {
    nodeId: value.nodeId,
    input: value.input,
    type: value.type as PresetInput['type'],
    ...(value.required === undefined ? {} : { required: value.required }),
  };
}

function parsePreset(value: unknown, name: string): Preset {
  const where = `"${name}"`;
  if (!record(value)) fail(where, 'must be an object');
  onlyKeys(value, ['workflow', 'description', 'inputs'], where);
  if (typeof value.workflow !== 'string' || value.workflow.trim() === '') fail(where, 'workflow must be a non-empty path');
  if (value.description !== undefined && typeof value.description !== 'string') fail(where, 'description must be a string');
  if (!record(value.inputs)) fail(where, 'inputs must be an object');

  const inputs: Record<string, PresetInput> = Object.create(null) as Record<string, PresetInput>;
  const targets = new Set<string>();
  for (const [inputName, raw] of Object.entries(value.inputs)) {
    safeName(inputName, `${where}.inputs`);
    const input = parseInput(raw, `${where}.inputs.${inputName}`);
    const target = JSON.stringify([input.nodeId, input.input]);
    if (targets.has(target)) fail(where, `inputs contain duplicate target ${input.nodeId}.${input.input}`);
    targets.add(target);
    inputs[inputName] = input;
  }
  return {
    workflow: value.workflow,
    ...(value.description === undefined ? {} : { description: value.description }),
    inputs,
  };
}

function parseManifest(value: unknown): Manifest {
  if (!record(value)) fail('manifest', 'must be an object');
  onlyKeys(value, ['version', 'presets'], 'manifest');
  if (value.version !== 1) fail('manifest', 'version must be 1');
  if (!record(value.presets)) fail('manifest', 'presets must be an object');

  const presets: Record<string, Preset> = Object.create(null) as Record<string, Preset>;
  for (const [name, raw] of Object.entries(value.presets)) {
    safeName(name, 'manifest.presets');
    presets[name] = parsePreset(raw, name);
  }
  return { version: 1, presets };
}

async function missingManifest(cwd: string, path: string): Promise<boolean> {
  // readProjectJson uses realpath and rejects paths resolving outside cwd. If
  // that fails with ENOENT, distinguish a missing file from a dangling directory
  // symlink or a dangling manifest symlink before treating it as no presets.
  const root = await realpath(cwd);
  const directory = resolve(root, path, '..');
  try {
    const stat = await lstat(directory);
    if (stat.isSymbolicLink()) {
      try {
        const realDirectory = await realpath(directory);
        const rel = relative(root, realDirectory);
        if (rel.startsWith('..') || isAbsolute(rel)) return false;
      } catch {
        return false;
      }
    } else if (!stat.isDirectory()) {
      return false;
    }
  } catch (error) {
    return isErrno(error, 'ENOENT');
  }

  try {
    await lstat(resolve(root, path));
    return false;
  } catch (error) {
    return isErrno(error, 'ENOENT');
  }
}

async function loadManifest(cwd: string, bundledPresetRoot?: string): Promise<{ manifest: Manifest; workflowRoot: string }> {
  for (const path of MANIFESTS) {
    try {
      return { manifest: parseManifest(await readProjectJson(cwd, path)), workflowRoot: cwd };
    } catch (error) {
      if (isErrno(error, 'ENOENT') && await missingManifest(cwd, path)) continue;
      if (error instanceof SyntaxError) throw new Error(`${path} contains invalid JSON`, { cause: error });
      throw error;
    }
  }
  if (bundledPresetRoot !== undefined) {
    return {
      manifest: parseManifest(await readProjectJson(bundledPresetRoot, BUNDLED_MANIFEST)),
      workflowRoot: bundledPresetRoot,
    };
  }
  return { manifest: { version: 1, presets: Object.create(null) as Record<string, Preset> }, workflowRoot: cwd };
}

async function loadPresetWorkflow(cwd: string, name: string, preset: Preset) {
  const workflow = parseApiWorkflow(await readProjectJson(cwd, preset.workflow));
  for (const [key, spec] of Object.entries(preset.inputs)) {
    const node = workflow[spec.nodeId];
    if (!node) throw new Error(`Preset ${name} targets missing node ${spec.nodeId} for input ${key}`);
    if (!Object.hasOwn(node.inputs, spec.input)) {
      throw new Error(`Preset ${name} targets missing workflow input ${spec.nodeId}.${spec.input} for ${key}`);
    }
  }
  return workflow;
}

export async function listComfyPresets(cwd: string, bundledPresetRoot?: string): Promise<Array<{
  name: string;
  description?: string;
  inputs: Record<string, { type: string; required?: boolean }>;
}>> {
  const { manifest } = await loadManifest(cwd, bundledPresetRoot);
  return Object.entries(manifest.presets).map(([name, preset]) => ({
    name,
    ...(preset.description === undefined ? {} : { description: preset.description }),
    inputs: Object.fromEntries(Object.entries(preset.inputs).map(([inputName, input]) => [
      inputName,
      { type: input.type, ...(input.required ? { required: true } : {}) },
    ])),
  }));
}

export async function prepareComfyPreset(cwd: string, name: string, inputs: Record<string, unknown>, bundledPresetRoot?: string): Promise<Workflow> {
  safeName(name, 'name');
  if (!record(inputs)) throw new Error('Preset inputs must be an object');
  const { manifest, workflowRoot } = await loadManifest(cwd, bundledPresetRoot);
  const preset = manifest.presets[name];
  if (!preset) throw new Error(`Unknown ComfyUI preset: ${name}`);

  for (const key of Object.keys(inputs)) {
    safeName(key, 'input name');
    if (!Object.hasOwn(preset.inputs, key)) throw new Error(`Unknown input for ComfyUI preset ${name}: ${key}`);
  }
  for (const [key, spec] of Object.entries(preset.inputs)) {
    const present = Object.hasOwn(inputs, key);
    if (!present) {
      if (spec.required ?? false) throw new Error(`Missing required input for ComfyUI preset ${name}: ${key}`);
      continue;
    }
    const value = inputs[key];
    const valid = spec.type === 'string' ? typeof value === 'string'
      : spec.type === 'number' ? typeof value === 'number' && Number.isFinite(value)
        : spec.type === 'integer' ? typeof value === 'number' && Number.isSafeInteger(value)
          : typeof value === 'boolean';
    if (!valid) throw new Error(`Input ${key} for ComfyUI preset ${name} must be ${spec.type}`);
  }

  const workflow = await loadPresetWorkflow(workflowRoot, name, preset);
  for (const [key, spec] of Object.entries(preset.inputs)) {
    const node = workflow[spec.nodeId]!;
    if (Object.hasOwn(inputs, key)) node.inputs[spec.input] = inputs[key] as string | number | boolean;
  }
  return workflow as Workflow;
}
