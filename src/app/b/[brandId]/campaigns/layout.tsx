import { SectionTabs } from "@/ui/nav";

export default async function CampaignsLayout({ children, params }: { children: React.ReactNode; params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const base = `/b/${brandId}/campaigns`;
  return (
    <>
      <SectionTabs
        label="Campaign views"
        hideOn={`^${base}/(?!experiments|scheduled)[^/]+`}
        items={[
          { href: base, label: "All campaigns", exact: true },
          { href: `${base}/experiments`, label: "Experiments" },
          { href: `${base}/scheduled`, label: "Scheduled tests" },
        ]}
      />
      {children}
    </>
  );
}
