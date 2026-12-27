"use strict";
// Builds payload/lib/main.js and payload/lib/preload-app.cjs for the restart button patch.
//
// Why a build step: the patch must not move a single byte of any other entry in
// the archive, so both replaced files must keep their exact original length.
// Every edit below is therefore paired with a documentation trim, and the build
// reports the remaining bytes it still has to absorb (a marked padding comment).
//
// The baseline is the **archive itself**: after an application update the asar
// holds the official, unpatched entries, so reading them back means "适配当前
// DSH 版本" is one command and there is no extracted source copy to keep in
// sync. `DSH_PATCH_SRC=<dir>` still points the build at hand-edited copies of
// the two files when upstream changes need to be studied outside the archive.
//
// Usage:
//   node lib/build-payload.cjs                 # report deltas only
//   node lib/build-payload.cjs --write         # write payload/lib/*

const fs = require("node:fs");
const path = require("node:path");
const { readHeader, entryAt, readEntry, sha256 } = require("./asar.cjs");

const PROJECT = path.resolve(__dirname, "..");
const ASAR = process.env.DSH_PATCH_ASAR ?? "D:\\Dev Tools\\DeepSeek Harness\\resources\\app.asar";
const SRC = process.env.DSH_PATCH_SRC;
const OUT = path.join(PROJECT, "payload", "lib");
const WRITE = process.argv.includes("--write");
const MAX_PAD = 400;

// The recovery console the third menu item starts. Backslashes are literal here:
// the string below is JavaScript source, so each one is doubled. It is derived
// from this checkout's own location, so moving the repository cannot leave the
// installed menu pointing at a console that no longer exists.
const CONSOLE_EXE = JSON.stringify(path.resolve(PROJECT, "..", ".runtime", "dsh-recovery.exe"));

const lines = (...rows) => rows.join("\n");

const MAIN_INSERT = lines(
  "\t// Restart menu entries; DSH_RECOVERY_CONSOLE overrides where the console is launched from.",
  `\tconst RECOVERY_CONSOLE = process.env.DSH_RECOVERY_CONSOLE ?? ${CONSOLE_EXE};`,
  "\tconst launchRecoveryConsole = () => new Promise((resolve) => {",
  "\t\tconst env = { ...process.env };",
  "\t\tdelete env.ELECTRON_RUN_AS_NODE;",
  "\t\tconst child = spawn(RECOVERY_CONSOLE, [], { detached: true, stdio: \"ignore\", env });",
  "\t\tchild.once(\"error\", (error) => { console.error(\"recovery console\", error); resolve(false); });",
  "\t\tchild.once(\"spawn\", () => { child.unref(); resolve(true); });",
  "\t});",
  "\tconst restartItems = () => [",
  "\t\t{ label: currentDesktopLocale().messages.reloadPageMenu, role: \"reload\" },",
  "\t\t{ label: currentDesktopLocale().messages.restartAppHostMenu, click: () => {",
  "\t\t\tif (quitting) return;",
  "\t\t\tapp.relaunch({ args: relaunchArguments(process.argv) });",
  "\t\t\tquitWithoutConfirmation();",
  "\t\t} },",
  "\t\t{ label: currentDesktopLocale().messages.restartRecoveryMenu, click: async () => {",
  "\t\t\tif (quitting) return;",
  "\t\t\tif (!await launchRecoveryConsole()) {",
  "\t\t\t\tdialog.showErrorBox(currentDesktopLocale().messages.restartRecoveryMenu, RECOVERY_CONSOLE);",
  "\t\t\t\treturn;",
  "\t\t\t}",
  "\t\t\tquitWithoutConfirmation();",
  "\t\t} },",
  "\t];",
  `\t// dsh-restart-button-patch:__PAD__ (bytes added to keep this file at its original length; see README.md)`,
  ""
);

