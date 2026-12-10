import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto max-w-md px-4 py-24 text-center">
      <h1 className="text-2xl font-semibold">Not found</h1>
      <p className="mt-2 text-ink-soft">This page does not exist, or you do not have access to it.</p>
      <Link href="/" className="mt-4 inline-block underline">Go to your brands</Link>
    </main>
  );
}
