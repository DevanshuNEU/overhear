import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { ProductNav } from "./ProductNav";

afterEach(cleanup);

describe("Call-backs in the top nav", () => {
  it("is on the hosted copy, linked to /callbacks, and visible on a phone", () => {
    render(<ProductNav hosted home />);
    const link = within(screen.getByRole("navigation", { name: "Sections" })).getByRole("link", { name: "Call-backs" });
    expect(link).toHaveAttribute("href", "/callbacks");
    expect(link).not.toHaveClass("max-sm:hidden");
    expect(link).not.toHaveAttribute("aria-current");
  });

  it("is on a copy on the clinic's computer", () => {
    render(<ProductNav />);
    expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Call-backs" })).toHaveAttribute("href", "/callbacks");
  });

  it("shows it as the current page when the person is on it, hosted or local", () => {
    render(<ProductNav hosted current="callbacks" />);
    expect(screen.getByRole("link", { name: "Call-backs" })).toHaveAttribute("aria-current", "page");
    cleanup();
    render(<ProductNav current="callbacks" />);
    expect(screen.getByRole("link", { name: "Call-backs" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Calls" })).not.toHaveAttribute("aria-current");
  });
});
