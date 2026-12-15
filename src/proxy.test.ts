import { describe, it, expect, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";

const ORIGINAL_PASSWORD = process.env.DASHBOARD_PASSWORD;

afterEach(() => {
  vi.unstubAllEnvs();
  if (ORIGINAL_PASSWORD === undefined) delete process.env.DASHBOARD_PASSWORD;
  else process.env.DASHBOARD_PASSWORD = ORIGINAL_PASSWORD;
});

function reqOf(path: string, headers: Record<string, string> = {}, method = "GET") {
  return new NextRequest(new Request(`http://localhost${path}`, { headers, method }));
}

const GOOD_AUTH = { authorization: `Basic ${btoa("user:secret")}` };

// Every page a visitor can reach behind the password.
const GATED_PATHS = [
  "/",
  "/reports/call_sample_failed",
  "/test-call",
];

// Retell's server-to-server callbacks and the health check: never behind the password.
const EXCLUDED_PATHS = [
  "/api/tools/check-availability",
  "/api/tools/verify-patient",
  "/api/tools/book-appointment",
  "/api/tools/reschedule-appointment",
  "/api/tools/cancel-appointment",
  "/api/webhooks/retell",
  "/api/health",
];

describe("proxy", () => {
  it("allows every request when no password is configured, under next dev", async () => {
    vi.stubEnv("NODE_ENV", "development");
    delete process.env.DASHBOARD_PASSWORD;
    const res = await proxy(reqOf("/"));
    expect(res?.status).not.toBe(401);
  });

  it("401s a gated path with no credentials when a password is set", async () => {
    process.env.DASHBOARD_PASSWORD = "secret";
    const res = await proxy(reqOf("/"));
    expect(res?.status).toBe(401);
    expect(res?.headers.get("WWW-Authenticate")).toBe('Basic realm="Overhear"');
  });

  it("401s a gated path with the wrong password", async () => {
    process.env.DASHBOARD_PASSWORD = "secret";
    const auth = `Basic ${btoa("user:wrong")}`;
    const res = await proxy(reqOf("/", { authorization: auth }));
    expect(res?.status).toBe(401);
  });

  it("allows a gated path with the right password", async () => {
    process.env.DASHBOARD_PASSWORD = "secret";
    const res = await proxy(reqOf("/reports/call_sample_failed", GOOD_AUTH));
    expect(res?.status).not.toBe(401);
  });

  it("gates every page, the report screen included", async () => {
    process.env.DASHBOARD_PASSWORD = "secret";
    for (const path of GATED_PATHS) {
      const res = await proxy(reqOf(path));
      expect(res?.status, path).toBe(401);
    }
  });

  it("allows the excluded machine-to-machine and health routes without credentials", async () => {
    process.env.DASHBOARD_PASSWORD = "secret";
    for (const path of EXCLUDED_PATHS) {
      const res = await proxy(reqOf(path, {}, "POST"));
      expect(res?.status, path).not.toBe(401);
      expect(res?.headers.get("location"), path).toBeNull();
    }
  });

  it("runs on every path, the excluded ones and Next's own files included, so local mode can check them", async () => {
    const { config } = await import("./proxy");
    const [pattern] = config.matcher;
    const re = new RegExp(`^${pattern}$`);
    for (const path of [...EXCLUDED_PATHS, ...GATED_PATHS, "/_next/static/chunks/app.js", "/favicon.ico"]) expect(re.test(path), path).toBe(true);
  });

  it("on a hosted copy, passes the excluded paths untouched with any Host, as before", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    process.env.DASHBOARD_PASSWORD = "secret";
    for (const path of [...EXCLUDED_PATHS, "/_next/static/chunks/app.js", "/favicon.ico"]) {
      const res = await proxy(reqOf(path, { host: "retell-callback.example" }, "POST"));
      expect(res.status, path).toBe(200);
      expect(res.headers.get("location"), path).toBeNull();
      expect(res.headers.get("content-security-policy"), path).toBeNull();
      expect(res.headers.get("x-frame-options"), path).toBeNull();
    }
  });

  describe("public sample calls (OVERHEAR_PUBLIC_SAMPLES)", () => {
    const PUBLIC = ["/", "/privacy", "/callbacks", "/reports/call_sample_failed", "/reports/call_nope"];
    const STILL_GATED = ["/owner", "/reports", "/privacy/x", "/callbacks/x", "/api/unknown"];

    it("is off by default: every page stays behind the password", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "");
      vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "");
      process.env.DASHBOARD_PASSWORD = "secret";
      for (const path of [...PUBLIC, ...STILL_GATED]) expect((await proxy(reqOf(path))).status, path).toBe(401);
    });

    it("when set to 1, lets / and the reports through without the password and keeps the gate on everything else", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "");
      vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
      process.env.DASHBOARD_PASSWORD = "secret";
      for (const path of PUBLIC) expect((await proxy(reqOf(path))).status, path).toBe(200);
      for (const path of STILL_GATED) expect((await proxy(reqOf(path))).status, path).toBe(401);
      expect((await proxy(reqOf("/_next/static/chunks/app.js"))).status).toBe(200);
    });

    describe("an address that is not a page", () => {
      const publicHosted = () => {
        vi.stubEnv("OVERHEAR_LOCAL", "");
        vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
        process.env.DASHBOARD_PASSWORD = "secret";
      };

      it("goes on to Next's not-found page, with no password prompt", async () => {
        publicHosted();
        for (const path of ["/nope", "/pricing", "/reportsx", "/anything-else", "/a/b/c"]) {
          const res = await proxy(reqOf(path));
          expect(res.status, path).toBe(200);
          expect(res.headers.get("www-authenticate"), path).toBeNull();
          expect(res.headers.get("x-middleware-next"), path).toBe("1");
        }
      });

      it("sends /test-call to the live call section and /files to the home page, with a 307", async () => {
        publicHosted();
        for (const path of ["/test-call", "/test-call/"]) {
          const res = await proxy(reqOf(path));
          expect(res.status, path).toBe(307);
          expect(res.headers.get("location"), path).toBe("http://localhost/#call");
          expect(res.headers.get("www-authenticate"), path).toBeNull();
        }
        for (const path of ["/files", "/files/"]) {
          const res = await proxy(reqOf(path));
          expect(res.status, path).toBe(307);
          expect(res.headers.get("location"), path).toBe("http://localhost/");
        }
      });

      it("keeps /owner behind the password, a product API at 404 and a demo call API public", async () => {
        publicHosted();
        const owner = await proxy(reqOf("/owner"));
        expect(owner.status).toBe(401);
        expect(owner.headers.get("www-authenticate")).toContain("Basic");
        expect((await proxy(reqOf("/api/connect"))).status).toBe(404);
        expect((await proxy(reqOf("/api/demo-calls"))).status).toBe(200);
      });

      it("changes nothing with the flag off or in local mode", async () => {
        vi.stubEnv("OVERHEAR_LOCAL", "");
        vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "");
        process.env.DASHBOARD_PASSWORD = "secret";
        for (const path of ["/nope", "/test-call", "/files"]) {
          const res = await proxy(reqOf(path));
          expect(res.status, path).toBe(401);
          expect(res.headers.get("www-authenticate"), path).toContain("Basic");
        }
      });
    });

    it("any other value leaves the gate as it was", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "");
      vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "true");
      process.env.DASHBOARD_PASSWORD = "secret";
      expect((await proxy(reqOf("/"))).status).toBe(401);
    });

    describe("the live demo call routes", () => {
      const DEMO = ["/api/demo-calls", "/api/demo-calls/call_abc"];

      it("stay behind the password when the flag is off", async () => {
        vi.stubEnv("OVERHEAR_LOCAL", "");
        vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "");
        process.env.DASHBOARD_PASSWORD = "secret";
        for (const path of DEMO) expect((await proxy(reqOf(path))).status, path).toBe(401);
        expect((await proxy(reqOf("/api/demo-calls", GOOD_AUTH, "POST"))).status).toBe(200);
      });

      it("skip the password when the flag is 1, and nothing next to them does", async () => {
        vi.stubEnv("OVERHEAR_LOCAL", "");
        vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
        process.env.DASHBOARD_PASSWORD = "secret";
        for (const path of DEMO) expect((await proxy(reqOf(path))).status, path).toBe(200);
        expect((await proxy(reqOf("/api/demo-callsx"))).status).toBe(401);
        expect((await proxy(reqOf("/api/other", {}, "POST"))).status).toBe(401);
      });

      it.each(["", "1"])("refuse a POST whose Origin is another site, with the flag %j", async (flag) => {
        vi.stubEnv("OVERHEAR_LOCAL", "");
        vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", flag);
        process.env.DASHBOARD_PASSWORD = "secret";
        const res = await proxy(reqOf("/api/demo-calls", { ...GOOD_AUTH, origin: "https://evil.example", host: "demo.example" }, "POST"));
        expect(res.status).toBe(403);
      });

      it("let a POST through whose Origin is this host, or that has none", async () => {
        vi.stubEnv("OVERHEAR_LOCAL", "");
        vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
        delete process.env.DASHBOARD_PASSWORD;
        expect((await proxy(reqOf("/api/demo-calls", { origin: "http://demo.example", host: "demo.example" }, "POST"))).status).toBe(200);
        expect((await proxy(reqOf("/api/demo-calls", {}, "POST"))).status).toBe(200);
        // Behind the TLS proxy the URL says http while the visitor used https.
        const behind = { origin: "https://demo.example", host: "demo.example", "x-forwarded-proto": "https" };
        expect((await proxy(reqOf("/api/demo-calls", behind, "POST"))).status).toBe(200);
        expect((await proxy(reqOf("/api/demo-calls", { ...behind, origin: "http://demo.example" }, "POST"))).status).toBe(403);
        expect((await proxy(reqOf("/api/demo-calls", { origin: "https://demo.example", host: "demo.example" }, "POST"))).status).toBe(403);
        expect((await proxy(reqOf("/api/demo-calls/call_abc", { origin: "https://evil.example", host: "demo.example" }))).status).toBe(200);
      });
    });

    it("never opens the product API routes, which answer 404 on a hosted copy", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "");
      vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
      process.env.DASHBOARD_PASSWORD = "secret";
      expect((await proxy(reqOf("/api/pulls"))).status).toBe(404);
    });
  });

  describe("a hosted copy with no password fails closed (M2)", () => {
    const NOT_PUBLIC = ["/", "/reports/call_sample_failed", "/test-call", "/owner", "/api/demo-calls", "/eval", "/anything"];
    const hostedNoPassword = (flag: string, nodeEnv = "production") => {
      vi.stubEnv("OVERHEAR_LOCAL", "");
      vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", flag);
      vi.stubEnv("NODE_ENV", nodeEnv);
      delete process.env.DASHBOARD_PASSWORD;
    };

    it("answers 503 with a plain sentence on every gated path, in production", async () => {
      hostedNoPassword("");
      for (const path of NOT_PUBLIC) {
        const res = await proxy(reqOf(path));
        expect(res.status, path).toBe(503);
        expect(await res.text(), path).toBe("This copy has no password set.");
      }
    });

    it("also answers 503 when the password is set but blank", async () => {
      hostedNoPassword("");
      process.env.DASHBOARD_PASSWORD = "";
      expect((await proxy(reqOf("/"))).status).toBe(503);
    });

    it("still serves the public sample paths with the flag on, and 503s the rest, /owner included", async () => {
      hostedNoPassword("1");
      for (const path of ["/", "/reports/call_sample_failed", "/api/demo-calls"]) expect((await proxy(reqOf(path))).status, path).toBe(200);
      for (const path of ["/test-call", "/owner", "/eval"]) expect((await proxy(reqOf(path))).status, path).toBe(503);
    });

    it("still serves the machine paths and Next assets", async () => {
      hostedNoPassword("");
      for (const path of [...EXCLUDED_PATHS, "/_next/static/chunks/app.js", "/favicon.ico"]) expect((await proxy(reqOf(path))).status, path).toBe(200);
    });

    it("keeps today's open behaviour under next dev", async () => {
      hostedNoPassword("", "development");
      for (const path of NOT_PUBLIC) expect((await proxy(reqOf(path))).status, path).toBe(200);
    });
  });

  describe("/owner stays behind the password", () => {
    it.each(["", "1"])("401s without the password and passes with it, with OVERHEAR_PUBLIC_SAMPLES=%j", async (flag) => {
      vi.stubEnv("OVERHEAR_LOCAL", "");
      vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", flag);
      process.env.DASHBOARD_PASSWORD = "secret";
      expect((await proxy(reqOf("/owner"))).status).toBe(401);
      expect((await proxy(reqOf("/owner", { authorization: `Basic ${btoa("u:wrong")}` }))).status).toBe(401);
      expect((await proxy(reqOf("/owner", GOOD_AUTH))).status).toBe(200);
    });
  });

  describe("old demo links", () => {
    const OLD = ["/demo", "/demo/", "/demo/calls/abc", "/calls/abc"];

    it("redirects /demo, /demo/calls/{id} and /calls/{id} to / permanently, dropping the query", async () => {
      delete process.env.DASHBOARD_PASSWORD;
      for (const path of OLD) {
        const res = await proxy(reqOf(`${path}?from=email`));
        expect(res?.status, path).toBe(308);
        const to = new URL(res!.headers.get("location")!);
        expect(to.pathname, path).toBe("/");
        expect(to.search, path).toBe("");
      }
    });

    it("redirects before the password, so an old link never meets a 401 on its way to /", async () => {
      process.env.DASHBOARD_PASSWORD = "secret";
      for (const path of OLD) expect((await proxy(reqOf(path)))?.status, path).toBe(308);
    });

    it("does the same on a hosted copy with the public samples on", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "");
      vi.stubEnv("OVERHEAR_PUBLIC_SAMPLES", "1");
      process.env.DASHBOARD_PASSWORD = "secret";
      for (const path of OLD) expect((await proxy(reqOf(path)))?.status, path).toBe(308);
    });

    it("does not redirect the home page, the report screen or the API", async () => {
      delete process.env.DASHBOARD_PASSWORD;
      for (const path of ["/", "/reports/call_sample_failed", "/api/calls/abc", "/api/demo-calls"]) {
        const res = await proxy(reqOf(path));
        expect(res?.headers.get("location"), path).toBeNull();
      }
    });
  });
});

