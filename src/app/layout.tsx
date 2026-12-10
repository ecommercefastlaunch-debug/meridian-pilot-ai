import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "Ads Autopilot", description: "Meta ads reporting, launches and bounded optimisation" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen font-sans antialiased">{children}</body>
    </html>
  );
}
