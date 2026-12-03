import Link from "next/link";

export const siteCredit = "© 2026 Md. Rakib • made with love and passion.";

type Props = {
  className?: string;
};

export function SiteFooter({ className = "" }: Props) {
  return (
    <footer className={`site-footer${className ? ` ${className}` : ""}`}>
      <p>{siteCredit}</p>
      <Link href="/privacy">Privacy policy</Link>
    </footer>
  );
}
