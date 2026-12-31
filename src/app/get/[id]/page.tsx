import type { Metadata } from "next";
import Brand from "@/components/Brand";
import FileLanding from "@/components/FileLanding";
import { ttlMinutes } from "@/lib/config";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Your file — Sluice",
  // The address is the key to the file: keep it out of indexes and referrers.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** One finished file on its own page — where a copied link leads. */
export default async function FilePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  return (
    <>
      <header className="wrap top">
        <Brand />
      </header>
      <main className="wrap landing">
        <FileLanding id={id} ttlMinutes={ttlMinutes} />
      </main>
    </>
  );
}
