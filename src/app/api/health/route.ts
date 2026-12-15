import { NextResponse } from "next/server";
import { clinicBackendSettings } from "@/lib/env";
import { odKeysPresent, writerOdKeysPresent } from "@/clinic/od-keys";

// Excluded from the shared-password gate (see src/proxy.ts) and reads
// nothing sensitive, so Railway's health check can hit it unauthenticated.
// It says which clinic backend is on and whether Open Dental keys are present, as booleans. Never the keys.
// With the Open Dental backend on, "present" means the writer would get keys (env pair, not local mode), the same answer
// the writer gives; otherwise it means a reader could (env pair, else the keys file).
export async function GET() {
  let clinicBackend: string;
  try {
    clinicBackend = clinicBackendSettings().backend;
  } catch {
    clinicBackend = "invalid";
  }
  return NextResponse.json({ status: "ok", clinicBackend, openDentalKeysPresent: clinicBackend === "opendental" ? await writerOdKeysPresent() : await odKeysPresent() });
}
