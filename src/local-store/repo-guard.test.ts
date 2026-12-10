// @vitest-environment node
// The shared "not inside a git repository" check: a .git folder or file anywhere above the folder refuses it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refuseInRepo } from "./repo-guard";

class GuardError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const errorFor = (repoDir: string) => new GuardError("in_repo", `${repoDir} holds a .git. Set a folder outside any git repository.`);

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-repo-guard-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("refuseInRepo", () => {
  it("refuses a folder inside a repo, with the caller's code and fix text", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    const inner = path.join(root, "a", "b");
    fs.mkdirSync(inner, { recursive: true });
    const err = await refuseInRepo(inner, errorFor).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GuardError);
    expect((err as GuardError).code).toBe("in_repo");
    expect((err as GuardError).message).toBe(`${root} holds a .git. Set a folder outside any git repository.`);
  });

  it("refuses a folder that is itself the repo root", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    await expect(refuseInRepo(root, errorFor)).rejects.toBeInstanceOf(GuardError);
  });

  it("allows a folder with no .git above it", async () => {
    const inner = path.join(root, "a");
    fs.mkdirSync(inner);
    await expect(refuseInRepo(inner, errorFor)).resolves.toBeUndefined();
  });

  it("counts a .git file (a worktree) as a repo", async () => {
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
    const inner = path.join(root, "a");
    fs.mkdirSync(inner);
    await expect(refuseInRepo(inner, errorFor)).rejects.toBeInstanceOf(GuardError);
  });

  it("judges a folder that does not exist yet by the folders above it", async () => {
    fs.mkdirSync(path.join(root, ".git"));
    await expect(refuseInRepo(path.join(root, "not", "yet"), errorFor)).rejects.toBeInstanceOf(GuardError);
  });
});
