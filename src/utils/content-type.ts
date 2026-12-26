import { extname } from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".jsonl": "application/jsonl",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".xml": "application/xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".zip": "application/zip",
  ".parquet": "application/vnd.apache.parquet",
};

/** The MIME type suggested by the first file name with a known extension. */
export function guessContentType(...filenames: string[]): string {
  return (
    filenames
      .map((filename) => CONTENT_TYPES[extname(filename).toLowerCase()])
      .find((type) => type !== undefined) ?? "application/octet-stream"
  );
}
