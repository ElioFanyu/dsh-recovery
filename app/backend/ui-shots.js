"use strict";
// Where `--ui-check` writes its screenshots.
//
// Every artifact this console produces must land inside the checkout: a self
// test that leaves a file in `D:\` or in the user's home is a test nobody
// cleans up after. The default was already `.runtime\ui-restart-tab.png`, but
// two things still let files escape:
//
//   1. `--ui-shot=` accepted any absolute path, so
//      `--ui-shot=D:\Workspace\DeepSeek` wrote outside the project by request.
//   2. The suffix trick — `shot.replace(/\.png$/i, "-backup.png")` — silently
//      does nothing when the target has no `.png` extension. All eleven
//      screenshots then wrote to the SAME path, each overwriting the last, and
//      the file that survived was the one taken last (the backup panel). That
//      is exactly how a lone extension-less `DeepSeek` PNG showing 环境备份
//      appeared in `D:\Workspace`.
//
// So the shot path is resolved once, forced into the project, and every
// sibling is derived with `path.parse` instead of a regex that can no-op.

const path = require("node:path");
const fs = require("node:fs");

const SHOT_DIR_NAME = "ui-check";
const DEFAULT_SHOT_NAME = "ui-restart-tab";
const PNG_EXT = ".png";

/** Default output directory: `<project>/.runtime/ui-check`. */
function shotsDir(projectRoot) {
  return path.join(projectRoot, ".runtime", SHOT_DIR_NAME);
}

/** True when `target` is `root` itself or sits below it (case-insensitive on Windows). */
function isInside(root, target) {
  const normalise = (value) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const base = normalise(root);
  const child = normalise(target);
  if (child === base) return true;
  const withSeparator = base.endsWith(path.sep) ? base : base + path.sep;
  return child.startsWith(withSeparator);
}

/**
 * Resolve the requested `--ui-shot=` value into a path the run is allowed to
 * write.
 *
 * @param {string | undefined} requested raw `--ui-shot=` value, if any
 * @param {string} projectRoot the checkout root; nothing may be written outside
 * @returns {{ file: string, dir: string, redirected: boolean, note?: string }}
 */
function resolveShot(requested, projectRoot) {
  const raw = typeof requested === "string" ? requested.trim() : "";
  if (raw === "") {
    const file = path.join(shotsDir(projectRoot), `${DEFAULT_SHOT_NAME}${PNG_EXT}`);
    return { file, dir: path.dirname(file), redirected: false };
  }
  // Relative values are relative to the checkout, not to the shell's cwd: the
  // point of the flag is "put it here", and "here" is the project.
  const absolute = path.resolve(projectRoot, raw);
  const withExt = path.extname(absolute).toLowerCase() === PNG_EXT ? absolute : absolute + PNG_EXT;

  if (isInside(projectRoot, withExt)) {
    return { file: withExt, dir: path.dirname(withExt), redirected: false };
  }

  const file = path.join(shotsDir(projectRoot), `${path.basename(withExt)}`);
  return {
    file,
    dir: path.dirname(file),
    redirected: true,
    note: `--ui-shot=${raw} 指向工程目录之外，已改写到 ${file}（截图只允许写进本工程）`,
  };
}

/**
 * Screenshot path for one panel: same directory as the main shot, suffix
 * inserted before the extension.
 *
 * Always ends in `.png`, so a caller that passes an extension-less path still
 * gets distinct files instead of eleven writes to the same name.
 */
function shotSibling(file, suffix) {
  const parsed = path.parse(file);
  const stem = parsed.ext.toLowerCase() === PNG_EXT ? parsed.name : parsed.base;
  return path.join(parsed.dir, `${stem}-${suffix}${PNG_EXT}`);
}

/**
 * Write one screenshot, refusing to step outside `projectRoot`.
 *
 * The path handed in comes from `resolveShot`/`shotSibling`, which already
 * normalise into the checkout; this is the backstop that turns a future
 * careless caller into a reported issue instead of a stray file on `D:\`.
 *
 * @returns {{ ok: boolean, file: string, bytes?: number, error?: string }}
 */
function writeShot(file, bytes, projectRoot) {
  if (!isInside(projectRoot, file)) {
    return { ok: false, file, error: `截图路径在工程目录之外，已拒绝写入: ${file}` };
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return { ok: true, file, bytes: fs.statSync(file).size };
  } catch (error) {
    return { ok: false, file, error: `写入截图失败: ${error instanceof Error ? error.message : String(error)}` };
  }
}

module.exports = {
  DEFAULT_SHOT_NAME,
  PNG_EXT,
  SHOT_DIR_NAME,
  isInside,
  resolveShot,
  shotSibling,
  shotsDir,
  writeShot,
};
