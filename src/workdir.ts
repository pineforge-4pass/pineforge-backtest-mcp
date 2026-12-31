/**
 * The folder in which the server works. File names that a caller gives count from there, and a report that is too long for an answer lies
 * there. In the Docker image the server lies in a folder of its own, /app, which goes with the container; the user's folder is the one
 * mounted at /work, so the server works in that.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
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

/** With the braces it is right in PowerShell, too, which refuses "$PWD:/work". */
export const MOUNT = "-v \"${PWD}:/work\"";

/** Behind "file not found": that the server runs in the image, and no folder of the user's is there. */
export const nothingMounted = (): string => process.cwd() !== OWN_FOLDER || !OWN_FOLDER.startsWith("/app") ? "" :
  `. No folder of yours is mounted: start the server with \`${MOUNT}\`, and name a file as it is called in that folder.`;

/**
 * The file in the server's folder that somebody can have meant by a name under which there is none: with the slashes of Windows, in other
 * capitals, with a blank behind it, or by its place on their own computer, of which the server sees the mounted folder alone.
 */
export function fileMeantBy(name: string): string | undefined {
  const parts = name.trim().replaceAll("\\", "/").replace(/^[A-Za-z]:/, "").split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) return undefined;
  for (let from = 0; from < parts.length; from++) {
    const found: string[] = [];
    for (const part of parts.slice(from)) {
      const there = namesIn(found.join("/") || "."), one = there.includes(part) ? [part] : there.filter((other) => other.toLowerCase() === part.toLowerCase());
      if (one.length !== 1) break;
      found.push(one[0]!);
    }
    if (found.length === parts.length - from && statSync(found.join("/"), { throwIfNoEntry: false })?.isFile()) return found.join("/");
  }
  return undefined;
}
const namesIn = (folder: string): string[] => { try { return readdirSync(folder); } catch { return []; } };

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
