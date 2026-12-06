/** Railway Postgres 連線（pg＋kysely）。只用標準 SQL，不綁平台 SDK。 */
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Database {}

export function createPool(databaseUrl: string): pg.Pool {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 5, connectionTimeoutMillis: 10_000 });
  pool.on("connect", (client) => {
    void client.query("SET TIME ZONE 'Asia/Taipei'");
  });
  return pool;
}

export function createDb(pool: pg.Pool): Kysely<Database> {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
