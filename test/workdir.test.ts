// Where the server in the Docker image works: in the folder that the user has mounted, so that a report lies there and not in the container.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { OWN_FOLDER, mountOf } from "../src/workdir.js";

const root = resolve(".");

/** Where a server started in `from` works, with `mounted` as the folder that is mounted; behind it what it says of a folder that it may not open. */
function worksIn(from: string, mounted: string): string {
  const code = `import { closedFolder, workInMountedFolder } from ${JSON.stringify(join(root, "src/workdir.ts"))}; workInMountedFolder(${JSON.stringify(mounted)}); console.log(process.cwd() + closedFolder());`;
  const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code], { cwd: from, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("started in its own folder the server goes into the mounted one; without one, or in a folder that the user has chosen, it stays", () => {
  assert.equal(OWN_FOLDER, root);
  const dir = realpathSync(mkdtempSync(join(root, "test", ".tmp-pf-workdir-")));
  try {
    writeFileSync(join(dir, "file"), "");
    assert.equal(worksIn(root, dir), dir);
    assert.equal(worksIn(root, join(dir, "nowhere")), root);
    assert.equal(worksIn(root, join(dir, "file")), root);
    assert.equal(worksIn(join(root, "test"), dir), join(root, "test"));
    chmodSync(dir, 0o000);
    assert.equal(worksIn(root, dir), `${root}. This server may not open the folder that you mounted at ${dir}: on Linux start it with \`--user "$(id -u):$(id -g)"\`, so that it reads and writes as you do.`);
  } finally {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("which folder of the user's a path in the container lies in, by the kernel's list of mounts", () => {
  const dir = mkdtempSync(join(root, "test", ".tmp-pf-mounts-")), list = join(dir, "mountinfo");
  try {
    writeFileSync(list, ["610 527 0:51 / / rw,relatime master:211 - overlay overlay rw", "611 610 0:54 / /proc rw - proc proc rw", "612 610 0:55 / /dev rw - tmpfs tmpfs rw",
      "616 610 259:1 /home/me/prices /work rw,relatime - ext4 /dev/root rw", "617 616 259:1 /home/me/more /work/more rw - ext4 /dev/root rw", "618 610 259:1 /home/me/my\\040files /my\\040files rw - ext4 /dev/root rw",
      "619 610 259:1 /var/lib/docker/containers/1/hosts /etc/hosts rw - ext4 /dev/root rw",
      // A folder out of a file system in memory (where /tmp is one) or out of another container is the user's as well; a file system of the container's own is mounted whole.
      "620 610 0:39 /prices /from-memory rw,nosuid,nodev - tmpfs tmpfs rw", "621 610 0:47 /workspace /from-a-container rw,relatime - overlay overlay rw", "622 610 0:60 / /own-memory rw - tmpfs tmpfs rw"].join("\n") + "\n");
    for (const [path, mount] of [["/work/r.json", "/work"], ["/work/sub/r.json", "/work"], ["/work/more/r.json", "/work/more"], ["/my files/r.json", "/my files"], ["/workshop/r.json", undefined], ["/app/r.json", undefined], ["/dev/shm/r.json", undefined],
      ["/from-memory/r.json", "/from-memory"], ["/from-a-container/r.json", "/from-a-container"], ["/own-memory/r.json", undefined]] as const) {
      assert.equal(mountOf(path, list), mount, path);
    }
    assert.equal(mountOf("/work/r.json", join(dir, "nowhere")), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
