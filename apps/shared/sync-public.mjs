// Files every app serves (token and app logos, the SNAP! logo) live once, in apps/shared/public. Each app copies them
// into its own public/ when it starts or builds (called from apps/web and apps/mobile next.config.ts and from
// apps/ext wxt.config.ts), so nothing is kept in three places. The copies are ignored by git. Only changed files are
// written, so dev servers don't see churn.
import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SHARED = path.join(import.meta.dirname, "public");

/** Copies apps/shared/public into `<appDir>/public`, file by file, skipping files that are already the same. */
export function syncSharedPublic(appDir) {
  const copy = (from, to) => {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) copy(src, dst);
      else {
        const a = statSync(src);
        let same = false;
        try {
          const b = statSync(dst);
          same = b.size === a.size && b.mtimeMs >= a.mtimeMs;
        } catch {}
        if (!same) copyFileSync(src, dst);
      }
    }
  };
  copy(SHARED, path.join(appDir, "public"));
}
