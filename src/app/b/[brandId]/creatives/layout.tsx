import { SectionTabs } from "@/ui/nav";

export default async function CreativesLayout({ children, params }: { children: React.ReactNode; params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  const base = `/b/${brandId}/creatives`;
  return (
    <>
      <SectionTabs
        label="Creative views"
        items={[
          { href: base, label: "Library", exact: true },
          { href: `${base}/performance`, label: "Performance" },
          { href: `${base}/uploads`, label: "Uploads and copy" },
          { href: `${base}/drive`, label: "Drive inbox" },
        ]}
      />
      {children}
    </>
  );
}
