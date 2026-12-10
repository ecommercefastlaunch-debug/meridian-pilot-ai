import postgres from "postgres";
import { env } from "./env";

type CustomTypes = { bigint: bigint };
export type Sql = postgres.Sql<CustomTypes>;
export type Tx = postgres.TransactionSql<CustomTypes>;
/** Anything that can run a tagged query: the pool or a transaction. */
export type Db = Sql | Tx;

const globalForDb = globalThis as unknown as { __mabSql?: Sql };

export function sql(): Sql {
  if (!globalForDb.__mabSql) {
    globalForDb.__mabSql = postgres(env().DATABASE_URL, {
      max: Number(process.env.DB_POOL_MAX ?? 10),
      idle_timeout: 20,
      prepare: false, // compatible with transaction-mode poolers (Neon/Supabase pgbouncer)
      onnotice: () => {},
      transform: { undefined: null },
      // int8 columns come back as JS bigint so money never passes through floats.
      // Aggregates must be cast back to ::bigint in SQL (sum() returns numeric).
      types: { bigint: postgres.BigInt },
    }) as unknown as Sql;
  }
  return globalForDb.__mabSql!;
}

export async function closeDb() {
  if (globalForDb.__mabSql) {
    await globalForDb.__mabSql.end({ timeout: 5 });
    globalForDb.__mabSql = undefined;
  }
}

/**
 * Run fn inside a transaction that can only see rows of the given brands.
 * Row-level security (migrations/0001_init.sql) enforces this in the database:
 * we switch to the unprivileged mab_app role and publish the brand list.
 */
export async function withBrandScope<T>(brandIds: string[], fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (brandIds.length === 0) throw new Error("withBrandScope requires at least one brand");
  for (const id of brandIds) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("invalid brand id");
  }
  return sql().begin(async (tx) => {
    await tx`select set_config('app.brand_ids', ${brandIds.join(",")}, true), set_config('app.system', 'off', true)`;
    if (await hasAppRole(tx)) await tx`set local role mab_app`;
    return fn(tx);
  }) as Promise<T>;
}

/** System context for schedulers and the worker. Every use must be brand-explicit in its queries. */
export async function withSystem<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return sql().begin(async (tx) => {
    await tx`select set_config('app.system', 'on', true)`;
    return fn(tx);
  }) as Promise<T>;
}

let appRoleKnown: boolean | null = null;
async function hasAppRole(tx: Tx): Promise<boolean> {
  if (appRoleKnown === null) {
    const [row] = await tx`select exists(select 1 from pg_roles where rolname = 'mab_app') as ok,
      pg_has_role(current_user, 'mab_app', 'MEMBER') as member`.catch(() => [{ ok: false, member: false }]);
    appRoleKnown = Boolean(row?.ok && row?.member);
  }
  return appRoleKnown;
}
