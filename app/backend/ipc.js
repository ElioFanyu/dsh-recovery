"use strict";
// The recovery console's controller: it gathers one state object for the
// renderer and executes every mutation behind an explicit IPC channel.
//
// Safety rules enforced here rather than in the UI:
//   * profile mutations are refused while the target application is running,
//     because that application rewrites the profile on shutdown;
//   * destructive steps create a checkpoint first (removals and checkpoints
//     are also individually reversible);
//   * the renderer can only ask the shell to open paths inside known roots.

const fs = require("node:fs");
const path = require("node:path");

const { app, dialog, shell } = require("electron");

const { formatBytes, formatLocalTime, isDirectory, isFile, pathExists } = require("./util");
const paths = require("./paths");
const profile = require("./profile");
const compatibility = require("./compatibility");
const checkpoints = require("./checkpoints");
const launcher = require("./launcher");
const diagnostics = require("./diagnostics");
const restartButton = require("./restart-button");
const updater = require("./plugin-updater");
const awesome = require("./awesome");
const backup = require("./backup");
const cookies = require("./cookies");
const registry = require("./registry");
const selfUpdate = require("./self-update");

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Where a deleted cookie jar is backed up before it goes.
 *
 * Deleting cookies is not reversible on its own, and every site the user is
 * signed into (not just DSH) loses its session. A copy next to the other
 * recovery artifacts is the difference between "cleanup" and "surprise".
 */
function cookiesBackupsDir() {
  return path.join(paths.PROJECT_ROOT, "cookie-backups");
}

