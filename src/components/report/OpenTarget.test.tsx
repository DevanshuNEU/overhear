import { describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import { OpenTarget } from "./OpenTarget";

describe("OpenTarget", () => {
  it("opens the closed details around the element the address points at", () => {
    window.location.hash = "#inside";
    const { container } = render(
      <>
        <OpenTarget />
        <details>
          <summary>one</summary>
          <details>
            <summary>two</summary>
            <p id="inside">here</p>
          </details>
        </details>
      </>,
    );
    for (const d of container.querySelectorAll("details")) expect(d.open).toBe(true);
  });

  it("does the same when the address changes later", () => {
    window.location.hash = "";
    const { container } = render(
      <>
        <OpenTarget />
        <details>
          <summary>one</summary>
          <p id="later">here</p>
        </details>
      </>,
    );
    expect(container.querySelector("details")!.open).toBe(false);
    act(() => {
      window.location.hash = "#later";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(container.querySelector("details")!.open).toBe(true);
  });

  it("does nothing for an address that names nothing", () => {
    window.location.hash = "#nothing-here";
    const { container } = render(
      <>
        <OpenTarget />
        <details>
          <summary>one</summary>
        </details>
      </>,
    );
    expect(container.querySelector("details")!.open).toBe(false);
  });

  it("does not break on an address with a malformed escape", () => {
    window.location.hash = "#%";
    expect(() => render(<OpenTarget />)).not.toThrow();
  });

  it("opens the row again when the same link is clicked after the row was closed", () => {
    window.location.hash = "#again";
    const { container } = render(
      <>
        <OpenTarget />
        <a href="#again">go</a>
        <details open>
          <summary>one</summary>
          <p id="again">here</p>
        </details>
      </>,
    );
    const details = container.querySelector("details")!;
    details.open = false;
    container.querySelector("a")!.click();
    expect(details.open).toBe(true);
  });

  it.each([
    ["ctrlKey", { ctrlKey: true }],
    ["metaKey", { metaKey: true }],
    ["shiftKey", { shiftKey: true }],
    ["altKey", { altKey: true }],
    ["a middle click", { button: 1 }],
  ])("leaves the row closed on a click with %s, which opens elsewhere", (_, init) => {
    window.location.hash = "";
    const { container } = render(
      <>
        <OpenTarget />
        <a href="#modified">go</a>
        <details>
          <summary>one</summary>
          <p id="modified">here</p>
        </details>
      </>,
    );
    container
      .querySelector("a")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
    expect(container.querySelector("details")!.open).toBe(false);
  });

  it("leaves the row closed when another handler already canceled the click", () => {
    window.location.hash = "";
    const { container } = render(
      <>
        <OpenTarget />
        <a href="#canceled" onClick={(e) => e.preventDefault()}>
          go
        </a>
        <details>
          <summary>one</summary>
          <p id="canceled">here</p>
        </details>
      </>,
    );
    container.querySelector("a")!.click();
    expect(container.querySelector("details")!.open).toBe(false);
  });

  describe("moving focus to the target of a jump", () => {
    it("moves focus to the target when its link is clicked, and makes the target focusable", () => {
      window.location.hash = "";
      const { container } = render(
        <>
          <OpenTarget />
          <a href="#item-4">1:01</a>
          <p id="item-4">here</p>
        </>,
      );
      const target = container.querySelector("#item-4") as HTMLElement;
      container.querySelector("a")!.click();
      expect(target).toHaveAttribute("tabindex", "-1");
      expect(document.activeElement).toBe(target);
    });

    it("moves focus again when the same link is clicked a second time, after focus went elsewhere", () => {
      window.location.hash = "";
      const { container } = render(
        <>
          <OpenTarget />
          <a href="#item-4">go</a>
          <button type="button">elsewhere</button>
          <p id="item-4">here</p>
        </>,
      );
      const link = container.querySelector("a")!;
      link.click();
      container.querySelector("button")!.focus();
      link.click();
      expect(document.activeElement).toBe(container.querySelector("#item-4"));
    });

    it("keeps a tabindex the target already has", () => {
      window.location.hash = "";
      const { container } = render(
        <>
          <OpenTarget />
          <a href="#main">go</a>
          <main id="main" tabIndex={-1}>
            here
          </main>
        </>,
      );
      container.querySelector("a")!.click();
      expect(container.querySelector("main")).toHaveAttribute("tabindex", "-1");
      expect(document.activeElement).toBe(container.querySelector("main"));
    });

    it("focuses the row around a target that is hidden from a screen reader", () => {
      window.location.hash = "";
      const { container } = render(
        <>
          <OpenTarget />
          <a href="#item-9">go</a>
          <ol>
            <li id="item-8">
              <span id="item-9" aria-hidden="true" />
            </li>
          </ol>
        </>,
      );
      container.querySelector("a")!.click();
      expect(document.activeElement).toBe(container.querySelector("#item-8"));
      expect(container.querySelector("#item-9")).not.toHaveAttribute("tabindex");
    });

    it("does not move focus on a click that opens elsewhere, or when the address loads", () => {
      window.location.hash = "#item-4";
      const { container } = render(
        <>
          <OpenTarget />
          <a href="#item-4">go</a>
          <p id="item-4">here</p>
        </>,
      );
      expect(document.activeElement).toBe(document.body);
      container.querySelector("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
      expect(document.activeElement).toBe(document.body);
    });
  });
});
