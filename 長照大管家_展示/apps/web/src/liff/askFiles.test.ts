import { describe, expect, it } from "vitest";
import { addAskFiles, canPreview, fmtSize } from "./askFiles";

const f = (name: string, size: number, type = "") => ({ name, size, type });

describe("問題詢問附件", () => {
  it("照片和 PDF 可以加，最多 3 個；類型看 MIME 或副檔名", () => {
    const r = addAskFiles([], [f("a.jpg", 10, "image/jpeg"), f("b.PDF", 10), f("IMG_1.HEIC", 10)]);
    expect(r.files.map((x) => x.name)).toEqual(["a.jpg", "b.PDF", "IMG_1.HEIC"]);
    expect(r.error).toBe("");
    const more = addAskFiles(r.files, [f("c.png", 10, "image/png")]);
    expect(more.files).toHaveLength(3);
    expect(more.error).toBe("一次最多附加 3 個檔案");
  });

  it("類型不對、空檔、太大的不加，其他照加，只回第一個錯誤", () => {
    const r = addAskFiles([], [f("a.docx", 10), f("b.jpg", 0, "image/jpeg"), f("c.jpg", 10_000_001, "image/jpeg"), f("d.png", 5, "image/png")]);
    expect(r.files.map((x) => x.name)).toEqual(["d.png"]);
    expect(r.error).toBe("「a.docx」不能附加：只能附加照片（JPG、PNG、HEIC）或 PDF");
  });

  it("大小與縮圖", () => {
    expect(fmtSize(350_400)).toBe("350 KB");
    expect(fmtSize(2_340_000)).toBe("2.3 MB");
    expect(fmtSize(12)).toBe("1 KB");
    expect(canPreview(f("a.jpg", 1, "image/jpeg"))).toBe(true);
    expect(canPreview(f("a.heic", 1, "image/heic"))).toBe(false);
  });
});
