import { Check } from 'typebox/value';
import { offloadDescription, offloadParameters, runOffload } from './offload-client.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { createClientTools, connectAndWait, displayOperationPhase, setStatus, waitForRecovery, waitForRun, type LocalRun } from './client-tools.js';
import { randomUUID } from 'node:crypto';
import { loadConfig, matchingLlamaUrl, saveEnabled, saveManagerUrl } from './config.js';
import { ComfyClient } from './comfy.js';
import { ManagerClient, ManagerConnectionError, ManagerHttpError, type RunState } from './manager-client.js';

const TERMINAL = new Set(['complete', 'failed', 'cancelled']);
const COMFY_TOOLS = ['comfy_workflow', 'comfy_generate', 'comfy_model', 'vram_offload'] as const;
interface Runtime { manager: ManagerClient; comfy: ComfyClient }
interface SetupContext extends AuthContext { cwd: string; model?: { id?: string }; hasUI?: boolean; isIdle(): boolean; ui: { input(prompt: string, value: string): Promise<string | undefined>; notify(message: string, level?: string): void; setStatus?(key: string, value: string | undefined): void } }
type AuthContext = { modelRegistry?: { getProviderAuth?: (provider: string) => Promise<{ auth?: { apiKey?: string; baseUrl?: string }; env?: Record<string, string> } | undefined> } };

