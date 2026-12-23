import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { connectAndWait } from './client-tools.js';
import { parseConfig } from './config.js';
import { ManagerClient } from './manager-client.js';

const usage = `npm run models -- list [--url URL]
npm run models -- switch MODEL [--url URL]

接続先の既定値は http://127.0.0.1:8090 です。認証には COMFY_MANAGER_TOKEN を使います。`;

async function main() {
  const { values, positionals } = parseArgs({
    options: { url: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  });
  if (values.help) return console.log(usage);
  const [command = 'list', model] = positionals;
  const manager = new ManagerClient(parseConfig({ managerUrl: values.url }));
  if (command === 'list' && positionals.length <= 1) {
    for (const { name, status } of await manager.listModels()) console.log(`${name}\t${status}`);
    return;
  }
  if (command !== 'switch' || !model?.trim() || positionals.length !== 2) throw new Error(usage);
  await connectAndWait(manager, model, randomUUID(), {
    resumeHint: 'npm run models -- list で確認してください。',
    ui: { notify(message, level) {
      if (level === 'warning') {
        process.exitCode = 1;
        console.error(message);
      } else console.log(message);
    } },
  }, () => true);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
