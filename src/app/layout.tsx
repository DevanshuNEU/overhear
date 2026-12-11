import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import localFont from "next/font/local";
import "./globals.css";
import { SiteFooter } from "./SiteFooter";

// Every font is self-hosted, so `next build` needs no network. Geist and Geist Mono come from the `geist` package
// (variables --font-geist-sans and --font-geist-mono). The display face is a committed file, the Latin subset Google
// Fonts serves for Bricolage Grotesque at weights 500 to 800, with its license next to it.

// Display face for headlines: constructed, with a voice, not the default UI sans.
const bricolage = localFont({
  src: "./fonts/bricolage-grotesque/BricolageGrotesque-Latin.woff2",
  variable: "--font-display",
  weight: "500 800",
});

/** The hosted origin, for the absolute address of link previews: APP_URL when it is a valid address, else the demo's own. */
const HOSTED_ORIGIN = "https://overhear-demo.up.railway.app";
function publicOrigin(): URL {
  try {
    return new URL(process.env.APP_URL ?? HOSTED_ORIGIN);
  } catch {
    return new URL(HOSTED_ORIGIN);
  }
}

const TITLE = "Overhear: check every appointment your AI assistant books";
const DESCRIPTION = "An AI phone assistant told a patient they were booked. Overhear checks that the appointment is on the Open Dental schedule, and lists the calls to follow up on.";

export const metadata: Metadata = {
  metadataBase: publicOrigin(),
  title: TITLE,
  description: DESCRIPTION,
  openGraph: { type: "website", siteName: "Overhear", title: TITLE, description: DESCRIPTION },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION },
};

// The footer reads local mode from the environment, so no build may bake it in.
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable} ${bricolage.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-background">{children}
        <SiteFooter />
      </body>
    </html>
  );
}
