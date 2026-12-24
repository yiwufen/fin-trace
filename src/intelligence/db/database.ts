// SQLite 访问层 — 使用 Node 内置 node:sqlite，运行环境不支持时由上层降级
// 生产镜像与 CI 为 Node 22（>=22.5 内置该模块）；Node 20 下情报模块不可用，聊天不受影响

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { runMigrations } from "./migrations.js";

export type SqlParam = string | number | null;

export class IntelligenceDatabase {
  readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  get<T>(sql: string, ...params: SqlParam[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SqlParam[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SqlParam[]): void {
    this.db.prepare(sql).run(...params);
  }

  /** 短事务；嵌套调用使用 savepoint，避免网络等待期间占用写锁 */
  transaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
    } else {
      this.db.exec(`SAVEPOINT sp_${this.txDepth}`);
    }
    this.txDepth += 1;
    try {
      const result = fn();
      this.txDepth -= 1;
      if (this.txDepth === 0) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec(`RELEASE SAVEPOINT sp_${this.txDepth}`);
      }
      return result;
    } catch (err) {
      const depth = this.txDepth - 1;
      this.txDepth = depth;
      try {
        if (depth === 0) {
          this.db.exec("ROLLBACK");
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT sp_${depth}`);
          this.db.exec(`RELEASE SAVEPOINT sp_${depth}`);
        }
      } catch {
        // 连接已失效时忽略，保留原始错误
      }
      throw err;
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // 已关闭
    }
  }
}

/** 打开（或创建）数据库并执行迁移。目录不存在时创建。 */
export async function openIntelligenceDatabase(path: string): Promise<IntelligenceDatabase> {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const mod = (await import("node:sqlite")) as unknown as {
    DatabaseSync: new (path: string) => DatabaseSync;
  };
  const db = new mod.DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  if (path !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
  }
  const wrapper = new IntelligenceDatabase(db);
  runMigrations(wrapper);
  return wrapper;
}