// The reload/restart entries no longer belong to the Application menu.
//
// Upstream has shipped this block in several spellings (separators on their own
// lines, inlined braces, one object per line). Every known one is listed and the
// first that matches is removed, so one build handles each of them.
const MAIN_DEV_BLOCK_OLD = lines(
  "\t\t...development ? [",
  "\t\t\t{ type: \"separator\" },",
  "\t\t\t{",
  "\t\t\t\tlabel: currentDesktopLocale().messages.reloadPageMenu,",
  "\t\t\t\trole: \"reload\"",
  "\t\t\t},",
  "\t\t\t{",
  "\t\t\t\tlabel: currentDesktopLocale().messages.restartAppHostMenu,",
  "\t\t\t\tclick: () => {",
  "\t\t\t\t\tif (quitting) return;",
  "\t\t\t\t\tapp.relaunch();",
  "\t\t\t\t\tquitWithoutConfirmation();",
  "\t\t\t\t}",
  "\t\t\t}",
  "\t\t] : [],",
  ""
);

const MAIN_DEV_BLOCK_NEW = lines(
  "\t\t...development ? [{",
  "\t\t\tlabel: currentDesktopLocale().messages.reloadPageMenu,",
  "\t\t\trole: \"reload\"",
  "\t\t}, {",
  "\t\t\tlabel: currentDesktopLocale().messages.restartAppHostMenu,",
  "\t\t\tclick: () => {",
  "\t\t\t\tif (quitting) return;",
  "\t\t\t\tapp.relaunch();",
  "\t\t\t\tquitWithoutConfirmation();",
  "\t\t\t}",
  "\t\t}] : [],",
  ""
);

// 0.4.0-rc.1: relaunch keeps the process arguments (relaunchArguments strips the
// ones that must not survive a restart), and the block now sits after the
// "check for updates" / CLI-command entries.
const MAIN_DEV_BLOCK_040 = lines(
  "\t\t...development ? [{",
  "\t\t\tlabel: currentDesktopLocale().messages.reloadPageMenu,",
  "\t\t\trole: \"reload\"",
  "\t\t}, {",
  "\t\t\tlabel: currentDesktopLocale().messages.restartAppHostMenu,",
  "\t\t\tclick: () => {",
  "\t\t\t\tif (quitting) return;",
  "\t\t\t\tapp.relaunch({ args: relaunchArguments(process.argv) });",
  "\t\t\t\tquitWithoutConfirmation();",
  "\t\t\t}",
  "\t\t}] : [],",
  ""
);

const MAIN_DEV_BLOCK = [MAIN_DEV_BLOCK_040, MAIN_DEV_BLOCK_NEW, MAIN_DEV_BLOCK_OLD];

