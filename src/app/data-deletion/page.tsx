import { sql } from "@/lib/db";

export default async function DataDeletion({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const { code } = await searchParams;
  const [r] = code ? await sql()<{ status: string; created_at: Date; completed_at: Date | null; connections_purged: number }[]>`select status, created_at, completed_at, connections_purged from data_deletion_requests where confirmation_code = ${code}` : [];
  return (
    <main className="mx-auto max-w-lg px-4 py-16">
      <h1 className="text-2xl font-semibold">Data deletion request</h1>
      {r ? (
        <p className="mt-3">
          Request {code} is <strong>{r.status}</strong>. {r.connections_purged} Meta connection(s) and the advertising data obtained through them were deleted
          {r.completed_at ? ` on ${r.completed_at.toISOString().slice(0, 10)}` : ""}. An audit entry recording the deletion is kept.
        </p>
      ) : (
        <p className="mt-3 text-ink-soft">No request was found for this code. Check the link Facebook gave you.</p>
      )}
    </main>
  );
}
