import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import PrivacyPage from "./page";
import { HOSTED_ORDER, LOCAL_ORDER, PRIVACY_WORDS } from "./privacyWords";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

vi.mock("../navView", () => ({ navView: async () => "retell" }));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const REPO_ROOT = path.resolve(__dirname, "../../..");
const sections = Object.values(PRIVACY_WORDS.sections);
const headingOf = (key: keyof typeof PRIVACY_WORDS.sections) => PRIVACY_WORDS.sections[key].heading;
const h2s = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

describe("/privacy", () => {
  it("has one headline, a skip link, a main landmark with an id", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    render(await PrivacyPage());
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Where your patients’ information goes");
    expect(screen.getByRole("link", { name: "Skip to the main content" })).toHaveAttribute("href", "#main");
    expect(screen.getByRole("main")).toHaveAttribute("id", "main");
  });

  it("renders every section, with the answer first and the saved files listed", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(await PrivacyPage());
    expect(h2s().sort()).toEqual(sections.map((s) => s.heading).sort());
    const main = screen.getByRole("main");
    for (const section of sections) {
      const el = main.querySelector(`#${section.id}`);
      expect(el, section.id).not.toBeNull();
      expect(el?.textContent).toContain(section.answer);
    }
    for (const file of PRIVACY_WORDS.savedFiles) expect(main.textContent).toContain(file.name);
  });

  it("puts the hosted demo first on a hosted copy", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    render(await PrivacyPage());
    expect(h2s()).toEqual(HOSTED_ORDER.map(headingOf));
    expect(h2s()[0]).toBe("The hosted demo");
  });

  it("puts the local sections first on a local copy, and the demo after them", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(await PrivacyPage());
    expect(h2s()).toEqual(LOCAL_ORDER.map(headingOf));
    expect(h2s()[0]).toBe("Does patient information leave your office?");
    expect(h2s().indexOf("The hosted demo")).toBeGreaterThan(h2s().indexOf("Who sees patient names"));
  });

  it("answers the three first-screen questions in order, in both copies", () => {
    for (const order of [HOSTED_ORDER, LOCAL_ORDER]) {
      const rest = order.filter((k) => k !== "demo");
      expect(rest.slice(0, 3)).toEqual(["leave", "baa", "openDental"]);
    }
  });

  it("ends every section with a Checked against line of links to files that exist in the repo", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(await PrivacyPage());
    const main = screen.getByRole("main");
    for (const section of sections) {
      expect(section.checked.length).toBeGreaterThanOrEqual(2);
      expect(section.checked.length).toBeLessThanOrEqual(5);
      const el = main.querySelector(`#${section.id}`)!;
      expect(el.textContent).toContain("Checked against");
      const hrefs = [...el.querySelectorAll("a")].map((a) => a.getAttribute("href"));
      expect(hrefs).toEqual(section.checked.map((p) => `https://github.com/DevanshuNEU/overhear/blob/master/${p}`));
    }
  });

  it("points every Checked against path at a file that exists on disk", () => {
    for (const section of sections) {
      for (const file of section.checked) {
        expect(path.isAbsolute(file) || file.includes(".."), file).toBe(false);
        expect(fs.statSync(path.join(REPO_ROOT, file)).isFile(), `${section.id}: ${file}`).toBe(true);
      }
    }
  });

  it("says exactly what the demo clinic's log and booking rows hold", () => {
    const hosted = (PRIVACY_WORDS.sections.demo.points ?? []).join(" ");
    expect(hosted).toContain("a name and date of birth a caller says, and the last four digits of the test patient’s phone number on file");
    expect(hosted).not.toContain("digits of a phone number a caller says");
    expect(hosted).toContain("holds the call’s id, which is cleared once the booking is 24 hours old");
  });

  it("states the claims the code backs", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(await PrivacyPage());
    const text = screen.getByRole("main").textContent ?? "";
    for (const claim of [
      "the project does not sign BAAs today",
      "The hosted demo has no BAA",
      "The reader that checks bookings sends GET requests and nothing else",
      "Only the hosted demo’s clinic writes, and only into Open Dental’s public test database",
      "Overhear has no login",
      "For each customer key, Overhear sends one request at a time to your Open Dental",
      "so none of them runs beside another",
      "A check of pasted keys that directly follows another check of pasted keys is not held back",
      "Disconnect and Remove everything clear the line",
      "about every five minutes, and sooner after a read that failed",
      "appointment 9999999999",
      "Reads start only when you open the call list, a call or the call-back list",
      "registry.npmjs.org",
      "LiveKit cloud",
      "Overhear sends no call to an AI model",
      "Overhear does not change your agreements with Retell or Open Dental",
      "Disconnect does not drop them",
      "anyone who can see that repository can read them",
      "that visit’s day, time and doctor",
      "the practice time zone",
      "the server keeps the row key and its answer in memory",
      "Whoever runs the demo can open every recording and transcript",
      "There is no background service",
      "Overhear does not save the note",
      "Copy call id puts only the Retell call id on your clipboard",
      "a vendor on another computer",
      "made-up patients",
      "Open Dental’s public test database",
      "once it is an hour old",
      "deleted once they are 24 hours old",
      "does not train AI models on calls",
    ]) {
      expect(text, claim).toContain(claim);
    }
  });

  it("makes no compliance or certification claim and names no person or customer", () => {
    const all = JSON.stringify(PRIVACY_WORDS);
    expect(all).not.toMatch(/HIPAA[- ](compliant|certified)|compliant with HIPAA|certified/i);
    expect(all).not.toMatch(/switch off|narrow/i);
    expect(all).not.toMatch(/never sent to the server|one at a time|No AI model reads|still apply|belongs to Retell/);
    expect(all).not.toMatch(/@/);
  });

  it("backs the telemetry sentence: the local script turns off Next.js usage reports", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.local).toContain("NEXT_TELEMETRY_DISABLED=1");
  });

  it("links Contact to the new-issue page", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    render(await PrivacyPage());
    expect(screen.getByRole("link", { name: "Open an issue on GitHub" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear/issues/new");
  });

  it("says the policy file and other files in the folder stay after Remove everything", () => {
    const text = (PRIVACY_WORDS.sections.saved.after ?? []).join(" ");
    expect(text).toContain("Remove everything Overhear saved");
    expect(text).toContain("policy file (policy.json)");
  });

  it("uses no em dash, en dash, middle dot or exclamation mark in any string", () => {
    expect(JSON.stringify(PRIVACY_WORDS)).not.toMatch(/[–—·!]/);
  });
});
