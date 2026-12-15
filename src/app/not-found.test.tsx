import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import NotFound, { metadata } from "./not-found";

vi.mock("./navView", () => ({ navView: async () => "retell" }));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("the page for an address that is not a page", () => {
  it("has its own tab title", () => {
    expect(metadata.title).toBe("Page not found - Overhear");
  });

  describe("on a hosted copy", () => {
    beforeEach(() => vi.stubEnv("OVERHEAR_LOCAL", ""));

    it("has the nav, one sentence and the way back to the sample calls", async () => {
      render(await NotFound());
      expect(screen.getByRole("link", { name: "Overhear" })).toHaveAttribute("href", "/");
      // Off the home page, the section links go to the home page's sections.
      const sections = screen.getByRole("navigation", { name: "Sections" });
      expect(within(sections).getByRole("link", { name: "Sample calls" })).toHaveAttribute("href", "/#samples");
      expect(within(sections).getByRole("link", { name: "Live call" })).toHaveAttribute("href", "/#call");
      expect(screen.getByRole("link", { name: "Run it on your calls" })).toHaveAttribute("href", "/#run");
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("There’s no page here.");
      expect(screen.getByRole("link", { name: "Go to the sample calls" })).toHaveAttribute("href", "/");
    });
  });

  describe("in local mode", () => {
    beforeEach(() => vi.stubEnv("OVERHEAR_LOCAL", "1"));

    it("keeps the local nav and never says sample calls", async () => {
      render(await NotFound());
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("There’s no page here.");
      expect(screen.getByRole("link", { name: "Calls" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Go to your calls" })).toHaveAttribute("href", "/");
      expect(screen.queryByText("Go to the sample calls")).toBeNull();
      expect(screen.queryByRole("navigation", { name: "Sections" })).toBeNull();
    });
  });
});
