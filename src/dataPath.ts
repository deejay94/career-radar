import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function dataFile(name: string): string {
  const directory =
    process.env.DATA_DIR?.trim() ||
    process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim() ||
    join(dirname(fileURLToPath(import.meta.url)), "..", "data");
  return join(directory, name);
}
