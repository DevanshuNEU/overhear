import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { isUnknownPathFor, ROUTE_CLASSES, type RouteClass } from "./route-classes";

// Every page and API route under src/app, found by walking the tree. A route the table does not name fails here, so a
// new page cannot become public (or private) by accident: whoever adds it has to say which class it is.
const APP_DIR = join(__dirname, "..", "app");
const ROUTE_FILE = /^(page\.tsx|route\.ts|opengraph-image\.tsx|twitter-image\.tsx|icon\.(svg|png|tsx?)|apple-icon\.(png|tsx?)|sitemap\.tsx?|robots\.tsx?|manifest\.tsx?)$/;

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
}

function routeOf(file: string): string {
  const rel = relative(APP_DIR, file).split(sep);
  const name = rel.pop() as string;
  const route = rel.filter((part) => !/^\(.*\)$/.test(part));
  if (!/^(page|route)\./.test(name)) route.push(name.replace(/\.(tsx?)$/, ""));
  return "/" + route.join("/");
}

const found = walk(APP_DIR)
  .filter((file) => ROUTE_FILE.test(file.split(sep).pop() as string))
  .map(routeOf)
  .sort();

afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.DASHBOARD_PASSWORD;
});

function hostedRequest(path: string): NextRequest {
  return new NextRequest(new Request(`http://localhost${path}`));
}

describe("route classification", () => {
  it("finds the routes under src/app", () => {
    expect(found.length).toBeGreaterThan(10);
    expect(found).toContain("/owner");
  });

  it("names a class for every route under src/app", () => {
    const named = new Set(ROUTE_CLASSES.map((r) => r.route));
    expect(found.filter((route) => !named.has(route)), "routes with no class in src/lib/route-classes.ts").toEqual([]);
  });

  it("names no route that does not exist", () => {
    expect(ROUTE_CLASSES.map((r) => r.route).filter((route) => !found.includes(route))).toEqual([]);
  });

  // What the proxy does, on a hosted copy with public samples on and a password set, to a visitor with no password.
  const EXPECT: Record<RouteClass, (res: Response) => void> = {
    "public-sample": (res) => expect(res.status).toBe(200),
    "demo-call-api": (res) => expect(res.status).toBe(200),
    machine: (res) => expect(res.status).toBe(200),
    private: (res) => {
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Basic");
    },
    "hosted-404": (res) => expect(res.status).toBe(404),
    "hosted-redirect": (res) => {
      expect(res.status).toBe(307);
      expect(res.headers.get("www-authenticate")).toBeNull();
    },
  };

  it.each(ROUTE_CLASSES.map((r) => [r.route, r.class] as const))("%s behaves as %s on the hosted copy", async (route, cls) => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
    process.env.DASHBOARD_PASSWORD = "secret";
    const path = route.replace(/\[[^\]]+\]/g, "x");
    EXPECT[cls](await proxy(hostedRequest(path)));
  });

  it("never hands a disguised private or product path to Next unchecked", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
    process.env.DASHBOARD_PASSWORD = "secret";
    for (const path of ["/owner/", "/OWNER", "/Owner", "//owner", "/%6Fwner", "/%6fwner/", "/owner.rsc", "/owner/x", "/api/%63onnect", "/api/unknown"]) {
      const res = await proxy(hostedRequest(path));
      expect(res.status, path).toBe(401);
      expect(res.headers.get("www-authenticate"), path).toContain("Basic");
    }
  });
});

describe("isUnknownPathFor fails closed", () => {
  const base = ROUTE_CLASSES.map((r) => r.route);

  it("calls an unmapped address unknown for the real routes", () => {
    expect(isUnknownPathFor(base, "/nope")).toBe(true);
    expect(isUnknownPathFor(base, "/owner")).toBe(false);
  });

  it.each(["/[slug]", "/[...slug]", "/[[...slug]]", "/(group)/x", "/[slug]/edit"])("treats nothing as unknown once a route like %s exists", (route) => {
    for (const path of ["/nope", "/pricing", "/a/b/c"]) expect(isUnknownPathFor([...base, route], path), path).toBe(false);
  });
});
