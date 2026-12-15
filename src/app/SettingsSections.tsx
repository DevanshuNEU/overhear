"use client";

// The three sections of the local settings page, in order: Retell, Open Dental, and removing everything. They sit together
// so one can reset the others: after Overhear's saved data is removed (all of it, or the groups a partly failed removal did
// remove), the Retell section shows "not connected" and the Open Dental section is mounted afresh, so it asks the server
// again. The page also asks the server to render again after any change, so the nav (which links by whether a key is
// saved) is not left stale, and the Retell section asks whether a key is saved when it mounts, because the browser's Back
// button can restore this page as it was before a Disconnect made elsewhere.
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ForgetEverythingSection } from "./ForgetEverythingSection";
import { OpenDentalSection } from "./OpenDentalSection";
import { RetellSection } from "./RetellSection";

type Props = {
  /** Whether a Retell key is saved, read by the server page. */
  retellConnected: boolean;
  /** The saved key file's path, as shown to the person. */
  location: string;
};

export function SettingsSections({ retellConnected, location }: Props) {
  const router = useRouter();
  const [removals, setRemovals] = useState(0);
  const [retell, setRetell] = useState(retellConnected);
  // Set once the person changes something here: a slower answer to the mount check must not undo it.
  const changed = useRef(false);

  // The server page's answer can be a cached one (Back): ask again. Only a plain yes or no from the server changes anything.
  useEffect(() => {
    let live = true;
    fetch("/api/connect", { cache: "no-store" })
      .then(async (res) => {
        const body: unknown = res.ok ? await res.json().catch(() => null) : null;
        const connected = typeof body === "object" && body !== null ? (body as { connected?: unknown }).connected : undefined;
        if (live && !changed.current && typeof connected === "boolean") {
          setRetell(connected);
          if (connected !== retellConnected) router.refresh();
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
    // Once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <RetellSection
        connected={retell}
        location={location}
        onDisconnected={() => {
          changed.current = true;
          setRetell(false);
          router.refresh();
        }}
      />
      <OpenDentalSection key={removals} />
      <ForgetEverythingSection
        onRemoved={(gone) => {
          changed.current = true;
          if (gone.includes("retell_key")) setRetell(false);
          if (gone.includes("open_dental_keys")) setRemovals((n) => n + 1);
          router.refresh();
        }}
      />
    </>
  );
}
