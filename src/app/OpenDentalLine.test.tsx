import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { callbackView } from "@/callbacks/view";
import { PULL_ERROR_MESSAGE } from "@/pull/labels";
import { CallListScreen } from "./CallListScreen";
import { CallbackScreen } from "./callbacks/CallbackScreen";
import { OPEN_DENTAL_LINE_WORDS, OpenDentalLine } from "./OpenDentalLine";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Open Dental line", () => {
  it("says not connected, with a link to connect, when no keys are saved", () => {
    render(<OpenDentalLine connected={false} />);
    expect(screen.getByText(/Open Dental: not connected\. Connect it to check bookings against the schedule\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: OPEN_DENTAL_LINE_WORDS.linkNotConnected })).toHaveAttribute("href", "/settings/open-dental");
  });

  it("says connected, with a link to the settings, when keys are saved", () => {
    render(<OpenDentalLine connected />);
    expect(screen.getByText(/Open Dental: connected\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: OPEN_DENTAL_LINE_WORDS.linkConnected })).toHaveAttribute("href", "/settings/open-dental");
  });

  it("uses no em dash or en dash", () => {
    expect(JSON.stringify(OPEN_DENTAL_LINE_WORDS)).not.toMatch(/[–—]/);
  });
});

function stubList() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${String(input)}`;
      if (key === "POST /api/pulls") return new Response(JSON.stringify({ error: "x", message: PULL_ERROR_MESSAGE.network }), { status: 502 });
      return new Response("{}", { status: 404 });
    }),
  );
}

describe("on the local call list", () => {
  const list = (openDental?: boolean) => render(<CallListScreen location="~/.overhear/config.json" onDisconnected={() => {}} timeZone="UTC" pollMs={5} openDental={openDental} />);

  it("shows the not-connected line", () => {
    stubList();
    list(false);
    expect(screen.getByRole("link", { name: OPEN_DENTAL_LINE_WORDS.linkNotConnected })).toHaveAttribute("href", "/settings/open-dental");
  });

  it("shows the connected line", () => {
    stubList();
    list(true);
    expect(screen.getByText(/Open Dental: connected\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: OPEN_DENTAL_LINE_WORDS.linkConnected })).toBeInTheDocument();
  });

  it("shows no line when the page did not say", () => {
    stubList();
    list(undefined);
    expect(screen.queryByText(/Open Dental:/)).toBeNull();
  });
});

describe("on the local call-back list", () => {
  const view = callbackView({ own: [], samples: [], nowMs: Date.UTC(2027, 1, 18, 22, 0, 0) });

  it("shows the line in both states, and none when unset", () => {
    render(<CallbackScreen view={view} hosted={false} openDental={false} />);
    expect(screen.getByRole("link", { name: OPEN_DENTAL_LINE_WORDS.linkNotConnected })).toHaveAttribute("href", "/settings/open-dental");
    cleanup();
    render(<CallbackScreen view={view} hosted={false} openDental />);
    expect(screen.getByText(/Open Dental: connected\./)).toBeInTheDocument();
    cleanup();
    render(<CallbackScreen view={view} hosted={false} />);
    expect(screen.queryByText(/Open Dental:/)).toBeNull();
  });

  it("never shows the line on a hosted copy", () => {
    render(<CallbackScreen view={view} hosted openDental={false} />);
    expect(screen.queryByText(/Open Dental:/)).toBeNull();
  });
});
