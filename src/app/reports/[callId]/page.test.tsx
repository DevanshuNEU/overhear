import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import ReportPage, { generateMetadata } from "./page";
import { analyzeRecord } from "@/engine/analyze";
import { addReport, clearFiles } from "@/files/store";
import { failedSample } from "@/report/samples";
import { KEEP_WORDS } from "@/report/labels";
import { CALLBACK_SAMPLE_CASES, demoSamples, sampleKinds } from "@/demo-samples";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const params = (callId: string) => ({ params: Promise.resolve({ callId }) });

describe("/reports/[callId]", () => {
  it("renders the report for a known call", async () => {
    render(await ReportPage(params(failedSample.callId)));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("The agent said twice that it was transferring the caller");
  });

  it("has no route-level loading screen, because that streams a 200 before the lookup can say 404", () => {
    expect(fs.existsSync(path.resolve(__dirname, "../loading.tsx"))).toBe(false);
    expect(fs.existsSync(path.resolve(__dirname, "loading.tsx"))).toBe(false);
  });

  it("falls through to the not found page for an unknown call", async () => {
    await expect(ReportPage(params("call_nope"))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });

  it("never renders a report that fails the schema, and says it cannot be read", async () => {
    vi.stubEnv("OVERHEAR_DEMO_STATES", "1");
    render(await ReportPage(params("call_demo_unreadable")));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("This report can't be read.");
    expect(screen.queryByText(/Failed|Passed|Violated/)).not.toBeInTheDocument();
    // None of the bad report's own words reach the screen: not its headline, its call text or its tool names.
    expect(document.body).not.toHaveTextContent(failedSample.headline);
    expect(document.body).not.toHaveTextContent("Transferring you to a nurse now");
  });

  it("titles the tab with the headline cut at a word boundary, never the call id", async () => {
    const { title } = (await generateMetadata(params(failedSample.callId))) as { title: string };
    expect(title).toMatch(/ \| Overhear$/);
    expect(title).toContain("The agent said twice that it was transferring");
    expect(title).not.toContain(failedSample.callId);
    expect(title.length).toBeLessThanOrEqual(70 + " | Overhear".length + 1);
  });

  it("gives a sample report its own link preview: its sentence, and its verdict with its headline", async () => {
    const meta = await generateMetadata(params(failedSample.callId));
    const description = `Failed sample call. ${failedSample.headline}`;
    expect(meta).toMatchObject({ description, openGraph: { title: expect.stringMatching(/^The agent said twice that it was transferring the caller/), description }, twitter: { description } });
    const passed = await generateMetadata(params("call_sample_passed"));
    expect(passed).toMatchObject({ description: expect.stringMatching(/^Passed sample call\. /) });
  });

  it("gives a sample that is not the same as another a different preview", async () => {
    const a = (await generateMetadata(params("call_sample_failed"))) as { openGraph: { title: string } };
    const b = (await generateMetadata(params("call_sample_needs_review"))) as { openGraph: { title: string } };
    expect(a.openGraph.title).not.toBe(b.openGraph.title);
  });

  it("gives a report that is not a sample a preview with nothing from the call", async () => {
    // The demo states are found reports that are not samples: their preview says nothing about the call.
    vi.stubEnv("OVERHEAR_DEMO_STATES", "1");
    const meta = (await generateMetadata(params("call_demo_unverified"))) as { openGraph: { title: string; description: string }; description: string };
    expect(meta.openGraph).toMatchObject({ title: "A call report", description: "A call report from Overhear." });
    expect(meta.description).toBe("A call report from Overhear.");
  });

  it("in local mode gives the tab title only, with nothing a link preview could carry", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    expect(await generateMetadata(params(failedSample.callId))).toEqual({ title: "Call report | Overhear" });
  });

  it("never repeats an address that does not look like an id in the tab's title, and falls back to a plain title", async () => {
    const message = "Your account is locked. Call 555-0100";
    const { title } = await generateMetadata(params(message));
    expect(title).toBe("Call report - Overhear");
    expect(title).not.toContain("locked");
  });

  it("titles the tab with the call id alone when there is no report to read", async () => {
    expect(await generateMetadata(params("call_nope"))).toEqual({ title: "call_nope - Overhear" });
  });

  describe("the provenance on a hosted sample report", () => {
    const ids = (kind: "real" | "edit") => Object.entries(sampleKinds()).filter(([, k]) => k === kind).map(([id]) => id);

    it("says a real call is a real call to the demo clinic agent, beside the verdict", async () => {
      expect(ids("real").length).toBeGreaterThan(0);
      for (const id of ids("real")) {
        const { container, unmount } = render(await ReportPage(params(id)));
        expect(container.querySelector("[data-provenance]")).toHaveTextContent("A real call to our demo clinic agent");
        unmount();
      }
    });

    it("says an edited sample is an edited test case, taken from the case's source", async () => {
      expect(ids("edit").length).toBeGreaterThan(0);
      for (const id of ids("edit")) {
        const { container, unmount } = render(await ReportPage(params(id)));
        expect(container.querySelector("[data-provenance]")).toHaveTextContent("Edited test case");
        unmount();
      }
    });

    it("explains each edited case: what was changed and a link to the original, unedited call", async () => {
      // Seven edits of the sample calls (one is the Passed sample with its ending tidied), and the four edits of the real Open Dental call the call-back list lists.
      expect(ids("edit")).toHaveLength(11);
      const known = new Set(Object.keys(sampleKinds()));
      for (const id of ids("edit")) {
        const { container, unmount } = render(await ReportPage(params(id)));
        const note = container.querySelector("[data-edit-note]");
        expect(note, id).not.toBeNull();
        expect(note!.textContent).toMatch(/^What was changed: \S/);
        const href = screen.getByRole("link", { name: "See the original, unedited call" }).getAttribute("href")!;
        expect(known.has(href.replace("/reports/", "")), href).toBe(true);
        unmount();
      }
    });

    it("explains each edit of the real Open Dental call and links back to that real call", async () => {
      const real = demoSamples().find((s) => s.id === "real-od-booked-on-schedule")!.report.callId;
      const edits = CALLBACK_SAMPLE_CASES.map((c) => demoSamples().find((s) => s.id === c.id)!.report.callId);
      expect(edits).toHaveLength(4);
      for (const id of edits) {
        expect(sampleKinds()[id]).toBe("edit");
        const { container, unmount } = render(await ReportPage(params(id)));
        expect(container.querySelector("[data-edit-note]")!.textContent).toMatch(/^What was changed: The booking /);
        expect(screen.getByRole("link", { name: "See the original, unedited call" }).getAttribute("href")).toBe(`/reports/${real}`);
        unmount();
      }
    });

    it("gives a real call no such note", async () => {
      for (const id of ids("real")) {
        const { container, unmount } = render(await ReportPage(params(id)));
        expect(container.querySelector("[data-edit-note]")).toBeNull();
        unmount();
      }
    });

    it("has no separate sample note any more", async () => {
      const { container } = render(await ReportPage(params(ids("real")[0])));
      expect(container.querySelector("[data-sample-note]")).toBeNull();
    });

    it("is not on a local copy, where the calls are the person's own", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      const { container } = render(await ReportPage(params(ids("real")[0])));
      expect(container.querySelector("[data-provenance]")).toBeNull();
    });
  });

  describe("Keep as a test", () => {
    const keepButton = () => screen.queryByRole("button", { name: KEEP_WORDS.open });

    it("is not on a hosted copy, for a sample or a demo state", async () => {
      vi.stubEnv("OVERHEAR_DEMO_STATES", "1");
      render(await ReportPage(params("call_demo_unverified")));
      expect(keepButton()).toBeNull();
    });

    it("is not on a built-in sample, even in local mode", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      render(await ReportPage(params(failedSample.callId)));
      expect(keepButton()).toBeNull();
    });

    it("is not on a call read from a file, which Retell cannot be asked for again", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      const outcome = analyzeRecord((JSON.parse(fs.readFileSync(path.join(process.cwd(), "eval/engine/cases/livekit-booked-no-tool.json"), "utf8")) as { record: unknown }).record, { tz: "UTC" });
      if (outcome.kind !== "report") throw new Error("fixture must give a report");
      addReport("booked.json", outcome.report);
      try {
        render(await ReportPage(params(outcome.report.callId)));
        expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
        expect(keepButton()).toBeNull();
      } finally {
        clearFiles();
      }
    });

    it("is on a call from this computer in local mode", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      vi.stubEnv("OVERHEAR_DEMO_STATES", "1");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ pins: [], problems: [] }))));
      render(await ReportPage(params("call_demo_unverified")));
      expect(keepButton()).toBeInTheDocument();
    });
  });
});
