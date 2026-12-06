// Child process for the store test: claims the due occurrence of every command, competing with other workers.
// Arguments: <data folder> <now>. Prints the ids it claimed as JSON.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { claimOccurrence } from '../../runs';
import { Store } from '../../store';

async function main() {
  const [dataDir, nowText] = process.argv.slice(2);
  const now = Number(nowText);
  const store = new Store(dataDir);
  await store.refresh();
  const counterFile = path.join(dataDir, 'counter.txt');
  const claimed: string[] = [];
  for (const { id } of store.snapshot.commands) {
    const result = await store.updateState((state, commands) => {
      const cmd = commands.find((c) => c.id === id);
      return cmd ? claimOccurrence(state, cmd, now, process.pid, () => false) : 'none';
    });
    if (result === 'run') claimed.push(id);
    // A plain read and write: only the lock keeps two workers from losing an increment.
    await store.withLock(async () => {
      const count = Number(await fs.readFile(counterFile, 'utf8').catch(() => '0'));
      await fs.writeFile(counterFile, String(count + 1));
    });
  }
  process.stdout.write(JSON.stringify(claimed));
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error));
  process.exit(1);
});
