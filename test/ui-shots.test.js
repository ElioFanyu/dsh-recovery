"use strict";
/**
 * Regression tests for `--ui-check`'s screenshot paths.
 *
 * The bug these lock down was silent and destructive, which is why it survived
 * several releases:
 *
 *   1. The eleven shots were derived with `shot.replace(/\.png$/i, "-x.png")`.
 *      That regex does nothing when the path has no `.png` extension, so every
 *      shot wrote to the SAME file and only the last one survived. The leftover
 *      was a lone extension-less PNG in `D:\Workspace`.
 *   2. `--ui-shot=` accepted any absolute path, so the run happily wrote
 *      outside the checkout.
 *
 * Both are now impossible by construction, so the tests assert the construction
 * (distinct names, always inside the project) rather than a specific run.
 *
 * Run with: node --test test/ui-shots.test.js
 */

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const uiShots = require("../app/backend/ui-shots.js");

const ROOT = path.resolve(__dirname, "..");

test("默认截图落在工程的 .runtime\\ui-check 下", () => {
  const plan = uiShots.resolveShot(undefined, ROOT);
  assert.equal(plan.redirected, false);
  assert.equal(plan.dir, path.join(ROOT, ".runtime", uiShots.SHOT_DIR_NAME));
  assert.equal(path.extname(plan.file), ".png");
  assert.ok(uiShots.isInside(ROOT, plan.file));
});

test("空字符串与缺省等价，不会写到当前目录", () => {
  const plan = uiShots.resolveShot("   ", ROOT);
  assert.equal(plan.redirected, false);
  assert.ok(uiShots.isInside(ROOT, plan.file));
});

test("工程外的 --ui-shot 被改写到工程内，并给出说明", () => {
  const outside = path.parse(ROOT).root; // e.g. D:\
  const plan = uiShots.resolveShot(path.join(outside, "Workspace", "DeepSeek"), ROOT);
  assert.equal(plan.redirected, true);
  assert.ok(uiShots.isInside(ROOT, plan.file), plan.file);
  assert.equal(path.extname(plan.file), ".png");
  assert.match(plan.note ?? "", /工程目录之外/u);
  // The basename is preserved so a redirected run is still recognisable.
  assert.equal(path.basename(plan.file), "DeepSeek.png");
});

test("工程内的 --ui-shot 原样使用（相对路径按工程根解析）", () => {
  const plan = uiShots.resolveShot(path.join("docs", "shot"), ROOT);
  assert.equal(plan.redirected, false);
  assert.equal(plan.file, path.join(ROOT, "docs", "shot.png"));
});

test("带后缀的截图永远与主截图不同名——即使主路径没有 .png 扩展", () => {
  // This is the exact shape that collapsed eleven shots into one file: an
  // extension-less stem, where `/\.png$/` silently matched nothing.
  const stem = path.join(ROOT, ".runtime", uiShots.SHOT_DIR_NAME, "ui-restart-tab");
  const suffixes = ["quick", "plugins", "awesome", "checkpoints", "backup", "data", "diagnostics", "cookie-card", "registry-rows", "self-update"];
  const siblings = suffixes.map((suffix) => uiShots.shotSibling(stem, suffix));
  const files = [stem, ...siblings];
  const unique = new Set(files.map((file) => file.toLowerCase()));
  assert.equal(unique.size, files.length, `出现同名截图: ${files.join(", ")}`);
  for (const file of siblings) {
    // The suffix form always normalises to `.png`, which is what makes the
    // names distinct in the first place.
    assert.equal(path.extname(file), ".png", file);
    assert.ok(file.startsWith(path.join(ROOT, ".runtime", uiShots.SHOT_DIR_NAME)), file);
  }
  // And a real run never hands an extension-less stem to writeShot: resolveShot
  // guarantees the extension even when the caller omitted it.
  const plan = uiShots.resolveShot(path.join(".runtime", "ui-check", "ui-restart-tab"), ROOT);
  assert.equal(path.extname(plan.file), ".png");
  for (const suffix of suffixes) {
    assert.equal(path.extname(uiShots.shotSibling(plan.file, suffix)), ".png");
  }
});

test("shotSibling 不把后缀加到目录名上、也不吃掉多点文件名", () => {
  const file = path.join(ROOT, ".runtime", "ui-check", "my.shot.v2.png");
  assert.equal(uiShots.shotSibling(file, "backup"), path.join(ROOT, ".runtime", "ui-check", "my.shot.v2-backup.png"));
});

test("isInside 不把前缀相同的兄弟目录当成内部", () => {
  assert.equal(uiShots.isInside(path.join(ROOT, "docs"), path.join(ROOT, "docs", "a.png")), true);
  assert.equal(uiShots.isInside(path.join(ROOT, "docs"), path.join(ROOT, "docs-evil", "a.png")), false);
  assert.equal(uiShots.isInside(ROOT, ROOT), true);
  assert.equal(uiShots.isInside(ROOT, path.join(ROOT, "..", "elsewhere", "a.png")), false);
});

test("writeShot 拒绝写入工程外，且不会先创建目录", () => {
  const outside = path.join(path.parse(ROOT).root, "dsh-recovery-should-not-exist", "shot.png");
  const result = uiShots.writeShot(outside, Buffer.from("x"), ROOT);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /工程目录之外/u);
  assert.equal(require("node:fs").existsSync(path.dirname(outside)), false);
});
