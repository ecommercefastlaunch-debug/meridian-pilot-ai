import { SettingsNav } from "@/ui/nav";

export default async function SettingsLayout({ children, params }: { children: React.ReactNode; params: Promise<{ brandId: string }> }) {
  const { brandId } = await params;
  return (
    <div className="grid gap-6 md:grid-cols-[13rem_minmax(0,1fr)]">
      <aside className="min-w-0">
        <p className="mb-2 hidden px-3 text-[14px] font-semibold md:block">Settings</p>
        <SettingsNav brandId={brandId} />
      </aside>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
