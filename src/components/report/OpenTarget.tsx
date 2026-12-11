"use client";

// A link into a finding that sits in a closed row should show the finding. Chrome opens the row on its
// own, and only when the address changes; this does it in every browser and when the same link is
// clicked again after the row was closed. After a jump it also moves focus to the target, so the next
// Tab continues from the moment the link pointed at and a screen reader reads it. It renders nothing.
import { useEffect } from "react";

/** Moves focus to the target. It is made focusable by script (tabindex -1: not in the Tab order) if it is not already. */
function focusTarget(target: HTMLElement) {
  // A target hidden from a screen reader (an empty marker for a row's later items) cannot take focus: its row does.
  const el = target.getAttribute("aria-hidden") === "true" ? (target.closest("li") ?? target) : target;
  if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
  el.focus();
}

function openTarget(id: string, focus = false) {
  const target = id ? document.getElementById(id) : null;
  if (!target) return;
  let opened = false;
  for (let el = target.closest("details"); el; el = el.parentElement?.closest("details") ?? null) {
    if (!el.open) {
      el.open = true;
      opened = true;
    }
  }
  // jsdom has no scrollIntoView, so the call is optional.
  if (opened) target.scrollIntoView?.();
  if (focus) focusTarget(target);
}

/** The id an address or link points at. A malformed escape names nothing rather than throwing. */
function idOf(hash: string): string {
  try {
    return decodeURIComponent(hash.replace(/^#/, ""));
  } catch {
    return "";
  }
}

export function OpenTarget() {
  useEffect(() => {
    // The address on load only opens rows: the browser has already put the reader at it. A change of address is a jump.
    const fromAddress = () => openTarget(idOf(window.location.hash));
    const fromJump = () => openTarget(idOf(window.location.hash), true);
    const fromClick = (event: MouseEvent) => {
      // A modified or middle click opens the link elsewhere, and a canceled click goes nowhere,
      // so neither should change this page.
      const elsewhere = event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;
      if (elsewhere || event.defaultPrevented) return;
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
      if (link) openTarget(idOf(link.getAttribute("href") ?? ""), true);
    };
    fromAddress();
    window.addEventListener("hashchange", fromJump);
    document.addEventListener("click", fromClick);
    return () => {
      window.removeEventListener("hashchange", fromJump);
      document.removeEventListener("click", fromClick);
    };
  }, []);
  return null;
}
