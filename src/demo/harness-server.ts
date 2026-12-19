import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import { TASK_ID, initScenario, openScenario, readInventory } from './harness-scenario.js';

// Local-only server for the timeline page: JSON API over the sample task plus optional static files.
// Usage: node dist/demo/harness-server.js <state-dir> [--port 4318] [--static ui/dist]

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [dir] = args;
  if (dir === undefined) throw new Error('Usage: harness-server <state-dir> [--port 4318] [--static <dir>]');
  const stateDir: string = dir;
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const port = Number(flag('--port') ?? 4318);
  const staticDir = flag('--static') ? resolve(flag('--static')!) : undefined;
  if (!existsSync(join(stateDir, 'sandbox-inventory.json'))) await initScenario(stateDir);

  const scenario = openScenario(stateDir);
  let busy = false;

  async function snapshot() {
    const task = await scenario.store.load(TASK_ID);
    const pending = [];
    for (const event of task?.events ?? []) {
      if (event.type !== 'approval.requested') continue;
      const proposal = await scenario.gate.getProposal(String(event.detail?.proposalId));
      if (proposal?.status === 'pending') {
        pending.push({ stepId: event.stepId, proposalId: proposal.id, summary: proposal.summary, diff: proposal.diff });
      }
    }
    return { task, inventory: readInventory(stateDir), pending, busy };
  }

  function send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  async function exclusive(res: ServerResponse, work: () => Promise<unknown>): Promise<void> {
    if (busy) return send(res, 409, { error: 'a run is already in progress' });
    busy = true;
    try {
      await work();
    } finally {
      busy = false;
    }
    send(res, 200, await snapshot());
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    const handle = async (): Promise<void> => {
      if (route === 'GET /api/task') return send(res, 200, await snapshot());
      if (route === 'POST /api/resume') return exclusive(res, () => scenario.runner.run(TASK_ID));
      if (route === 'POST /api/approve') {
        return exclusive(res, async () => {
          await scenario.approvePending();
          await scenario.runner.run(TASK_ID);
        });
      }
      if (req.method === 'GET' && staticDir) {
        const file = resolve(staticDir, `.${url.pathname === '/' ? '/index.html' : url.pathname}`);
        if (file.startsWith(staticDir + sep) && existsSync(file) && statSync(file).isFile()) {
          res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
          return void res.end(readFileSync(file));
        }
      }
      send(res, 404, { error: 'not found' });
    };
    handle().catch((error: unknown) => send(res, 500, { error: error instanceof Error ? error.message : String(error) }));
  });
  server.listen(port, '127.0.0.1', () => {
    const { port: bound } = server.address() as AddressInfo;
    console.log(`Harness timeline API on http://127.0.0.1:${bound}${staticDir ? ' (serving UI)' : ''}`);
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