// The restart menu button label reuses the existing 「重启」 string so no new
// translation has to be added to the preload bundle.
const edits = [
  {
    file: "main.js",
    name: "去掉 applicationItems 里的开发块（刷新页面/重启应用与Host 不再出现在应用菜单）",
    from: MAIN_DEV_BLOCK,
    to: ""
  },
  {
    file: "main.js",
    name: "新增 restartItems / launchRecoveryConsole / RECOVERY_CONSOLE",
    from: "\tconst applicationItems = () => [",
    to: () => `${MAIN_INSERT}\tconst applicationItems = () => [`
  },
  {
    file: "main.js",
    name: "windowsMenu 允许 name===\"restart\"",
    // 0.4.0-rc.1 added the Linux terminal menu to the whitelist; the earlier
    // spelling is kept as a second candidate.
    from: [
      "if (name !== \"application\" && name !== \"edit\" && !(name === \"terminal\" && process.platform === \"linux\") || typeof x !== \"number\"",
      "if (name !== \"application\" && name !== \"edit\" || typeof x !== \"number\""
    ],
    to: (from) => from.replace("name !== \"edit\"", "name !== \"edit\" && name !== \"restart\"")
  },
  {
    file: "main.js",
    name: "菜单项分支加入 restart",
    // 0.4.0-rc.1 rewrote the popup switch from a ternary into if/else-if with a
    // Linux "terminal" branch; both spellings are handled.
    from: [
      lines(
        "\t\tif (name === \"application\") items = applicationItems();",
        "\t\telse if (name === \"terminal\") items = [",
        ""
      ),
      "const items = name === \"application\" ? applicationItems() : ["
    ],
    to: (from) => from.startsWith("\t\tif (name === \"application\")")
      ? lines(
          "\t\tif (name === \"application\") items = applicationItems();",
          "\t\telse if (name === \"restart\") items = restartItems();",
          "\t\telse if (name === \"terminal\") items = [",
          ""
        )
      : "const items = name === \"application\" ? applicationItems() : name === \"restart\" ? restartItems() : ["
  },
  {
    file: "main.js",
    name: "英文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"Restart App and Host\",\n",
    to: "\trestartAppHostMenu: \"Restart App and Host\",\n\trestartRecoveryMenu: \"Restart into Recovery Mode\",\n"
  },
  {
    file: "main.js",
    name: "中文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"重启应用与 Host\",\n",
    to: "\trestartAppHostMenu: \"重启应用与 Host\",\n\trestartRecoveryMenu: \"重启到恢复模式\",\n"
  },
  // 0.4.0-rc.1 ships eight desktop locales instead of two. Every one of them
  // needs the new key, or switching the UI language would show an empty menu
  // item for "Restart into Recovery Mode".
  {
    file: "main.js",
    name: "日文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"アプリとホストを再起動\",\n",
    to: "\trestartAppHostMenu: \"アプリとホストを再起動\",\n\trestartRecoveryMenu: \"リカバリモードで再起動\",\n"
  },
  {
    file: "main.js",
    name: "西班牙文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"Reiniciar la aplicación y el host\",\n",
    to: "\trestartAppHostMenu: \"Reiniciar la aplicación y el host\",\n\trestartRecoveryMenu: \"Reiniciar en modo de recuperación\",\n"
  },
  {
    file: "main.js",
    name: "法文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"Redémarrez l'application et l'hôte\",\n",
    to: "\trestartAppHostMenu: \"Redémarrez l'application et l'hôte\",\n\trestartRecoveryMenu: \"Redémarrer en mode récupération\",\n"
  },
  {
    file: "main.js",
    name: "德文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"Anwendung und Host neu starten\",\n",
    to: "\trestartAppHostMenu: \"Anwendung und Host neu starten\",\n\trestartRecoveryMenu: \"Im Wiederherstellungsmodus neu starten\",\n"
  },
  {
    file: "main.js",
    name: "俄文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"Перезапустить приложение и хост\",\n",
    to: "\trestartAppHostMenu: \"Перезапустить приложение и хост\",\n\trestartRecoveryMenu: \"Перезапустить в режиме восстановления\",\n"
  },
  {
    file: "main.js",
    name: "葡萄牙文文案 restartRecoveryMenu",
    from: "\trestartAppHostMenu: \"Reinicie o aplicativo e o host\",\n",
    to: "\trestartAppHostMenu: \"Reinicie o aplicativo e o host\",\n\trestartRecoveryMenu: \"Reiniciar no modo de recuperação\",\n"
  },
  {
    file: "main.js",
    name: "精简 writeFileAtomic 文档注释（等长代价）",
    from: lines(
      "* Replace `filename` with `content` in one atomic step, creating parent",
      "* directories. The content is first written to a random-suffix sibling opened",
      "* with exclusive create (`wx`): the open refuses to follow a symlink planted",
      "* at the temp path, and the fresh inode carries `options.mode` through the",
      "* rename, so replacing a wider-permission file narrows it without a chmod",
      "* race. The rename also replaces a symlinked target itself instead of writing",
      "* through to its referent, and the same-directory sibling keeps the rename on",
      "* one filesystem. Windows replacement retries transient `EACCES`, `EBUSY`,",
      "* and `EPERM` failures for a bounded interval while the complete temp file",
      "* remains the rename source. On any remaining failure the temp file is",
      "* removed and the failure rethrown. Crash durability (fsync) is out of scope.",
      ""
    ),
    to: lines(
      "* Replace `filename` with `content` in one atomic step through a",
      "* random-suffix sibling opened with exclusive create (`wx`), so the rename",
      "* cannot follow a planted symlink and inherits `options.mode`. Windows",
      "* retries transient `EACCES`/`EBUSY`/`EPERM` failures for a bounded",
      "* interval. Crash durability (fsync) is out of scope.",
      ""
    )
  },
  {
    file: "main.js",
    name: "精简 DesktopHostProcess 构造函数文档注释（等长代价）",
    from: lines(
      "\t/**",
      "\t* @param node - Absolute Electron executable in Node mode.",
      "\t* @param runtimeDir - Immutable packages carried by the current application.",
      "\t* @param projectDir - Desktop plugin profile and child working directory.",
      "\t* @param options - Launch configuration and listeners for this child.",
      "\t*/",
      ""
    ),
    to: lines(
      "\t/** Launch configuration and listeners are read from the `options` bag. */",
      ""
    )
  },
  {
    file: "main.js",
    name: "精简共享纹理适配器探测文档注释（等长代价）",
    from: lines(
      "\t/**",
      "\t* Identify the adapter of Chromium's Windows compositor from one texture it exports, without involving the Host or",
      "\t* the ingress connection. The answer is kept until the GPU process generation changes; queries while a probe runs",
      "\t* share it, and a probe that finds no adapter or fails is not kept, so the next query probes again.",
      "\t* @param timeoutMs - Deadline for graphics initialization and the texture export of a new probe.",
      "\t* @returns The adapter's LUID text from {@link SharedTextureIngressBindings.adapterLuid}, or null outside Windows,",
      "\t*   without a Direct3D 11 compositor texture, when DXGI cannot read the adapter, or when a cleanup cancelled the",
      "\t*   probe; rejects when textures are unsupported.",
      "\t*/",
      ""
    ),
    to: lines(
      "\t/**",
      "\t* Identify the adapter of Chromium's Windows compositor from one exported texture, caching the answer per GPU",
      "\t* process generation.",
      "\t* @param timeoutMs - Deadline for graphics init and export.",
      "\t* @returns The adapter LUID text, or null.",
      "\t*/",
      ""
    )
  },
  {
    // 0.4.0-rc.1 added six more locale lines for the new menu key; this long
    // doc block on a lock helper is pure documentation and pays for them.
    file: "main.js",
    name: "精简 takeOverExitedLock 文档注释（等长代价）",
    from: lines(
      "* Remove the lock when its recorded holder exited. Contenders that read the",
      "* same record serialize on a claim file named after it. Under the claim, the",
      "* claimant re-reads the lock and probes its PID again, and removes it only",
      "* when it still holds that record and that PID is still gone: the record's",
      "* holder can no longer release it, and no other contender can remove it",
      "* without the claim, so a removal never deletes a lock another contender",
      "* acquired after the dead holder's, including one whose holder reused the PID.",
      "* @returns Whether this call removed the dead holder's lock.",
      ""
    ),
    to: lines(
      "* Remove the lock when its recorded holder exited (claim-file serialized);",
      "* returns whether this call removed it.",
      ""
    )
  },
  {
    file: "preload-app.cjs",
    name: "重启按钮 createButton(\"restart\", 2)",
    from: "\tconst buttons = [createButton(\"application\", 0), createButton(\"edit\", 1)];",
    to: lines(
      "\tconst buttons = [createButton(\"application\", 0), createButton(\"edit\", 1), createButton(\"restart\", 2)];",
      "\t// dsh-restart-button-patch:__PAD__ (bytes added to keep this file at its original length; see README.md)"
    )
  },
  {
    file: "preload-app.cjs",
    name: "精简 syncWindowFullscreen 文档注释（等长代价）",
    from: [
      // 0.4.0-rc.1: the doc now also covers Linux (caption / window controls).
      lines(
        "/**",
        "* Mirrors fullscreen state on macOS, Windows and Linux onto `<html data-fullscreen>` so",
        "* CSS can hide the Linux caption and drop the space reserved for hidden window controls. The main",
        "* process sends the state on every transition and after each load.",
        "*/",
        ""
      ),
      lines(
        "/**",
        "* Mirrors the window's macOS and Windows fullscreen state onto `<html data-fullscreen>` so",
        "* CSS drops the clearance for hidden native window controls. The main",
        "* process sends the state on every transition and after each load.",
        "*/",
        ""
      )
    ],
    to: lines(
      "/** Mirrors the window's macOS/Windows fullscreen state onto `<html data-fullscreen>`. */",
      ""
    )
  },
  {
    file: "preload-app.cjs",
    name: "按钮文案复用 messages.restartApplication（重启）",
    from: "\t\tbuttons[1].textContent = messages.edit;\n",
    to: "\t\tbuttons[1].textContent = messages.edit;\n\t\tbuttons[2].textContent = messages.restartApplication;\n"
  },
  {
    file: "preload-app.cjs",
    name: "左右方向键在三个按钮间循环",
    from: "const next = buttons[index === 0 ? 1 : 0];",
    to: "const next = buttons[(index + 1) % buttons.length];"
  },
  {
    file: "preload-app.cjs",
    name: "精简 installWindowsMenu 文档注释（等长代价）",
    from: [
      // 0.4.0-rc.1 renamed installWindowsMenu to installCaptionMenu and widened
      // its doc to "workspace caption menubar".
      lines(
        "/**",
        "* Mount the workspace caption menubar without moving focus out of the active editor.",
        "* @returns Language refresh and document teardown operations.",
        "*/",
        ""
      ),
      lines(
        "/**",
        "* Mount the Windows caption menubar without moving focus out of the active editor.",
        "* @returns Language refresh and document teardown operations.",
        "*/",
        ""
      )
    ],
    to: lines(
      "/** Mount the Windows caption menubar without moving focus out of the active editor. */",
      ""
    )
  }
];

