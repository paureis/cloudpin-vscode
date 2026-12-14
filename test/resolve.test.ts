import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findCloudpin, folderIdentity, isExecutableFile, isInside, realPath } from "../src/resolve";

const files = (...paths: string[]) => {
  const set = new Set(paths);
  return (path: string) => set.has(path);
};

/** A file system with no links: every path is its own real path. */
const same = (path: string) => path;

/** A realpath that knows a few aliases and throws for nothing. */
const aliases = (map: Record<string, string>) => (path: string) => map[path] ?? path;

const throws = (): string => {
  throw new Error("ENOENT");
};

/** A file system where no folder's identity is known. */
const none = (): string | null => null;

/** Folder identities: paths mapped to the same id are the same folder, however spelled. */
const ids = (map: Record<string, string>) => (path: string) => map[path] ?? null;

describe("findCloudpin on POSIX", () => {
  const base = { platform: "linux" as const, workspaceFolders: [] as string[], realpath: same, identity: none };

  it("skips an entry whose real path is inside a workspace folder (a symlink to the repository)", () => {
    const env = { PATH: "/home/dev/shortcut/bin:/usr/local/bin" };
    const isFile = files("/home/dev/shortcut/bin/cloudpin", "/usr/local/bin/cloudpin");
    const realpath = aliases({ "/home/dev/shortcut/bin": "/home/dev/repo/bin" });
    // Control: the alias spelling alone is not inside the folder.
    expect(findCloudpin({ ...base, env, isFile, workspaceFolders: ["/home/dev/repo"] })).toBe("/home/dev/shortcut/bin/cloudpin");
    expect(findCloudpin({ ...base, env, isFile, realpath, workspaceFolders: ["/home/dev/repo"] })).toBe("/usr/local/bin/cloudpin");
  });

  it("resolves the workspace folder too (a folder opened through a symlink)", () => {
    const env = { PATH: "/data/repo/node_modules/.bin:/usr/local/bin" };
    const isFile = files("/data/repo/node_modules/.bin/cloudpin", "/usr/local/bin/cloudpin");
    const realpath = aliases({ "/home/dev/link": "/data/repo" });
    expect(findCloudpin({ ...base, env, isFile, realpath, workspaceFolders: ["/home/dev/link"] })).toBe("/usr/local/bin/cloudpin");
  });

  it("finds cloudpin on the first PATH entry that has it", () => {
    const found = findCloudpin({
      ...base,
      env: { PATH: "/usr/bin:/opt/node/bin:/usr/local/bin" },
      isFile: files("/opt/node/bin/cloudpin", "/usr/local/bin/cloudpin"),
    });
    expect(found).toBe("/opt/node/bin/cloudpin");
  });

  it("skips empty and relative entries, which POSIX reads as the current folder", () => {
    const found = findCloudpin({
      ...base,
      env: { PATH: ":.:bin:./node_modules/.bin::/usr/bin" },
      isFile: files("cloudpin", "./cloudpin", "bin/cloudpin", "./node_modules/.bin/cloudpin", "/usr/bin/cloudpin"),
    });
    expect(found).toBe("/usr/bin/cloudpin");
  });

  it("never chooses a cloudpin inside an open workspace folder, even when it is first on PATH", () => {
    const env = { PATH: "/home/dev/repo/node_modules/.bin:/home/dev/repo:/usr/local/bin" };
    const isFile = files("/home/dev/repo/node_modules/.bin/cloudpin", "/home/dev/repo/cloudpin", "/usr/local/bin/cloudpin");
    // Control: without the workspace folder the planted file wins, so the skip is what changes the answer.
    expect(findCloudpin({ ...base, env, isFile })).toBe("/home/dev/repo/node_modules/.bin/cloudpin");
    expect(findCloudpin({ ...base, env, isFile, workspaceFolders: ["/home/dev/repo"] })).toBe("/usr/local/bin/cloudpin");
  });

  it("does not skip a folder that only shares a name prefix with a workspace folder", () => {
    const found = findCloudpin({
      ...base,
      env: { PATH: "/home/dev/repo-tools/bin" },
      workspaceFolders: ["/home/dev/repo"],
      isFile: files("/home/dev/repo-tools/bin/cloudpin"),
    });
    expect(found).toBe("/home/dev/repo-tools/bin/cloudpin");
  });

  it("returns null when cloudpin is on no usable entry", () => {
    expect(findCloudpin({ ...base, env: { PATH: "/usr/bin" }, isFile: () => false })).toBeNull();
    expect(findCloudpin({ ...base, env: {}, isFile: () => true })).toBeNull();
  });

  it("treats PATH case-sensitively outside Windows", () => {
    expect(findCloudpin({ ...base, env: { Path: "/usr/bin" }, isFile: () => true })).toBeNull();
  });
});