export default function extension(pi: ExtensionAPI): void {
  const runtimes = new Map<string, Runtime>();
  const recoverNotices = new Map<string, string>();
  const recoverMonitors = new Set<string>();
  const operationStatusOwner = new Map<string, string>();
  const syncDisabledTools = (cwd: string) => {
    if (loadConfig(cwd).enabled) return;
    const comfy = new Set<string>(COMFY_TOOLS);
    pi.setActiveTools(pi.getActiveTools().filter(name => !comfy.has(name)));
  };
  const setToolsEnabled = (enabled: boolean) => {
    const current = pi.getActiveTools();
    const comfy = new Set<string>(COMFY_TOOLS);
    pi.setActiveTools(enabled
      ? [...current, ...COMFY_TOOLS.filter(name => !current.includes(name))]
      : current.filter(name => !comfy.has(name)));
  };
  const requireEnabled = (cwd: string) => {
    if (!loadConfig(cwd).enabled) throw new Error('ComfyUI tools are disabled. Use /comfy to enable them.');
  };
  pi.on('session_start', (_event, ctx) => { syncDisabledTools(ctx.cwd); });
  pi.on('before_agent_start', (_event, ctx) => { syncDisabledTools(ctx.cwd); });
  const runtime = (cwd: string) => {
    let value = runtimes.get(cwd);
    if (!value) {
      const config = loadConfig(cwd);
      value = {
        manager: new ManagerClient(config),
        comfy: new ComfyClient(`${config.managerUrl}/comfy`, { outputDir: config.outputDir, apiKey: config.apiKey, requestMs: config.timeouts.requestMs, generationMs: 0 }),
      };
      runtimes.set(cwd, value);
    }
    return value;
  };

  const refreshAuth = async (ctx: AuthContext, cwd: string, client = runtime(cwd)) => {
    const fallback = loadConfig(cwd).apiKey;
    let apiKey = fallback;
    try {
      const auth = await ctx.modelRegistry?.getProviderAuth?.('llama.cpp');
      const key = auth?.auth?.apiKey;
      if (key && key !== 'local') {
        const llamaUrl = auth?.env?.LLAMA_BASE_URL;
        const matches = llamaUrl !== undefined
          ? matchingLlamaUrl(client.manager.baseUrl, llamaUrl)
          : matchingLlamaUrl(client.manager.baseUrl, auth?.auth?.baseUrl, true);
        if (matches) apiKey = key;
      }
    } catch { /* Keep using the explicitly configured manager token. */ }
    client.manager.setApiKey(apiKey);
    client.comfy.setApiKey(apiKey);
    return client;
  };

  for (const tool of createClientTools({ requireEnabled, refreshAuth })) {
    pi.registerTool(tool);
  }

  pi.registerTool({
    name: 'vram_offload', label: 'VRAM offload', description: offloadDescription,
    parameters: offloadParameters, exposure: 'model-only', executionMode: 'sequential',
    reachesTools: input => Array.isArray(input.tools) ? input.tools.map(tool => String(tool?.name)) : [],
    async execute(_id, args, signal, onUpdate, ctx) {
      requireEnabled(ctx.cwd);
      const modelId = ctx.model?.id;
      if (!modelId) throw new Error('Select a model before offloading');
      const { manager } = await refreshAuth(ctx, ctx.cwd);
      const output = await runOffload(manager, modelId, args, {
        async validate(tools) {
          for (const { name, arguments: input } of tools) {
            const tool = ctx.tools?.find(candidate => candidate.name === name);
            if (!tool || typeof ctx.executeTool !== 'function') throw new Error(`Tool unavailable for nested execution: ${name}`);
            if (!Check(tool.parameters, input)) throw new Error(`Invalid arguments for ${name}`);
          }
        },
        async execute(name, input, signal) {
          const { result, isError } = await ctx.executeTool(name, input, { signal });
          const output = result.content.map(item => item.type === 'text' ? item.text : '[image omitted]').join('\n');
          return { isError, output };
        },
      }, signal, message => onUpdate?.({ content: [{ type: 'text', text: message }], details: undefined }));
      return { content: [{ type: 'text', text: output }], details: JSON.parse(output) };
    },
  });

  pi.registerCommand('comfy', {
    description: 'ComfyUIツールの有効・無効切替、状態確認、待機・復旧、接続設定',
    async handler(args, ctx) {
      try {
        const command = args.trim();
        const initialConfig = loadConfig(ctx.cwd);
        if (!initialConfig.enabled) {
          const status = 'ComfyUIツール: 無効';
          if (command === 'status' || !ctx.hasUI) { ctx.ui.notify(status, 'info'); return; }
          if (command) throw new Error('使い方: /comfy（操作メニュー）または /comfy status');
          const choice = await ctx.ui.select(status, ['ComfyUIツールを有効にする', '閉じる']);
          if (choice !== 'ComfyUIツールを有効にする') return;
          if (!ctx.isIdle()) throw new Error('Piが実行中のため切り替えできません。アイドル状態で再度お試しください。');
          await saveEnabled(ctx.cwd, true);
          setToolsEnabled(true);
          ctx.ui.notify('ComfyUIツールを有効にしました。次の推論リクエストから利用できます。', 'info');
          return;
        }
        if (command === 'status') {
          const { manager } = await refreshAuth(ctx, ctx.cwd);
          const state = await manager.status();
          const local = await manager.readLocalRun<LocalRun>();
          ctx.ui.notify(`ComfyUIツール: 有効\n${formatComfyStatus(state, local, manager.baseUrl, ctx.model?.id)}`, 'info');
          return;
        }
        if (command && command !== 'status') throw new Error('使い方: /comfy（操作メニュー）または /comfy status');
        if (!ctx.hasUI) {
          const { manager } = await refreshAuth(ctx, ctx.cwd);
          ctx.ui.notify(`ComfyUIツール: 有効\n${formatComfyStatus(await manager.status(), await manager.readLocalRun<LocalRun>(), manager.baseUrl, ctx.model?.id)}`, 'info');
          return;
        }

        // Keep menu entry available even when the manager is down so its URL can be repaired.
        const { manager } = await refreshAuth(ctx, ctx.cwd);
        const localAtOpen = await manager.readLocalRun<LocalRun>();
        let state: RunState | undefined;
        let statusError: string | undefined;
        try { state = await manager.status(); } catch (error) { statusError = errorMessage(error); }
        const lines = ['ComfyUIツール: 有効', formatComfyStatus(state, localAtOpen, manager.baseUrl, ctx.model?.id)];
        if (statusError) lines.push(`接続エラー: ${statusError}`);
        const unresolved = Boolean(localAtOpen) || (state && (busy(state) || state.state === 'recovery_required'));
        const lease = state?.offload;
        const choices = [
          '状態を表示',
          ...(lease?.state === 'offloaded' || lease?.state === 'preparing' ? ['オフロードをキャンセル'] : []),
          ...(lease?.state === 'recovery_required' ? ['オフロードから復旧'] : []),
          ...(unresolved ? ['生成の待機・復旧を続ける'] : []),
          ...(state && busy(state) ? ['生成をキャンセル'] : []),
          ...(!unresolved && (!lease || lease.state === 'complete') ? ['LLMを接続（現在のモデル）'] : []),
          '接続設定', 'ComfyUIツールを無効にする', '閉じる',
        ];
        const choice = await ctx.ui.select(lines.join('\n'), choices);
        if (!choice || choice === '閉じる') return;
        if (choice === 'ComfyUIツールを無効にする') {
          if (!ctx.isIdle()) throw new Error('Piが実行中のため切り替えできません。アイドル状態で再度お試しください。');
          await saveEnabled(ctx.cwd, false);
          setToolsEnabled(false);
          ctx.ui.notify('ComfyUIツールを無効にしました。次の推論リクエストから反映されます。実行中のホスト生成は継続します。', 'info');
          return;
        }
        if (choice === '状態を表示') {
          ctx.ui.notify(lines.join('\n'), statusError ? 'warning' : 'info'); return;
        }
        if (choice === '接続設定') {
          const setting = await ctx.ui.select('接続設定', ['接続先を変更', '接続先を初期値に戻す', '戻る']);
          if (setting && setting !== '戻る') {
            await configureManagerUrl(ctx, runtime(ctx.cwd), setting === '接続先を初期値に戻す');
          }
          return;
        }
        if (choice === 'LLMを接続（現在のモデル）') {
          const operationId = randomUUID();
          operationStatusOwner.set(ctx.cwd, operationId);
          await connectAndWait(manager, ctx.model?.id, operationId, ctx, () => operationStatusOwner.get(ctx.cwd) === operationId);
          return;
        }
        if (choice === 'オフロードをキャンセル' && lease) {
          await manager.cancelOffload(lease.id);
          ctx.ui.notify('オフロードのキャンセルを依頼しました。', 'info');
          return;
        }
        if (choice === 'オフロードから復旧' && lease) {
          await manager.recover(lease.id);
          ctx.ui.notify('モデルの復旧を依頼しました。', 'info');
          return;
        }
        if (choice === '生成をキャンセル') {
          const confirmed = await ctx.ui.select('実行中のComfyUI生成をキャンセルしますか？', ['戻る', 'キャンセルする']);
          if (confirmed !== 'キャンセルする') return;
          await manager.cancel(state?.id ?? localAtOpen?.id);
          ctx.ui.notify('生成のキャンセルを依頼しました。モデルの復帰が完了するまで /comfy で状態を確認できます。', 'info');
          return;
        }
        if (choice === '生成の待機・復旧を続ける') {
          let result: unknown;
          const local = await manager.readLocalRun<LocalRun>();
          let current = await manager.status();
          if (local && TERMINAL.has(current.state) && current.id === local.id) {
            const result = await waitForRun(manager, runtime(ctx.cwd).comfy, local, current, ctx.signal, ctx);
            notifyRunResult(ctx, result); return;
          }
          if (local && !busy(current) && (current.state === 'idle' || current.id !== local.id)) {
            await manager.clearLocalRun();
            ctx.ui.notify('ホスト側に該当する実行中の生成はありません。古いPi待機記録を削除しました。生成は再送していません。', 'info'); return;
          }
          if (current.state === 'recovery_required') {
            if (local && current.id && current.id !== local.id) throw new Error(`保存された生成 ${local.id} と管理側の生成 ${current.id} が一致しません。安全のため続行を止めました。`);
            current = await waitForRecovery(manager, await manager.recover(local?.id), ctx.signal, ctx);
            if (local && current.id === local.id && TERMINAL.has(current.state)) {
              const result = await waitForRun(manager, runtime(ctx.cwd).comfy, local, current, ctx.signal, ctx);
              notifyRunResult(ctx, result); return;
            }
            if (local && (TERMINAL.has(current.state) || current.state === 'idle')) {
              await manager.clearLocalRun();
              ctx.ui.notify('ホスト側の生成は終了していました。保存されたPiの待機記録を削除しました。生成は再送していません。', 'info'); return;
            }
          }
          if (!local && !busy(current)) { result = current; }
          else {
            const saved: LocalRun = local ?? { version: 1, id: current.id ?? '', startedAt: Date.now(), downloaded: {} };
            if (!saved.id) throw new Error('VRAM manager has no resumable run');
            if (!local) await manager.saveLocalRun(saved);
            if (current.id !== saved.id) throw new Error(`VRAM manager does not have saved run ${saved.id}; it will not be resubmitted`);
            result = await waitForRun(manager, runtime(ctx.cwd).comfy, saved, current, ctx.signal, ctx);
          }
          notifyRunResult(ctx, result); return;
        }
      } catch (error) { ctx.ui.notify(`${errorMessage(error)}\n操作メニュー: /comfy`, 'error'); }
    },
  });

  pi.on('input', async (_event, ctx) => {
    if (!loadConfig(ctx.cwd).enabled) return { action: 'continue' as const };
    const manager = (await refreshAuth(ctx, ctx.cwd)).manager;
    const local = await manager.readLocalRun<LocalRun>();
    let state: RunState;
    try { state = await manager.status(); }
    catch { if (local) { ctx.ui.notify('生成状態を確認できません。/comfy メニューから待機・復旧を続けてください。', 'warning'); return { action: 'handled' as const }; } return { action: 'continue' as const }; }
    const operation = state.modelOperation;
    if (operation?.operation === 'recover') {
      const key = `${operation.id}:${operation.state}`;
      const elapsed = Math.floor(Number(operation.elapsedMs ?? 0) / 1000);
      if (operation.state === 'accepted' || operation.state === 'running') {
        setStatus(ctx, `VRAM復旧 ${displayOperationPhase(operation.phase ?? operation.state)} · ${elapsed}秒`);
        if (recoverNotices.get(ctx.cwd) !== operation.id) {
          recoverNotices.set(ctx.cwd, operation.id);
          ctx.ui.notify(`VRAM managerがモデル復旧を実行中です（${displayOperationPhase(operation.phase ?? operation.state)}）。`, 'warning');
        }
        void monitorRecovery(ctx.cwd, manager, operation.id, ctx).catch(() => undefined);
      }
      if (operation.state !== 'accepted' && operation.state !== 'running' && recoverNotices.get(ctx.cwd) !== key) {
        recoverNotices.set(ctx.cwd, key);
        setStatus(ctx, operation.state === 'complete' ? 'VRAM復旧完了' : 'VRAM復旧失敗');
        ctx.ui.notify(operation.state === 'complete'
          ? 'VRAM managerのモデル復旧が完了しました。'
          : `VRAM managerのモデル復旧に失敗しました。${operation.error ? `\n${operation.error}` : ''}`, operation.state === 'complete' ? 'info' : 'warning');
      }
    }
    if (local || busy(state)) {
      ctx.ui.notify('ComfyUI処理が実行中か復旧待ちです。/comfy メニューから状態を確認してください。', 'warning');
      return { action: 'handled' as const };
    }
    return { action: 'continue' as const };
  });

  pi.on('agent_end', async (event, ctx) => {
    if (!ctx.hasUI || !loadConfig(ctx.cwd).enabled) return;
    const last = event.messages.at(-1);
    if (last?.role !== 'assistant' || last.stopReason !== 'error') return;
    const errorText = [last.errorMessage, last.content]
      .flatMap(value => typeof value === 'string' ? [value] : Array.isArray(value) ? value.map(part => typeof part === 'string' ? part : 'text' in part ? part.text : '') : [])
      .join('\n');
    if (!/the engine stopped unexpectedly|the engine stopped while this request waited; it was not sent|strata stopped after the automatic recovery attempt|strata automatic recovery failed/i.test(errorText)) return;
    try {
      const { manager } = await refreshAuth(ctx, ctx.cwd);
      const state = await manager.status();
      const operation = state.modelOperation;
      if (operation?.operation !== 'recover') return;
      if (operation.state === 'complete' || operation.state === 'failed') {
        const key = `${operation.id}:${operation.state}`;
        if (recoverNotices.get(ctx.cwd) !== key) {
          recoverNotices.set(ctx.cwd, key);
          setStatus(ctx, operation.state === 'complete' ? 'VRAM復旧完了' : 'VRAM復旧失敗');
          ctx.ui.notify(operation.state === 'complete'
            ? 'VRAM managerのモデル復旧が完了しました。もう一度送信してください。'
            : `VRAM managerのモデル復旧に失敗しました。${operation.error ? `\n${operation.error}` : ''}`, operation.state === 'complete' ? 'info' : 'warning');
        }
        return;
      }
      if (operation.state !== 'accepted' && operation.state !== 'running') return;
      if (recoverNotices.get(ctx.cwd) !== operation.id) {
        recoverNotices.set(ctx.cwd, operation.id);
        ctx.ui.notify(`LLM処理がエラー終了しました。VRAM managerのモデル復旧は継続中です（${operation.phase ?? operation.state}）。`, 'warning');
      }
      void monitorRecovery(ctx.cwd, manager, operation.id, ctx).catch(() => undefined);
    } catch { /* Keep the original assistant error as the primary result. */ }
  });

  async function ensureSetupAllowed(ctx: { cwd: string; isIdle(): boolean }, initial: Runtime): Promise<void> {
    if (!ctx.isIdle()) throw new Error('Cannot change the manager URL while Pi is running a turn or tool');
    if (runtimes.get(ctx.cwd) !== initial) throw new Error('接続設定中にランタイムが変わりました。/comfy からやり直してください。');
    const { manager } = initial;
    const local = await manager.readLocalRun<LocalRun>();
    if (local) throw new Error('前回の生成記録が残っています。/comfy メニューから待機・復旧を続けてから接続先を変更してください。');
    let state: RunState | undefined;
    try { state = await manager.status(); } catch { /* Connection settings must remain available when the manager is unreachable. */ }
    if (state && busy(state)) throw new Error('実行中または復旧が必要な間は接続先を変更できません。/comfy メニューから処理を解決してください。');
  }

  async function configureManagerUrl(ctx: SetupContext, initial: Runtime, reset: boolean): Promise<void> {
    await refreshAuth(ctx, ctx.cwd, initial);
    await ensureSetupAllowed(ctx, initial);
    const config = loadConfig(ctx.cwd);
    const defaultUrl = 'http://127.0.0.1:8090';
    const value = await ctx.ui.input(`VRAM manager URL (Enter: ${reset ? defaultUrl : config.managerUrl})`, reset ? '' : config.managerUrl);
    if (value === undefined) return;
    await ensureSetupAllowed(ctx, initial);
    await saveManagerUrl(ctx.cwd, value.trim() || (reset ? defaultUrl : config.managerUrl));
    // Rebuild from the saved config before probing. refreshAuth applies the provider key
    // only when its llama.cpp URL matches this newly selected manager URL.
    runtimes.delete(ctx.cwd);
    operationStatusOwner.set(ctx.cwd, `url:${Date.now()}`);
    const updated = await refreshAuth(ctx, ctx.cwd);
    try {
      const state = await updated.manager.status();
      setStatus(ctx, `VRAM manager接続確認済み · ${state.state}`);
      ctx.ui.notify(`VRAM manager接続先を保存し、認証付きstatus確認に成功しました（状態: ${state.state}）。llama.cppの接続先も変更する場合は /login llama.cpp を実行してください。`, 'info');
    } catch (error) {
      const reason = error instanceof ManagerHttpError && (error.status === 401 || error.status === 403)
        ? `認証拒否 (HTTP ${error.status})。新しい接続先のAPIキーを確認してください。`
        : error instanceof ManagerConnectionError ? `新しい接続先から応答がありません。${errorMessage(error)}`
          : `status確認に失敗しました。${errorMessage(error)}`;
      setStatus(ctx, 'VRAM manager接続確認失敗');
      ctx.ui.notify(`VRAM manager接続先は保存しましたが、${reason}`, 'warning');
    }
  }

  function monitorRecovery(cwd: string, manager: ManagerClient, operationId: string, ctx: { hasUI?: boolean; ui: { notify(message: string, level?: string): void; setStatus?(key: string, value: string | undefined): void } }): Promise<void> {
    const key = `${cwd}:${operationId}`;
    if (recoverMonitors.has(key)) return Promise.resolve();
    recoverMonitors.add(key);
    operationStatusOwner.set(cwd, `recover:${operationId}`);
    return (async () => {
      const deadline = Date.now() + 10 * 60_000;
      let retry = manager.config.timeouts.pollMs;
      try {
        while (Date.now() < deadline) {
          if (operationStatusOwner.get(cwd) !== `recover:${operationId}` || runtimes.get(cwd)?.manager !== manager) return;
          let state: RunState;
          try { state = await manager.status(operationId); }
          catch (error) {
            if (!retryable(error)) return;
            await delay(retry);
            retry = Math.min(15_000, Math.max(retry * 2, manager.config.timeouts.pollMs));
            continue;
          }
          if (operationStatusOwner.get(cwd) !== `recover:${operationId}` || runtimes.get(cwd)?.manager !== manager) return;
          const operation = state.modelOperation;
          // A later operation replaced the tracked one; its state cannot prove this recovery finished.
          if (operation?.id !== operationId || operation.operation !== 'recover') return;
          const elapsed = Math.floor(Number(operation.elapsedMs ?? 0) / 1000);
          if (operation.state === 'complete' || operation.state === 'failed') {
            const noticeKey = `${operationId}:${operation.state}`;
            if (recoverNotices.get(cwd) !== noticeKey) {
              recoverNotices.set(cwd, noticeKey);
              setStatus(ctx, operation.state === 'complete' ? 'VRAM復旧完了' : 'VRAM復旧失敗');
              ctx.ui.notify(operation.state === 'complete'
                ? 'VRAM managerのモデル復旧が完了しました。もう一度送信してください。'
                : `VRAM managerのモデル復旧に失敗しました。${operation.error ? `\n${operation.error}` : ''}`, operation.state === 'complete' ? 'info' : 'warning');
            }
            return;
          }
          setStatus(ctx, `VRAM復旧 ${displayOperationPhase(operation.phase ?? operation.state)} · ${elapsed}秒`);
          retry = manager.config.timeouts.pollMs;
          await delay(retry);
        }
      } finally { recoverMonitors.delete(key); }
    })();
  }
}

