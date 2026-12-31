import Link from "next/link";

/** Wordmark: two streams running into one. */
export default function Brand() {
  return (
    <Link className="brand" href="/">
      <svg viewBox="0 0 34 22" fill="none" strokeWidth="2.75" strokeLinecap="round" aria-hidden="true">
        <path d="M2 5h8c6 0 5 6 11 6" stroke="var(--dye)" />
        <path d="M2 17h8c6 0 5-6 11-6" stroke="var(--tide)" />
        <path d="M21 11h11" stroke="var(--ink)" strokeWidth="3.5" />
      </svg>
      Sluice
    </Link>
  );
}
