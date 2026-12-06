/**
 * 持久化长期记忆模块（基于 Node.js 原生内置的 node:sqlite，零外部依赖）
 *
 * 重点学习点（记忆治理）：
 * 1. 按 user_id 隔离：不同用户的默认钱包互不干扰（见 tests/runtime.test.ts 的双用户隔离测试）。
 * 2. 冲突覆盖而非无限追加：使用 `ON CONFLICT(user_id) DO UPDATE`，同一用户始终只保留一条最新偏好，
 *    避免库里同时存在“只看支付宝”和“看全部钱包”两条矛盾记录让模型犯糊涂。
 * 3. 数据库层兜底约束：用 SQL 的 `CHECK (scope IN ('all', 'alipay', 'bank'))` 防止脏数据落库。
 * 4. 支持传入 ':memory:' 创建内存数据库，方便 eval 和单元测试每次跑在完全干净的沙箱里。
 */
import { DatabaseSync } from 'node:sqlite';
import type { Preference, Scope } from './types.ts';

/**
 * 打开（或新建）SQLite 记忆库，返回 read / save / close 三个操作方法。
 * @param path 数据库文件路径（如 data/memory.sqlite）或 ':memory:'（内存库）
 */
export function openMemory(path: string) {
  const db = new DatabaseSync(path);

  // 建表：每个 user_id 主键唯一，记录偏好范围、触发保存的原话以及更新时间
  db.exec(`CREATE TABLE IF NOT EXISTS payment_wallet_preferences (
    user_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('all', 'alipay', 'bank')),
    quote TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);

  // 预编译 SQL 语句（Prepared Statement），既防 SQL 注入又提升重复查询性能
  const read = db.prepare(
    'SELECT scope, quote, updated_at AS updatedAt FROM payment_wallet_preferences WHERE user_id = ?',
  );

  // Upsert 语义：首次保存时插入；再次保存新偏好（如“以后默认看全部钱包”）时原地更新
  const save = db.prepare(`INSERT INTO payment_wallet_preferences (user_id, scope, quote, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      scope = excluded.scope, quote = excluded.quote, updated_at = excluded.updated_at`);

  return {
    /** 读取指定用户的持久化偏好；从未设置过则返回 null */
    read(userId: string): Preference | null {
      const row = read.get(userId);
      return row
        ? { scope: row.scope as Scope, quote: String(row.quote), updatedAt: String(row.updatedAt) }
        : null;
    },

    /** 写入或覆盖指定用户的默认钱包偏好，并返回落库后的最新记录 */
    save(userId: string, scope: Scope, quote: string): Preference {
      const updatedAt = new Date().toISOString();
      save.run(userId, scope, quote, updatedAt);
      return { scope, quote, updatedAt };
    },

    /** 关闭数据库连接（测试清理或进程退出时调用） */
    close() {
      db.close();
    },
  };
}

/** 供其他模块引用的 Memory 实例类型 */
export type Memory = ReturnType<typeof openMemory>;
