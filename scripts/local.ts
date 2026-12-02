import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const [mode] = process.argv.slice(2);
if (!['test', 'demo', 'serve'].includes(mode)) throw new Error('Expected test, demo or serve');
const portProbe = createServer();
portProbe.listen(0, '127.0.0.1');
await once(portProbe, 'listening');
const address = portProbe.address();
if (!address || typeof address === 'string') throw new Error('No local TCP port');
await new Promise<void>(resolve => portProbe.close(() => resolve()));

const root = await mkdtemp(join(tmpdir(), 'blotato-pg-'));
const secret = () => randomBytes(24).toString('hex');
const ownerPassword = secret(), writePassword = secret(), readPassword = secret();
const cluster = new EmbeddedPostgres({
  databaseDir: join(root, 'pgdata'), port: address.port, user: 'blotato_fixture',
  password: ownerPassword, authMethod: 'scram-sha-256', persistent: false,
  initdbFlags: ['--encoding=UTF8', '-c', 'dynamic_shared_memory_type=mmap'],
  postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-k', root],
  onLog() {}, onError: console.error,
});
const url = (role: string, password: string) =>
  `postgresql://${role}:${password}@127.0.0.1:${address.port}/postgres`;
let started = false;
try {
  await cluster.initialise();
  await cluster.start();
  started = true;
  const migrator = new pg.Client({ connectionString: url('blotato_fixture', ownerPassword) });
  await migrator.connect();
  try {
    await migrator.query('BEGIN');
    await migrator.query(`CREATE ROLE automation_app LOGIN PASSWORD '${writePassword}'`);
    await migrator.query(`CREATE ROLE analytics_ro LOGIN PASSWORD '${readPassword}'`);
    await migrator.query('ALTER ROLE analytics_ro SET default_transaction_read_only = on');
    const dir = new URL('../supabase/migrations/', import.meta.url);
    const migrations = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
    for (const migration of migrations) await migrator.query(await readFile(new URL(migration, dir), 'utf8'));
    await migrator.query(await readFile(new URL('./grants.sql', import.meta.url), 'utf8'));
    await migrator.query('COMMIT');
  } finally { await migrator.end(); }

  const env = {
    ...process.env,
    AUTOMATION_DATABASE_URL: url('automation_app', writePassword),
    AUTOMATION_READ_URL: url('analytics_ro', readPassword),
  };
  const args = mode === 'test' ? ['--test', 'test/integration.test.ts']
    : [mode === 'demo' ? 'src/demo.ts' : 'src/server.ts'];
  const child = spawn(process.execPath, args, { stdio: 'inherit', env });
  const stop = () => child.kill('SIGTERM');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const [code, signal] = await once(child, 'exit');
    process.exitCode = typeof code === 'number' ? code : signal === 'SIGTERM' ? 0 : 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
} finally {
  if (started) await cluster.stop();
  await rm(root, { recursive: true, force: true });
}
