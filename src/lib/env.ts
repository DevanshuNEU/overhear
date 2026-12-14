import { z } from "zod";

// A blank value (an operator blanked the var instead of deleting it) means "use the default". A non-blank invalid value
// is still rejected, so a typo never falls back to a real write.
const blankIsUnset = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  RETELL_API_KEY: z.string().min(1),
  APP_URL: z.string().url(),
  RETELL_AGENT_ID: z.string().min(1).optional(),
  // No `.min(1)`: an operator may blank this var rather than delete it, and an
  // empty value must mean "gate open" (matching proxy.ts), not a validation
  // error that would crash every route through the shared env schema.
  DASHBOARD_PASSWORD: z.string().optional(),
  // Where the demo clinic's bookings land. `local` is the Postgres this app owns; `opendental` also writes real rows
  // into Open Dental's shared test database through src/clinic/opendental-writer.ts.
  CLINIC_BACKEND: z.preprocess(blankIsUnset, z.enum(["opendental", "local"]).default("local")),
  // Open Dental keys for a hosted deploy. Server-side only. Both or neither. Readers fall back to the keys file; the writer never does.
  OD_DEVELOPER_KEY: z.string().optional(),
  OD_CUSTOMER_KEY: z.string().optional(),
  // Most demo write attempts to Open Dental per clinic day. Counted from our own database.
  OD_DEMO_DAILY_CAP: z.preprocess(blankIsUnset, z.coerce.number().int().min(0).default(25)),
});

export type Env = z.infer<typeof schema>;
export function parseEnv(raw: NodeJS.ProcessEnv | Record<string, unknown>): Env {
  return schema.parse(raw);
}
// Lazy: importing this module must never throw. Validation happens on first
// property access at runtime, once real env vars are guaranteed to exist.
let cached: Env | undefined;
const resolve = (): Env => (cached ??= parseEnv(process.env));
export const env: Env = new Proxy({} as Env, {
  get: (_t, prop: string) => resolve()[prop as keyof Env],
});

const backendSchema = z.object({ CLINIC_BACKEND: schema.shape.CLINIC_BACKEND, OD_DEMO_DAILY_CAP: schema.shape.OD_DEMO_DAILY_CAP });

/**
 * The clinic backend settings alone. The clinic service reads these, not the whole env, so it still works in tests and
 * scripts that have no database URL or Retell key. A bad value throws, so a typo never falls back to a real write.
 */
export function clinicBackendSettings(raw: NodeJS.ProcessEnv | Record<string, unknown> = process.env): { backend: "opendental" | "local"; dailyCap: number } {
  const parsed = backendSchema.parse({ CLINIC_BACKEND: raw.CLINIC_BACKEND, OD_DEMO_DAILY_CAP: raw.OD_DEMO_DAILY_CAP });
  return { backend: parsed.CLINIC_BACKEND, dailyCap: parsed.OD_DEMO_DAILY_CAP };
}
