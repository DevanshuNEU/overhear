import { describe, it, expect, vi } from "vitest";
import { parseEnv } from "./env";

describe("parseEnv", () => {
  it("needs only the database, the Retell key and the app URL; the rest is optional", () => {
    const env = parseEnv({
      DATABASE_URL: "postgres://x", RETELL_API_KEY: "k", APP_URL: "http://localhost:3000",
    });
    expect(env.RETELL_AGENT_ID).toBeUndefined();
    expect(env.DASHBOARD_PASSWORD).toBeUndefined();
  });

  it("throws when a required key is missing", () => {
    expect(() => parseEnv({ DATABASE_URL: "postgres://x" })).toThrow();
  });
});

describe("the clinic backend settings in the shared schema", () => {
  const base = { DATABASE_URL: "postgres://x", RETELL_API_KEY: "k", APP_URL: "http://localhost:3000" };

  it("default to local and 25", () => {
    const env = parseEnv(base);
    expect(env.CLINIC_BACKEND).toBe("local");
    expect(env.OD_DEMO_DAILY_CAP).toBe(25);
  });

  it("treat blank values as the default, so blanking a variable does not break every route", () => {
    for (const blank of ["", "  "]) {
      const env = parseEnv({ ...base, CLINIC_BACKEND: blank, OD_DEMO_DAILY_CAP: blank });
      expect(env.CLINIC_BACKEND).toBe("local");
      expect(env.OD_DEMO_DAILY_CAP).toBe(25);
    }
  });

  it("still reject a non-empty invalid name or number", () => {
    expect(() => parseEnv({ ...base, CLINIC_BACKEND: "opendentall" })).toThrow();
    expect(() => parseEnv({ ...base, OD_DEMO_DAILY_CAP: "many" })).toThrow();
    expect(() => parseEnv({ ...base, OD_DEMO_DAILY_CAP: "-1" })).toThrow();
  });

  it("accept the real values", () => {
    const env = parseEnv({ ...base, CLINIC_BACKEND: "opendental", OD_DEMO_DAILY_CAP: "7" });
    expect(env.CLINIC_BACKEND).toBe("opendental");
    expect(env.OD_DEMO_DAILY_CAP).toBe(7);
  });

  it("a blank CLINIC_BACKEND does not break `env` access", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { ...base, CLINIC_BACKEND: "", OD_DEMO_DAILY_CAP: "" });
    try {
      vi.resetModules();
      const { env } = await import("./env");
      expect(env.APP_URL).toBe("http://localhost:3000");
      expect(env.CLINIC_BACKEND).toBe("local");
      expect(env.OD_DEMO_DAILY_CAP).toBe(25);
    } finally {
      process.env = saved;
      vi.resetModules();
    }
  });
});
