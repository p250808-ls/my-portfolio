/** 問題詢問的附件規則（和 gateway 的 routes/liff.ts 相同；core 會再依檔頭判斷一次）。 */
export const ASK_MAX_FILES = 3;
export const ASK_MAX_BYTES = 10_000_000;
/** 檔案選擇器的類型：照片選 image/* 時 iPhone 通常會把 HEIC 自動轉成 JPG */
export const ASK_ACCEPT = "image/jpeg,image/png,image/heic,image/heif,application/pdf,.jpg,.jpeg,.png,.heic,.heif,.pdf";
const TYPES = /^(image\/(jpeg|png|heic|heif)|application\/pdf)$/;
const EXTS = /\.(jpe?g|png|heic|heif|pdf)$/i;

type FileLike = Pick<File, "name" | "size" | "type">;

/** 把新選的檔案加進清單：超過個數、太大、空檔、類型不對的不加，回傳第一個錯誤訊息。 */
export function addAskFiles<T extends FileLike>(current: T[], picked: T[]): { files: T[]; error: string } {
  const files = [...current];
  let error = "";
  for (const f of picked) {
    if (files.length >= ASK_MAX_FILES) {
      error ||= `一次最多附加 ${ASK_MAX_FILES} 個檔案`;
      break;
    }
    if (!TYPES.test(f.type) && !EXTS.test(f.name)) error ||= `「${f.name}」不能附加：只能附加照片（JPG、PNG、HEIC）或 PDF`;
    else if (f.size === 0) error ||= `「${f.name}」是空的檔案`;
    else if (f.size > ASK_MAX_BYTES) error ||= `「${f.name}」太大了：每個附件最多 ${ASK_MAX_BYTES / 1_000_000} MB`;
    else files.push(f);
  }
  return { files, error };
}

/** 檔案大小：1.2 MB／350 KB */
export function fmtSize(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`;
}

/** 瀏覽器能直接顯示縮圖的（HEIC 一般瀏覽器不能顯示，用圖示代替） */
export function canPreview(f: FileLike): boolean {
  return /^image\/(jpeg|png)$/.test(f.type);
}
