import type { Metadata } from "next";
import { headers } from "next/headers";
import "./globals.css";
import "./design-system.css";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_APP_URL || "https://flowreplay.rakibhq.xyz"),
  title: { default: "FlowReplay — Record once. Replay precisely.", template: "%s | FlowReplay" },
  description: "Record a browser workflow in one Chrome profile and replay it in another, with each action verified.",
  icons: { icon: "/brand-icon.png", apple: "/web/assets/apple-touch-icon.png" },
  manifest: "/site.webmanifest",
  openGraph: {
    type: "website",
    url: "/",
    siteName: "FlowReplay",
    images: [{ url: "/web/assets/flowreplay-social.png", width: 1200, height: 630, alt: "FlowReplay — Record once. Replay precisely." }],
  },
  twitter: { card: "summary_large_image", images: ["/web/assets/flowreplay-social.png"] },
};

const themeScript = `
  try {
    document.documentElement.dataset.theme =
      localStorage.getItem("flowreplay-theme") === "dark" ? "dark" : "light";
  } catch {}
`;

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const nonce = (await headers()).get("x-flowreplay-nonce") || undefined;
  return (
    <html lang="en" data-theme="light" suppressHydrationWarning>
      <head><script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} /></head>
      <body>{children}</body>
    </html>
  );
}
