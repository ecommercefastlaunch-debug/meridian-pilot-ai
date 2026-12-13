import { db, DemoAdapter, freshDemo } from "./helpers";
import type { DemoIds } from "@/demo/seed";

/** The jobs the organic inventory runs through (the library refresh and the organic sync). */
export const ORGANIC_KINDS = ["library_sync", "library_history", "library_thumbs", "organic_sync"];

/** A fresh demo with the masterclass brand and the simulated organic posts and Instagram media. */
export async function organicBrand(): Promise<{ brand: string; ids: DemoIds }> {
  const ids = await freshDemo();
  await DemoAdapter.seedOrganicFixture(db());
  return { brand: ids.brands.masterclass, ids };
}

/** The owner reconnected on purpose and granted these permissions too. */
export async function grantScopes(...scopes: string[]): Promise<void> {
  await db()`update meta_connections set scopes = (select array(select distinct unnest(scopes || ${scopes}::text[])))`;
}

/** Moves the shop's Page (which shares one video with the masterclass Page) to this brand. */
export async function secondPage(brand: string): Promise<"demo_page_shop"> {
  await db()`update asset_grants set brand_id = ${brand} where kind = 'page' and meta_id = 'demo_page_shop'`;
  return "demo_page_shop";
}
