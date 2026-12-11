import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import PrivacyPage from "./page";
import { PRIVACY_WORDS } from "./privacyWords";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("/privacy", () => {
  it("has one headline, a skip link, a main landmark with an id and a section heading for each group", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    render(<PrivacyPage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("What Overhear does with your data.");
    expect(screen.getByRole("link", { name: "Skip to the main content" })).toHaveAttribute("href", "#main");
    expect(screen.getByRole("main")).toHaveAttribute("id", "main");
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["The hosted demo", "On your own computer", "Everywhere"]);
  });

  it("states the claims the code backs", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    render(<PrivacyPage />);
    const text = screen.getByRole("main").textContent ?? "";
    expect(text).toContain("made-up patients");
    expect(text).toContain("Open Dental’s public test database");
    expect(text).toContain("once it is an hour old");
    expect(text).toContain("deleted once they are 24 hours old");
    expect(text).toContain("does not train AI models on calls");
    expect(text).toContain("The key goes only to Retell");
    expect(text).toContain("read requests and nothing else");
  });

  it("makes no claim about Open Dental's key controls, which the code cannot show", () => {
    expect(JSON.stringify(PRIVACY_WORDS)).not.toMatch(/switch off|narrow/i);
  });

  it("links Contact to the new-issue page and names no person or email address", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    render(<PrivacyPage />);
    expect(screen.getByRole("link", { name: "Open an issue on GitHub" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear/issues/new");
    expect(screen.getByRole("main").textContent).not.toMatch(/@/);
  });

  it("uses no dashes and no exclamation marks", () => {
    expect(JSON.stringify(PRIVACY_WORDS)).not.toMatch(/[–—!]/);
  });
});
