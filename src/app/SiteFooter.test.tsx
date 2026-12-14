import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { SiteFooter } from "./SiteFooter";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("the site footer", () => {
  it("is a footer landmark with Privacy, How it works, GitHub and Contact", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    render(<SiteFooter />);
    const footer = screen.getByRole("contentinfo");
    expect(footer).toHaveTextContent("Open source under Apache 2.0.");
    const links = within(footer).getByRole("navigation", { name: "About Overhear" });
    expect(within(links).getByRole("link", { name: "Privacy and HIPAA" })).toHaveAttribute("href", "/privacy");
    expect(within(links).getByRole("link", { name: "How it works" })).toHaveAttribute("href", "/#how-it-works");
    expect(within(links).getByRole("link", { name: "GitHub" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear");
    expect(within(links).getByRole("link", { name: "Contact" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear/issues/new");
  });

  it("points How it works at the README in local mode, which has no such section on its home page", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(<SiteFooter />);
    expect(screen.getByRole("link", { name: "How it works" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear#readme");
  });

  it("holds no email address", () => {
    render(<SiteFooter />);
    expect(screen.getByRole("contentinfo").innerHTML).not.toMatch(/mailto:|@[a-z0-9-]+\.[a-z]{2,}/i);
  });
});
