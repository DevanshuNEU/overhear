// /settings/open-dental: the old address of the Open Dental keys. They now live on /settings, so this sends a person there
// for good (308), straight to the Open Dental section. A hosted copy answers 404 (the proxy says so too).
import { notFound, permanentRedirect } from "next/navigation";
import { isLocalMode } from "@/pull/local";

export const dynamic = "force-dynamic";

export default function OpenDentalSettingsPage(): never {
  if (!isLocalMode()) notFound();
  return permanentRedirect("/settings#open-dental");
}
