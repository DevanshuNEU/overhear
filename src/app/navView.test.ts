import { afterEach, describe, expect, it, vi } from "vitest";

const hasFiles = vi.fn<() => boolean>();
const hasKey = vi.fn<() => Promise<boolean>>();
vi.mock("@/files/store", () => ({ hasFiles: () => hasFiles() }));
vi.mock("@/pull/key-store", () => ({ hasKey: () => hasKey() }));

import { navView } from "./navView";

afterEach(() => {
  hasFiles.mockReset();
  hasKey.mockReset();
});

describe("navView", () => {
  it.each([
    [false, false, "none"],
    [true, false, "retell"],
    [false, true, "files"],
    [true, true, "both"],
  ] as const)("key %s and files %s gives %s", async (key, files, expected) => {
    hasKey.mockResolvedValue(key);
    hasFiles.mockReturnValue(files);
    expect(await navView()).toBe(expected);
  });

  it("reads a key store that will not open as no key", async () => {
    hasKey.mockRejectedValue(new Error("boom"));
    hasFiles.mockReturnValue(false);
    expect(await navView()).toBe("none");
    hasFiles.mockReturnValue(true);
    expect(await navView()).toBe("files");
  });
});
