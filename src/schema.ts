// 首次请求时自动建表，一键部署后无需手动执行 SQL。
// 语句直接取自 migrations/，并写入 Wrangler 的 d1_migrations 记录表，
// 因此之后仍可用 `wrangler d1 migrations apply` 继续执行新迁移，二者互不重复。
import m0001 from '../migrations/0001_initial.sql';
import m0002 from '../migrations/0002_shortcut_tokens.sql';
import m0003 from '../migrations/0003_cleanup_throttle.sql';
import m0004 from '../migrations/0004_reliability_thumbnails.sql';

export const MIGRATIONS: [string, string][] = [
  ['0001_initial.sql', m0001],
  ['0002_shortcut_tokens.sql', m0002],
  ['0003_cleanup_throttle.sql', m0003],
  ['0004_reliability_thumbnails.sql', m0004],
];

let ready: Promise<void> | undefined;

export function ensureSchema(db: D1Database): Promise<void> {
  ready ||= init(db).catch(error => { ready = undefined; throw error; });
  return ready;
}

async function applied(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare('SELECT name FROM d1_migrations').all<{ name: string }>();
  return new Set(results.map(row => row.name));
}

async function init(db: D1Database): Promise<void> {
  await db.prepare('CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)').run();
  let done = await applied(db);
  for (const [name, sql] of MIGRATIONS) {
    if (done.has(name)) continue;
    try {
      // 先登记迁移名：并发的另一个实例会因 UNIQUE 冲突让整批回滚，不会重复执行 ALTER 等语句。
      await db.batch([
        db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(name),
        ...statements(sql).map(statement => db.prepare(statement)),
      ]);
    } catch (error) {
      done = await applied(db);
      if (!done.has(name)) throw error;
    }
  }
}

// 把迁移文件拆成单条语句；触发器体内含分号，需读到 END; 为止。
export function statements(sql: string): string[] {
  const out: string[] = [];
  let current: string[] = [];
  for (const line of sql.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('--')) continue;
    current.push(line);
    const trigger = /^CREATE\s+TRIGGER\b/i.test(current[0].trim());
    if (trigger ? /\bEND;$/i.test(trimmed) : trimmed.endsWith(';')) {
      out.push(current.join('\n').trim().replace(/;$/, ''));
      current = [];
    }
  }
  if (current.join('').trim()) throw new Error('Invalid migration file');
  return out;
}