describe("findCloudpin on Windows", () => {
  const base = { platform: "win32" as const, workspaceFolders: [] as string[], realpath: same, identity: none };

  it("skips a UNC spelling of a folder inside a workspace folder (\\\\localhost\\C$), found by file identity", () => {
    const env = { PATH: "\\\\localhost\\C$\\work\\repo\\bin;C:\\npm", PATHEXT: ".CMD" };
    const isFile = files("\\\\localhost\\C$\\work\\repo\\bin\\cloudpin.CMD", "C:\\npm\\cloudpin.CMD");
    const identity = ids({ "C:\\work\\repo": "7:42", "\\\\localhost\\C$\\work\\repo": "7:42" });
    const workspaceFolders = ["C:\\work\\repo"];
    // Control: realpath leaves the UNC spelling as it is, so without identities the planted file wins.
    expect(findCloudpin({ ...base, env, isFile, workspaceFolders })).toBe("\\\\localhost\\C$\\work\\repo\\bin\\cloudpin.CMD");
    expect(findCloudpin({ ...base, env, isFile, identity, workspaceFolders })).toBe("C:\\npm\\cloudpin.CMD");
  });

  it("matches identities only when both sides are known", () => {
    const env = { PATH: "\\\\127.0.0.1\\C$\\tools\\bin;C:\\npm", PATHEXT: ".CMD" };
    const isFile = files("\\\\127.0.0.1\\C$\\tools\\bin\\cloudpin.CMD", "C:\\npm\\cloudpin.CMD");
    // A different folder, and an identity lookup that throws, change nothing.
    const other = ids({ "C:\\work\\repo": "7:42", "\\\\127.0.0.1\\C$\\tools": "7:43" });
    const failing = (): string | null => {
      throw new Error("EPERM");
    };
    for (const identity of [other, failing]) {
      expect(findCloudpin({ ...base, env, isFile, identity, workspaceFolders: ["C:\\work\\repo"] })).toBe(
        "\\\\127.0.0.1\\C$\\tools\\bin\\cloudpin.CMD",
      );
    }
  });

  it("drops \\\\?\\ and \\\\.\\ device-path entries, whatever their slashes", () => {
    const env = { PATH: "\\\\?\\C:\\work\\repo\\bin;\\\\.\\C:\\work\\repo\\bin;//?/C:/x;C:\\npm", PATHEXT: ".CMD" };
    const isFile = files(
      "\\\\?\\C:\\work\\repo\\bin\\cloudpin.CMD",
      "\\\\.\\C:\\work\\repo\\bin\\cloudpin.CMD",
      "\\\\?\\C:\\x\\cloudpin.CMD",
      "C:\\npm\\cloudpin.CMD",
    );
    expect(findCloudpin({ ...base, env, isFile, workspaceFolders: ["C:\\work\\repo"] })).toBe("C:\\npm\\cloudpin.CMD");
    expect(findCloudpin({ ...base, env, isFile })).toBe("C:\\npm\\cloudpin.CMD");
  });

  it("skips an entry whose real path is inside a workspace folder (8.3 name, junction)", () => {
    const env = { PATH: "C:\\WORK~1\\repo\\bin;C:\\npm", PATHEXT: ".CMD" };
    const isFile = files("C:\\WORK~1\\repo\\bin\\cloudpin.CMD", "C:\\npm\\cloudpin.CMD");
    const realpath = aliases({ "C:\\WORK~1\\repo\\bin": "C:\\work folder\\repo\\bin" });
    // Control: the short spelling alone is not inside the folder.
    expect(findCloudpin({ ...base, env, isFile, workspaceFolders: ["C:\\work folder\\repo"] })).toBe(
      "C:\\WORK~1\\repo\\bin\\cloudpin.CMD",
    );
    expect(findCloudpin({ ...base, env, isFile, realpath, workspaceFolders: ["C:\\work folder\\repo"] })).toBe(
      "C:\\npm\\cloudpin.CMD",
    );
  });

  it("falls back to comparing the spellings when realpath throws", () => {
    const env = { PATH: "c:\\work\\REPO\\bin;C:\\npm", PATHEXT: ".CMD" };
    const isFile = files("c:\\work\\REPO\\bin\\cloudpin.CMD", "C:\\npm\\cloudpin.CMD");
    expect(findCloudpin({ ...base, env, isFile, realpath: throws, workspaceFolders: ["C:\\Work\\repo"] })).toBe(
      "C:\\npm\\cloudpin.CMD",
    );
    expect(findCloudpin({ ...base, env, isFile, realpath: throws })).toBe("c:\\work\\REPO\\bin\\cloudpin.CMD");
  });

  it("tries each PATHEXT extension and reads Path and PathExt in any case", () => {
    const found = findCloudpin({
      ...base,
      env: { Path: "C:\\Windows;C:\\Users\\dev\\AppData\\Roaming\\npm", PathExt: ".EXE;.CMD" },
      isFile: files("C:\\Users\\dev\\AppData\\Roaming\\npm\\cloudpin.CMD"),
    });
    expect(found).toBe("C:\\Users\\dev\\AppData\\Roaming\\npm\\cloudpin.CMD");
  });

  it("ignores the extensionless script npm writes for Git Bash", () => {
    const found = findCloudpin({
      ...base,
      env: { PATH: "C:\\npm", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      isFile: files("C:\\npm\\cloudpin"),
    });
    expect(found).toBeNull();
  });

  it("uses the default PATHEXT when it is unset", () => {
    const found = findCloudpin({ ...base, env: { PATH: "C:\\npm" }, isFile: files("C:\\npm\\cloudpin.CMD") });
    expect(found).toBe("C:\\npm\\cloudpin.CMD");
  });

  it("skips relative entries and removes one pair of surrounding quotes", () => {
    const found = findCloudpin({
      ...base,
      env: { PATH: ".;node_modules\\.bin;;\"C:\\Program Files\\nodejs\"", PATHEXT: ".CMD" },
      isFile: files(".\\cloudpin.CMD", "node_modules\\.bin\\cloudpin.CMD", "C:\\Program Files\\nodejs\\cloudpin.CMD"),
    });
    expect(found).toBe("C:\\Program Files\\nodejs\\cloudpin.CMD");
  });

  it("skips entries inside a workspace folder whatever their casing", () => {
    const env = { PATH: "c:\\work\\REPO\\node_modules\\.bin;C:\\npm", PATHEXT: ".CMD" };
    const isFile = files("c:\\work\\REPO\\node_modules\\.bin\\cloudpin.CMD", "C:\\npm\\cloudpin.CMD");
    expect(findCloudpin({ ...base, env, isFile })).toBe("c:\\work\\REPO\\node_modules\\.bin\\cloudpin.CMD");
    expect(findCloudpin({ ...base, env, isFile, workspaceFolders: ["C:\\Work\\repo"] })).toBe("C:\\npm\\cloudpin.CMD");
  });
});

describe("findCloudpin on the real file system", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it.runIf(process.platform === "win32")(
    "skips a \\\\localhost\\C$ spelling of a workspace subfolder (skips itself if the admin share is unreachable)",
    (ctx) => {
      root = realpathSync.native(mkdtempSync(join(tmpdir(), "cloudpin-vscode-unc-")));
      const workspace = join(root, "repo");
      const planted = join(workspace, "bin");
      const npm = join(root, "npm");
      mkdirSync(planted, { recursive: true });
      mkdirSync(npm);
      writeFileSync(join(planted, "cloudpin.cmd"), "@echo planted\r\n");
      writeFileSync(join(npm, "cloudpin.cmd"), "@echo real\r\n");
      const unc = `\\\\localhost\\${root[0]}$${planted.slice(2)}`;
      if (!isExecutableFile(join(unc, "cloudpin.cmd"))) {
        ctx.skip("\\\\localhost\\<drive>$ admin share is not reachable on this machine");
      }
      const input = {
        env: { PATH: `${unc};${npm}`, PATHEXT: ".CMD" },
        platform: "win32" as const,
        isFile: isExecutableFile,
        realpath: realPath,
      };
      // Control: with no workspace folder open, the UNC spelling's planted file is the one found.
      expect(findCloudpin({ ...input, workspaceFolders: [], identity: folderIdentity })?.toLowerCase()).toBe(
        join(unc, "cloudpin.CMD").toLowerCase(),
      );
      expect(findCloudpin({ ...input, workspaceFolders: [workspace], identity: folderIdentity })?.toLowerCase()).toBe(
        join(npm, "cloudpin.CMD").toLowerCase(),
      );
    },
  );
});

describe("isInside", () => {
  it("counts the folder itself and its descendants", () => {
    expect(isInside("/a/b", "/a/b", "linux")).toBe(true);
    expect(isInside("/a/b/c/", "/a/b", "linux")).toBe(true);
    expect(isInside("/a/bc", "/a/b", "linux")).toBe(false);
    expect(isInside("/a", "/a/b", "linux")).toBe(false);
    expect(isInside("/a/b/..bin", "/a/b", "linux")).toBe(true);
  });

  it("compares Windows paths case-insensitively and across drives", () => {
    expect(isInside("C:\\A\\B\\bin", "c:\\a\\b", "win32")).toBe(true);
    expect(isInside("D:\\a\\b", "C:\\a\\b", "win32")).toBe(false);
  });
});
