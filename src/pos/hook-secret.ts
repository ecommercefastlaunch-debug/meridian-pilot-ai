import type { Db } from "@/lib/db";
import { decryptSecret } from "@/lib/crypto";
import { AuthError, type Role } from "@/server/auth";

/**
 * Reading the pending webhook secret (sales attribution plan, Task 5). A module of its own so the Connections page can show
 * the secret without loading the connection store (`src/pos/connect.ts`, which loads the provider client); `connect.ts`
 * re-exports it.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Hands the pending webhook secret to an owner, once: one statement reads and clears it, so a second call (or a second tab)
 * gets null. The Connections page renders the value in its server-rendered body and nowhere else.
 *
 * `brandId` is the brand the actor's role was computed for; a connection of any other brand reads as none (null). Callers
 * run this inside that brand's scope (`withBrandScope([brandId], ...)`).
 */
export async function takePendingSecret(tx: Db, brandId: string, connectionId: string, actor: { id: string; role: Role }): Promise<string | null> {
  if (actor.role !== "owner") throw new AuthError("Only the owner can see the webhook secret", 403);
  if (!UUID.test(connectionId) || !UUID.test(brandId)) return null;
  const [r] = await tx<{ c: string; v: number }[]>`
    with old as (
      select id, pending_secret_ciphertext as c, pending_secret_key_version as v from pos_connections
      where id = ${connectionId} and brand_id = ${brandId} and pending_secret_ciphertext is not null for update
    )
    update pos_connections p set pending_secret_ciphertext = null, pending_secret_key_version = null
    from old where p.id = old.id and p.brand_id = ${brandId}
    returning old.c, old.v`;
  return r ? decryptSecret(r.c, r.v) : null;
}
