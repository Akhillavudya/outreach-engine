import { readdirSync } from "node:fs";
import { join } from "node:path";

/** Every file under `dir` whose name matches `pattern`, recursively. */
export function glob(dir: string, pattern: RegExp): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...glob(path, pattern));
    else if (pattern.test(entry.name)) found.push(path);
  }
  return found;
}
