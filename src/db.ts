import pg from 'pg';

export class Store {
  private writer: pg.Pool;
  private reader: pg.Pool;

  constructor(writeUrl: string, readUrl: string) {
    this.writer = new pg.Pool({ connectionString: writeUrl, max: 5 });
    this.reader = new pg.Pool({ connectionString: readUrl, max: 3 });
  }

  async command<T = Record<string, unknown>>(sql: string, values: readonly unknown[] = []): Promise<T[]> {
    if (!/^CALL automation\./i.test(sql.trimStart())) throw new Error('Expected an automation command');
    return (await this.writer.query(sql, [...values])).rows as T[];
  }

  async inspect(runId: string) {
    type Snapshot = { run: Record<string, unknown>; actions: Record<string, unknown>[] };
    const { rows } = await this.reader.query<Snapshot>(`
      SELECT to_jsonb(r) AS run, COALESCE((
        SELECT jsonb_agg(jsonb_build_object('step', a.step, 'state', a.state, 'target', a.target,
          'attempt_count', a.attempt_count, 'remote_id', a.remote_id) ORDER BY a.seq)
        FROM automation.actions a WHERE a.run_id = r.id
      ), '[]'::jsonb) AS actions FROM automation.runs r WHERE r.id = $1`, [runId]);
    return rows[0] ?? null;
  }

  async close() {
    await Promise.all([this.writer.end(), this.reader.end()]);
  }
}

export function connect() {
  const write = process.env.AUTOMATION_DATABASE_URL;
  const read = process.env.AUTOMATION_READ_URL;
  if (!write || !read) throw new Error('Set AUTOMATION_DATABASE_URL and AUTOMATION_READ_URL, or run npm run dev');
  return new Store(write, read);
}
