import { describe, expect, it } from "vitest";
import { isNewVersion, remoteVersion } from "./update";

const res = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

describe("新版提示（2026-11-29）", () => {
  it("伺服器版本不同才算新版；本機開發、讀不到都不提示", () => {
    expect(isNewVersion("b-2", "a-1")).toBe(true);
    expect(isNewVersion("a-1", "a-1")).toBe(false);
    expect(isNewVersion(null, "a-1")).toBe(false);
    expect(isNewVersion("b-2", "dev")).toBe(false);
  });
  it("讀 /version.json：格式不對、失敗都回 null", async () => {
    expect(await remoteVersion(res({ version: "b-2" }))).toBe("b-2");
    expect(await remoteVersion(res({ version: 3 }))).toBeNull();
    expect(await remoteVersion(res({}, false))).toBeNull();
    expect(await remoteVersion((async () => Promise.reject(new TypeError("x"))) as unknown as typeof fetch)).toBeNull();
  });
});
