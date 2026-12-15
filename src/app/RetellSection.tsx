"use client";

// The "Retell" section of the local settings page: whether the Retell key is saved and where, with the same Disconnect
// as the call list (ConnectionBar). Without a key it says so and links to the connect screen on the home page.
import Link from "next/link";
import { ConnectionBar } from "./ConnectionBar";

export const RETELL_WORDS = {
  heading: "Retell",
  notConnected: "Not connected. Paste your Retell key to see and check your calls.",
  connect: "Connect Retell",
} as const;

type Props = {
  connected: boolean;
  /** The saved key file's path, as shown to the person. */
  location: string;
  /** The key is gone (Disconnect worked). */
  onDisconnected: () => void;
};

const noop = async () => {};

export function RetellSection({ connected, location, onDisconnected }: Props) {
  return (
    <section aria-labelledby="retell-heading" className="mt-8">
      <h2 id="retell-heading" className="font-display text-xl font-semibold leading-[1.2] tracking-[-0.01em]">
        {RETELL_WORDS.heading}
      </h2>
      <div className="mt-3">
        {connected ? (
          <ConnectionBar location={location} beforeDisconnect={noop} onDisconnected={onDisconnected} alwaysShowLocation />
        ) : (
          <p className="text-sm text-report-ink-2">
            {RETELL_WORDS.notConnected}{" "}
            <Link href="/" className="font-medium text-report-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
              {RETELL_WORDS.connect}
            </Link>
          </p>
        )}
      </div>
    </section>
  );
}
