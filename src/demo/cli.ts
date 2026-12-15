import { approve, execute, fakeExecutor, init, inspect } from './sales.js';

async function main(): Promise<void> {
  const [command, dir, id, option] = process.argv.slice(2);
  if (!dir) throw new Error('Usage: node dist/demo/cli.js <init|show|approve|run> <directory> [action-id] [reviewer|--pause-after-write|--read-unknown]');
  if (command === 'init' && !id) { init(dir); console.log('Draft created'); return; }
  if (command === 'show' && !id) { console.log(JSON.stringify(inspect(dir), null, 2)); return; }
  if (command === 'approve' && id && option) { approve(dir, id, option); console.log(`Approved ${id} by ${option}`); return; }
  if (command === 'run' && id && (!option || option === '--pause-after-write' || option === '--read-unknown')) {
    const pause = option === '--pause-after-write' ? async (): Promise<void> => {
      console.log('AFTER_WRITE_READY_FOR_KILL');
      await new Promise<void>(() => { setInterval(() => {}, 60_000); });
    } : undefined;
    console.log(await execute(dir, id, fakeExecutor(dir, option === '--read-unknown'), pause));
    return;
  }
  throw new Error('Invalid command or arguments');
}
main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