function formatComfyStatus(state: RunState | undefined, local: LocalRun | undefined, managerUrl: string, modelId?: string): string {
  if (!state) return [`ComfyUI / VRAM manager`, `状態: 確認できません${local ? `（保存済み生成 ${local.id} の待機記録あり）` : ''}`, `接続先: ${managerUrl}`, `モデル: ${modelId ?? '未選択'}`, '次の操作: 接続設定からURLを確認してください。'].join('\n');
  const modelOperation = state.modelOperation;
  const vram = state.vram ?? state.vramUsed ?? state.vram_used;
  const vramText = typeof vram === 'number' ? `${Math.round(vram / (vram > 1024 * 1024 ? 1024 * 1024 : 1))} MiB`
    : vram && typeof vram === 'object' && ('usedMiB' in vram || 'freeMiB' in vram)
      ? `使用 ${String((vram as Record<string, unknown>).usedMiB ?? '不明')} / 空き ${String((vram as Record<string, unknown>).freeMiB ?? '不明')} / 合計 ${String((vram as Record<string, unknown>).totalMiB ?? '不明')} MiB`
      : vram === undefined ? '不明' : typeof vram === 'object' ? JSON.stringify(vram) : String(vram);
  const lease = state.offload;
  if (lease && lease.state !== 'complete') {
    const remaining = Math.max(0, Math.ceil((lease.expiresAt - Date.now()) / 1000));
    return [`VRAM オフロード: ${lease.state} (${lease.id})`, `モデル: ${lease.modelId}`, `VRAM: ${vramText}`,
      ...(lease.state === 'offloaded' ? [`残り ${remaining}秒 / 期限 ${new Date(lease.expiresAt).toLocaleString()}`] : []),
      ...(lease.error ? [lease.error] : [])].join('\n');
  }
  const stateLabel: Record<string, string> = { idle: '待機中', running: '実行中', complete: '完了', failed: '失敗', cancelled: 'キャンセル済み', recovery_required: '復旧が必要' };
  const phaseLabel: Record<string, string> = { idle: '待機中', queued: '待ち行列', generating: '生成中', starting: '起動中', loading_model: 'モデル読込中', unloading_model: 'モデル解放中', unloading_llm: 'LLM解放中', freeing_comfy: 'ComfyUIメモリ解放中', restoring_llm: 'LLM復元中', recovering: '復旧中', recovery_required: '復旧が必要', complete: '完了', failed: '失敗', cancelled: 'キャンセル済み', waiting_on_host: 'ホスト側の完了待ち', preparing: '準備中', waiting_for_inference: '推論完了待ち', checking_model_catalog: 'モデル一覧確認中', llama_unload: 'LLMモデル解放中', freeing_comfyui: 'ComfyUIメモリ解放中', waiting_for_vram: 'VRAM解放待ち', llama_load: 'LLMモデル読込中', loaded: 'モデル読込済み', retry_limit: '復旧再試行上限', retrying_llm_restore: 'LLM復元を再試行中' };
  const action = state.state === 'recovery_required' ? 'ComfyUIを再起動した場合は、起動後に「生成の待機・復旧を続ける」を選んでください。'
    : busy(state) ? 'メニューから待機を続けるか、必要なら生成をキャンセルできます。'
      : state.state === 'failed' ? 'エラーを確認し、必要ならComfyUIを復旧してください。'
        : '生成するには comfy_generate ツールを使えます。';
  const operationLabel: Record<string, string> = { connect: 'LLM接続', load: 'LLMモデル読込', unload: 'LLMモデル解放', recover: 'モデル復旧' };
  const modelOperationLines = modelOperation ? [
    `モデル操作: ${operationLabel[String(modelOperation.operation)] ?? String(modelOperation.operation ?? '不明')} ${String(modelOperation.model ?? '')} / ${phaseLabel[String(modelOperation.phase)] ?? String(modelOperation.phase ?? modelOperation.state ?? '不明')} / ${Math.floor(Number(modelOperation.elapsedMs ?? 0) / 1000)}秒`,
    ...(typeof modelOperation.error === 'string' ? [`モデル操作エラー: ${modelOperation.error}`] : []),
  ] : [];
  return [`ComfyUI / VRAM manager`, `状態: ${stateLabel[state.state] ?? state.state}`, `段階: ${state.phase ? phaseLabel[state.phase] ?? state.phase : '不明'}`, `管理サーバー: ${managerUrl}`, `モデル: ${modelId ?? '未選択'}`, `VRAM: ${vramText}`, ...modelOperationLines, ...(local ? [`Pi待機記録: ${local.id}`] : []), ...(state.error ? [`エラー: ${state.error}`] : []), `次の操作: ${action}`].join('\n');
}