/** Local mode on a server Next says is bound to 127.0.0.1. Tests say so explicitly; nothing assumes it. */
function localMode() {
  vi.stubEnv("OVERHEAR_LOCAL", "1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
}

describe("proxy in local mode (OVERHEAR_LOCAL=1)", () => {
  const LOOPBACK = { host: "localhost:3000" };
  const PAGES = ["/", "/reports/call_sample_failed", "/test-call"];

  it("refuses a server-rendered page or a product route with a foreign Host", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    for (const path of [...PAGES, "/api/connect", "/api/pulls", "/calls/abc"]) {
      for (const host of ["evil.com", "evil.com:3000", "192.168.1.20:3000"]) {
        const res = await proxy(reqOf(path, { host }));
        expect(res?.status, `${path} ${host}`).toBe(403);
      }
    }
  });

  it("lets a loopback GET through to pages and product routes", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    for (const path of [...PAGES, "/api/connect"]) {
      for (const host of ["localhost:3000", "127.0.0.1:4100", "[::1]:3000"]) {
        const res = await proxy(reqOf(path, { host }));
        expect(res?.status, `${path} ${host}`).toBe(200);
        expect(res?.headers.get("location"), path).toBeNull();
      }
    }
  });

  it("refuses a state-changing request with a foreign or missing Origin, on any path", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    for (const path of ["/api/connect", "/", "/reports/call_sample_failed"]) {
      for (const origin of ["http://evil.com", "http://localhost:3001", "null", undefined]) {
        const headers: Record<string, string> = { ...LOOPBACK };
        if (origin) headers.origin = origin;
        for (const method of ["POST", "DELETE"]) {
          const res = await proxy(reqOf(path, headers, method));
          expect(res?.status, `${method} ${path} ${origin}`).toBe(403);
        }
      }
    }
  });

  it("lets a same-origin POST through", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    const res = await proxy(reqOf("/api/connect", { ...LOOPBACK, origin: "http://localhost:3000" }, "POST"));
    expect(res?.status).toBe(200);
  });

  it("checks the Host before the password, so a foreign Host never sees the password prompt", async () => {
    localMode();
    process.env.DASHBOARD_PASSWORD = "secret";
    expect((await proxy(reqOf("/", { host: "evil.com" })))?.status).toBe(403);
    expect((await proxy(reqOf("/", LOOPBACK)))?.status).toBe(401);
    expect((await proxy(reqOf("/", { ...LOOPBACK, ...GOOD_AUTH })))?.status).toBe(200);
  });

  it("refuses a cross-site or same-site subresource GET to /reports/, with no Retell request, but lets a top-level navigation and the user's own pages through", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    for (const site of ["cross-site", "same-site"]) {
      for (const dest of ["image", "script", "style", "iframe", "empty", "frame", "embed", undefined]) {
        const headers: Record<string, string> = { ...LOOPBACK, "sec-fetch-site": site };
        if (dest) headers["sec-fetch-dest"] = dest;
        const res = await proxy(reqOf("/reports/call_made_up_123", headers));
        expect(res?.status, `${site} ${dest}`).toBe(403);
      }
    }
    expect(fetched).not.toHaveBeenCalled();
    // A top-level navigation (the user clicking a link) works, and so do the user's own pages and old browsers.
    expect((await proxy(reqOf("/reports/x", { ...LOOPBACK, "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" })))?.status).toBe(200);
    expect((await proxy(reqOf("/reports/x", { ...LOOPBACK, "sec-fetch-site": "none", "sec-fetch-dest": "document" })))?.status).toBe(200);
    expect((await proxy(reqOf("/reports/x", { ...LOOPBACK, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" })))?.status).toBe(200);
    expect((await proxy(reqOf("/reports/x", LOOPBACK)))?.status).toBe(200);
    // A speculation-rules prefetch from another site arrives as a document, and is refused; Next's own is same-origin.
    expect((await proxy(reqOf("/reports/x", { ...LOOPBACK, "sec-fetch-site": "cross-site", "sec-fetch-dest": "document", "sec-purpose": "prefetch" })))?.status).toBe(403);
    expect((await proxy(reqOf("/reports/x", { ...LOOPBACK, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "sec-purpose": "prefetch" })))?.status).toBe(200);
    expect(fetched).not.toHaveBeenCalled();
    // Other paths are not this rule's business.
    expect((await proxy(reqOf("/test-call", { ...LOOPBACK, "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" })))?.status).toBe(200);
  });

  it("refuses every request when the server is not bound to 127.0.0.1", async () => {
    localMode();
    vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://localhost:3000");
    delete process.env.DASHBOARD_PASSWORD;
    for (const path of ["/", "/api/connect", "/reports/call_sample_failed"]) {
      expect((await proxy(reqOf(path, LOOPBACK)))?.status, path).toBe(403);
    }
    vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
    expect((await proxy(reqOf("/", { host: "127.0.0.1:3000" })))?.status).toBe(200);
  });

  it("checks the Host before the excluded paths, so health, Next's files, tools and the webhook refuse a foreign Host", async () => {
    localMode();
    for (const path of [...EXCLUDED_PATHS, "/_next/static/chunks/app.js", "/favicon.ico"]) {
      for (const method of ["GET", "POST"]) {
        const res = await proxy(reqOf(path, { host: "evil.com:3000", origin: "http://evil.com:3000" }, method));
        expect(res.status, `${method} ${path}`).toBe(403);
      }
    }
  });

  it("still lets loopback requests reach the excluded paths without the password", async () => {
    localMode();
    process.env.DASHBOARD_PASSWORD = "secret";
    for (const path of ["/api/health", "/_next/static/chunks/app.js", "/favicon.ico"]) {
      expect((await proxy(reqOf(path, LOOPBACK))).status, path).toBe(200);
    }
    const tool = await proxy(reqOf("/api/tools/check-availability", { ...LOOPBACK, origin: "http://localhost:3000" }, "POST"));
    expect(tool.status).toBe(200);
  });

  it("forbids framing on a page, an API route, an excluded path, a redirect, a 401 and a 403", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    const responses = [
      await proxy(reqOf("/reports/call_sample_failed", LOOPBACK)),
      await proxy(reqOf("/", LOOPBACK)),
      await proxy(reqOf("/api/connect", LOOPBACK)),
      await proxy(reqOf("/api/health", LOOPBACK)),
      await proxy(reqOf("/calls/abc", LOOPBACK)),
      await proxy(reqOf("/", { host: "evil.com" })),
      await proxy(reqOf("/api/connect", { ...LOOPBACK, origin: "http://evil.com" }, "POST")),
    ];
    process.env.DASHBOARD_PASSWORD = "secret";
    responses.push(await proxy(reqOf("/", LOOPBACK)));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 308, 403, 403, 401]);
    for (const res of responses) {
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  it("refuses a body over 1 MB on every path but /api/files, after the loopback checks", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    const big = { ...LOOPBACK, origin: "http://localhost:3000", "content-length": String(1024 * 1024 + 1) };
    for (const path of ["/", "/api/connect", "/api/pulls", "/api/pins", "/api/test-calls", "/api/webhooks/retell", "/api/files-other"]) {
      const res = await proxy(reqOf(path, big, "POST"));
      expect(res?.status, path).toBe(413);
      expect(await res?.text()).toBe("That request is too large.");
      expect(res?.headers.get("x-frame-options")).toBeNull();
    }
    expect((await proxy(reqOf("/api/files", big, "POST")))?.status).toBe(200);
    expect((await proxy(reqOf("/api/files", { ...big, "content-length": String(60 * 1024 * 1024) }, "POST")))?.status).toBe(200);
    expect((await proxy(reqOf("/api/pulls", { ...big, "content-length": String(1024 * 1024) }, "POST")))?.status).toBe(200);
    // A foreign host is still a 403, not a 413.
    expect((await proxy(reqOf("/api/pulls", { ...big, host: "evil.com" }, "POST")))?.status).toBe(403);
  });

  it("holds /api/files to this computer: a foreign Host, a change without a same-origin Origin and a cross-site read are refused", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    expect((await proxy(reqOf("/api/files", LOOPBACK)))?.status).toBe(200);
    expect((await proxy(reqOf("/api/files", { host: "evil.com" })))?.status).toBe(403);
    for (const method of ["POST", "DELETE"]) {
      expect((await proxy(reqOf("/api/files", LOOPBACK, method)))?.status, method).toBe(403);
      expect((await proxy(reqOf("/api/files", { ...LOOPBACK, origin: "http://evil.com" }, method)))?.status, method).toBe(403);
      expect((await proxy(reqOf("/api/files", { ...LOOPBACK, origin: "http://localhost:3000" }, method)))?.status, method).toBe(200);
    }
    for (const site of ["cross-site", "same-site"]) {
      expect((await proxy(reqOf("/api/files", { ...LOOPBACK, "sec-fetch-site": site })))?.status, site).toBe(403);
    }
  });

  it("treats the report screen the same with and without OVERHEAR_DEMO_STATES, read independently", async () => {
    localMode();
    delete process.env.DASHBOARD_PASSWORD;
    for (const flag of ["1", ""]) {
      vi.stubEnv("OVERHEAR_DEMO_STATES", flag);
      for (const path of ["/reports/call_sample_failed", "/reports/call_demo_unverified"]) {
        expect((await proxy(reqOf(path, LOOPBACK)))?.status, `${path} ${flag}`).toBe(200);
        expect((await proxy(reqOf(path, { host: "evil.com" })))?.status, `${path} ${flag}`).toBe(403);
      }
    }
    vi.stubEnv("OVERHEAR_LOCAL", "");
    vi.stubEnv("OVERHEAR_DEMO_STATES", "1");
    expect((await proxy(reqOf("/api/connect", LOOPBACK)))?.status).toBe(404);
  });
});

