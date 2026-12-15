"use client";

// The three sections of the local settings page, in order: Retell, Open Dental, and removing everything. They sit together
// so one can reset the others: after everything Overhear saved is removed, the Retell section shows "not connected" and the
// Open Dental section is mounted afresh, so it asks the server again and shows the key form instead of "Connected".
import { useState } from "react";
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
  const [removals, setRemovals] = useState(0);
  const [retell, setRetell] = useState(retellConnected);
  return (
    <>
      <RetellSection connected={retell} location={location} onDisconnected={() => setRetell(false)} />
      <OpenDentalSection key={removals} />
      <ForgetEverythingSection
        onRemoved={() => {
          setRetell(false);
          setRemovals((n) => n + 1);
        }}
      />
    </>
  );
}