function notifyRunResult(ctx: { ui: { notify(message: string, level?: string): void } }, value: unknown): void {
  const wrapper = value as { details?: unknown };
  const result = (wrapper.details ?? value) as { state?: string; completed?: Array<{ outputs?: Array<{ path?: string; filename?: string }> }>; error?: string };
  const outputs = result.completed?.flatMap(item => item.outputs ?? []).map(output => output.path ?? output.filename).filter(Boolean) ?? [];
  const message = result.state === 'complete' ? `生成が完了しました。${outputs.length ? `\n出力:\n${outputs.join('\n')}` : ''}`
    : result.state === 'recovery_required' ? `生成状態の復旧が必要です。/comfy メニューから再度お試しください。${result.error ? `\nエラー: ${result.error}` : ''}${outputs.length ? `\n取得済み出力:\n${outputs.join('\n')}` : ''}`
      : `生成状態: ${result.state ?? '不明'}${result.error ? `\nエラー: ${result.error}` : ''}${outputs.length ? `\n出力:\n${outputs.join('\n')}` : ''}`;
  ctx.ui.notify(message, result.state === 'failed' || result.state === 'recovery_required' ? 'warning' : 'info');
}

function busy(state: RunState): boolean { return state.state === 'running' || state.state === 'recovery_required'; }
function retryable(error: unknown): boolean {
  return error instanceof ManagerHttpError ? error.status === 429 || error.status >= 500
    : error instanceof TypeError || (error instanceof Error && error.name === 'AbortError');
}
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('Aborted')); return; }
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason ?? new Error('Aborted')); };
    function done() { signal?.removeEventListener('abort', abort); resolve(); }
    signal?.addEventListener('abort', abort, { once: true });
  });
}