function describeError(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Size of the tracked source under `root`, memoised for the session.
 *
 * Walking the tree on every `gather()` would be a syscall storm on every click;
 * the checkout only changes when an update lands, and that path resets the memo.
 */
let checkoutSizeCache;
function checkoutSizeFor(root) {
  if (typeof root !== "string" || root === "") return undefined;
  if (checkoutSizeCache !== undefined && checkoutSizeCache.root === root) return checkoutSizeCache.label;
  try {
    const measured = selfUpdate.checkoutSize(root);
    checkoutSizeCache = { root, label: measured.label };
    return measured.label;
  } catch {
    return undefined;
  }
}

class RecoveryController {
  constructor({ version, onState, allowShell = true }) {
    this.version = version;
    this.onState = onState;
    // Whether the console may actually hand a path or URL to the OS.
    //
    // `--verify` exercises 打开 actions (open-plugin / open-path) to prove they
    // resolve the right target, and those call `shell.showItemInFolder()` /
    // `shell.openPath()` — which pop a File Explorer window on the developer's
    // desktop for every assertion. A self test must never do that, so headless
    // runs construct the controller with `allowShell: false`: the actions still
    // compute and return their result (that is what is asserted), they just do
    // not touch the OS.
    this.allowShell = allowShell !== false;
    this.config = { ...paths.loadConfig().value };
    this.selectedProfile = typeof this.config.profileName === "string" && this.config.profileName !== "" ? this.config.profileName : "desktop";
    this.lastAction = undefined;
    this.lastRestartRun = undefined;
    this.state = undefined;
    this.busy = false;
    // Last 收录插件 check result. Kept in memory only: it can be large (every
    // finding plus the generated YAML) and is cheap to recompute.
    this.awesome = undefined;
    // Last backup preview. Kept so the panel can show what a confirm would do
    // without re-reading a multi-megabyte archive; `restoreBackup` recomputes
    // anyway, so a stale copy can never cause a wrong write.
    this.pendingRestore = undefined;
    // Outcome of the last restore, for the panel's summary card.
    this.lastRestore = undefined;
    // Last "does a newer console exist?" answer. Cached because the check hits
    // the network; `gather()` only ever reads this.
    this.lastSelfUpdateCheck = undefined;
    // Last npm registry scan of the installed plugins. Also cached.
    this.lastPluginVersions = undefined;
  }

  // -- persistence ---------------------------------------------------------

  persist(patch) {
    this.config = { ...this.config, ...patch };
    try {
      paths.saveConfig(this.config);
    } catch (error) {
      this.lastAction = { at: new Date().toISOString(), ok: false, message: `保存配置失败: ${describeError(error)}` };
    }
  }

  // -- state ---------------------------------------------------------------

  async gather({ sizes = true } = {}) {
    const config = { ...paths.loadConfig().value, ...this.config };
    const { all, selected } = paths.resolveTargets(config);
    const homeInfo = paths.resolveDshHomeInfo(config.dshHome);
    const home = homeInfo.path;
    const homeExists = isDirectory(home);
    const profileNames = paths.listProfileNames(home);
    if (profileNames.length > 0 && !profileNames.includes(this.selectedProfile)) {
      this.selectedProfile = profileNames.includes("desktop") ? "desktop" : profileNames[0];
    }
    const selectedProfile = this.selectedProfile;

    // The running runtime is a property of the selected install, not of the
    // profile, so it is resolved once here and handed to every profile summary:
    // each plugin row is then judged against the same DSH version the
    // application would report.
    const runtime = compatibility.runtimeVersionOf(selected);
    const runtimeVersion = runtime?.version;
    const profiles = profileNames.map((name) => profile.summarizeProfile(name, home, { sizes, runtimeVersion }));
    if (!profiles.some((entry) => entry.name === selectedProfile)) {
      profiles.push(profile.summarizeProfile(selectedProfile, home, { sizes, runtimeVersion }));
    }

    let running = { count: 0, pids: [], mainPids: [], isRunning: false };
    if (typeof selected?.exe === "string") {
      const processes = await launcher.listProcesses(selected);
      running = {
        count: processes.length,
        pids: processes.map((entry) => entry.pid),
        // Electron spawns GPU/renderer/utility children; only the process
        // without `--type=` is the application itself.
        mainPids: processes.filter((entry) => !/--type=/u.test(entry.command ?? "")).map((entry) => entry.pid),
        started: processes[0]?.started,
        isRunning: processes.length > 0,
      };
    }

    const checkpointList = checkpoints.listCheckpoints(home);
    const diagnosticSummary = diagnostics.readDiagnosticsSummary();
    const restartButtonPatch = restartButton.summarize(selected);

    // Computed before the literal below so `pluginVersions` can be derived from
    // the profile *this* gather just read. Reading it from `this.state` while the
    // literal was still being built used the previous gather's rows, so a freshly
    // upgraded plugin kept its stale verdict for one more render.
    const pluginUpdater = this.summarizeUpdater(selected, home, runtimeVersion);
    const pluginVersions = this.pluginVersionsSummary(pluginUpdater);

    this.state = {
      console: {
        version: this.version,
        root: paths.PROJECT_ROOT,
        electron: process.versions.electron,
        node: process.versions.node,
        chrome: process.versions.chrome,
        platform: `${process.platform} ${process.arch}`,
      },
      home: {
        path: home,
        exists: homeExists,
        source: homeInfo.source,
        sourceLabel: { config: "由 dsh-recovery.config.json 指定", env: "来自环境变量 DSH_HOME", default: "默认用户目录" }[homeInfo.source] ?? homeInfo.source,
        envValue: homeInfo.envValue || undefined,
        defaultPath: homeInfo.defaultPath,
        profilesDir: paths.profilesDir(home),
        profileNames,
      },
      config: { file: paths.configPath(), ...paths.loadConfig(), value: undefined },
      targets: all.map((target) => ({
        id: target.id,
        kind: target.kind,
        label: target.label,
        appName: target.appName,
        appVersion: target.appVersion,
        electronVersion: target.electronVersion,
        exe: target.exe,
        dir: target.dir,
        resourcesDir: target.resourcesDir,
        hasAsarBackup: target.asarBackupPath !== undefined,
        runtimeVersions: target.runtimeVersions,
        // Manually configured locations can be forgotten again; detected ones
        // simply disappear once uninstalled.
        manual: (config.targets ?? []).some((entry) => entry.id === target.id),
      })),
      selectedTargetId: selected?.id,
      selected,
      // The version every plugin verdict was evaluated against, and where it was
      // read from. `undefined` means the install could not be identified, in
      // which case no row claims compatibility either way.
      compatibility: runtime === undefined ? undefined : { runtimeVersion: runtime.version, source: runtime.source },
      running,
      profiles,
      selectedProfile,
      selectedProfileDetail: profiles.find((entry) => entry.name === selectedProfile),
      checkpointRoot: paths.checkpointRootDir(home),
      checkpoints: checkpointList.map((entry) => ({
        ...entry,
        bytesLabel: formatBytes(entry.bytes),
        timeLabel: entry.createdAt === undefined ? undefined : formatLocalTime(entry.createdAt),
      })),
      diagnostics: {
        dir: diagnosticSummary.dir,
        latest: diagnosticSummary.latest,
        count: diagnostics.listDiagnostics().length,
      },
      safeModeHomes: launcher.listSafeModeHomes(),
      restartButton: { ...restartButtonPatch, lastRun: this.lastRestartRun },
      // The in-app market cannot update some plugins (notably itself) and its
      // remove path can hang, so the console offers the same operations against
      // the stopped profile. It is read-only unless a channel below is called.
      pluginUpdater,
      // 收录插件: the entry rules are independent of the DSH install, so this
      // section is pure data about the configured directories plus the last
      // check. `gather()` must not fail because of it.
      awesome: this.summarizeAwesome(),
      // 环境备份: what a bundle would contain right now, plus the ones already
      // written. Read-only; every export/restore is a channel below.
      environmentBackup: this.summarizeBackup(home),
      // 快速恢复 → 卡顿: the Desktop app's Chromium cookie jar, whose
      // `dsh-auth-*` entries accumulate once per random port for 30 days.
      // Read-only; cleanup is the `recovery:cookies-clear` channel.
      cookies: this.summarizeCookies(),
      // 恢复器自身: whether this checkout can update, and what the last check
      // found. The check itself is a channel (it hits the network), so this is
      // only the cached answer — `gather` must stay offline-fast.
      selfUpdate: this.selfUpdateSummary(),
      // 插件更新: the last registry scan. Also cached; scanning is a channel.
      pluginVersions,
      lastAction: this.lastAction,
      busy: this.busy,
    };
    return this.state;
  }

  async refresh({ sizes = false } = {}) {
    // `gather()` re-reads the profile, so `pluginVersionsSummary()` sees the new
    // installed versions and drops the entries that were just upgraded. The scan
    // cache itself is *kept*: clearing it here threw away the verdict for every
    // other plugin too, so upgrading one package made the whole panel forget which
    // of the others still had updates.
    const state = await this.gather({ sizes });
    if (typeof this.onState === "function") this.onState(state);
    return state;
  }

  /**
   * Forget the scan result for packages that were just changed.
   *
   * Called after an install/upgrade so the affected rows stop advertising an
   * upgrade immediately, while every other plugin keeps its verdict. Without an
   * explicit list the whole cache is dropped — that is the safe answer when the
   * caller genuinely does not know what changed.
   */
  forgetPluginVersions(names) {
    const cached = this.lastPluginVersions;
    if (cached === undefined) return;
    const changed = new Set((names ?? []).map((name) => String(name)));
    if (changed.size === 0) {
      this.lastPluginVersions = undefined;
      return;
    }
    const keep = (row) => !changed.has(row.name);
    const rows = (cached.rows ?? []).filter(keep);
    const outdated = (cached.outdated ?? []).filter(keep);
    this.lastPluginVersions = {
      ...cached,
      rows,
      outdated,
      failed: (cached.failed ?? []).filter(keep),
      checked: rows.length,
      hasUpdates: outdated.length > 0,
    };
  }

  // -- helpers -------------------------------------------------------------

  requireTarget() {
    const selected = this.state?.selected;
    if (selected === undefined || typeof selected.exe !== "string") throw new Error("尚未确定目标应用，请检查安装路径或 dsh-recovery.config.json");
    return selected;
  }

  requireProfileName() {
    if (typeof this.selectedProfile !== "string" || this.selectedProfile === "") throw new Error("尚未选择 Profile");
    return this.selectedProfile;
  }

  requireIdle() {
    if (this.state?.running?.isRunning === true) {
      throw new Error(`目标应用正在运行（PID ${this.state.running.pids.join(", ")}）。请先停止或重启应用，再修改 Profile —— 否则应用的退出流程会覆盖这些改动。`);
    }
  }

  profileDir() {
    return paths.resolveProfileDir(this.requireProfileName(), this.state.home.path);
  }

  /**
   * The plugin-updater view of the current profile.
   *
   * `gather()` must never fail because of this section: a profile whose
   * manifest cannot be parsed is exactly the profile the console exists for, so
   * every read error is reported as data instead of thrown.
   */
  summarizeUpdater(target, home, runtimeVersion) {
    const profileDir = path.join(home, "profiles", this.selectedProfile);
    const installDir = updater.installDirOf(target);
    try {
      if (!isDirectory(profileDir)) {
        return { available: false, reason: `Profile 目录不存在: ${profileDir}`, profileDir };
      }
      // Exemptions are per profile, exactly as upstream reads them at boot.
      const exemptions = compatibility.readExemptions(profileDir);
      const summary = updater.summarize(profileDir, {
        installDir,
        compatibility: { runtimeVersion, exemptions: exemptions.exemptions },
      });
      return {
        available: true,
        ...summary,
        installDir,
        // What the panel needs to decide which buttons are live. `running` is
        // read by the renderer from its own state, so nothing here depends on
        // `this.state` being assigned already.
        needsRepair: summary.stale.length > 0 || summary.inconsistent.length > 0,
        updatable: summary.rows.filter((row) => row.version !== undefined && row.declared !== undefined),
      };
    } catch (error) {
      return { available: false, reason: describeError(error), profileDir, installDir };
    }
  }

  /** The profile dir the updater channels act on, refusing anything outside the DSH home. */
  requireUpdaterDir() {
    const dir = this.profileDir();
    if (!isDirectory(dir)) throw new Error(`Profile 目录不存在: ${dir}`);
    return dir;
  }

  /**
   * 收录插件 (awesome-dsh-plugin submission) state.
   *
   * Everything here is a pure read of the configured directories, so a missing
   * or half-cloned list is reported as data instead of breaking the console.
   */
  summarizeAwesome() {
    const repoDir = typeof this.config.awesomeRepoDir === "string" ? this.config.awesomeRepoDir : undefined;
    const listDir = typeof this.config.awesomeListDir === "string" ? this.config.awesomeListDir : undefined;
    const list = listDir === undefined ? { ok: false, reason: "尚未指定列表仓库的本地克隆" } : awesome.inspectListDir(listDir);
    return {
      repoDir,
      repoExists: repoDir !== undefined && isDirectory(repoDir),
      repoGit: repoDir !== undefined && isDirectory(repoDir) ? { available: isDirectory(path.join(repoDir, ".git")) } : { available: false },
      listDir,
      list: list.ok === true ? { available: true, entries: list.entries } : { available: false, reason: list.reason },
      categories: awesome.CATEGORIES,
      rules: awesome.RULES,
      limits: { maxEntriesPerPr: awesome.MAX_ENTRIES_PER_PR },
      contributingUrl: awesome.CONTRIBUTING_URL,
      newFileUrl: awesome.NEW_FILE_URL,
      lastCheck: this.awesome,
    };
  }

  // -- 环境备份 -----------------------------------------------------------

  /**
   * What a bundle would contain right now.
   *
   * Read-only and never fatal: a home with a broken manifest is exactly the
   * home worth backing up, so a read error becomes data. `includeSecrets` is
   * honoured here only to show the size difference — the flag that actually
   * writes credentials is passed to `backup-export`.
   */
  summarizeBackup(home) {
    const profileName = typeof this.selectedProfile === "string" && this.selectedProfile !== "" ? this.selectedProfile : "desktop";
    const withSecrets = () => {
      try {
        return backup.collect(home, { profileName, includeSecrets: true, agentsBase: this.agentsBase() });
      } catch (error) {
        return undefined;
      }
    };
    try {
      const plain = backup.collect(home, { profileName, includeSecrets: false, agentsBase: this.agentsBase() });
      const full = withSecrets();
      return {
        available: true,
        profileName,
        dir: backup.backupsDir(),
        lastRestore: this.lastRestore,
        files: backup.listBackups().map((entry) => ({
          ...entry,
          sizeLabel: formatBytes(entry.bytes),
          timeLabel: entry.modifiedAt === undefined ? undefined : formatLocalTime(entry.modifiedAt),
        })),
        plan: {
          groups: plain.groups.map((group) => ({
            key: group.key,
            group: group.group,
            label: group.label,
            desc: group.desc,
            secrets: group.secrets,
            included: group.included !== false,
            fileCount: group.files.length,
            bytes: group.bytes,
            sizeLabel: formatBytes(group.bytes),
          })),
          registryPlugins: plain.registryPlugins.map((plugin) => ({ name: plugin.name, spec: plugin.spec })),
          localPlugins: plain.localPlugins.map((plugin) => ({
            name: plugin.name,
            spec: plugin.spec,
            path: plugin.path,
            exists: plugin.exists === true,
            cloneable: typeof plugin.remote === "string" && plugin.remote !== "",
            bundled: plugin.sourceBundled === true,
            sourceFiles: plugin.sourceFiles,
            sourceBytes: plugin.sourceBytes,
            remote: plugin.remote,
            commit: typeof plugin.commit === "string" ? plugin.commit.slice(0, 12) : undefined,
          })),
          skillRoots: plain.skillRoots.map((root) => ({
            key: root.key,
            label: root.label,
            dir: root.dir,
            exists: root.exists,
            skills: root.skills.map((skill) => ({
              name: skill.name,
              displayName: skill.displayName,
              version: skill.version,
              summary: skill.summary,
              fileCount: skill.fileCount,
              sizeLabel: formatBytes(skill.bytes),
            })),
          })),
          skillCount: plain.skillCount,
          dependencies: plain.dependencies,
          bundles: plain.bundles,
          bytes: plain.bytes,
          sizeLabel: formatBytes(plain.bytes),
          withSecretsBytes: full === undefined ? undefined : full.bytes,
          withSecretsLabel: full === undefined ? undefined : formatBytes(full.bytes),
          excluded: plain.excluded,
          notes: plain.unsupported,
        },
      };
    } catch (error) {
      return { available: false, reason: describeError(error), dir: backup.backupsDir(), profileName, files: [] };
    }
  }

  /** `~/.agents` — shared with other agent tools, so it is never the DSH home. */
  agentsBase() {
    return path.join(require("node:os").homedir(), ".agents");
  }

  /**
   * Delete the stale cookie files, after backing them up.
   *
   * `dryRun` reports exactly what would be removed without touching anything —
   * the panel offers it as 「预览清理」, the same shape the updater uses.
   */
  async clearStaleCookies(options = {}) {
    const dryRun = options.dryRun === true;
    return this.perform(dryRun ? "预览清理 cookie" : "清理残留 cookie", async () => {
      this.requireIdle();
      const outcome = cookies.clear({ backupDir: cookiesBackupsDir(), dryRun });
      if (outcome.ok !== true) throw new Error(outcome.error ?? "清理 cookie 失败");
      return {
        ...outcome,
        backupDir: cookiesBackupsDir(),
        dryRun,
        // The jar is the thing that made DSH slow; say what is left, not just
        // what was deleted.
        after: outcome.cleared.length === 0 ? undefined : "重启 DSH 后会重新签发一个 cookie；其它网站的登录状态也被一并清除了。",
      };
    });
  }

  /** Put a backed-up jar back. Idle-gated for the same lock reason. */
  async restoreCookieBackup(file) {
    if (typeof file !== "string" || file === "") {
      return { ok: false, error: "缺少要恢复的备份文件", state: this.state };
    }
    return this.perform("恢复 cookie 备份", async () => {
      this.requireIdle();
      const outcome = cookies.restore({ backupFile: file });
      if (outcome.ok !== true) throw new Error(outcome.error);
      return outcome;
    });
  }


  /**
   * Stale `dsh-auth-*` cookies in the Desktop app's Chromium jar.
   *
   * Read-only and never throws: the interesting states here are "the app is
   * running so the file is locked" and "there is no jar at all", and both must
   * render as data. Reading is safe while the app runs (the copy fails, and
   * that is reported); deleting is not, so `clearStaleCookies()` is idle-gated.
   */
  summarizeCookies() {
    const running = this.state?.running?.isRunning === true;
    try {
      const info = cookies.inspect({ running });
      return { ...info, backupDir: cookiesBackupsDir() };
    } catch (error) {
      return { available: false, reason: describeError(error), jars: [], summary: { total: 0, auth: 0, other: 0, expired: 0, live: 0, removable: 0 } };
    }
  }

  /** A backup file the user picked, validated as one of ours before it is trusted. */
  requireBackupFile(file) {
    const resolved = path.resolve(String(file));
    if (!isFile(resolved)) throw new Error(`备份文件不存在: ${resolved}`);
    return resolved;
  }

  requireUpdaterPnpm() {
    const installDir = updater.installDirOf(this.state?.selected);
    const runner = updater.resolvePnpm(installDir);
    if (runner === undefined) {
      throw new Error("找不到可用的 pnpm：DSH 安装目录里没有自带运行时，环境变量 DSH_PNPM_ENTRY 也没有指向可执行文件，PATH 上也没有 pnpm。");
    }
    return installDir;
  }

  /**
   * Run one updater action with the console's safety rules applied:
   * the app must be stopped, the precondition must hold, a checkpoint is taken
   * before anything is written, and the outcome is recorded like every other
   * mutation.
   *
   * `precheck` runs BEFORE the checkpoint and before pnpm is resolved: asking to
   * update a package that is not installed must fail on that fact, not on
   * "no pnpm found", and must not leave an empty checkpoint behind.
   */
  async runUpdater(action, label, mutator, options = {}) {
    return this.perform(label, async () => {
      this.requireIdle();
      const dir = this.requireUpdaterDir();
      if (typeof options.precheck === "function") options.precheck(dir);
      const installDir = updater.installDirOf(this.state?.selected);
      if (options.needsPnpm === true && updater.resolvePnpm(installDir) === undefined) {
        throw new Error(
          "找不到可用的 pnpm：DSH 安装目录里没有自带运行时，环境变量 DSH_PNPM_ENTRY 也没有指向可执行文件，PATH 上也没有 pnpm。",
        );
      }
      const checkpoint = await this.autoCheckpoint(`${label} 之前`);
      // The mutator may be async: pnpm runs in a child process so a slow
      // update cannot freeze the window, and that means awaiting here.
      const outcome = await mutator(dir, installDir);
      return {
        message: outcome.message ?? `${label} 完成`,
        updater: outcome,
        checkpoint: checkpoint.id,
        // Read by `perform` after the run so only these packages lose their scan
        // verdict. Naming them is what keeps the other plugins' 「可升级」 marks.
        changedPackages: typeof options.changedPackages === "function" ? options.changedPackages(outcome) : (options.changedPackages ?? []),
      };
    }, { sizes: true });
  }

  /**
   * What this copy knows about updating itself, without touching the network.
   *
   * `gather()` runs on every render, so it must never be the thing that opens a
   * socket: the summary is the cached verdict of the last explicit check, plus
   * the static facts (can this checkout update at all, what version is running).
   */
  selfUpdateSummary() {
    let info;
    try {
      info = selfUpdate.inspect();
    } catch (error) {
      info = { available: false, reason: describeError(error), version: this.version };
    }
    return {
      version: info.version ?? this.version,
      root: info.root,
      available: info.available === true,
      reason: info.reason,
      lastCheck: this.lastSelfUpdateCheck,
      sizeLabel: checkoutSizeFor(info.root),
    };
  }

  /**
   * Registry scan results for the profile's installed plugins.
   *
   * Cached for the same reason: `gather()` cannot issue HTTP requests. The first
   * call returns the empty shape so the panel renders a "还没检查" state instead
   * of undefined.
   */
  pluginVersionsSummary(updaterSummary) {
    const cached = this.lastPluginVersions;
    if (cached === undefined) {
      return { registry: undefined, checked: 0, rows: [], outdated: [], failed: [], hasUpdates: false, checkedAt: undefined };
    }
    // The scan reports the versions it saw when it ran; the profile may have moved
    // on since. Re-deriving `outdated` here means the panel can never advertise an
    // upgrade that has already been applied, even if some path forgot to drop the
    // cache. `updaterSummary` is the one this gather just built; falling back to
    // `this.state` only matters for callers outside `gather()`.
    const rows = updaterSummary?.rows ?? this.state?.pluginUpdater?.rows ?? [];
    const installed = new Map(rows.map((row) => [row.name, row.version]));
    const stillOutdated = (cached.outdated ?? []).filter((row) => {
      const now = installed.get(row.name) ?? row.installed;
      if (now === undefined || row.latest === undefined) return true;
      return registry.compareVersions(row.latest, now) === 1;
    });
    const byName = new Map(stillOutdated.map((row) => [row.name, row]));
    return {
      ...cached,
      outdated: stillOutdated,
      rows: (cached.rows ?? []).map((row) => (byName.has(row.name) ? row : { ...row, outdated: false })),
      hasUpdates: stillOutdated.length > 0,
    };
  }

  /**
   * Ask the registry about every installed, non-local plugin.
   *
   * Shared by the explicit 「检测更新」 action and by the post-upgrade rescan so
   * both report from an identical basis. Never throws for "nothing to check":
   * an empty list is a valid answer.
   */
  async rescanPluginVersions() {
    const dir = this.requireUpdaterDir();
    const names = (this.state?.pluginUpdater?.rows ?? [])
      .filter((row) => row.origin !== "local" && row.version !== undefined && row.declared !== undefined)
      .map((row) => ({ name: row.name, version: row.version }));
    if (names.length === 0) {
      this.lastPluginVersions = { registry: undefined, checked: 0, rows: [], outdated: [], failed: [], hasUpdates: false, checkedAt: new Date().toISOString() };
      return this.lastPluginVersions;
    }
    this.lastPluginVersions = await registry.checkVersions(names, { registry: registry.registryFor(dir) });
    return this.lastPluginVersions;
  }

  /** Packages a one-click upgrade would touch: registry plugins that are installed. */
  upgradablePluginNames() {
    const rows = this.state?.pluginUpdater?.rows ?? [];
    return rows
      .filter((row) => row.origin !== "local" && row.version !== undefined && row.declared !== undefined)
      .map((row) => row.name);
  }

  async autoCheckpoint(label) {    try {
      const created = checkpoints.createCheckpoint({
        home: this.state.home.path,
        profileName: this.requireProfileName(),
        target: this.state.selected,
        trigger: "auto",
        label,
      });
      checkpoints.pruneCheckpoints(this.state.home.path, this.config.maxCheckpoints);
      return created;
    } catch (error) {
      throw new Error(`创建检查点失败，已中止操作: ${describeError(error)}`);
    }
  }

  record(ok, message, detail) {
    this.lastAction = { at: new Date().toISOString(), timeLabel: formatLocalTime(new Date()), ok, message, detail };
  }

  async perform(action, mutator, options = {}) {
    // Refuse a second mutation while one is running.
    //
    // `busy` used to be display-only. The window disables its buttons from the
    // same flag, but that is a *render* away: a fast double-click, or the two
    // panes of a split view, could start two pnpm runs against one profile.
    // They then fight over the same lockfile and node_modules, and the loser
    // reports a corruption the user did not cause. The guard is authoritative
    // here, not in the UI.
    if (this.busy === true) {
      throw new Error("另一个插件操作还在进行中。请等它结束（或超时中止）后再试，同时在跑两个 pnpm 会互相破坏同一个 Profile。");
    }
    this.busy = true;
    try {
      const result = await mutator();
      this.record(true, result?.message ?? `${action} 完成`, result);
      // Drop the scan verdict for exactly the packages this run touched. Doing it
      // before `refresh()` matters: the refresh re-reads installed versions and
      // must already be working from the trimmed cache.
      if (Array.isArray(result?.changedPackages)) this.forgetPluginVersions(result.changedPackages);
      await this.refresh({ sizes: options.sizes === true });
      return { ok: true, result, state: this.state };
    } catch (error) {
      this.record(false, `${action} 失败: ${describeError(error)}`);
      await this.refresh({ sizes: false });
      return { ok: false, error: describeError(error), state: this.state };
    } finally {
      this.busy = false;
    }
  }

  // -- channels ------------------------------------------------------------

  async dispatch(channel, args = []) {
    switch (channel) {
      case "recovery:status":
        return this.gather({ sizes: false });

      case "recovery:refresh":
        return this.gather({ sizes: true });

      case "recovery:targets":
        return { targets: this.state.targets, selectedTargetId: this.state.selectedTargetId };

      case "recovery:set-target":
        return this.setTarget(String(args[0] ?? ""));

      case "recovery:choose-target":
        return this.chooseTarget({ exe: args[0] === "exe" });

      case "recovery:adopt-target": {
        const outcome = this.adoptTarget(String(args[0] ?? ""));
        if (outcome.ok !== true) return outcome;
        return { ok: true, result: outcome.result, state: await this.refresh({ sizes: true }) };
      }
      case "recovery:forget-target":
        return this.forgetTarget(String(args[0] ?? ""));

      case "recovery:choose-home":
        return this.chooseHome();

      case "recovery:reset-home":
        return this.perform("恢复默认数据目录", async () => {
          this.persist({ dshHome: null });
          return { message: "已改回默认 DSH 数据目录" };
        });

      case "recovery:reset-data":
        return this.resetData();

      case "recovery:profiles":
        return { profiles: this.state.profiles, selectedProfile: this.state.selectedProfile };

      case "recovery:select-profile":
        return this.selectProfile(String(args[0] ?? ""));

      case "recovery:set-bundle-enabled":
        return this.setBundleEnabled(String(args[0] ?? ""), args[1] === true);

      case "recovery:enable-all-bundles":
        return this.enableAllBundles();

      case "recovery:uninstall-bundle":
        return this.uninstallBundle(String(args[0] ?? ""));

      case "recovery:restore-removed":
        return this.restoreRemoved(String(args[0] ?? ""));

      case "recovery:discard-removed":
        return this.discardRemoved(String(args[0] ?? ""));

      case "recovery:sanitize-profile":
        return this.sanitizeProfile();

      case "recovery:open-profile-dir":
        return this.openPath(this.profileDir());

      case "recovery:open-path":
        return this.openPath(String(args[0] ?? ""));

      // "Open" on one 插件管理 row. The renderer passes only the package name;
      // the target is decided here from the same data the panel displays, so
      // the button can never be pointed at an arbitrary path or URL:
      //   local plugin    -> its own folder (the `link:` target), in Explorer
      //   registry plugin -> its project homepage
      case "recovery:open-plugin": {
        const name = String(args[0] ?? "");
        if (name === "") return { ok: false, error: "缺少插件名", state: this.state };
        const plugin = (this.state?.selectedProfileDetail?.plugins ?? []).find((entry) => entry.name === name);
        if (plugin === undefined) return { ok: false, error: `当前 Profile 中找不到插件: ${name}`, state: this.state };
        // A linked working copy is what the user wants to reach; fall back to
        // the profile's copy only when the link target is gone.
        const folder = plugin.sourcePath ?? plugin.installedPath;
        if (plugin.source === "local" || plugin.source === "builtin") {
          if (typeof folder !== "string" || !isDirectory(folder)) {
            return { ok: false, error: `本地目录不存在: ${folder ?? "(未记录)"}`, state: this.state };
          }
          // Deliberately outside assertOpenable(): this folder is the plugin's
          // own source, wherever it lives, and it is read from our own state
          // rather than from the renderer.
          if (this.allowShell) shell.showItemInFolder(folder);
          return { ok: true, result: { message: `已在文件管理器中定位 ${folder}`, opened: folder, kind: "folder" }, state: this.state };
        }
        if (typeof plugin.homepage !== "string" || !/^https?:\/\//iu.test(plugin.homepage)) {
          return { ok: false, error: `${name} 没有可打开的主页（package.json 里没有 homepage / repository）`, state: this.state };
        }
        if (this.allowShell) await shell.openExternal(plugin.homepage);
        return { ok: true, result: { message: `已在浏览器中打开 ${plugin.homepage}`, opened: plugin.homepage, kind: "homepage" }, state: this.state };
      }

      // Documentation links in the 收录插件 panel: only https, only the
      // hosts named in awesome.js's exported constants stay reachable, so a
      // malformed entry cannot turn the button into an arbitrary launcher.
      case "recovery:open-external": {
        const url = String(args[0] ?? "");
        if (!/^https:\/\/github\.com\/awesome-dsh-plugin\/awesome-dsh-plugin(?:\/|$)/u.test(url)) {
          return { ok: false, error: `拒绝打开非列表站点的链接: ${url}`, state: this.state };
        }
        await shell.openExternal(url);
        return { ok: true, result: { message: "已在浏览器中打开" }, state: this.state };
      }
      case "recovery:show-item":
        return this.showItem(String(args[0] ?? ""));

      // -- 卡顿：残留的 dsh-auth-* cookie ------------------------------------
      //
      // Deleting is idle-gated, and that is not a limitation: Chromium holds the
      // cookie database with an exclusive lock for as long as the app runs, so
      // the file literally cannot be replaced while it is up. It also happens to
      // be the only safe moment — with the app stopped, every `dsh-auth-*` entry
      // belongs to a dead port, so "delete them all" needs no guess about which
      // cookie is live.
      case "recovery:cookies-clear":
        return this.clearStaleCookies(args[0] ?? {});

      case "recovery:cookies-restore":
        return this.restoreCookieBackup(String(args[0] ?? ""));

      // -- 恢复器自身更新 ----------------------------------------------------
      //
      // The console runs straight out of a git working copy (`.runtime/resources/
      // app` is a junction into it), so updating it means fast-forwarding that
      // copy — not swapping a package. Checking is read-only; applying only ever
      // does `merge --ff-only`, and refuses a dirty tree.
      case "recovery:self-update-check": {
        const checked = await selfUpdate.check();
        this.lastSelfUpdateCheck = checked;
        if (checked.ok !== true) {
          return { ok: false, error: checked.error, result: { check: checked }, state: this.state };
        }
        const message = checked.hasUpdate
          ? `发现新版本${checked.upstreamVersion === undefined ? "" : ` v${checked.upstreamVersion}`}（落后 ${checked.behind} 个提交）`
          : "已经是最新版本";
        this.record(true, message, { behind: checked.behind });
        return { ok: true, result: { message, check: checked }, state: await this.refresh({ sizes: false }) };
      }

      case "recovery:self-update-apply": {
        const applied = await selfUpdate.apply();
        this.lastSelfUpdateCheck = applied.check;
        if (applied.ok !== true) {
          return { ok: false, error: applied.error, result: { apply: applied }, state: this.state };
        }
        // The checkout just changed under us; the memoised size is stale.
        checkoutSizeCache = undefined;
        const message = applied.needsRestart === true ? `${applied.message} 请退出并重新启动恢复器。` : applied.message;
        this.record(true, message, applied);
        return { ok: true, result: { message, apply: applied }, state: await this.refresh({ sizes: false }) };
      }

      // -- 环境备份 ---------------------------------------------------------
      //
      // Export runs while the app is running: it only reads the home and writes
      // a new file, so there is nothing to corrupt. Restore is the opposite —
      // it rewrites the Profile the running app holds in memory and will
      // overwrite on exit — so it goes through `perform` and `requireIdle`.
      case "recovery:backup-export": {
        const options = args[0] !== null && typeof args[0] === "object" ? args[0] : {};
        return this.exportBackup(options);
      }

      case "recovery:backup-choose-file": {
        const picked = await dialog.showOpenDialog({
          title: "选择要恢复的 DSH 环境备份",
          defaultPath: backup.backupsDir(),
          properties: ["openFile"],
          filters: [{ name: "环境备份", extensions: ["zip"] }],
        });
        if (picked.canceled === true || picked.filePaths.length === 0) return { ok: false, canceled: true, state: this.state };
        return this.dispatch("recovery:backup-preview", [picked.filePaths[0]]);
      }

      case "recovery:backup-preview":
        return this.previewBackup(String(args[0] ?? ""));

      case "recovery:backup-restore":
        return this.restoreBackup(args[0] ?? {});

      case "recovery:backup-delete": {
        const file = String(args[0] ?? "");
        if (file === "") return { ok: false, error: "缺少要删除的备份文件", state: this.state };
        // Only files this console produced are deletable from here.
        const resolved = path.resolve(file);
        if (path.dirname(resolved).toLowerCase() !== path.resolve(backup.backupsDir()).toLowerCase()) {
          return { ok: false, error: `只能删除备份目录里的文件: ${resolved}`, state: this.state };
        }
        try {
          fs.rmSync(resolved, { force: true });
        } catch (error) {
          return { ok: false, error: describeError(error), state: this.state };
        }
        this.record(true, `已删除备份 ${path.basename(resolved)}`);
        return { ok: true, result: { message: `已删除 ${path.basename(resolved)}` }, state: await this.refresh({ sizes: false }) };
      }

      case "recovery:checkpoints":
        return { checkpoints: this.state.checkpoints };

      case "recovery:create-checkpoint":
        return this.createCheckpoint(typeof args[0] === "string" ? args[0] : undefined);

      case "recovery:restore-checkpoint":
        return this.restoreCheckpoint(String(args[0] ?? ""));

      case "recovery:delete-checkpoint":
        return this.deleteCheckpoint(String(args[0] ?? ""));

      case "recovery:delete-all-checkpoints":
        return this.deleteAllCheckpoints();

      case "recovery:diagnostics":
        return this.diagnosticsSummary();

      case "recovery:export-diagnostics":
        return this.exportDiagnostics();

      case "recovery:launch":
        return this.launchTarget(args[0] ?? {});

      case "recovery:stop":
        return this.stopTarget();

      case "recovery:restart":
        return this.restartTarget(args[0] ?? {});

      case "recovery:restart-button-apply":
        return this.restartButtonApply();

      case "recovery:restart-button-revert":
        return this.restartButtonRevert();

      case "recovery:restart-button-verify":
        return this.restartButtonVerify();

      case "recovery:plugin-updater":
        return this.summarizeUpdater(this.state?.selected, this.state?.home?.path ?? paths.resolveDshHomeInfo(this.config.dshHome).path);

      case "recovery:plugin-repair": {
        const dryRun = args[0] === true;
        if (dryRun) {
          // A preview writes nothing, so it must stay available while the app
          // runs — that is the one thing a dry run is for.
          const dir = this.requireUpdaterDir();
          const outcome = updater.repair(dir, { installDir: updater.installDirOf(this.state?.selected), dryRun: true });
          return { ok: true, result: { message: outcome.message, updater: outcome }, state: this.state };
        }
        return this.runUpdater("修复插件状态", "修复插件状态", (dir, installDir) =>
          updater.repair(dir, { installDir }), { needsPnpm: false });
      }

      case "recovery:plugin-install": {
        const spec = String(args[0] ?? "").trim();
        // The channels answer with { ok: false } instead of throwing: dispatch()
        // is also called directly by --verify, where a throw would abort the run.
        if (spec === "") return { ok: false, error: "缺少要安装的插件名", state: this.state };
        // A GitHub reference is resolved to the npm package it publishes; the
        // actual install is still `pnpm add <name>`, never a source checkout.
        const fromGithub = updater.looksLikeGithub(spec);
        if (args[1] === true) {
          const dir = this.requireUpdaterDir();
          const installDir = updater.installDirOf(this.state?.selected);
          if (fromGithub) {
            // Resolving needs the network, so a preview reports what it found
            // rather than pretending the install already ran.
            const resolved = await updater.resolveGithubPackage(spec);
            if (resolved?.error !== undefined) return { ok: false, error: resolved.error, state: this.state };
            return {
              ok: true,
              result: {
                message: `${spec} → ${resolved.name}${resolved.version === undefined ? "" : `@${resolved.version}`}（将安装 npm 上的这个包）`,
                updater: { resolved },
              },
              state: this.state,
            };
          }
          const outcome = await updater.install(dir, spec, { installDir, dryRun: true });
          return { ok: true, result: { message: outcome.message, updater: outcome }, state: this.state };
        }
        return this.runUpdater(`安装 ${spec}`, `安装 ${spec}`, (dir, installDir) =>
          updater.installFromInput(dir, spec, { installDir }), {
          needsPnpm: true,
          precheck: () => {
            // Free-form specs are validated here; a repository reference is
            // validated by resolution, which happens inside the mutator.
            if (!fromGithub && !updater.SPEC_PATTERN.test(spec)) {
              throw new Error(`拒绝把 ${JSON.stringify(spec)} 交给 pnpm`);
            }
          },
        });
      }

      case "recovery:plugin-install-market": {
        // The market itself is the one plugin that cannot be installed from
        // inside the app when it is missing, so the panel offers it here. It is
        // a plain install of a fixed package name — no free-form spec — which
        // keeps this channel from becoming a second install entry point.
        if (args[0] === true) {
          const dir = this.requireUpdaterDir();
          const outcome = updater.installMarket(dir, {
            installDir: updater.installDirOf(this.state?.selected),
            dryRun: true,
          });
          return { ok: true, result: { message: outcome.message, updater: outcome }, state: this.state };
        }
        return this.runUpdater("安装插件市场", "安装插件市场", (dir, installDir) =>
          updater.installMarket(dir, { installDir }), {
          needsPnpm: true,
          // The market renamed itself once (`dshmarket` → `dsh-market`), so the
          // outcome is the only reliable source; the constants are the fallback.
          changedPackages: (outcome) => [outcome?.name, ...updater.MARKET_NAMES].filter(Boolean),
          precheck: (dir) => {
            const market = updater.marketState(dir);
            if (market.installed) throw new Error(`${market.name} 已经安装在这个 profile 里；请改用「升级到最新」`);
          },
        });
      }

      case "recovery:plugin-update": {
        const spec = String(args[0] ?? "").trim();
        if (spec === "") return { ok: false, error: "缺少要升级的插件名", state: this.state };
        if (args[1] === true) {
          const dir = this.requireUpdaterDir();
          const outcome = updater.update(dir, spec, { installDir: updater.installDirOf(this.state?.selected), dryRun: true });
          return { ok: true, result: { message: outcome.message, updater: outcome }, state: this.state };
        }
        return this.runUpdater(`升级 ${spec}`, `升级 ${spec}`, (dir, installDir) =>
          updater.update(dir, spec, { installDir }), {
          needsPnpm: true,
          changedPackages: (outcome) => [outcome?.name ?? updater.registryNameOf(spec)],
          // "Not installed" is a fact about the profile, not about pnpm: say it
          // before resolving a package manager or creating a checkpoint.
          precheck: (dir) => {
            const name = updater.registryNameOf(spec);
            if (updater.installedVersion(dir, name) === undefined) {
              throw new Error(`${name} 没有安装在这个 profile 里；请改用安装`);
            }
          },
        });
      }

      case "recovery:plugin-check": {
        const name = String(args[0] ?? "").trim();
        const outcome = updater.check(this.requireUpdaterDir(), name, {
          installDir: updater.installDirOf(this.state?.selected),
        });
        this.record(outcome.ok, outcome.message, outcome);
        return { ok: outcome.ok, result: { message: outcome.message, updater: outcome }, state: this.state };
      }

      // Ask the registry which installed plugins have a newer published version.
      //
      // Read-only and safe while the app runs (it only makes HTTP requests), and
      // deliberately NOT behind `perform`: no checkpoint, no idle requirement, no
      // mutation. What it does touch is a cached summary, so the panel keeps the
      // answer across re-renders.
      case "recovery:plugin-version-check": {
        try {
          const versions = await this.rescanPluginVersions();
          if (versions.checked === 0) {
            return { ok: true, result: { message: "没有可从 npm 检查的联网插件", versions }, state: this.state };
          }
          const message =
            versions.outdated.length === 0
              ? `已检查 ${versions.checked} 个联网插件，都是最新版本`
              : `已检查 ${versions.checked} 个联网插件，${versions.outdated.length} 个有更新`;
          this.record(true, message, { outdated: versions.outdated.map((row) => row.name) });
          // `refresh()` drops the cached scan, so the fresh result has to be
          // stored after it — otherwise 「检测更新」 reported a count and then
          // rendered 「还没检查」.
          const state = await this.refresh({ sizes: false });
          this.lastPluginVersions = versions;
          return { ok: true, result: { message, versions: this.pluginVersionsSummary() }, state: { ...state, pluginVersions: this.pluginVersionsSummary() } };
        } catch (error) {
          return { ok: false, error: `检查更新失败：${describeError(error)}`, state: this.state };
        }
      }

      // Upgrade every registry plugin that has an update pending.
      //
      // Sequential inside `updateMany`, and each package's outcome is kept, so one
      // failure cannot hide the others. `perform` still wraps the whole batch:
      // it takes the checkpoint and holds the concurrency lock.
      case "recovery:plugin-update-all": {
        const names = args[0] !== null && typeof args[0] === "object" && Array.isArray(args[0].names)
          ? args[0].names.map((value) => String(value))
          : this.upgradablePluginNames();
        if (names.length === 0) {
          return { ok: true, result: { message: "没有可升级的联网插件", skipped: true }, state: this.state };
        }
        const outcome = await this.runUpdater("一键升级全部插件", "一键升级全部插件", (dir, installDir) =>
          updater.updateMany(dir, names, { installDir }), {
          needsPnpm: true,
          // Every package in the batch, including the ones that failed or were
          // skipped: their verdicts are re-derived from disk anyway, and leaving a
          // stale one behind is worse than asking the registry again.
          changedPackages: (result) => [
            ...new Set((result?.results ?? []).map((entry) => entry.name).filter((name) => typeof name === "string")),
          ],
        });
        // The upgrade changed versions, so the previous scan is void; asking the
        // registry again is what lets the panel say 「都是最新版本」 instead of
        // leaving the user to wonder whether the click did anything. Failure
        // here must not fail the upgrade itself.
        let rescan;
        try {
          rescan = await this.rescanPluginVersions();
        } catch (error) {
          rescan = { error: describeError(error) };
        }
        return { ...outcome, result: { ...outcome.result, versions: this.lastPluginVersions, rescan } };
      }

      case "recovery:awesome-set-dir": {
        const which = String(args[0] ?? "");
        const raw = String(args[1] ?? "").trim();
        const options = args[2] !== null && typeof args[2] === "object" ? args[2] : {};
        // `persist: false` keeps the change in memory only; `--verify` uses it
        // so the real config file stays byte-identical.
        const persist = options.persist !== false;
        if (which !== "repo" && which !== "list") return { ok: false, error: `未知目录类型: ${which}`, state: this.state };
        if (raw === "") return { ok: false, error: "目录不能为空", state: this.state };
        const dir = path.resolve(raw);
        if (!isDirectory(dir)) return { ok: false, error: `目录不存在: ${dir}`, state: this.state };
        if (which === "list") {
          const list = awesome.inspectListDir(dir);
          if (list.ok !== true) return { ok: false, error: list.reason, state: this.state };
          const patch = { awesomeListDir: dir };
          if (persist) this.persist(patch);
          else this.config = { ...this.config, ...patch };
          if (persist) this.record(true, `已指定列表仓库克隆：${dir}`);
          return { ok: true, result: { message: `已指定列表仓库克隆（${list.entries} 个条目）`, dir }, state: await this.refresh({ sizes: false }) };
        }
        const patch = { awesomeRepoDir: dir };
        if (persist) this.persist(patch);
        else this.config = { ...this.config, ...patch };
        if (persist) this.record(true, `已指定插件仓库：${dir}`);
        return { ok: true, result: { message: `已指定插件仓库：${dir}`, dir }, state: await this.refresh({ sizes: false }) };
      }

      case "recovery:awesome-choose-dir": {
        // Folder picker for the two paths above; the write itself goes through
        // awesome-set-dir so the validation lives in exactly one place.
        const which = String(args[0] ?? "");
        if (which !== "repo" && which !== "list") return { ok: false, error: `未知目录类型: ${which}`, state: this.state };
        const current = which === "list" ? this.config.awesomeListDir : this.config.awesomeRepoDir;
        const picked = await dialog.showOpenDialog({
          title: which === "list" ? "选择 awesome-dsh-plugin 的本地克隆" : "选择插件仓库目录",
          defaultPath: typeof current === "string" ? current : undefined,
          properties: ["openDirectory"],
        });
        if (picked.canceled === true || picked.filePaths.length === 0) return { ok: false, canceled: true, state: this.state };
        return this.dispatch("recovery:awesome-set-dir", [which, picked.filePaths[0]]);
      }

      case "recovery:copy-text": {
        const text = String(args[0] ?? "");
        if (text === "") return { ok: false, error: "没有要复制的内容", state: this.state };
        const { clipboard } = require("electron");
        clipboard.writeText(text);
        return { ok: true, result: { message: "已复制到剪贴板" }, state: this.state };
      }

      case "recovery:awesome-forget-dir": {
        const which = String(args[0] ?? "");
        if (which !== "repo" && which !== "list") return { ok: false, error: `未知目录类型: ${which}`, state: this.state };
        this.persist(which === "list" ? { awesomeListDir: null } : { awesomeRepoDir: null });
        this.record(true, which === "list" ? "已清除列表仓库路径" : "已清除插件仓库路径");
        return { ok: true, state: await this.refresh({ sizes: false }) };
      }

      case "recovery:awesome-check": {
        const options = args[0] !== null && typeof args[0] === "object" ? args[0] : {};
        const dir = typeof options.dir === "string" && options.dir !== "" ? options.dir : this.config.awesomeRepoDir;
        if (typeof dir !== "string" || dir === "") {
          return { ok: false, error: "还没有指定要收录的插件仓库目录", state: this.state };
        }
        // A listing is a read-only operation: it must work while DSH runs and
        // must never create a checkpoint.
        const outcome = await awesome.check({
          dir,
          repo: typeof options.repo === "string" && options.repo.trim() !== "" ? options.repo.trim() : undefined,
          ref: typeof options.ref === "string" && options.ref.trim() !== "" ? options.ref.trim() : undefined,
          category: typeof options.category === "string" && options.category !== "" ? options.category : undefined,
          descriptionEn: typeof options.descriptionEn === "string" ? options.descriptionEn : undefined,
          descriptionZh: typeof options.descriptionZh === "string" ? options.descriptionZh : undefined,
          icon: typeof options.icon === "string" ? options.icon : undefined,
          tarball: typeof options.tarball === "string" ? options.tarball : undefined,
          countInPr: Number.isFinite(options.countInPr) ? options.countInPr : 1,
          listDir: this.config.awesomeListDir ?? undefined,
          online: true,
        });
        this.awesome = { ...outcome, checkedAt: new Date().toISOString(), checkedLabel: formatLocalTime(new Date()) };
        this.record(outcome.ok === true, outcome.ok === true ? `收录检查通过：${outcome.fileName}` : `收录检查未通过：${outcome.counts.fail} 项`);
        return {
          ok: outcome.ok === true,
          result: {
            message:
              outcome.ok === true
                ? `收录检查通过${outcome.counts.warn === 0 ? "" : `（${outcome.counts.warn} 项需人工确认）`}`
                : `收录检查未通过：${outcome.counts.fail} 项必须修正`,
          },
          awesome: this.awesome,
          state: await this.refresh({ sizes: false }),
        };
      }

      case "recovery:awesome-write": {
        const options = args[0] !== null && typeof args[0] === "object" ? args[0] : {};
        const check = this.awesome;
        if (check === undefined || typeof check.yaml !== "string" || typeof check.fileName !== "string") {
          return { ok: false, error: "还没有可写入的条目：请先执行检查", state: this.state };
        }
        if (check.ok !== true) {
          return { ok: false, error: "检查未通过，不能写入条目。请先修正标记为失败的项。", state: this.state };
        }
        if (typeof this.config.awesomeListDir !== "string" || this.config.awesomeListDir === "") {
          return { ok: false, error: "还没有指定列表仓库的本地克隆", state: this.state };
        }
        const written = awesome.writeEntry({
          listDir: this.config.awesomeListDir,
          yaml: check.yaml,
          fileName: check.fileName,
          allowUpdate: options.allowUpdate === true,
        });
        if (written.ok !== true) {
          this.record(false, `写入条目失败: ${written.error}`);
          return { ok: false, error: written.error, state: await this.refresh({ sizes: false }) };
        }
        this.record(true, written.message, written);
        return { ok: true, result: { ...written, message: written.message }, state: await this.refresh({ sizes: false }) };
      }

      case "recovery:quit":
        setImmediate(() => app.quit());
        return { ok: true };

      default:
        throw new Error(`未知通道: ${channel}`);
    }
  }

  // -- actions -------------------------------------------------------------

  async setTarget(id) {
    const state = await this.gather({ sizes: false });
    const found = state.targets.find((target) => target.id === id);
    if (found === undefined) return { ok: false, error: `找不到应用: ${id}`, state: this.state };
    this.persist({ targetId: id });
    this.record(true, `已切换目标应用: ${found.label ?? id}`);
    return { ok: true, state: await this.refresh({ sizes: false }) };
  }

  /**
   * Write a backup bundle.
   *
   * Deliberately NOT behind `requireIdle`: the bundle is read from the home and
   * written to the console's own directory, so a running app cannot interfere
   * with it. Requiring a stop here would have made "跑一次备份" the one action
   * that forces the user to quit DSH.
   */
  async exportBackup(options = {}) {
    const home = this.state?.home?.path ?? paths.resolveDshHomeInfo(this.config.dshHome).path;
    const includeSecrets = options.includeSecrets === true;
    const profileName = typeof this.selectedProfile === "string" && this.selectedProfile !== "" ? this.selectedProfile : "desktop";
    return this.perform(
      "导出环境备份",
      async () => {
        const outcome = backup.exportBackup(home, {
          profileName,
          includeSecrets,
          consoleVersion: this.version,
          dshVersion: this.state?.selected?.appVersion,
        });
        const summary = outcome.manifest;
        return {
          message:
            `已导出备份 ${path.basename(outcome.file)}（${formatBytes(outcome.bytes)}）· ` +
            `${summary.registryPlugins.length} 个联网插件、${summary.localPlugins.length} 个本地插件、${summary.skills.length} 个技能` +
            (includeSecrets ? " · 含凭据" : ""),
          backup: {
            file: outcome.file,
            bytes: outcome.bytes,
            sizeLabel: formatBytes(outcome.bytes),
            includesSecrets: includeSecrets,
            registryPlugins: summary.registryPlugins.length,
            localPlugins: summary.localPlugins.length,
            skills: summary.skills.length,
            files: summary.files.filter((row) => typeof row.entry === "string").length,
          },
        };
      },
      { sizes: false },
    );
  }

  /** Read a bundle and say exactly what restoring it would change. Writes nothing. */
  previewBackup(file) {
    if (file === "") return { ok: false, error: "缺少备份文件路径", state: this.state };
    try {
      const resolved = this.requireBackupFile(file);
      const home = this.state?.home?.path ?? paths.resolveDshHomeInfo(this.config.dshHome).path;
      const profileName = typeof this.selectedProfile === "string" && this.selectedProfile !== "" ? this.selectedProfile : "desktop";
      const plan = backup.planRestore(home, resolved, { profileName, agentsBase: this.agentsBase() });
      this.pendingRestore = plan;
      return {
        ok: true,
        result: {
          message: `备份 ${path.basename(resolved)}：${plan.counts.create} 个新增、${plan.counts.overwrite} 个覆盖、${plan.counts.same} 个相同、${plan.counts.skills} 个技能`,
          restore: this.describePlan(plan),
        },
        state: this.state,
      };
    } catch (error) {
      this.pendingRestore = undefined;
      return { ok: false, error: describeError(error), state: this.state };
    }
  }

  /**
   * Apply a previously previewed restore.
   *
   * The plan is recomputed from the file rather than trusting the renderer's
   * copy: between preview and confirm the user may have switched profile, and a
   * stale target list would then write into the wrong place.
   */
  async restoreBackup(options = {}) {
    const file = String(options.file ?? "");
    if (file === "") return { ok: false, error: "缺少备份文件路径", state: this.state };
    const includeLocalPlugins = options.localPlugins === true;
    const reinstall = options.reinstall !== false;
    const profileName = typeof this.selectedProfile === "string" && this.selectedProfile !== "" ? this.selectedProfile : "desktop";
    const home = this.state?.home?.path ?? paths.resolveDshHomeInfo(this.config.dshHome).path;

    let plan;
    try {
      plan = backup.planRestore(home, this.requireBackupFile(file), { profileName, agentsBase: this.agentsBase() });
    } catch (error) {
      return { ok: false, error: describeError(error), state: this.state };
    }

    return this.perform(
      "恢复环境备份",
      async () => {
        this.requireIdle();
        const checkout = await this.autoCheckpoint(`恢复备份 ${path.basename(file)} 之前`);

        // Apply the bundle first: it writes bundled local-plugin sources (for
        // folders that do not exist yet), skills and config. Then local-plugin
        // recovery only has to clone the remote-backed folders still missing —
        // both happen before pnpm install, which would fail on a dangling link.
        const applied = backup.applyRestore(plan, { home });
        const localResults = includeLocalPlugins ? backup.restoreLocalPlugins(plan.localPlugins, { clone: true }) : [];

        // Registry plugins come back through pnpm, using the restored manifest
        // as the source of truth. A failure here is reported, not swallowed:
        // the config is already written, so the user can simply retry.
        let install;
        if (reinstall && plan.registryPlugins.length > 0) {
          const profileDir = path.join(home, "profiles", profileName);
          const installDir = updater.installDirOf(this.state?.selected);
          if (updater.resolvePnpm(installDir) === undefined) {
            install = { ok: false, error: "找不到可用的 pnpm，插件没有自动安装；配置文件已恢复，可在「插件管理」页手动安装。" };
          } else {
            try {
              const run = await updater.__runPnpm(profileDir, updater.resolvePnpm(installDir), ["install", "--config.minimum-release-age=0", "--ignore-scripts", "--config.side-effects-cache=false"]);
              install = { ok: run.status === 0, status: run.status, output: run.output.slice(-4000) };
            } catch (error) {
              install = { ok: false, error: describeError(error) };
            }
          }
        }

        const lines = [];
        lines.push(`已写入 ${applied.written.length} 项、跳过 ${applied.skipped.length} 项`);
        if (localResults.length > 0) {
          const cloned = localResults.filter((entry) => entry.state === "cloned").length;
          const present = localResults.filter((entry) => entry.state === "present").length;
          const manual = localResults.filter((entry) => entry.state === "manual" || entry.state === "failed").length;
          lines.push(`本地插件：${present} 个已在位、${cloned} 个已 clone${manual === 0 ? "" : `、${manual} 个需要手动处理`}`);
        }
        if (install !== undefined) lines.push(install.ok ? "联网插件已重新安装" : `联网插件未装完：${install.error ?? `pnpm 退出码 ${install.status}`}`);
        this.lastRestore = {
          file,
          message: lines.join(" · "),
          checkpointId: checkout.id,
          written: applied.written.length,
          install,
          at: new Date().toISOString(),
        };
        return {
          message: lines.join(" · "),
          restore: {
            ...this.describePlan(plan),
            checkpointId: checkout.id,
            written: applied.written.length,
            skippedFiles: applied.skipped,
            localPlugins: localResults,
            install,
          },
        };
      },
      { sizes: false },
    );
  }

  /** Renderer-facing shape of a restore plan (no buffers, no absolute-entry noise). */
  describePlan(plan) {
    return {
      file: plan.file,
      profileName: plan.profileName,
      createdAt: plan.manifest.createdAt,
      source: plan.manifest.source,
      includesSecrets: plan.includesSecrets,
      counts: plan.counts,
      warnings: plan.warnings,
      notes: plan.notes,
      excluded: plan.excluded,
      registryPlugins: plan.registryPlugins,
      localPlugins: plan.localPlugins.map((plugin) => ({
        name: plugin.name,
        path: plugin.path,
        present: plugin.present === true,
        cloneable: plugin.cloneable === true,
        bundled: plugin.bundled === true,
        bundleFiles: plugin.bundleFiles,
        bundleBytes: plugin.bundleBytes,
        remote: plugin.remote,
        commit: typeof plugin.commit === "string" ? plugin.commit.slice(0, 12) : undefined,
      })),
      skills: plan.manifest.skills ?? [],
      actions: plan.actions
        .filter((action) => action.kind === "file")
        .map((action) => ({ target: action.target, state: action.state, bytes: action.bytes, group: action.group })),
    };
  }

  /**
   * Adopt a manually chosen install location. Accepts the install directory,
   * the executable inside it, or the `resources` subdirectory — people point at
   * whichever of those they happened to be looking at. No dialog here, so the
   * `--verify` run can exercise it headlessly.
   */
  adoptTarget(chosen, { persist = true } = {}) {
    const raw = typeof chosen === "string" ? chosen.trim() : "";
    if (raw === "") return { ok: false, error: "没有选择安装位置", state: this.state };
    const absolute = path.resolve(raw);
    const candidates = [];
    const push = (value) => {
      if (typeof value === "string" && value !== "" && !candidates.includes(value)) candidates.push(value);
    };
    push(absolute);
    push(path.dirname(absolute));
    if (path.basename(absolute).toLowerCase() === "resources") push(path.dirname(absolute));

    let inspected;
    let inspectedAt;
    for (const candidate of candidates) {
      if (!isDirectory(candidate)) continue;
      inspected = paths.inspectInstall(candidate);
      if (inspected !== undefined) {
        inspectedAt = candidate;
        break;
      }
    }
    if (inspected === undefined) {
      return {
        ok: false,
        error: `这不是有效的安装位置：${absolute}。需要包含 resources\\app.asar（或 resources\\app\\package.json）以及应用主程序的目录。`,
        state: this.state,
      };
    }

    // Keep the id stable and unique so the target survives in the config file.
    const existing = Array.isArray(this.config.targets) ? this.config.targets : [];
    const clash = existing.find((entry) => entry.id === inspected.id && path.resolve(entry.dir) !== inspected.dir);
    const id = clash === undefined ? inspected.id : `${inspected.id}-2`;
    const entry = {
      id,
      label: `${inspected.label}（${path.basename(inspected.dir)}）`,
      dir: inspected.dir,
    };
    const targets = [...existing.filter((candidate) => path.resolve(candidate.dir) !== inspected.dir), entry];
    // `persist: false` keeps the change in memory only; `--verify` uses it so the
    // real config file stays byte-identical.
    if (persist) this.persist({ targets, targetId: id });
    else this.config = { ...this.config, targets, targetId: id };
    const message = `已指定目标应用：${inspected.exe}`;
    if (persist) this.record(true, message);
    return { ok: true, result: { message, target: { ...inspected, id, label: entry.label }, inspectedAt }, state: this.state };
  }

  /** Pick an install directory or executable through the system file dialog. */
  async chooseTarget({ exe = false } = {}) {
    const current = this.state?.selected;
    const result = await dialog.showOpenDialog({
      title: exe ? "选择 DeepSeek Harness 主程序（.exe）" : "选择 DeepSeek Harness 安装目录",
      defaultPath: exe ? current?.exe ?? current?.dir : current?.dir,
      properties: exe ? ["openFile"] : ["openDirectory"],
      filters: exe ? [{ name: "可执行文件", extensions: ["exe"] }] : undefined,
      buttonLabel: "使用此位置",
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true, state: this.state };
    const outcome = this.adoptTarget(result.filePaths[0]);
    if (outcome.ok !== true) return outcome;
    return { ok: true, result: outcome.result, state: await this.refresh({ sizes: true }) };
  }

  /** Drop a manually configured install location again. */
  async forgetTarget(id, { persist = true } = {}) {
    if (id === "") return { ok: false, error: "缺少应用标识", state: this.state };
    const existing = Array.isArray(this.config.targets) ? this.config.targets : [];
    const kept = existing.filter((entry) => entry.id !== id);
    if (kept.length === existing.length) return { ok: false, error: `没有手动指定的应用: ${id}`, state: this.state };
    if (persist) {
      this.persist({ targets: kept, ...(this.config.targetId === id ? { targetId: null } : {}) });
      this.record(true, `已移除手动指定的安装位置: ${id}`);
    } else {
      this.config = { ...this.config, targets: kept, ...(this.config.targetId === id ? { targetId: null } : {}) };
    }
    const message = `已移除手动指定的安装位置: ${id}`;
    return { ok: true, result: { message }, state: await this.refresh({ sizes: false }) };
  }

  async chooseHome() {
    const result = await dialog.showOpenDialog({
      title: "选择 DSH 数据目录",
      defaultPath: this.state.home.path,
      properties: ["openDirectory", "createDirectory"],
      buttonLabel: "使用此目录",
    });
    if (result.canceled || result.filePaths.length === 0) return { ok: false, canceled: true, state: this.state };
    const chosen = result.filePaths[0];
    this.persist({ dshHome: chosen });
    this.record(true, `数据目录已切换为 ${chosen}`);
    return { ok: true, state: await this.refresh() };
  }

  async selectProfile(name) {
    if (name === "") return { ok: false, error: "Profile 名称不能为空", state: this.state };
    this.selectedProfile = name;
    this.persist({ profileName: name });
    this.record(true, `已选择 Profile: ${name}`);
    return { ok: true, state: await this.refresh({ sizes: false }) };
  }

  async setBundleEnabled(name, enabled) {
    if (name === "") return { ok: false, error: "缺少插件名", state: this.state };
    return this.perform(enabled ? `启用 ${name}` : `禁用 ${name}`, async () => {
      this.requireIdle();
      const checkpoint = await this.autoCheckpoint(`${enabled ? "启用" : "禁用"} ${name} 之前`);
      const outcome = profile.setBundleEnabled(this.profileDir(), name, enabled);
      return {
        message: `${enabled ? "已启用" : "已禁用"} ${name}`,
        bundleChange: { name, enabled, before: outcome.before, after: outcome.after },
        checkpoint: checkpoint.id,
      };
    });
  }

  // Enables every plugin layer this Profile is allowed to load. Skips are
  // reported, never silent: the message says exactly how many were turned on
  // and why the rest stayed off.
  async enableAllBundles() {
    return this.perform("启用全部插件", async () => {
      this.requireIdle();
      const checkpoint = await this.autoCheckpoint("启用全部插件之前");
      const outcome = profile.enableAllBundles(this.profileDir());
      const patchText = outcome.patchReenabled.length === 0 ? "" : `，并把 cordis.patch.yml 里 ${outcome.patchReenabled.length} 条 disabled: true 改为 false（${outcome.patchReenabled.join("、")}）`;
      if (!outcome.changed) {
        return {
          message: outcome.before.length === 0 ? "该 Profile 没有可启用的插件" : `没有需要启用的插件，当前已启用 ${outcome.before.length} 个`,
          bundles: outcome,
          checkpoint: checkpoint.id,
        };
      }
      const skippedText = outcome.skipped.length === 0 ? "" : `，跳过 ${outcome.skipped.length} 个（${outcome.skipped.map((item) => `${item.name}: ${item.reason}`).join("；")}）`;
      return {
        message: `已启用 ${outcome.enabled.length} 个插件${patchText}${skippedText}，重启应用后生效`,
        bundles: outcome,
        checkpoint: checkpoint.id,
      };
    });
  }

  async uninstallBundle(name) {
    if (name === "") return { ok: false, error: "缺少插件名", state: this.state };
    return this.perform(`卸载 ${name}`, async () => {
      this.requireIdle();
      const checkpoint = await this.autoCheckpoint(`卸载 ${name} 之前`);
      const outcome = profile.uninstallBundle(this.profileDir(), name);
      return {
        message: `已卸载 ${name}${outcome.quarantineId === undefined ? "" : `，文件已移入隔离区（${outcome.quarantineId}）`}`,
        uninstalled: outcome,
        checkpoint: checkpoint.id,
      };
    }, { sizes: true });
  }

  async restoreRemoved(quarantineId) {
    return this.perform(`还原 ${quarantineId}`, async () => {
      this.requireIdle();
      const outcome = profile.restoreRemoved(this.profileDir(), quarantineId);
      return { message: `已还原 ${outcome.name}`, restored: outcome };
    }, { sizes: true });
  }

  async discardRemoved(quarantineId) {
    return this.perform(`删除隔离项 ${quarantineId}`, async () => {
      const outcome = profile.discardRemoved(this.profileDir(), quarantineId);
      return { message: `已永久删除隔离项 ${quarantineId}`, discarded: outcome };
    }, { sizes: true });
  }

  // Moves the whole DSH data directory to the recycle bin, so the next launch
  // initializes a fresh default Profile. The recycle bin keeps this reversible.
  async resetData() {
    return this.perform("重置数据目录", async () => {
      this.requireIdle();
      const home = typeof this.config.dshHome === "string" && this.config.dshHome.trim() !== "" ? this.config.dshHome.trim() : this.state.home.path;
      if (!pathExists(home)) {
        this.persist({ dshHome: null });
        return { message: `数据目录不存在，已改回默认目录: ${home}`, home };
      }
      await shell.trashItem(home);
      this.persist({ dshHome: null });
      return {
        message: `已把 ${home} 移入回收站。重新启动应用会创建新的默认 Profile。`,
        home,
      };
    });
  }

  async sanitizeProfile() {
    return this.perform("重置插件集", async () => {
      this.requireIdle();
      const checkpoint = await this.autoCheckpoint("重置插件集之前");
      const outcome = profile.sanitizeProfile(this.profileDir(), profile.defaultBundles());
      return {
        message: `插件集已重置为 ${outcome.bundlesAfter.join(" + ")}${outcome.movedPatch === undefined ? "" : "，用户补丁已另存为 .bak"}`,
        sanitize: outcome,
        checkpoint: checkpoint.id,
      };
    });
  }

  async createCheckpoint(note) {
    return this.perform("创建检查点", async () => {
      const created = checkpoints.createCheckpoint({
        home: this.state.home.path,
        profileName: this.requireProfileName(),
        target: this.state.selected,
        trigger: "manual",
        label: typeof note === "string" && note !== "" ? note : undefined,
      });
      checkpoints.pruneCheckpoints(this.state.home.path, this.config.maxCheckpoints);
      return { message: `已创建检查点 ${created.id}`, checkpoint: { ...created, bytesLabel: formatBytes(created.bytes) } };
    }, { sizes: true });
  }

  async restoreCheckpoint(id) {
    if (id === "") return { ok: false, error: "缺少检查点 ID", state: this.state };
    return this.perform(`恢复检查点 ${id}`, async () => {
      this.requireIdle();
      const outcome = checkpoints.restoreCheckpoint({
        home: this.state.home.path,
        profileName: this.requireProfileName(),
        id,
        target: this.state.selected,
      });
      return {
        message: `已从 ${id} 恢复 ${outcome.restored.length} 个文件；恢复前状态保存为 ${outcome.preRestoreId}`,
        restore: outcome,
      };
    });
  }

  async deleteCheckpoint(id) {
    return this.perform(`删除检查点 ${id}`, async () => {
      const outcome = checkpoints.deleteCheckpoint(this.state.home.path, id);
      return { message: `已删除检查点 ${id}`, deleted: outcome };
    });
  }

  // Clears every checkpoint slot in one pass. Locked slots are reported instead
  // of failing the whole sweep, so the UI can tell the user what survived.
  async deleteAllCheckpoints() {
    return this.perform("删除全部检查点", async () => {
      this.requireIdle();
      const outcome = checkpoints.deleteAllCheckpoints(this.state.home.path);
      if (outcome.removed.length === 0 && outcome.failed.length === 0) {
        return { message: "没有可删除的检查点", deleted: outcome };
      }
      const sizeText = outcome.removed.length === 0 ? "" : `，释放 ${formatBytes(outcome.bytes)}`;
      const failText = outcome.failed.length === 0 ? "" : `，${outcome.failed.length} 个删除失败（${outcome.failed.map((item) => `${item.id}: ${item.error}`).join("；")}）`;
      return {
        message: `已删除 ${outcome.removed.length} 个检查点${sizeText}${failText}`,
        deleted: outcome,
      };
    }, { sizes: true });
  }

  diagnosticsSummary() {
    const list = diagnostics.listDiagnostics();
    return {
      dir: diagnostics.diagnosticsDir(),
      latest: list[0],
      count: list.length,
      recent: list.slice(0, 10).map((entry) => ({ ...entry, bytesLabel: formatBytes(entry.bytes), timeLabel: formatLocalTime(entry.modifiedAt) })),
    };
  }

  async exportDiagnostics() {
    return this.perform("生成诊断包", async () => {
      const state = this.state;
      const exported = diagnostics.exportDiagnostics({
        homeInfo: { ...paths.resolveDshHomeInfo(this.config.dshHome) },
        home: state.home.path,
        profiles: state.profiles,
        checkpoints: state.checkpoints,
        targets: state.targets,
        selected: state.selected,
        running: state.running,
        safeModeHomes: state.safeModeHomes,
        consoleVersion: this.version,
      });
      return {
        message: `诊断包已生成: ${path.basename(exported.file)}（${formatBytes(exported.bytes)}，${exported.entryCount} 个文件）`,
        diagnostics: { ...exported, bytesLabel: formatBytes(exported.bytes), name: path.basename(exported.file) },
        warnings: exported.warnings,
      };
    });
  }

  async launchTarget(options) {
    const mode = options?.mode === "safe" ? "safe" : "normal";
    return this.perform(mode === "safe" ? "以安全模式启动" : "启动应用", async () => {
      const target = this.requireTarget();
      if (this.state.running.isRunning) {
        return { message: `应用已在运行（PID ${this.state.running.pids.join(", ")}），未重复启动` };
      }
      const env = {};
      let safeHome;
      if (mode === "safe") {
        safeHome = launcher.prepareSafeModeHome();
        env.DSH_HOME = safeHome;
      }
      const launched = launcher.launch(target, { env });
      return {
        message: mode === "safe" ? `已使用临时数据目录启动: ${safeHome}` : `已启动 ${target.exe}`,
        launch: { ...launched, mode, safeHome },
      };
    });
  }

  async stopTarget() {
    return this.perform("停止应用", async () => {
      const outcome = await launcher.stop(this.requireTarget(), {});
      if (!outcome.wasRunning) return { message: "应用当前未运行" };
      return {
        message: outcome.graceful ? `已正常退出（PID ${outcome.stopped.join(", ")}）` : `已强制结束（PID ${outcome.forced.join(", ")}）`,
        stop: outcome,
      };
    });
  }

  async restartTarget(options) {
    const mode = options?.mode === "safe" ? "safe" : "normal";
    return this.perform(mode === "safe" ? "以安全模式重启" : "重启应用", async () => {
      const target = this.requireTarget();
      const stopOutcome = await launcher.stop(target, {});
      const env = {};
      let safeHome;
      if (mode === "safe") {
        safeHome = launcher.prepareSafeModeHome();
        env.DSH_HOME = safeHome;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 600);
      });
      const launched = launcher.launch(target, { env });
      return {
        message: `${stopOutcome.wasRunning ? (stopOutcome.graceful ? "已正常退出并" : "已强制结束并") : ""}重新启动`,
        restart: { stop: stopOutcome, launch: { ...launched, mode, safeHome } },
      };
    });
  }

  // -- restart button patch ------------------------------------------------

  /**
   * Remembers the log of the last patch command so the panel can show what
   * happened, then hands the outcome back to the caller.
   */
  rememberRestartRun(outcome) {
    this.lastRestartRun = {
      at: new Date().toISOString(),
      timeLabel: formatLocalTime(new Date()),
      action: outcome.action,
      ok: outcome.ok === true,
      message: outcome.message,
      archive: outcome.archive,
      lines: Array.isArray(outcome.lines) ? outcome.lines : [],
    };
    return outcome;
  }

  /**
   * Both patch entries keep their original byte length, so an install may run
   * while the target application is open: the offsets it already read stay
   * valid and the new menu appears after the next restart. Profile style
   * `requireIdle` guards therefore do not apply here.
   */
  async restartButtonApply() {
    return this.perform("安装重启按钮补丁", async () => {
      const outcome = this.rememberRestartRun(restartButton.apply(this.requireTarget()));
      if (!outcome.ok) throw new Error(outcome.message);
      return { message: outcome.message, restartButton: { changed: outcome.changed, archive: outcome.archive } };
    });
  }

  async restartButtonRevert() {
    return this.perform("还原重启按钮补丁", async () => {
      const outcome = this.rememberRestartRun(restartButton.revert(this.requireTarget()));
      if (!outcome.ok) throw new Error(outcome.message);
      return { message: outcome.message, restartButton: { touched: outcome.touched, archive: outcome.archive } };
    });
  }

  async restartButtonVerify() {
    return this.perform("校验重启按钮补丁", async () => {
      const outcome = this.rememberRestartRun(restartButton.verify(this.requireTarget()));
      if (!outcome.ok) throw new Error(outcome.message);
      return { message: outcome.message, restartButton: { entries: outcome.entries, archive: outcome.archive } };
    });
  }

  // -- shell ---------------------------------------------------------------

  allowedOpenRoots() {
    const roots = [paths.PROJECT_ROOT];
    if (this.state !== undefined) {
      roots.push(this.state.home.path, this.state.home.profilesDir);
      if (typeof this.state.selected?.dir === "string") roots.push(this.state.selected.dir);
      roots.push(paths.checkpointRootDir(this.state.home.path), paths.removedRootDir(this.state.home.path));
    }
    roots.push(launcher.safeModeRoot(), diagnostics.diagnosticsDir());
    return roots.filter((root) => typeof root === "string" && path.isAbsolute(root));
  }

  assertOpenable(target) {
    if (target === "") throw new Error("缺少路径");
    const resolved = path.resolve(target);
    if (!pathExists(resolved)) throw new Error(`路径不存在: ${resolved}`);
    if (!this.allowedOpenRoots().some((root) => isWithin(root, resolved))) {
      throw new Error(`为安全起见，恢复器只打开已知目录内的路径: ${resolved}`);
    }
    return resolved;
  }

  async openPath(target) {
    const resolved = this.assertOpenable(target);
    // Validation still runs headlessly (that is what the tests assert); only the
    // OS hand-off is skipped, so a `--verify` run does not litter the desktop
    // with Explorer windows.
    if (!this.allowShell) return { ok: true, state: this.state, result: { opened: resolved, suppressed: true } };
    if (isDirectory(resolved)) {
      const error = await shell.openPath(resolved);
      if (error !== "") return { ok: false, error, state: this.state };
      return { ok: true, state: this.state, result: { opened: resolved } };
    }
    const error = await shell.openPath(resolved);
    if (error !== "") return { ok: false, error, state: this.state };
    return { ok: true, state: this.state, result: { opened: resolved } };
  }

  showItem(target) {
    const resolved = this.assertOpenable(target);
    if (this.allowShell) shell.showItemInFolder(resolved);
    return { ok: true, state: this.state, result: { revealed: resolved, suppressed: this.allowShell !== true || undefined } };
  }
}

module.exports = { RecoveryController };
