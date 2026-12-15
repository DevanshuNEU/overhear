"use client";

// The two sections of the local settings page. They sit together so one can reset the other: after everything Overhear saved is
// removed, the Open Dental section is mounted afresh, so it asks the server again and shows the key form instead of "Connected".
import { useState } from "react";
import { ForgetEverythingSection } from "./ForgetEverythingSection";
import { OpenDentalSection } from "./OpenDentalSection";

export function SettingsSections() {
  const [removals, setRemovals] = useState(0);
  return (
    <>
      <OpenDentalSection key={removals} />
      <ForgetEverythingSection onRemoved={() => setRemovals((n) => n + 1)} />
    </>
  );
}
