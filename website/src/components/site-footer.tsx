import Link from "next/link";

type Props = {
  className?: string;
};

export function SiteFooter({ className = "" }: Props) {
  return (
    <footer className={`site-footer${className ? ` ${className}` : ""}`}>
      <span>&copy; 2026 Md. Rakib</span>
      <Link href="/privacy">Privacy policy</Link>
    </footer>
  );
}
