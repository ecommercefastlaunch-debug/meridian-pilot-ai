import type { NextConfig } from "next";

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

/**
 * Ads Pilot redesign: old brand screens moved into Home, Campaigns, Creatives and Settings.
 * Old URLs (bookmarks, alert links, emails) keep working; Next.js carries the query string over,
 * so filters such as ?status= or ?who= survive the redirect.
 */
export const MOVED_ROUTES: Array<[from: string, to: string]> = [
  ["decisions", "review"],
  ["launch", "campaigns/new"],
  ["experiments", "campaigns/experiments"],
  ["schedule", "campaigns/scheduled"],
  ["videos", "creatives/uploads"],
  ["drive", "creatives/drive"],
  ["creative", "creatives/performance"],
  ["setup", "settings/brand"],
  ["rules", "settings/rules"],
  ["history", "settings/activity"],
  ["agents", "settings/agents"],
  ["profit", "settings/costs"],
  ["research", "settings/research"],
];

const config: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  serverExternalPackages: ["postgres"],
  // the skill files are read from disk at run time (src/audience/skill.ts), so the serverless bundles must carry them
  outputFileTracingIncludes: { "/api/**/*": ["./skills/**"], "/api/mcp": ["./skills/**"] },
  async redirects() {
    return MOVED_ROUTES.flatMap(([from, to]) => [
      { source: `/b/:brandId/${from}`, destination: `/b/:brandId/${to}`, permanent: false },
      { source: `/b/:brandId/${from}/:rest*`, destination: `/b/:brandId/${to}/:rest*`, permanent: false },
    ]);
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default config;
