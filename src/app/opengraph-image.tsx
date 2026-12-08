// The picture a link preview shows for `/`: the wordmark, the headline, and the featured sample's broken promise as
// the report shows it (what was said, what was done). Every word of the card comes from the sample's own report. The
// default font is used: the committed Bricolage file is woff2, which the image renderer cannot read.
import { ImageResponse } from "next/og";
import { absenceIsProven, claimTurn } from "@/components/report/absence";
import { citedClaims } from "@/components/report/claims";
import { formatClock } from "@/components/report/format";
import { featuredSample } from "@/demo-samples";
import { NOTHING_DID, noTransferAfter, VERDICT_LABEL } from "@/report/labels";
import { PAGE_NAME } from "@/report/labels";
import { SAMPLE_WORDS } from "./sampleListWords";

export const alt = "Overhear shows a voice agent that said it was transferring a caller, and did not.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const dynamic = "force-static";

const INK = "#15152b";
const MUTED = "#5b5b74";
const LINE = "#e3e3ec";
const ACCENT = "#4338ca";
const CRITICAL = "#a8201a";

/** The first broken finding of the featured sample, as three plain strings for the card. */
function cardOf() {
  const { report } = featuredSample();
  for (const result of report.results) {
    const finding = result.findings.find((f) => f.result === "violated");
    if (!finding) continue;
    const said = citedClaims(finding, result.contract, report.detections)[0]?.quote ?? "";
    const turn = claimTurn(report.evidence, finding);
    const clock = turn && turn.startSec !== null ? formatClock(turn.startSec) : null;
    const did = absenceIsProven(report.evidence, report.policy, result.contract, finding) ? noTransferAfter(clock) : NOTHING_DID;
    return { verdict: VERDICT_LABEL[report.verdict], said, clock, did };
  }
  return null;
}

export default function Image() {
  const card = cardOf();
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", background: "#fbfbfd", color: INK, padding: "56px 72px", fontFamily: "sans-serif" }}>
        <div style={{ display: "flex", alignItems: "center", fontSize: 34, fontWeight: 700 }}>
          <div style={{ display: "flex", flexDirection: "column", marginRight: 14 }}>
            <div style={{ width: 32, height: 9, background: INK, borderRadius: 2 }} />
            <div style={{ width: 20, height: 9, background: ACCENT, borderRadius: 2, marginTop: 6 }} />
          </div>
          {PAGE_NAME}
        </div>
        <div style={{ display: "flex", marginTop: 36, fontSize: 60, fontWeight: 700, lineHeight: 1.1, letterSpacing: -1.5 }}>{SAMPLE_WORDS.headline}</div>
        {card ? (
          <div style={{ display: "flex", flexDirection: "column", marginTop: 40, padding: 32, border: `2px solid ${LINE}`, borderRadius: 16, background: "#ffffff" }}>
            <div style={{ display: "flex", alignItems: "center" }}>
              <div style={{ display: "flex", padding: "4px 16px", borderRadius: 999, background: "#fdeceb", color: CRITICAL, fontSize: 24, fontWeight: 600 }}>{card.verdict}</div>
            </div>
            <div style={{ display: "flex", marginTop: 24 }}>
              <div style={{ display: "flex", flexDirection: "column", flex: 1, paddingRight: 32 }}>
                <div style={{ display: "flex", fontSize: 22, color: MUTED }}>{card.clock ? `Said at ${card.clock}` : "Said"}</div>
                <div style={{ display: "flex", marginTop: 10, fontSize: 28, lineHeight: 1.3 }}>
                  <span style={{ background: "#fbe3e0", padding: "2px 6px" }}>{`“${card.said}”`}</span>
                </div>
              </div>
              <div style={{ display: "flex", flexDirection: "column", flex: 1, paddingLeft: 32, borderLeft: `2px solid ${LINE}` }}>
                <div style={{ display: "flex", fontSize: 22, color: MUTED }}>Did</div>
                <div style={{ display: "flex", marginTop: 10, fontSize: 28, lineHeight: 1.3 }}>{card.did}</div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    ),
    size,
  );
}
