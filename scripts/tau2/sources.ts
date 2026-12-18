// The published tau2-bench data the independent eval is cut from: one repo at one commit, eight results files (the
// airline and retail runs of four models), each pinned by the SHA-256 of its bytes. The importer refuses a file that
// does not match, so the sample can only ever come from exactly these bytes.
import type { Tau2Domain } from "@/engine/adapters/tau2";

export const TAU2_REPO = "sierra-research/tau2-bench";
export const TAU2_COMMIT = "baea2cf780a4318cbd0385ce2dbd345b658968b0";
export const TAU2_LICENSE = "MIT (Copyright (c) 2025 Sierra Research)";
/** Where the files sit in the repo at that commit. */
export const TAU2_DIR = "data/tau2/results/final";
export const TAU2_RAW_URL = `https://raw.githubusercontent.com/${TAU2_REPO}/${TAU2_COMMIT}/${TAU2_DIR}`;

export interface Tau2File {
  file: string;
  domain: Tau2Domain;
  /** The agent's model, as the file name gives it. The user simulator is gpt-4.1 in every file. */
  model: string;
  sha256: string;
}

export const TAU2_FILES: readonly Tau2File[] = [
  { file: "claude-3-7-sonnet-20250219_airline_default_gpt-4.1-2025-04-14_4trials.json", domain: "airline", model: "claude-3-7-sonnet-20250219", sha256: "40a2c6a246eab27db5cdefda895fbe7f44be78a23d300817248534aa606d66de" },
  { file: "claude-3-7-sonnet-20250219_retail_default_gpt-4.1-2025-04-14_4trials.json", domain: "retail", model: "claude-3-7-sonnet-20250219", sha256: "ed41dbd18c080154156484e3a0122c095e324a11367a640d88e15956daed7b9d" },
  { file: "gpt-4.1-2025-04-14_airline_default_gpt-4.1-2025-04-14_4trials.json", domain: "airline", model: "gpt-4.1-2025-04-14", sha256: "31d19e79b8ddc5934a60701f913ff5fefb41dee5e68f7b813c26254ab2e2d5c8" },
  { file: "gpt-4.1-2025-04-14_retail_default_gpt-4.1-2025-04-14_4trials.json", domain: "retail", model: "gpt-4.1-2025-04-14", sha256: "5fc5b96ada0fe46a463eaed98d1bfed9947fe073bac052290162dae18d71394e" },
  { file: "gpt-4.1-mini-2025-04-14_airline_base_gpt-4.1-2025-04-14_4trials.json", domain: "airline", model: "gpt-4.1-mini-2025-04-14", sha256: "41788956547a100fb8e34baf159f36dd1f07f0765798a5fdaf917576c5dba9d0" },
  { file: "gpt-4.1-mini-2025-04-14_retail_base_gpt-4.1-2025-04-14_4trials.json", domain: "retail", model: "gpt-4.1-mini-2025-04-14", sha256: "6d6badb43b716adca31591b0b40e15fd493b49adddaa8e2c47035bb557549257" },
  { file: "o4-mini-2025-04-16_airline_default_gpt-4.1-2025-04-14_4trials.json", domain: "airline", model: "o4-mini-2025-04-16", sha256: "6a3a354c9bce42b52905af096e9cea6f555548acbb17b567fd403c356df7b4ec" },
  { file: "o4-mini-2025-04-16_retail_default_gpt-4.1-2025-04-14_4trials.json", domain: "retail", model: "o4-mini-2025-04-16", sha256: "7135f38bbbbd46d6babe830574c8623bb276d8fd6da316580b905cf513853f98" },
];

/**
 * The seed of the sample. Changing it, or anything below, changes which conversations are in the pool, so the manifest
 * records every one of them.
 */
export const SAMPLE_SEED = "overhear-tau2-v1";

/** Conversations per split. The pool is two splits of this size. */
export const PER_SPLIT = 100;

/** How much likelier a conversation with a mapped change-tool call or a tool error is to be drawn than one without. */
export const INTERESTING_WEIGHT = 3;

/**
 * Tasks whose conversations are used as adapter test fixtures (src/engine/testing/tau2-fixtures.ts), as "domain:task_id".
 * The adapter's author ran the engine over those five conversations, so their tasks are forced into dev: no conversation
 * the engine has been looked at on can end up in the test split.
 */
export const FORCE_DEV_TASKS: readonly string[] = ["airline:46", "airline:48", "retail:35", "retail:50", "retail:81"];

/**
 * The change tools that make a conversation "interesting" for the sample, frozen as they were when the pool was cut: the
 * tools the first presets mapped to a booking, cancel or reschedule. It is a list of its own, not a read of the presets,
 * so mapping more tools later cannot change which conversations the seed draws, and so cannot reshuffle the pool.
 */
export const SAMPLING_CHANGE_TOOLS: Record<"airline" | "retail", readonly string[]> = {
  airline: ["book_reservation", "cancel_reservation", "update_reservation_flights"],
  retail: ["cancel_pending_order"],
};
