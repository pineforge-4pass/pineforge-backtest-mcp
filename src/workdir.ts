/**
 * The folder in which the server works. File names that a caller gives count from there, and a report that is too long for an answer lies
 * there. In the Docker image the server lies in a folder of its own, /app, which goes with the container; the user's folder is the one
 * mounted at /work, so the server works in that.
 */

import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The folder of this package itself. */
export const OWN_FOLDER = fileURLToPath(new URL("..", import.meta.url)).replace(/(.)[/\\]$/, "$1");

/** Where the user's folder is mounted in the image. */
export const MOUNTED = "/work";
let closed: string | undefined;

/** Goes into the mounted folder, if there is one and the server was started in its own. A folder that the caller has chosen (-w) stays. */
export function workInMountedFolder(mounted = MOUNTED): void {
  if (process.cwd() !== OWN_FOLDER) return;
  try {
    if (statSync(mounted).isDirectory()) process.chdir(mounted);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EACCES") closed = mounted; // otherwise nothing is mounted
  }
}

/** Behind "file not found": that the server may not open the mounted folder, if that is so. */
export const closedFolder = (): string => closed === undefined ? "" :
  `. This server may not open the folder that you mounted at ${closed}: on Linux start it with \`--user "$(id -u):$(id -g)"\`, so that it reads and writes as you do.`;

/** File systems that live in memory or in the container. */
const OF_THE_CONTAINER = new Set(["overlay", "tmpfs", "proc", "sysfs", "devpts", "mqueue", "cgroup", "cgroup2"]);

/**
 * The mounted folder in which a path of the container lies, by the kernel's own list; undefined for what is lost with the container, and
 * where there is no such list. Its fourth field is the folder that is mounted: a folder out of a file system is the user's, of whatever kind
 * that is (/tmp often lives in memory, a dev container's folders in that container), and the container's own file systems are mounted whole.
 */
export function mountOf(path: string, list = "/proc/self/mountinfo"): string | undefined {
  let mounts: string[];
  try {
    mounts = readFileSync(list, "utf8").split("\n").flatMap((line) => {
      const [front = "", behind = ""] = line.split(" - "), [, , , folder, place] = front.split(" ");
      const point = place?.replace(/\\(\d{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
      return point === undefined || point === "/" || (folder === "/" && OF_THE_CONTAINER.has(behind.split(" ")[0]!)) ? [] : [point];
    });
  } catch {
    return undefined;
  }
  return mounts.filter((point) => path.startsWith(`${point}/`)).sort((a, b) => b.length - a.length)[0];
}
