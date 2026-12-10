import "@testing-library/jest-dom/vitest";
import { beforeEach } from "vitest";

// No test may reach a real network. Any call to the global fetch that a test has not replaced fails the test, so a
// booking test can never touch Open Dental (or anything else) by accident. A test that needs fetch passes its own fake or
// stubs the global itself.
const guardedFetch: typeof fetch = () => {
  throw new Error("Unexpected network call: the global fetch is not available in tests. Pass a fake fetch or stub it.");
};
globalThis.fetch = guardedFetch;
beforeEach(() => {
  globalThis.fetch = guardedFetch;
});

// jsdom has no ResizeObserver, which recharts (via shadcn ChartContainer's
// ResponsiveContainer) needs. A no-op polyfill lets chart components render in
// tests without throwing.
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
