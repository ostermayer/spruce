import type { DatabaseSync } from 'node:sqlite';

export type SqlParam = string | number | null;

interface ExpoSqliteDbStub {
  execAsync: (sql: string) => Promise<void>;
  runAsync: (sql: string, params?: SqlParam[]) => Promise<{ changes: number }>;
  getFirstAsync: (sql: string, params?: SqlParam[]) => Promise<unknown>;
  getAllAsync: (sql: string, params?: SqlParam[]) => Promise<unknown[]>;
  withExclusiveTransactionAsync: (fn: (txn: ExpoSqliteDbStub) => Promise<void>) => Promise<void>;
}

/** expo-sqlite's async calls over node:sqlite: enough to run PineDatabase in Node. */
export function expoSqliteOver(sqlite: DatabaseSync): ExpoSqliteDbStub {
  const db: ExpoSqliteDbStub = {
    execAsync: async (sql: string) => {
      sqlite.exec(sql);
    },
    runAsync: async (sql: string, params: SqlParam[] = []) => ({
      changes: Number(sqlite.prepare(sql).run(...params).changes),
    }),
    getFirstAsync: async (sql: string, params: SqlParam[] = []) =>
      sqlite.prepare(sql).get(...params) ?? null,
    getAllAsync: async (sql: string, params: SqlParam[] = []) => sqlite.prepare(sql).all(...params),
    withExclusiveTransactionAsync: async (fn) => {
      sqlite.exec('BEGIN');
      try {
        await fn(db);
        sqlite.exec('COMMIT');
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return db;
}
