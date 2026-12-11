import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { SiteFooter } from "./SiteFooter";

afterEach(cleanup);

describe("the site footer", () => {
  it("is a footer landmark with Privacy, How it works, GitHub and Contact", () => {
    render(<SiteFooter />);
    const footer = screen.getByRole("contentinfo");
    expect(footer).toHaveTextContent("Open source under Apache 2.0.");
    const links = within(footer).getByRole("navigation", { name: "About Overhear" });
    expect(within(links).getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "/privacy");
    expect(within(links).getByRole("link", { name: "How it works" })).toHaveAttribute("href", "/#how-it-works");
    expect(within(links).getByRole("link", { name: "GitHub" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear");
    expect(within(links).getByRole("link", { name: "Contact" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear/issues/new");
  });

  it("holds no email address", () => {
    render(<SiteFooter />);
    expect(screen.getByRole("contentinfo").innerHTML).not.toMatch(/mailto:|@[a-z0-9-]+\.[a-z]{2,}/i);
  });
});