const byteLength = (text) => Buffer.byteLength(text, "utf8");

/** Turns `from` into a list so one edit can accept several upstream spellings. */
const candidates = (edit) => (Array.isArray(edit.from) ? edit.from : [edit.from]);

/** Picks the one candidate that appears exactly once, or explains what was found. */
const pickCandidate = (text, edit) => {
  const counts = candidates(edit).map((from) => ({ from, hits: text.split(from).length - 1 }));
  const unique = counts.filter((candidate) => candidate.hits === 1);
  if (unique.length === 1) return unique[0].from;
  if (unique.length > 1) throw new Error(`${edit.file}: 「${edit.name}」有多个候选同时匹配（${unique.length} 个），无法确定改哪一处`);
  const seen = counts.map((candidate) => candidate.hits).join("/");
  throw new Error(`${edit.file}: 「${edit.name}」匹配次数为 ${seen}（需要其中一个为 1 次）`);
};

const apply = (text, edit) => {
  const from = pickCandidate(text, edit);
  // A `to` function receives the matched `from`, so one edit can rewrite several
  // upstream spellings into their respective patched forms.
  const replacement = typeof edit.to === "function" ? edit.to(from) : edit.to;
  return text.replace(from, replacement);
};

/**
 * The two baseline files plus the archive's identity.
 *
 * With `DSH_PATCH_SRC` unset the archive is its own baseline: after an update it
 * holds the official entries, and reading them back keeps the build honest about
 * which release it targets. A hand-edited source directory can be supplied
 * instead, which is what makes it possible to study an upstream change without
 * touching the installed application.
 */
