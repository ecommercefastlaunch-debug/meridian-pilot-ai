import type { Db } from "@/lib/db";

/**
 * A fingerprint that changes whenever a brand's stored data or background work moves: a sync attempt or success, an import
 * page, a job starting or finishing, a download's progress. One small query on Postgres; it never asks Meta anything and
 * never queues a job.
 */
export async function syncVersion(tx: Db, brandId: string): Promise<string> {
  const [r] = await tx<{ v: string }[]>`
    select md5(concat_ws('|',
      (select coalesce(extract(epoch from max(greatest(last_success_at, last_attempt_at))), 0) from sync_state where brand_id = ${brandId}),
      (select coalesce(sum((cursor->>'pages')::int), 0) from sync_state where brand_id = ${brandId} and cursor ? 'pages'),
      (select count(*) from jobs where brand_id = ${brandId} and status = 'queued'),
      (select count(*) from jobs where brand_id = ${brandId} and status = 'running'),
      (select coalesce(extract(epoch from max(finished_at)), 0) from jobs where brand_id = ${brandId} and finished_at > now() - interval '1 day'),
      (select coalesce(extract(epoch from max(updated_at)), 0) from media_downloads where brand_id = ${brandId})
    )) as v`;
  return r.v;
}
