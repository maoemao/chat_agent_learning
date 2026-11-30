import { DatabaseSync } from 'node:sqlite';
import type { Preference, Scope } from './types.ts';

export function openMemory(path: string) {
  const db = new DatabaseSync(path);
  // 新场景使用自己的偏好表，避免把旧场景中的客户原话解释成新的付款账户。
  db.exec(`CREATE TABLE IF NOT EXISTS payment_wallet_preferences (
    user_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('all', 'alipay', 'bank')),
    quote TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  const read = db.prepare('SELECT scope, quote, updated_at AS updatedAt FROM payment_wallet_preferences WHERE user_id = ?');
  // 一个用户只保留一条默认钱包偏好。第一次保存时插入，再说“以后默认看全部钱包”就更新原有记录。
  const save = db.prepare(`INSERT INTO payment_wallet_preferences (user_id, scope, quote, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      scope = excluded.scope, quote = excluded.quote, updated_at = excluded.updated_at`);
  return {
    // 新一轮只要带同一个 userId，就能读回上次的 scope 和客户原话，即使页面已经刷新。
    read(userId: string): Preference | null {
      const row = read.get(userId);
      return row ? { scope: row.scope as Scope, quote: String(row.quote), updatedAt: String(row.updatedAt) } : null;
    },
    save(userId: string, scope: Scope, quote: string): Preference {
      const updatedAt = new Date().toISOString();
      save.run(userId, scope, quote, updatedAt);
      return { scope, quote, updatedAt };
    },
    close() { db.close(); },
  };
}
export type Memory = ReturnType<typeof openMemory>;