describe("proxy on a hosted copy (OVERHEAR_LOCAL unset)", () => {
  it("answers 404 for the key, pull and call routes, on every method", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    delete process.env.DASHBOARD_PASSWORD;
    for (const path of ["/api/connect", "/api/connect/", "/api/schedule-keys", "/api/schedule-keys/", "/settings", "/settings/", "/settings/open-dental", "/settings/open-dental/", "/api/pulls", "/api/pulls/p1", "/api/pulls/p1/cancel", "/api/calls/c1/refetch", "/api/callbacks/c1%3Abooked_on_schedule%3A0", "/api/pins", "/api/pins/pin-x", "/api/agents", "/api/test-calls", "/api/test-calls/call_1/result", "/api/files"]) {
      for (const method of ["GET", "POST", "DELETE"]) {
        const res = await proxy(reqOf(path, { host: "overhear.up.railway.app", origin: "https://overhear.up.railway.app" }, method));
        expect(res?.status, `${method} ${path}`).toBe(404);
      }
    }
  });

  it("answers 413 with a plain sentence to a request over 1 MB, on every path, with or without the password", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    for (const password of [undefined, "secret"]) {
      if (password) process.env.DASHBOARD_PASSWORD = password;
      else delete process.env.DASHBOARD_PASSWORD;
      for (const path of ["/", "/reports/call_sample_failed", "/api/files", "/api/demo-calls", "/api/webhooks/retell", "/api/tools/book-appointment"]) {
        const res = await proxy(reqOf(path, { "content-length": String(1024 * 1024 + 1) }, "POST"));
        expect(res?.status, path).toBe(413);
        expect(await res?.text()).toBe("That request is too large.");
      }
    }
    delete process.env.DASHBOARD_PASSWORD;
    vi.stubEnv("NODE_ENV", "development");
    expect((await proxy(reqOf("/", { "content-length": String(1024 * 1024) }, "POST")))?.status).toBe(200);
  });

  it("answers 413 to a chunked POST to the demo call routes, which take no body", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    vi.stubEnv("NODE_ENV", "development");
    delete process.env.DASHBOARD_PASSWORD;
    const origin = { host: "overhear.up.railway.app", origin: "https://overhear.up.railway.app" };
    for (const path of ["/api/demo-calls", "/api/demo-calls/call_1"]) {
      expect((await proxy(reqOf(path, { ...origin, "transfer-encoding": "chunked" }, "POST")))?.status, path).toBe(413);
      expect((await proxy(reqOf(path, { ...origin, "content-length": "0" }, "POST")))?.status, path).not.toBe(413);
      expect((await proxy(reqOf(path, origin, "POST")))?.status, path).not.toBe(413);
    }
    expect((await proxy(reqOf("/api/demo-calls", { ...origin, "transfer-encoding": "chunked" }, "GET")))?.status).not.toBe(413);
    expect((await proxy(reqOf("/", { ...origin, "transfer-encoding": "chunked" }, "POST")))?.status).not.toBe(413);
  });

  it("answers 404 for them before asking for the password", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    process.env.DASHBOARD_PASSWORD = "secret";
    expect((await proxy(reqOf("/api/connect")))?.status).toBe(404);
  });

  it("keeps serving the report screen and the other pages, with any Host (next dev, no password)", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    vi.stubEnv("NODE_ENV", "development");
    delete process.env.DASHBOARD_PASSWORD;
    for (const path of ["/reports/call_sample_failed", "/", "/test-call"]) {
      const res = await proxy(reqOf(path, { host: "overhear.up.railway.app" }));
      expect(res?.status, path).toBe(200);
    }
  });
});
