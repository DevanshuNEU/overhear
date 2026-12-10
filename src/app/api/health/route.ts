import { NextResponse } from "next/server";
import { clinicBackendSettings } from "@/lib/env";
import { odKeysPresent } from "@/clinic/od-keys";

// Excluded from the shared-password gate (see src/proxy.ts) and reads
// nothing sensitive, so Railway's health check can hit it unauthenticated.
// It says which clinic backend is on and whether Open Dental keys are present, as booleans. Never the keys.
export async function GET() {
  let clinicBackend: string;
  try {
    clinicBackend = clinicBackendSettings().backend;
  } catch {
    clinicBackend = "invalid";
  }
  return NextResponse.json({ status: "ok", clinicBackend, openDentalKeysPresent: await odKeysPresent() });
}
