import { NextResponse } from "next/server";
import { withBrandScope } from "@/lib/db";
import { currentUser } from "@/server/session";
import { syncVersion } from "@/domain/sync-version";

export const dynamic = "force-dynamic";

/**
 * A short fingerprint of the brand's background work, read from Postgres only (never from Meta). A page that is waiting
 * for an import asks for this every few seconds and re-reads itself only when the fingerprint changes.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const user = await currentUser();
  if (!user || !user.roles[brandId] || !/^[0-9a-f-]{36}$/i.test(brandId)) return new Response("Not found", { status: 404 });
  const v = await withBrandScope([brandId], (tx) => syncVersion(tx, brandId));
  return NextResponse.json({ v }, { headers: { "cache-control": "no-store" } });
}
