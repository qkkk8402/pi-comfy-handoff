import { createInterface } from 'node:readline';
import { offloadDescription, offloadParameters, runOffload } from './offload-client.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Check } from 'typebox/value';
import { ComfyClient } from './comfy.js';
import { parseConfig } from './config.js';
import { createClientTools, connectAndWait, waitForRun, type ClientToolContext, type LocalRun } from './client-tools.js';
import { ManagerClient, type RunState } from './manager-client.js';

type JsonRecord = Record<string, unknown>;

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function errorText(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  const token = process.env.COMFY_MANAGER_TOKEN;
  if (token) message = message.replaceAll(token, '[redacted]');
  return message.slice(0, 2000);
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

// COMFY_MODEL_ID goes stale whenever the served model is switched outside this process.
// The manager is the authority on what is resident: if the configured id is not loaded and
// exactly one model is, target that one instead. Otherwise keep the configured id so the
// manager's own conflicts and auto-connect targets stay precise.
export async function preferLoadedModel(manager: ManagerClient, ctx: ClientToolContext): Promise<void> {
  let models: Array<{ name: string; status: string }>;
  try { models = await manager.listModels(); } catch { return; /* Unreachable: tools report the connection error. */ }
  const configured = ctx.model?.id;
  if (models.some(model => model.name === configured && model.status === 'loaded')) return;
  const loaded = models.filter(model => model.status === 'loaded').map(model => model.name);
  if (loaded.length !== 1) return;
  ctx.model = { id: loaded[0] };
  emit({ progress: { message: `Using the loaded model '${loaded[0]}' instead of COMFY_MODEL_ID '${configured || 'unset'}'` } });
}

async function createRuntime(probeModel: boolean) {
  const cwd = process.cwd();
  const pollMs = positiveInteger(process.env.COMFY_POLL_MS, 1000, 'COMFY_POLL_MS');
  // parseConfig receives only environment-derived values. Hermes must not inspect
  // the Pi config file, which may contain unrelated manager credentials/settings.
  const config = parseConfig({
    managerUrl: process.env.COMFY_MANAGER_URL ?? 'http://127.0.0.1:8090',
    outputDir: 'outputs/comfy',
    stateDir: '.hermes-comfy',
    timeouts: { pollMs },
  }, cwd, process.env);
  const identity = createHash('sha256').update(config.managerUrl).digest('hex');
  config.stateDir = resolve(cwd, '.hermes-comfy', identity);
  const manager = new ManagerClient(config);
  const comfy = new ComfyClient(`${config.managerUrl}/comfy`, {
    outputDir: config.outputDir,
    apiKey: config.apiKey,
    requestMs: config.timeouts.requestMs,
    generationMs: 0,
  });
  const runtime = { manager, comfy };
  const ctx: ClientToolContext = {
    cwd,
    ...(process.env.COMFY_MODEL_ID ? { model: { id: process.env.COMFY_MODEL_ID } } : {}),
    abort() { /* Hermes has no Pi turn to abort. */ },
    ui: {
      notify(message) { emit({ progress: { message } }); },
      setStatus(key, value) { if (value) emit({ progress: { key, message: value } }); },
    },
  };
  const tools = createClientTools({
    requireEnabled() { /* Hermes CLI tools are enabled by invocation. */ },
    async refreshAuth() { return runtime; },
    preview: false,
    clientName: 'Hermes',
    resumeHint: 'Use /comfy resume or the Node CLI resume command to continue.',
  });
  if (probeModel) await preferLoadedModel(manager, ctx);
  return { cwd, config, manager, comfy, ctx, tools };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function object(value: unknown, label: string): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object`);
  return value as JsonRecord;
}

function localRun(value: unknown): LocalRun {
  const run = object(value, 'Saved run');
  if (run.version !== 1 || typeof run.id !== 'string' || !run.id || typeof run.startedAt !== 'number' ||
      !run.downloaded || typeof run.downloaded !== 'object' || Array.isArray(run.downloaded)) {
    throw new Error('Saved run record is invalid');
  }
  return run as unknown as LocalRun;
}

function checkId(state: RunState, id: string): void {
  if (state.id !== id) throw new Error(`VRAM manager is tracking a different run (${state.id || 'idle'}); requested ${id}`);
}

async function withRunLock<T>(stateDir: string, action: () => Promise<T>): Promise<T> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = resolve(stateDir, 'run.lock');
  const owner = `${process.pid}:${randomUUID()}`;
  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let lockOwner = '';
    try { lockOwner = await readFile(lockPath, 'utf8'); } catch { /* Treat an unreadable lock as active. */ }
    const pid = Number(lockOwner.split(':', 1)[0]);
    let alive = Number.isSafeInteger(pid) && pid > 0;
    if (alive) {
      try { process.kill(pid, 0); }
      catch (probeError) { if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
    }
    if (alive || !lockOwner) throw new Error('Another Hermes generation or resume operation is active');
    // Recover a lock left by a dead process. Removing it is safe only if it has
    // not changed since the read above.
    const current = await readFile(lockPath, 'utf8').catch(() => '');
    if (current !== lockOwner) throw new Error('Another Hermes generation or resume operation is active');
    await unlink(lockPath).catch(() => undefined);
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch { throw new Error('Another Hermes generation or resume operation is active'); }
  }
  try {
    await lock.writeFile(owner);
    await lock.sync();
    return await action();
  } finally {
    await lock.close();
    const current = await readFile(lockPath, 'utf8').catch(() => '');
    if (current === owner) await unlink(lockPath).catch(() => undefined);
  }
}

// Each request has one reply. Python owns the Hermes session, including permissions.
async function runHermesOffload(): Promise<void> {
  const { manager, ctx } = await createRuntime(true);
  const modelId = ctx.model?.id ?? '';
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error('Hermes tool channel closed');
    return object(JSON.parse(line.value), 'Hermes message');
  }
  async function request(message: JsonRecord) {
    emit(message);
    const reply = await read();
    if (typeof reply.isError !== 'boolean' || typeof reply.output !== 'string') throw new Error('Invalid Hermes tool reply');
    return { isError: reply.isError, output: reply.output };
  }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  input.on('close', interrupt);
  try {
    const args = await read();
    if (!Check(offloadParameters, args)) throw new Error('Invalid vram_offload arguments');
    // A resume carries its own lease; no model is loaded while it is held, so
    // the model ID is only required when starting a new offload.
    if (!modelId && typeof args.resume !== 'string') throw new Error('Set COMFY_MODEL_ID before offloading');
    const output = await runOffload(manager, modelId, args, {
      async validate(tools) {
        if (!tools.length) return;
        const reply = await request({ type: 'validate', tools });
        if (reply.isError) throw new Error(reply.output);
      },
      async execute(name, args, signal) {
        signal.throwIfAborted();
        const cancel = () => emit({ type: 'cancel' });
        signal.addEventListener('abort', cancel, { once: true });
        try { return await request({ type: 'execute', name, arguments: args }); }
        finally { signal.removeEventListener('abort', cancel); }
      },
    }, controller.signal);
    emit({ type: 'result', output });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    input.close();
    process.stdin.pause();
  }
}

async function runTool(name: string): Promise<unknown> {
  const runtime = await createRuntime(true);
  const tool = runtime.tools.find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  const raw = await readStdin();
  let args: JsonRecord;
  try { args = object(JSON.parse(raw), 'Tool arguments'); }
  catch (error) { throw new Error(`Invalid tool JSON: ${errorText(error)}`); }
  if (!Check(tool.parameters, args)) throw new Error(`Invalid arguments for ${name}. Check the tool schema.`);
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Interrupted; host generation continues'));
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const execute = async () => {
      const result = await tool.execute(randomUUID(), args, controller.signal, update => {
        if (update.details !== undefined) emit({ progress: update.details });
        else emit({ progress: update.content });
      }, runtime.ctx);
      return result.details;
    };
    return name === 'comfy_generate' ? await withRunLock(runtime.config.stateDir, execute) : await execute();
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

async function commandStatus(): Promise<RunState> {
  return (await createRuntime(false)).manager.status();
}

async function commandConnect(): Promise<RunState> {
  const runtime = await createRuntime(true);
  const operationId = randomUUID();
  let connectFailure: string | undefined;
  await connectAndWait(runtime.manager, runtime.ctx.model?.id, operationId, {
    signal: undefined,
    ui: {
      notify(message, level) {
        if (level === 'warning') connectFailure = message;
        emit({ progress: { message } });
      },
      setStatus(_key, value) { if (value) emit({ progress: { message: value } }); },
    },
  }, () => true);
  if (connectFailure) throw new Error(connectFailure);
  const state = await runtime.manager.status(operationId);
  if (state.modelOperation?.id && state.modelOperation.id !== operationId) throw new Error('VRAM manager returned a different connection operation ID');
  if (state.modelOperation?.state === 'failed') throw new Error(state.modelOperation.error || 'Model connection failed');
  return state;
}

async function commandResume(id?: string): Promise<unknown> {
  const runtime = await createRuntime(false);
  return withRunLock(runtime.config.stateDir, async () => {
    const saved = await runtime.manager.readLocalRun<unknown>();
    if (!saved) throw new Error('There is no saved Hermes run to resume');
    const local = localRun(saved);
    if (id !== undefined && local.id !== id) throw new Error(`Saved run ID ${local.id} does not match requested ID ${id}`);
    const current = await runtime.manager.status();
    checkId(current, local.id);
    const controller = new AbortController();
    const interrupt = () => controller.abort(new Error('Interrupted; host generation continues'));
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    try {
      const result = await waitForRun(runtime.manager, runtime.comfy, local, current, controller.signal, {
        abort() { /* Never cancel the remote host job when the CLI is interrupted. */ },
        cwd: runtime.cwd,
        onUpdate(update) { emit({ progress: update.details ?? update.content }); },
      });
      return result.details;
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  });
}

async function commandCancel(id: string): Promise<RunState> {
  const { manager } = await createRuntime(false);
  const current = await manager.status();
  if (current.offload?.id === id && current.offload.state !== 'complete') return { ...current, offload: await manager.cancelOffload(id) };
  checkId(current, id);
  if (current.state !== 'running') throw new Error(`Run ${id} is ${current.state}; cancel requires a running job`);
  const result = await manager.cancel(id);
  if (result.id !== undefined && result.id !== id) throw new Error('VRAM manager cancelled a different run ID');
  return result;
}

async function commandRecover(id: string): Promise<RunState> {
  const { manager } = await createRuntime(false);
  const current = await manager.status();
  if (current.offload?.id === id && current.offload.state === 'recovery_required') return manager.recover(id);
  checkId(current, id);
  if (current.state !== 'recovery_required') throw new Error(`Run ${id} is ${current.state}; recover is only valid for recovery_required`);
  const result = await manager.recover(id);
  if (result.id !== undefined && result.id !== id) throw new Error('VRAM manager recovered a different run ID');
  return result;
}

async function main(argv: string[]): Promise<void> {
  const [command, arg] = argv;
  if (command === 'schemas' && argv.length === 1) {
    const schemas = (await createRuntime(false)).tools.map(({ name, description, parameters, promptGuidelines }) => ({
      name, description: [description, ...(promptGuidelines ?? [])].join(' '), parameters,
    }));
    schemas.push({ name: 'vram_offload', description: offloadDescription, parameters: offloadParameters });
    emit(schemas);
    return;
  }
  if (command === 'tool' && typeof arg === 'string' && argv.length === 2) {
    if (arg === 'vram_offload') return runHermesOffload();
    const result = await runTool(arg);
    emit({ result });
    return;
  }
  if (command === 'status' && argv.length === 1) {
    emit({ result: await commandStatus() });
    return;
  }
  if (command === 'connect' && argv.length === 1) {
    emit({ result: await commandConnect() });
    return;
  }
  if (command === 'resume' && (argv.length === 1 || (argv.length === 2 && arg))) {
    emit({ result: await commandResume(arg) });
    return;
  }
  if ((command === 'cancel' || command === 'recover') && argv.length === 2 && arg) {
    const result = command === 'cancel' ? await commandCancel(arg) : await commandRecover(arg);
    emit({ result });
    return;
  }
  throw new Error('Usage: hermes.js schemas | tool <name> | status | connect | resume [id] | cancel <id> | recover <id>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    emit({ error: errorText(error) });
    process.exitCode = 1;
  });
}
