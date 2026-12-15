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

describe("Settings in the top nav", () => {
  it("is the last link on a copy on the clinic's computer, linked to /settings", () => {
    render(<ProductNav />);
    const links = within(screen.getByRole("navigation", { name: "Main" })).getAllByRole("link");
    expect(links[links.length - 1]).toHaveTextContent("Settings");
    expect(links[links.length - 1]).toHaveAttribute("href", "/settings");
    expect(links[links.length - 1]).not.toHaveAttribute("aria-current");
  });

  it("is not on the hosted copy", () => {
    render(<ProductNav hosted home />);
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
  });

  it("is the current page when the person is on it", () => {
    render(<ProductNav current="settings" />);
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Calls" })).not.toHaveAttribute("aria-current");
  });

  it("shows nothing on the right when told so", () => {
    render(<ProductNav right={null} />);
    expect(screen.queryByText("Connected to Retell.")).toBeNull();
  });
});

describe("when nothing is connected yet", () => {
  it("offers only the pages that can work, and says nothing is connected", () => {
    render(<ProductNav view="none" current="callbacks" />);
    const links = within(screen.getByRole("navigation", { name: "Main" })).getAllByRole("link");
    expect(links.map((a) => a.textContent)).toEqual(["Call-backs", "Settings"]);
    expect(screen.getByText("Nothing connected yet.")).toBeInTheDocument();
    expect(screen.queryByText("Connected to Retell.")).toBeNull();
  });

  it("still says Connected to Retell on the default view, and offers Calls and Test call", () => {
    render(<ProductNav />);
    expect(screen.getByText("Connected to Retell.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Calls" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Test call" })).toBeInTheDocument();
  });

  it("keeps the files-only note when only files are open", () => {
    render(<ProductNav view="files" />);
    expect(screen.getByText("Reading files on this computer.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Test call" })).toBeNull();
  });
});