const readBaseline = (fd, header, source) => {
  const targets = {
    "main.js": entryAt(header.json, "lib/main.js").size,
    "preload-app.cjs": entryAt(header.json, "lib/preload-app.cjs").size
  };
  const files = {};
  for (const file of ["main.js", "preload-app.cjs"]) {
    files[file] = source === undefined
      ? readEntry(fd, header, `lib/${file}`).buf.toString("utf8")
      : fs.readFileSync(path.join(source, file), "utf8");
  }
  const manifest = JSON.parse(readEntry(fd, header, "package.json").buf.toString("utf8"));
  return { targets, files, version: manifest.version, commit: typeof manifest.dshBuildCommit === "string" ? manifest.dshBuildCommit : undefined };
};

/**
 * Builds both payloads for one archive.
 *
 * Exported so the patch library can rebuild on its own when the shipped payload
 * belongs to an older DSH build: after an official update the archive holds the
 * official entries again, and rebuilding from them is exactly the work the
 * command line does. `outDir` is the payload `lib` directory; the build identity
 * (`build.json`) is written next to it. Defaults match the command line.
 */
function build({ archive = ASAR, outDir = OUT, source = SRC, write = WRITE, log = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const emit = (line) => log(line);
  const fd = fs.openSync(archive, "r");
  let baseline;
  let current;
  try {
    const header = readHeader(fd);
    baseline = readBaseline(fd, header, source);
    current = {
      "main.js": sha256(readEntry(fd, header, "lib/main.js").buf),
      "preload-app.cjs": sha256(readEntry(fd, header, "lib/preload-app.cjs").buf)
    };
  } finally {
    fs.closeSync(fd);
  }
  emit(`asar      ${archive}`);
  emit(`应用构建  ${baseline.version ?? "(未知)"}${baseline.commit === undefined ? "" : `+${baseline.commit.slice(0, 12)}`}`);
  emit(`源码      ${source ?? "（归档内的官方条目）"}`);
  emit(`目标长度  main.js ${baseline.targets["main.js"]}  preload-app.cjs ${baseline.targets["preload-app.cjs"]}`);
  emit(`当前散列  main.js ${current["main.js"].slice(0, 16)}  preload-app.cjs ${current["preload-app.cjs"].slice(0, 16)}`);
  emit("");

  const report = [];
  for (const file of ["main.js", "preload-app.cjs"]) {
    const original = baseline.files[file];
    const sourceHash = sha256(Buffer.from(original));
    emit(`${file}  原始 ${byteLength(original)} 字节  sha256 ${sourceHash.slice(0, 16)}`);
    // When the archive is the baseline, an entry that already equals the payload
    // means the patch is installed: rebuilding from it would derive the patch
    // from itself. That only makes sense after an update replaced the archive.
    const payloadFile = path.join(outDir, file);
    if (source === undefined && fs.existsSync(payloadFile) && sha256(fs.readFileSync(payloadFile)) === sourceHash) {
      throw new Error(`${file}: 归档里已经是载荷内容（补丁已安装）——只有官方更新整包替换过 app.asar 之后才需要重建载荷`);
    }
    let text = original;
    for (const edit of edits.filter((entry) => entry.file === file)) {
      const before = byteLength(text);
      text = apply(text, edit);
      const delta = byteLength(text) - before;
      emit(`  ${delta >= 0 ? "+" : ""}${String(delta).padStart(6)}  ${edit.name}`);
    }
    const target = baseline.targets[file];
    const gap = target - byteLength(text);
    emit(`  小计 ${byteLength(text)} 字节；距目标 ${gap} 字节（正数=由填充注释补齐，负数=还要再精简 ${-gap} 字节注释）`);
    if (gap < 0) throw new Error(`${file}: 仍多出 ${-gap} 字节，需要再精简注释`);
    if (gap > MAX_PAD) throw new Error(`${file}: 需填充 ${gap} 字节，超过上限 ${MAX_PAD}`);
    const marker = "__PAD__";
    const hits = text.split(marker).length - 1;
    if (hits !== 1) throw new Error(`${file}: 填充标记出现 ${hits} 次（需要 1 次）`);
    text = text.replace(marker, "=".repeat(gap + byteLength(marker)));
    if (byteLength(text) !== target) throw new Error(`${file}: 填充后 ${byteLength(text)} 字节 ≠ ${target}`);
    if (text.includes("__PAD__")) throw new Error(`${file}: 填充标记未被替换`);
    report.push({ file, bytes: byteLength(text), padding: gap, target });
    if (write) {
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, file), text, "utf8");
      emit(`  已写出 ${path.join(outDir, file)}`);
    }
    emit("");
  }
  const identity = {
    builtAt: new Date().toISOString(),
    asar: archive,
    source: source ?? "asar",
    build: baseline.commit === undefined ? baseline.version : `${baseline.version}+${baseline.commit.slice(0, 12)}`,
    targets: report
  };
  if (write) fs.writeFileSync(path.join(outDir, "..", "build.json"), `${JSON.stringify(identity, null, 2)}\n`, "utf8");
  emit(write ? "payload 已生成" : "仅报告（加 --write 生成 payload）");
  return identity;
}

if (require.main === module) build();

module.exports = { build };
