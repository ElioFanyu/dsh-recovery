"use strict";
// DSH 恢复器 — renderer.
//
// Renders the single state object produced by app/backend/ipc.js and forwards
// every user action to the `window.recovery` bridge from preload.js. The
// renderer owns no state of its own beyond the active tab: after each action
// the backend re-broadcasts `recovery:status-changed`, which re-renders.

const api = window.recovery;

// A render exception used to leave a blank window with no trace. Record the
// message on `window` so `--ui-check` can report it instead of an opaque
// "Script failed to execute".
window.addEventListener("error", (event) => {
  window.__renderError = `${event.message} (${event.filename}:${event.lineno})`;
});

const TABS = [
  { id: "quick", label: "快速恢复" },
  // One tab for both halves of plugin work. They used to be two (插件管理 and
  // 插件更新) rendering the same package list from two backends; the market
  // cannot update some plugins on Desktop (notably itself) and its remove path
  // can stall, so installing/upgrading against the stopped profile belongs
  // next to enable/disable rather than behind a second tab.
  //
  // The badge prefers the number of things that need attention, because that is
  // why someone opens the page; the plain plugin count is the fallback.
  {
    id: "plugins",
    label: "插件管理",
    badge: (value) => {
      const updater = value.pluginUpdater;
      if (updater !== undefined && updater.available === true) {
        const count = (updater.inconsistent?.length ?? 0) + (updater.stale?.length ?? 0) + (updater.diagnose?.stuck?.length ?? 0);
        if (count > 0) return count;
      }
      return value.selectedProfileDetail?.plugins?.length;
    },
  },
  { id: "checkpoints", label: "回滚", badge: (value) => value.checkpoints.length },
  {
    id: "awesome",
    label: "收录插件",
    // The badge reflects the last check only, so an untouched panel stays quiet.
    badge: (value) => {
      const check = value.awesome?.lastCheck;
      if (check === undefined) return undefined;
      if (check.ok !== true) return "!";
      return check.counts?.warn > 0 ? check.counts.warn : undefined;
    },
  },
  {
    id: "restart",
    label: "重启按钮",
    // Warn only when the patch state cannot be read or the archive holds
    // neither the payload nor a backup: an uninstalled patch is a normal state.
    badge: (value) => {
      const patch = value.restartButton;
      if (patch === undefined) return undefined;
      if (patch.available !== true) return "!";
      return patch.entries?.some((entry) => entry.verdict === "unknown") ? "!" : undefined;
    },
  },
  // Profile switching lives in 重置与数据管理: a profile is a subdirectory of
  // the data directory, and both tabs were answering "which directory / which
  // profile am I working on".
  {
    id: "backup",
    label: "环境备份",
    badge: (value) => {
      const state = value.environmentBackup;
      if (state === undefined || state.available !== true) return state === undefined ? undefined : "!";
      return state.files?.length === 0 ? undefined : state.files.length;
    },
  },
  { id: "data", label: "数据与 Profile" },
  { id: "diagnostics", label: "诊断" },
];

let state;
let busy = false;
let busyLabel = "正在执行…";
let activeTab = readStoredTab();

// --- DOM helpers ----------------------------------------------------------

function append(parent, children) {
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null || child === false) continue;
    parent.append(child);
  }
  return parent;
}

function el(tag, props, children) {
  const node = document.createElement(tag);
  if (props !== undefined && props !== null) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "dataset") Object.assign(node.dataset, value);
      else if (value === true) node.setAttribute(key, "");
      else node.setAttribute(key, String(value));
    }
  }
  return append(node, children ?? []);
}

function clear(node) {
  while (node.firstChild !== null) node.removeChild(node.firstChild);
  return node;
}

function button(label, action, arg, options = {}) {
  return el("button", {
    class: `btn ${options.className ?? ""}`.trim(),
    type: "button",
    text: label,
    title: options.title,
    disabled: busy || options.disabled === true,
    dataset: { action, ...(arg === undefined ? {} : { arg: String(arg) }) },
  });
}

function select(name, value, options) {
  // `id` mirrors the field name so `valueOf()` can read any control back out of
  // the rendered panel, whatever kind it is.
  const node = el("select", { class: "select", id: name, dataset: { select: name }, disabled: busy });
  for (const option of options) {
    node.append(
      el("option", {
        value: option.value,
        text: option.label,
        selected: option.value === value,
      }),
    );
  }
  return node;
}

function chip(text, kind) {
  return el("span", { class: `chip${kind === undefined ? "" : ` chip--${kind}`}`, text });
}

function card({ icon, title, desc, body, actions, actionsEnd, danger, tags }) {
  const head = el("div", { class: "card__head" }, [
    icon === undefined ? undefined : el("span", { class: "card__icon", text: icon }),
    el("div", { class: "card__head-text" }, [
      el("div", { class: "card__title-row" }, [
        el("h2", { class: "card__title", text: title }),
        tags === undefined ? undefined : el("div", { class: "card__tags" }, tags),
      ]),
      desc === undefined ? undefined : el("p", { class: "card__desc", text: desc }),
    ]),
  ]);
  return el("section", { class: `card${danger === true ? " card--danger" : ""}` }, [
    head,
    body === undefined ? undefined : el("div", { class: "card__body" }, Array.isArray(body) ? body : [body]),
    actions === undefined
      ? undefined
      : el("div", { class: `card__actions${actionsEnd === true ? " card__actions--end" : ""}` }, actions),
  ]);
}

function row({ name, mono, sub, warn, side, muted, plugin }) {
  return el("div", { class: `row${muted === true ? " row--muted" : ""}${plugin === true ? " row--plugin" : ""}` }, [
    el("div", { class: "row__main" }, [
      el("div", { class: `row__name${mono === true ? " row__name--mono" : ""}`, text: name }),
      sub === undefined ? undefined : el("div", { class: "row__sub", text: sub }),
      // A second, deliberately marked line: "this row has a problem the rest of
      // the row cannot express" (today: the running DSH would refuse the plugin).
      warn === undefined ? undefined : el("div", { class: "row__warn", text: warn }),
    ]),
    el("div", { class: "row__side" }, side ?? []),
  ]);
}

function list(rows) {
  return el("div", { class: "list" }, rows);
}

function metric(label, value, mono) {
  return el("div", { class: "metric" }, [
    el("div", { class: "metric__label", text: label }),
    el("div", { class: `metric__value${mono === true ? " metric__value--mono" : ""}`, text: value ?? "—" }),
  ]);
}

function metrics(pairs) {
  return el("div", { class: "metric-grid" }, pairs.map(([label, value, mono]) => metric(label, value, mono)));
}

function empty(text) {
  return el("div", { class: "empty", text });
}

function hint(text) {
  return el("p", { class: "hint", text });
}

// A sticky strip pinned to the top of a panel: one-click actions on a long list
// must stay reachable without scrolling past every row.
function panelBar(label, side) {
  return el("div", { class: "pbar" }, [
    el("span", { class: "pbar__label", text: label }),
    el("div", { class: "pbar__side" }, side),
  ]);
}

function joinSub(...parts) {
  const kept = parts.filter((part) => part !== undefined && part !== null && part !== "");
  return kept.length === 0 ? undefined : kept.join(" · ");
}

/**
 * Is `latest` a genuine upgrade over `installed`?
 *
 * The scan records the version it saw at scan time, and the row shows the
 * version on disk now. When a plugin was upgraded in between — by 「一键升级」,
 * by pnpm outside the console, or by a DSH update — the cached `latest` is no
 * longer newer than what is installed, and rendering it produced the nonsense
 * 「0.4.18 → 0.4.18 · 有新版本」. Comparing them here keeps the badge honest even
 * if something forgets to invalidate the cache.
 */
/**
 * Installed version of every registry plugin, by package name.
 *
 * The registry scan reports the version it saw when it ran; this is what is on
 * disk now. Anything that decides "is there an upgrade?" has to look at both, so
 * the map is built from live state instead of being closed over per render.
 */
function installedVersionsByName() {
  return new Map((state.pluginUpdater?.rows ?? []).map((entry) => [entry.name, entry.version]));
}

function isNewerVersion(latest, installed) {
  if (typeof latest !== "string" || typeof installed !== "string") return latest !== installed;
  const split = (value) => {
    const [core, pre] = value.split("-", 2);
    return { nums: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
  };
  const left = split(latest);
  const right = split(installed);
  for (let index = 0; index < Math.max(left.nums.length, right.nums.length); index += 1) {
    const a = left.nums[index] ?? 0;
    const b = right.nums[index] ?? 0;
    if (a !== b) return a > b;
  }
  // Same numbers: a release outranks its own prerelease.
  if (left.pre === right.pre) return false;
  if (left.pre === undefined) return true;
  if (right.pre === undefined) return false;
  return left.pre > right.pre;
}

// --- actions --------------------------------------------------------------

function absorb(response) {
  if (response === undefined || response === null || typeof response !== "object") return response;
  if (response.console !== undefined && response.home !== undefined) {
    state = response;
    render();
    return response;
  }
  if (response.state !== undefined) {
    state = response.state;
    render();
  }
  return response;
}

async function run(label, method, ...args) {
  if (busy) return;
  setBusy(true, label);
  try {
    const response = await api[method](...args);
    absorb(response);
    if (response !== null && typeof response === "object") {
      if (response.ok === false) toast(response.error ?? `${label} 失败`, "error");
      else if (typeof response.result?.message === "string") toast(response.result.message, "ok");
      else if (typeof response.message === "string") toast(response.message, "ok");
    }
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  } finally {
    setBusy(false, undefined);
  }
}

const ACTIONS = {
  refresh: () => run("正在刷新状态", "refresh"),
  tab: (arg) => {
    activeTab = arg;
    storeTab(arg);
    render();
  },
  "open-path": (arg) => run("打开路径", "openPath", arg),
  "show-item": (arg) => run("定位文件", "showItem", arg),
  // One action for both sources: the backend decides between revealing a local
  // working copy and opening a project homepage.
  "open-plugin": (arg) => run("打开插件", "openPlugin", arg),
  "open-profile-dir": () => run("打开 Profile 目录", "openProfileDir"),
  "choose-home": () => run("选择数据目录", "chooseHome"),
  "reset-home": () => run("恢复默认数据目录", "resetHome"),
  "reset-data": async () => {
    if (!confirm(`将把整个数据目录移入回收站：\n${state.home.path}\n\n下次启动会创建新的默认 Profile。确定继续吗？`)) return;
    await run("重置数据目录", "resetData");
  },
  "select-profile": (arg) => run(`切换到 Profile ${arg}`, "selectProfile", arg),
  "toggle-bundle": (arg) => {
    const plugin = state.selectedProfileDetail?.plugins?.find((entry) => entry.name === arg);
    const enabled = plugin?.enabled === true;
    return run(`${enabled ? "禁用" : "启用"} ${arg}`, "setBundleEnabled", arg, enabled !== true);
  },
  "enable-all-bundles": async () => {
    const detail = state.selectedProfileDetail;
    const plugins = detail?.plugins ?? [];
    const patchEntries = detail?.patchEntries ?? [];
    const off = plugins.filter((plugin) => plugin.bundle === true && plugin.enabled !== true);
    const disabledEntries = patchEntries.filter((entry) => entry.disabled === true);
    if (off.length === 0 && disabledEntries.length === 0) {
      toast("当前 Profile 的插件已全部启用", "ok");
      return;
    }
    if (
      !confirm(
        `一键启用全部插件：\n\n` +
          (off.length === 0
            ? `· 插件层已经全部启用，本次只会处理补丁层\n`
            : `· 将把 ${off.length} 个插件加入 Profile「${detail?.name ?? state.selectedProfile}」的插件层\n` +
              `  ${off.map((plugin) => plugin.name).join("\n  ")}\n` +
              `· 不在依赖中的包与非插件包会被跳过，执行后逐条说明原因\n`) +
          (disabledEntries.length === 0
            ? ""
            : `· 另把 cordis.patch.yml 里 ${disabledEntries.length} 条 disabled: true 改为 false（只动 disabled 这一行，其它内容与 config.enabled 保持不变）：\n` +
              `  ${disabledEntries.map((entry) => entry.id ?? entry.name ?? "?").join("\n  ")}\n`) +
          `· 启用前会自动创建检查点，可随时回滚\n` +
          `\n重启应用后生效。确定继续吗？`,
      )
    )
      return;
    await run("启用全部插件", "enableAllBundles");
  },
  "uninstall-bundle": async (arg) => {
    if (!confirm(`卸载插件：${arg}\n\n包会移入 Profile 内的隔离区，可以随时还原。确定继续吗？`)) return;
    await run(`卸载 ${arg}`, "uninstallBundle", arg);
  },
  "restore-removed": (arg) => run("还原插件", "restoreRemoved", arg),
  "discard-removed": async (arg) => {
    if (!confirm(`永久删除隔离区中的 ${arg}？\n\n此操作不可撤销。`)) return;
    await run("删除隔离区条目", "discardRemoved", arg);
  },
  // 卡顿：残留的 dsh-auth-* cookie。删除是不可撤销的（登录状态会一起没），
  // 所以确认框里先把要发生的事说清楚，并提示自动备份的位置。
  "cookies-clear-preview": () => run("预览清理内容", "cookiesClear", { dryRun: true }),
  "cookies-clear": async () => {
    const info = state.cookies;
    const summary = info?.summary ?? {};
    const running = state.running.isRunning;
    if (running) {
      toast("DSH 正在运行，Chromium 独占着 cookie 文件；请先停止应用", "error");
      return;
    }
    if (
      !confirm(
        "清理残留的登录 cookie：\n\n" +
          "· 删除 Network\\Cookies 与 Network\\Cookies-journal\n" +
          (typeof summary.auth === "number" ? `· 其中有 ${summary.auth} 条 dsh-auth-*，${summary.other ?? 0} 条其它网站\n` : "") +
          "· 会先自动备份一份到 cookie-backups\n" +
          "· 所有网站的登录状态都会失效（不只是 DSH），需要重新登录\n" +
          "· 下次启动 DSH 会重新签发一个 cookie\n\n确定继续吗？",
      )
    )
      return;
    await run("清理残留 cookie", "cookiesClear", {});
  },
  "sanitize-profile": async () => {
    if (
      !confirm(
        "重置插件集：\n\n" +
          "· 把当前 Profile 的插件集恢复为 DSH 默认（dsh-base + dsh-web-app）\n" +
          "· 现有 cordis.patch.yml 会另存为 .bak 备份，不会删除\n" +
          "· 已下载的包保留在磁盘上\n\n确定继续吗？",
      )
    )
      return;
    await run("重置插件集", "sanitizeProfile");
  },
  "create-checkpoint": () => run("创建检查点", "createCheckpoint", `手动创建于 ${new Date().toLocaleString("zh-CN")}`),
  "restore-checkpoint": async (arg) => {
    if (!confirm(`恢复到检查点 ${arg}？\n\n恢复前会自动为当前状态创建一个新检查点。`)) return;
    await run(`恢复检查点 ${arg}`, "restoreCheckpoint", arg);
  },
  "delete-checkpoint": async (arg) => {
    if (!confirm(`删除检查点 ${arg}？此操作不可撤销。`)) return;
    await run(`删除检查点 ${arg}`, "deleteCheckpoint", arg);
  },
  "delete-all-checkpoints": async () => {
    const total = state.checkpoints.length;
    if (total === 0) {
      toast("当前没有检查点", "ok");
      return;
    }
    const bytes = state.checkpoints.reduce((sum, entry) => sum + (typeof entry.bytes === "number" ? entry.bytes : 0), 0);
    if (
      !confirm(
        `一键删除全部检查点：\n\n` +
          `· 将永久删除 ${total} 个槽位（约 ${formatBytes(bytes)}）\n` +
          `· 包括自动检查点与恢复前的快照，全部不可撤销\n` +
          `· 不影响 Profile 当前内容，只删除历史快照\n\n确定继续吗？`,
      )
    )
      return;
    await run("删除全部检查点", "deleteAllCheckpoints");
  },
  "export-diagnostics": () => run("正在生成诊断包", "exportDiagnostics"),

  // --- 环境备份 ----------------------------------------------------------
  "backup-export": async (arg) => {
    const withSecrets = arg === "secrets";
    const plan = state.environmentBackup?.plan;
    const size = withSecrets ? plan?.withSecretsLabel : plan?.sizeLabel;
    if (
      !confirm(
        `导出环境备份${withSecrets ? "（含凭据）" : ""}：\n\n` +
          `· Profile「${state.selectedProfile}」的清单、补丁层与锁文件\n` +
          (withSecrets
            ? "· ⚠ 凭据：.credentials.yaml、WorkBuddy 令牌、华为云 accessKey、本地网关 Key\n  该文件等同于你的账号密码，不要上传到公开位置\n"
            : "· 不含任何凭据，恢复后需要重新登录各账号\n") +
          `· 技能目录（${plan?.skillCount ?? "?"} 个）与各插件自己的设置文件\n` +
          (size === undefined ? "" : `· 预计约 ${size}\n`) +
          "\nnode_modules、会话历史、回滚快照与缓存不在包内。确定继续吗？",
      )
    )
      return;
    await run("正在导出环境备份", "backupExport", { includeSecrets: withSecrets });
  },
  "backup-choose-file": () => run("选择备份文件", "backupChooseFile"),
  "backup-preview": (arg) => run("正在读取备份", "backupPreview", arg),
  "backup-restore": async (arg) => {
    const file = arg ?? state.environmentBackup?.lastRestore?.file;
    if (typeof file !== "string" || file === "") {
      toast("请先预览要恢复的备份文件", "error");
      return;
    }
    if (
      !confirm(
        `从这个备份恢复？\n\n${file}\n\n` +
          "· 会先用备份里的内容覆盖当前的 Profile 清单、补丁层与各插件设置\n" +
          "· 技能目录同名覆盖，新增的技能会被写入\n" +
          "· 恢复前自动创建检查点，随时可以回滚\n" +
          "· 之后会用 pnpm 重新安装联网插件（需要联网，可能几分钟）\n\n" +
          "确定继续吗？",
      )
    )
      return;
    await run("正在恢复环境备份", "backupRestore", { file, localPlugins: true, reinstall: true });
  },
  "backup-delete": async (arg) => {
    if (!confirm(`删除这个备份文件？\n\n${arg}\n\n此操作不可撤销。`)) return;
    await run("删除备份", "backupDelete", arg);
  },

  "restart-button-apply": async () => {
    if (
      !confirm(
        "安装重启按钮补丁？\n\n" +
          "· 在「应用」「编辑」右侧新增「重启」按钮：刷新页面 / 重启应用与Host / 重启到恢复模式\n" +
          "· 从「应用」菜单移除前两项\n" +
          "· 两个条目按原始字节数原地改写，应用运行时安装也安全\n\n" +
          "重启 DeepSeek Harness 后生效。确定继续吗？",
      )
    )
      return;
    await run("安装重启按钮补丁", "restartButtonApply");
  },
  "restart-button-verify": () => run("校验重启按钮补丁", "restartButtonVerify"),
  "restart-button-revert": async () => {
    if (!confirm("还原重启按钮补丁？\n\n两个条目会恢复为补丁前的原始内容，「应用」菜单重新出现刷新页面 / 重启应用与Host。可以随时重新安装。确定继续吗？")) return;
    await run("还原重启按钮补丁", "restartButtonRevert");
  },

  // --- plugin updater ----------------------------------------------------
  "plugin-repair": async () => {
    const running = state.running.isRunning;
    if (running) return;
    if (
      !confirm(
        "修复插件状态：\n\n" +
          "· 清除上一次操作留下的写入锁与运行记录（仍被运行中进程持有的会保留）\n" +
          "· 让 dsh.profile.bundles 与磁盘上实际安装的插件一致\n" +
          "  （补回被宿主丢掉的条目；移除指向已不存在包的条目）\n" +
          "· 不会改动 @deepseek-ai 自带的组件，也不会替你下载任何插件\n" +
          "· 执行前会自动创建检查点\n\n确定继续吗？",
      )
    )
      return;
    await run("修复插件状态", "pluginRepair", false);
  },
  "plugin-repair-preview": () => run("预览修复内容", "pluginRepair", true),
  "plugin-install-preview": async () => {
    const input = document.getElementById("plugin-install-input");
    const spec = typeof input?.value === "string" ? input.value.trim() : "";
    if (spec === "") {
      toast("请先填入包名或 GitHub 地址", "error");
      return;
    }
    await run("预览安装", "pluginInstall", spec, true);
  },
  "plugin-install": async (arg) => {
    // Two entry points feed this: the input box (no arg) and the 重新安装 button
    // on an inconsistent row, which passes the package name as the arg. Reading
    // only the input box meant that button toasted "请先填入…" and did nothing.
    const input = document.getElementById("plugin-install-input");
    const fromInput = typeof input?.value === "string" ? input.value.trim() : "";
    const spec = typeof arg === "string" && arg.trim() !== "" ? arg.trim() : fromInput;
    if (spec === "") {
      toast("请先填入要安装的包名或 GitHub 地址", "error");
      return;
    }
    // A repository is installed as the package it publishes, so say that up
    // front instead of after pnpm has run.
    const isRepo =
      /^(?:git@|(?:git\+)?(?:https?|ssh|git):\/\/)?(?:www\.)?github\.com[/:]/iu.test(spec) || /^[^\s@/]+\/[^\s@/]+#/u.test(spec);
    if (
      !confirm(
        `安装插件：${spec}\n\n` +
          (isRepo
            ? "· 会先读取该仓库的 package.json，确认它发布的 npm 包名\n· 然后用 pnpm 从 npm 安装那个包（不是仓库源码）\n"
            : "· 会用 pnpm 安装到当前 Profile\n") +
          "· 装完校验入口文件与插件层条目\n· 执行前会自动创建检查点\n\n确定继续吗？",
      )
    )
      return;
    const response = await run(`安装 ${spec}`, "pluginInstall", spec, false);
    if (response?.ok === true && input !== null) input.value = "";
  },
  "plugin-install-market": async () => {
    if (
      !confirm(
        "安装插件市场：\n\n" +
          "· 用 pnpm 把 dshmarket 装进当前 Profile，并加入插件层\n" +
          "· 市场是应用内安装/浏览插件的入口，装好后重启 DSH 才会出现\n" +
          "· 执行前会自动创建检查点，可随时回滚\n\n确定继续吗？",
      )
    )
      return;
    await run("安装插件市场", "pluginInstallMarket", false);
  },
  "plugin-install-market-preview": () => run("预览安装插件市场", "pluginInstallMarket", true),
  "plugin-update": async (arg) => {
    const plugin = state.pluginUpdater?.rows?.find((entry) => entry.name === arg);
    const from = plugin?.version;
    if (
      !confirm(
        `升级插件：${arg}${from === undefined ? "" : `（当前 ${from}）`}\n\n` +
          "会用 pnpm 重新解析并安装最新版本，然后校验入口文件与插件层条目。\n" +
          "这是市场里「更新」失败时应当走的方式：应用已退出，不会卡在 HMR 队列上。\n" +
          "执行前会自动创建检查点。确定继续吗？",
      )
    )
      return;
    await run(`升级 ${arg}`, "pluginUpdate", arg, false);
  },
  "plugin-check": (arg) => run(`检查 ${arg}`, "pluginCheck", arg),
  // Ask npm which installed plugins have a newer published version. Read-only:
  // no checkpoint, no restart, safe while DSH is running.
  "plugin-version-check": () => run("正在检查插件更新", "pluginVersionCheck"),
  "plugin-update-all": async () => {
    const running = state.running.isRunning;
    if (running) return;
    // Only what is *still* outdated by the bytes on disk. Falling back to "every
    // registry plugin" when the list was empty meant a click could reinstall
    // packages that were already current; and a stale scan entry would reinstall
    // one that was upgraded after the scan.
    const outdated = (state.pluginVersions?.outdated ?? []).filter((entry) =>
      isNewerVersion(entry.latest, installedVersionsByName().get(entry.name) ?? entry.installed),
    );
    if (outdated.length === 0) {
      toast(state.pluginVersions?.checkedAt === undefined ? "还没有检测过更新，请先点「检测更新」" : "没有可升级的联网插件", "ok");
      return;
    }
    const names = outdated.map((entry) => entry.name);
    if (
      !confirm(
        `一键升级 ${names.length} 个联网插件？\n\n` +
          names.map((name) => `· ${name}`).join("\n") +
          "\n\n· 逐个用 pnpm 升级，一个失败不会中断其余的\n" +
          "· 本地插件（link:）会自动跳过，升级会断开你的工作副本\n" +
          "· 执行前会自动创建检查点，可随时回滚\n" +
          "· 全部串行执行，插件多时可能需要几分钟\n\n确定继续吗？",
      )
    )
      return;
    await run("正在升级全部插件", "pluginUpdateAll", { names });
  },
  "self-update-check": () => run("正在检查更新", "selfUpdateCheck"),
  "self-update-apply": async () => {
    const info = state.selfUpdate?.lastCheck;
    const behind = info?.behind ?? 0;
    if (
      !confirm(
        "更新恢复器到最新版本？\n\n" +
          (behind > 0 ? `· 落后远端 ${behind} 个提交\n` : "") +
          (info?.upstreamVersion === undefined ? "" : `· 远端版本 v${info.upstreamVersion}（当前 v${state.selfUpdate?.version ?? "?"}）\n`) +
          "· 只做快进合并：有未提交的改动、或本地有自己的提交时会拒绝执行\n" +
          "· 更新完成后需要退出并重新启动恢复器\n\n确定继续吗？",
      )
    )
      return;
    await run("正在更新恢复器", "selfUpdateApply");
  },

  // --- 收录插件 ----------------------------------------------------------
  "awesome-choose-repo": () => run("选择插件仓库目录", "awesomeChooseDir", "repo"),
  "awesome-choose-list": () => run("选择列表仓库克隆", "awesomeChooseDir", "list"),
  "awesome-forget-repo": () => run("清除插件仓库路径", "awesomeForgetDir", "repo"),
  "awesome-forget-list": () => run("清除列表仓库路径", "awesomeForgetDir", "list"),
  "awesome-check": async () => {
    const dirInput = document.getElementById("awesome-repo-input");
    const dir = typeof dirInput?.value === "string" && dirInput.value.trim() !== "" ? dirInput.value.trim() : state.awesome?.repoDir;
    if (typeof dir !== "string" || dir.trim() === "") {
      toast("请先指定要收录的插件仓库目录", "error");
      return;
    }
    // A directory typed into the box but never confirmed still needs to reach
    // the backend, so it is set first and validated there.
    if (dir !== state.awesome?.repoDir) {
      const set = await api.awesomeSetDir("repo", dir);
      if (set?.ok === false) {
        toast(set.error ?? "目录无效", "error");
        return;
      }
      absorb(set);
    }
    // Every field is re-read from the panel, so the check always describes what
    // is on screen rather than a stale last result.
    const options = {
      dir: dir.trim(),
      repo: valueOf("awesome-ref-input"),
      category: valueOf("awesome-category-input"),
      descriptionEn: valueOf("awesome-en-input"),
      descriptionZh: valueOf("awesome-zh-input"),
      icon: valueOf("awesome-icon-input"),
      tarball: valueOf("awesome-tarball-input"),
      ref: valueOf("awesome-ref-branch-input"),
    };
    const response = await run("检查收录条件", "awesomeCheck", options);
    if (response?.awesome?.ok === false) toast(`检查未通过：${response.awesome.counts.fail} 项必须修正`, "error");
  },
  "awesome-copy-fixes": async (arg) => {
    const check = state.awesome?.lastCheck;
    const fails = (check?.findings ?? []).filter((item) => item.level === "fail");
    if (fails.length === 0) {
      toast("没有必须修正的项目", "ok");
      return;
    }
    // The engine built both payloads with the check, so the copy always matches
    // the findings on screen.
    const text = arg === "list" ? check.fixesText?.list : check.fixesText?.prompt;
    if (typeof text !== "string" || text === "") {
      toast("没有可复制的内容", "error");
      return;
    }
    await copyText(text, arg === "list" ? `已复制 ${fails.length} 项问题清单` : "已复制给 AI 的修改说明");
  },
  "awesome-use-draft": async () => {
    const draft = state.awesome?.lastCheck?.manifest?.description;
    const input = document.getElementById("awesome-en-input");
    if (typeof draft !== "string" || draft.trim() === "" || input === null) {
      toast("package.json 里没有可用的描述", "error");
      return;
    }
    // Collapse to one line and add the period the list requires.
    const single = draft.replace(/\s+/gu, " ").trim();
    input.value = /[.!?。！？]$/u.test(single) ? single : `${single}.`;
    input.focus();
    toast("已填入，请确认它真的描述了功能后再检查", "ok");
  },
  "awesome-copy": async () => {
    const yaml = state.awesome?.lastCheck?.yaml;
    if (typeof yaml !== "string") {
      toast("还没有生成条目", "error");
      return;
    }
    await copyText(yaml, "条目 YAML 已复制");
  },
  "awesome-copy-pr": async () => {
    const body = state.awesome?.lastCheck?.prBody;
    if (typeof body !== "string") {
      toast("还没有生成 PR 说明", "error");
      return;
    }
    await copyText(body, "PR 说明已复制");
  },
  "awesome-write": async () => {
    const check = state.awesome?.lastCheck;
    if (check?.ok !== true) {
      toast("检查未通过，不能写入", "error");
      return;
    }
    if (!confirm(`把条目写入列表克隆？\n\n文件：data/plugins/${check.fileName}\n\n只会新增或更新这一个文件，不会碰别人的条目。`)) return;
    await run("写入条目", "awesomeWrite", {});
  },
  "awesome-open-contributing": () => run("打开 contributing.md", "openExternal", state.awesome?.contributingUrl),
  "awesome-open-new": () => {
    const file = state.awesome?.lastCheck?.fileName;
    const base = state.awesome?.newFileUrl;
    if (typeof base !== "string") return;
    return run("打开 GitHub", "openExternal", file === undefined ? base : `${base}?filename=${encodeURIComponent(file)}`);
  },

  "choose-target": () => run("选择安装位置", "chooseTarget"),
  "choose-target-exe": () => run("选择应用主程序", "chooseTarget", "exe"),
  "forget-target": async (arg) => {
    if (!confirm(`移除手动指定的安装位置？\n\n${arg}\n\n移除后仍可通过「已发现的安装」或重新手动选择找回。确定继续吗？`)) return;
    await run("移除手动指定的安装", "forgetTarget", arg);
  },
  launch: (arg) => run(arg === "safe" ? "以安全模式启动" : "启动应用", "launchTarget", { mode: arg }),
  stop: () => run("停止应用", "stopTarget"),
  restart: (arg) => {
    if (!confirm(`重启目标应用${arg === "safe" ? "（安全模式）" : ""}？正在运行的会话会被关闭。`)) return;
    return run(arg === "safe" ? "以安全模式重启" : "重启应用", "restartTarget", { mode: arg });
  },
  quit: async () => {
    if (!confirm("退出 DSH 恢复器？")) return;
    await api.quit();
  },
};

const SELECTS = {
  target: (value) => run("切换目标应用", "setTarget", value),
};

// --- render ---------------------------------------------------------------

function render() {
  if (state === undefined) return;
  renderTitle();
  renderReason();
  renderTabs();
  renderPanels();
  renderFooter();
}

function renderTitle() {
  const hint = document.getElementById("title-hint");
  if (hint !== null) {
    hint.textContent = `v${state.console.version} · Electron ${state.console.electron} · ${state.console.platform}`;
  }
}

// Electron reports a process per GPU/renderer/utility child too; the main
// process (the one without `--type=`) is what the user should see.
function runningPidText(running) {
  const main = Array.isArray(running?.mainPids) && running.mainPids.length > 0 ? running.mainPids : running?.pids;
  return (main ?? []).join(", ");
}

function renderReason() {
  const host = document.getElementById("reason");
  if (host === null) return;
  const running = state.running.isRunning;
  clear(host).append(
    el("div", { class: "reason__row" }, [
      el("span", { class: "card__icon", text: "ⓘ" }),
      el("h2", { class: "reason__title", text: "当前状态" }),
      chip(state.selected?.label ?? "未找到目标应用", state.selected === undefined ? "danger" : undefined),
      state.selected?.appVersion === undefined ? undefined : chip(`v${state.selected.appVersion}`),
      chip(`Profile: ${state.selectedProfile}`, "mono"),
      chip(running ? `运行中（PID ${runningPidText(state.running)}）` : "未运行", running ? "ok" : "warn"),
    ]),
    el("p", { class: "reason__state", text: `数据目录：${state.home.path}` }),
    el("p", {
      class: "reason__note",
      text: `恢复器独立于 DSH 运行时运行，不加载任何插件；改动 Profile 前必须先停止应用（退出流程会重写 Profile）。数据目录来源：${state.home.sourceLabel}。`,
    }),
  );
}

function renderTabs() {
  const host = document.getElementById("tabs");
  if (host === null) return;
  clear(host);
  for (const tab of TABS) {
    const badge = tab.badge?.(state);
    host.append(
      el(
        "button",
        {
          class: "tab",
          type: "button",
          role: "tab",
          "aria-selected": tab.id === activeTab ? "true" : "false",
          dataset: { action: "tab", arg: tab.id },
        },
        [el("span", { text: tab.label }), badge === undefined || badge === 0 ? undefined : el("span", { class: "tab__badge", text: String(badge) })],
      ),
    );
  }
}

function renderPanels() {
  const host = document.getElementById("panels");
  if (host === null) return;
  clear(host);
  host.append(panel("quick", renderQuick()));
  host.append(panel("plugins", renderPlugins()));
  host.append(panel("awesome", renderAwesome()));
  host.append(panel("checkpoints", renderCheckpoints()));
  host.append(panel("restart", renderRestartButton()));
  host.append(panel("backup", renderBackup()));
  host.append(panel("data", renderData()));
  host.append(panel("diagnostics", renderDiagnostics()));
}

function panel(id, nodes) {
  return el("section", { class: "panel", dataset: { panel: id, active: id === activeTab ? "true" : "false" } }, nodes);
}

// --- panel: quick recovery ------------------------------------------------

function renderQuick() {
  const running = state.running.isRunning;
  const source = state.selected?.exe;

  const nodes = [
    hint("选择适合当前问题的恢复方式。不确定原因时，可先尝试安全模式；如果已有故障线索，也可以直接管理插件、重置插件集或恢复检查点。"),
    // 重启按钮: DSH replaces app.asar wholesale on every official update, so the
    // restart-button patch disappears each time. It used to live only in its
    // own tab; putting it first on the panel people open after an update makes
    // "加回重启按钮" one click (the backend rebuilds a stale payload for the
    // current build automatically).
    restartButtonQuickCard(running),
    card({
      icon: "🛡",
      title: "安全模式",
      desc: "使用临时数据目录启动，暂不读取原有插件、设置、会话和工作区记录。原有数据会保留；临时目录位于恢复器的 .safemode 下，可随时删除。",
      tags: state.safeModeHomes.length === 0 ? undefined : [chip(`已有 ${state.safeModeHomes.length} 个临时目录`, "warn")],
      actions: [
        running
          ? button("以安全模式重启", "restart", "safe", { className: "btn--primary" })
          : button("以安全模式启动", "launch", "safe", { className: "btn--primary" }),
        running ? button("正常运行重启", "restart", "normal") : button("正常启动", "launch", "normal"),
        state.safeModeHomes.length === 0
          ? undefined
          : button("显示临时目录", "show-item", state.safeModeHomes[state.safeModeHomes.length - 1].dir),
      ],
    }),
    // The「插件管理」summary card that used to sit here is gone: it only
    // repeated numbers the 插件管理 tab already shows in its own header, behind
    // one extra click. Plugin work starts from the tab bar.
    card({
      icon: "⚡",
      title: "重置插件集",
      desc: "把当前 Profile 的插件集恢复为 DSH 默认（dsh-base + dsh-web-app），并把 cordis.patch.yml 另存为 .bak 备份。已下载的包保留在磁盘上，可重新启用。",
      actions: [
        button("重置插件集", "sanitize-profile", undefined, { className: "btn--danger", disabled: running }),
      ],
    }),
    cookieCard(running),
  ];

  if (source === undefined) {
    nodes.unshift(
      card({
        title: "未找到目标应用",
        danger: true,
        desc: "恢复器没有在已知安装位置找到 DeepSeek Harness 或 DSH Desktop。可以直接选择安装目录或应用主程序，恢复器会把该位置记住。",
        actions: [
          button("选择安装目录…", "choose-target", undefined, { className: "btn--primary" }),
          button("选择应用主程序…", "choose-target-exe"),
          button("打开恢复器配置", "open-path", state.config.file),
        ],
      }),
    );
  }

  return nodes;
}

/**
 * 快速恢复面板上的「重启按钮」卡。
 *
 * 三种状态各说一句话：已装且当前运行的 DSH 是在安装之后启动的（已生效）、
 * 已装但运行中的实例更早（待重启生效）、没装（更新后被清掉或从未安装，给
 * 「加入重启按钮」）。是否生效用安装时间与进程启动时间比较得出，所以不会在
 * 装好后仍含糊地说「重启后生效」。
 */
function restartButtonQuickCard(running) {
  const patch = state.restartButton;
  if (patch === undefined) return undefined;
  const details = button("查看详情", "tab", "restart", { className: "btn--ghost" });
  if (patch.available !== true) {
    return card({
      icon: "🔁",
      title: "重启按钮",
      desc: `读不到重启按钮补丁的状态：${patch.reason ?? "原因未知"}`,
      tags: [chip("不可用", "warn")],
      actions: [details],
    });
  }
  if (patch.installed === true) {
    const installedAt = Date.parse(patch.installedAt ?? "");
    const startedAt = Date.parse(state.running?.started ?? "");
    const needsRestart = running === true && Number.isFinite(installedAt) && Number.isFinite(startedAt) && startedAt < installedAt;
    return card({
      icon: "🔁",
      title: "重启按钮",
      desc: needsRestart
        ? "补丁已加入，但当前运行中的 DeepSeek Harness 是在安装之前启动的：重启一次后，「应用」「编辑」右侧就会出现「重启」按钮。"
        : running === true
          ? "补丁已加入，当前运行的 DeepSeek Harness 已带「重启」按钮。"
          : "补丁已加入。启动 DeepSeek Harness 后，「应用」「编辑」右侧会出现「重启」按钮。",
      tags: [chip("已安装", "ok"), needsRestart ? chip("待重启生效", "warn") : undefined],
      actions: [
        needsRestart ? button("重启 DSH 使其生效", "restart", "normal", { className: "btn--primary" }) : undefined,
        details,
      ],
    });
  }
  const stale = patch.entries.some((entry) => entry.verdict === "stale" || entry.hasStaleBackup === true);
  const unknown = patch.entries.some((entry) => entry.verdict === "unknown");
  return card({
    icon: "🔁",
    title: "重启按钮",
    desc: stale
      ? "DeepSeek Harness 更新后 app.asar 被整包替换，重启按钮补丁被清掉了。点「加入重启按钮」即可按当前版本重新装回；安装不改变条目长度，应用运行时也能安全执行。"
      : unknown
        ? "两个条目的内容既不是补丁载荷也不是原始备份。可以直接重新安装覆盖，或先到「重启按钮」页签校验内容。"
        : "给 DeepSeek Harness 的「应用」「编辑」右侧加一个「重启」按钮：刷新页面 / 重启应用与Host / 重启到恢复模式。",
    tags: [chip(stale ? "更新后失效" : unknown ? "内容未知" : "未安装", "warn")],
    actions: [
      button("加入重启按钮", "restart-button-apply", undefined, { className: "btn--primary" }),
      details,
    ],
  });
}

/**
 * 卡顿：残留的 `dsh-auth-*` cookie。
 *
 * The defect is three correct-looking decisions stacking up: the port must be
 * random (right), the cookie name is `sha256(authority)` where the authority
 * includes that port (so every port gets a distinct name), and the jar is keyed
 * by host `127.0.0.1` with `Path=/` — no port in the scope — with a 30-day
 * lifetime. Nothing ever removes an old one, so the jar grows once per launch
 * for a month. The symptom is slow degradation, not an error, which is exactly
 * why it needs a visible number instead of a mysterious tip.
 *
 * The card leads with the count because that is the only actionable fact: a
 * handful of stale entries is harmless, hundreds is the bug.
 */
function cookieCard(running) {
  const info = state.cookies;
  if (info === undefined) return undefined;

  if (info.available !== true) {
    return card({
      icon: "🍪",
      title: "残留的登录 cookie",
      desc: info.reason ?? "没有找到 DSH 桌面端的 cookie 文件。",
      actions: [button("刷新", "refresh", undefined, { className: "btn--ghost" })],
      actionsEnd: true,
    });
  }

  const summary = info.summary ?? {};
  const readable = info.readable === true;
  const unlocked = running !== true && info.available === true;
  const unreadable = (info.jars ?? []).filter((jar) => jar.readable !== true);

  // A running app locks the database, so the count is unavailable — say so
  // instead of printing a confident zero.
  const headline = readable
    ? `${summary.auth ?? 0} 条 dsh-auth-* cookie${typeof summary.bytes === "number" ? ` · ${formatBytes(summary.bytes)}` : ""}`
    : running
      ? "DSH 正在运行，cookie 文件被独占，暂时读不到条目"
      : "cookie 文件读不出来，见下方原因";

  const entryRows = [];
  for (const jar of info.jars ?? []) {
    for (const entry of jar.rows ?? []) {
      entryRows.push(
        row({
          name: entry.name,
          mono: true,
          muted: entry.expired === true,
          sub: joinSub(entry.host, entry.path, entry.expiresLabel, jar.dir),
          side: [entry.expired === true ? chip("已过期", "warn") : chip("未过期", "ok")],
        }),
      );
    }
  }

  const reason = unreadable[0]?.reason ?? "原因未知";
  const body = readable
    ? [
        metrics([
          ["dsh-auth-* 条目", String(summary.auth ?? 0)],
          ["其中已过期", String(summary.expired ?? 0)],
          ["其它网站的 cookie", String(summary.other ?? 0)],
          ["cookie 文件", formatBytes(summary.bytes)],
        ]),
        entryRows.length === 0 ? empty("这个 cookie 库里没有 dsh-auth-* 条目，不需要清理。") : list(entryRows.slice(0, 40)),
        entryRows.length > 40 ? hint(`只列出前 40 条，实际共 ${entryRows.length} 条；清理会作用于整个文件。`) : undefined,
      ]
    : [
        hint(
          `读不到 cookie 内容：${reason.replace(/[。.]$/u, "")}。` +
            "删除不依赖读取，可以在应用停止后直接清掉整个 cookie 文件。",
        ),
        list(
          (info.jars ?? []).map((jar) =>
            row({
              name: "Cookies",
              mono: true,
              sub: joinSub(jar.file, jar.exists === true ? undefined : "文件不存在", jar.reason),
              side: [jar.exists === true ? chip(jar.sizeLabel ?? formatBytes(jar.bytes), "mono") : chip("缺失", "warn")],
            }),
          ),
        ),
      ];

  return card({
    icon: "🍪",
    title: "残留的登录 cookie",
    desc:
      "DSH 桌面端每次启动随机分配端口，而登录 cookie 的名字里带着端口、" +
      "作用域却只按主机算（127.0.0.1，不含端口），有效期又是 30 天。" +
      "三者叠加，每启动一次就多一条不会被清理的 dsh-auth-* cookie，累积到一定数量后应用会越来越慢。" +
      "清理只删这一个 cookie 库文件与它的 journal，不动数据目录里的任何其它内容。",
    tags: [
      chip(headline, readable && (summary.auth ?? 0) > 0 ? "warn" : undefined),
      readable && (summary.other ?? 0) > 0 ? chip(`会一并清掉 ${summary.other} 条其它网站的 cookie`, "danger") : undefined,
    ].filter(Boolean),
    body,
    actions: [
      button("清理残留 cookie", "cookies-clear", undefined, {
        className: "btn--danger",
        disabled: running || info.available !== true,
        title: running ? "DSH 正在运行，Chromium 独占着这个文件；请先停止应用" : "删除 Cookies 与 Cookies-journal（删除前自动备份一份）",
      }),
      // Preview only reports file paths and sizes, which it already has even when
      // the contents cannot be read — so it stays available in exactly the state
      // where the destructive button is not.
      button("预览清理内容", "cookies-clear-preview", undefined, {
        className: "btn--ghost",
        disabled: unlocked !== true || info.available !== true,
      }),
      running ? button("停止 DSH", "stop", undefined, { className: "btn--ghost" }) : undefined,
      info.backupDir === undefined ? undefined : button("打开备份目录", "open-path", info.backupDir),
    ].filter(Boolean),
  });
}


// --- panel: plugins (management + updates on one page) --------------------

/**
 * Everything about the profile's plugins, in one tab.
 *
 * This used to be two tabs: 插件管理 (enable / disable / uninstall / open) and
 * 插件更新 (pnpm install / upgrade / repair). They rendered the *same* package
 * list from two different backends — `profile.listPlugins` and
 * `plugin-updater.inspectProfile` — with different names for the same facts
 * (`enabled`/`inBundles`, `source`/`origin`), so the reader had to translate
 * between two views of one thing. The row below merges them by package name:
 * identity, grouping and the open target come from the profile reader, while
 * problems and upgradability come from the updater.
 *
 * The update half exists because of two host-side defects: the in-app updater
 * can stall on `hmr.runExclusive()` after pnpm already deleted the package, and
 * `dshmarket` refuses to update itself. Both disappear when the package change
 * happens while the app is stopped, which is what this console arranges.
 */
function renderPlugins() {
  const detail = state.selectedProfileDetail;
  if (detail === undefined || detail.exists !== true) {
    return [hint(`Profile「${state.selectedProfile}」的目录不存在：${detail?.dir ?? state.home.profilesDir}`)];
  }

  const running = state.running.isRunning;
  const info = state.pluginUpdater;
  const updaterReady = info !== undefined && info.available === true;
  const updaterRows = updaterReady ? (info.rows ?? []) : [];
  const updaterByName = new Map(updaterRows.map((entry) => [entry.name, entry]));

  // Registry-scan verdict by package name, so a row can show 「0.5.32 → 0.5.34」
  // inline. The scan result also covers packages that could not be looked up and
  // ones already newer than the registry — only `outdated` rows get the arrow.
  const versionByName = new Map();
  for (const entry of state.pluginVersions?.rows ?? []) {
    versionByName.set(entry.name, entry);
  }

  const plugins = detail.plugins;
  const bundles = plugins.filter((plugin) => plugin.bundle === true);
  const others = plugins.filter((plugin) => plugin.bundle !== true);
  const allEnabled = bundles.every((plugin) => plugin.enabled === true);
  const offCount = bundles.filter((plugin) => plugin.enabled !== true).length;
  const patchDisabledCount = (detail.patchEntries ?? []).filter((entry) => entry.disabled === true).length;

  // Split by where the plugin came from. A plugin linked from a working copy
  // is edited locally and lives in some folder the user cares about; a plugin
  // pulled from a registry has no meaningful folder, only a project page.
  // Built-ins ship inside the application, so they are neither.
  const localPlugins = bundles.filter((plugin) => plugin.source === "local");
  const registryPlugins = bundles.filter((plugin) => plugin.source === "registry");
  const builtinPlugins = bundles.filter((plugin) => plugin.source === "builtin" || plugin.source === undefined);
  const enabledCount = bundles.filter((plugin) => plugin.enabled === true).length;
  // Compatibility of what is installed now, judged against the running DSH by
  // the backend. Exempted rows are reported separately: the user already said
  // yes to that risk, so they must not be counted as work left to do.
  // Built-ins are never rendered as rows (they cannot be acted on), so counting
  // them would make the headline disagree with the list below it.
  const listed = plugins.filter((plugin) => plugin.source !== "builtin");
  const incompatibleRows = listed.filter((plugin) => plugin.compatibility !== undefined && plugin.compatibility.exempted !== true);
  const exemptedRows = listed.filter((plugin) => plugin.compatibility?.exempted === true);
  const runtimeVersion = detail.compatibility?.runtimeVersion ?? state.compatibility?.runtimeVersion;

  const stuck = info?.diagnose?.stuck ?? [];
  const notes = info?.diagnose?.notes ?? [];
  const stale = info?.stale ?? [];
  const inconsistent = info?.inconsistent ?? [];
  const risks = info?.risks ?? [];
  const problemCount = stuck.length + stale.length + inconsistent.length;

  // Registry-update state. `pluginVersions` is the cached result of the last
  // scan (the backend never scans inside `gather()` because that would open a
  // socket on every render), so an unscanned profile reports "还没检查".
  const versions = state.pluginVersions;
  // Recount against what is installed now rather than trusting the cached flag,
  // so the badge and the button cannot advertise an upgrade that already landed.
  const installedByName = installedVersionsByName();
  const outdatedRows = (versions?.outdated ?? []).filter((entry) =>
    isNewerVersion(entry.latest, installedByName.get(entry.name) ?? entry.installed),
  );
  const outdatedCount = outdatedRows.length;
  // Packages the registry could not answer for. Kept visible on their own because
  // "查不到" must never be read as "已是最新".
  const failedVersions = versions?.failed ?? [];
  const scanned = versions?.checkedAt !== undefined;
  const checkingVersions = busy && busyLabel.includes("检查插件更新");
  const upgradingAll = busy && busyLabel.includes("升级全部");
  const versionCheckLabel = checkingVersions ? "正在检查…" : scanned ? "重新检测更新" : "检测更新";
  const updateAllLabel = upgradingAll ? "正在升级…" : outdatedCount > 0 ? `一键升级（${outdatedCount}）` : "一键升级";

  const nodes = [
    panelBar(
      `已启用 ${enabledCount} / ${bundles.length} 个插件 · 本地 ${localPlugins.length} · 联网 ${registryPlugins.length}` +
        (builtinPlugins.length > 0 ? ` · 内置 ${builtinPlugins.length}（未列出）` : "") +
        (patchDisabledCount > 0 ? ` · 补丁层禁用 ${patchDisabledCount} 条` : "") +
        (incompatibleRows.length > 0 ? ` · ${incompatibleRows.length} 个不兼容` : "") +
        (exemptedRows.length > 0 ? ` · ${exemptedRows.length} 个已豁免` : "") +
        (problemCount > 0 ? ` · ${problemCount} 处需要处理` : ""),
      [
        button("一键启用全部插件", "enable-all-bundles", undefined, {
          className: "btn--primary",
          disabled: running || (allEnabled && patchDisabledCount === 0),
          title: running
            ? "目标应用正在运行，请先停止或重启应用"
            : allEnabled && patchDisabledCount > 0
              ? `插件层已全启用，但 cordis.patch.yml 里还有 ${patchDisabledCount} 条 disabled: true`
              : allEnabled
                ? "所有插件都已启用"
                : `把另外 ${offCount} 个可加载的插件一次性加入插件层`,
        }),
        button("修复插件状态", "plugin-repair", undefined, {
          disabled: running || updaterReady !== true,
          title: running
            ? "目标应用正在运行，请先停止或退出应用"
            : updaterReady !== true
              ? "插件更新数据尚未读取，请点「刷新」"
              : "清理僵死的写入锁与运行记录，并让插件层与磁盘保持一致",
        }),
        button("预览修复内容", "plugin-repair-preview", undefined, {
          className: "btn--ghost",
          disabled: updaterReady !== true,
        }),
        button(versionCheckLabel, "plugin-version-check", undefined, {
          className: "btn--ghost",
          disabled: checkingVersions,
          title: "向 npm registry 查询每个联网插件的最新发布版本（只读，不需要停止应用）",
        }),
        button(updateAllLabel, "plugin-update-all", undefined, {
          className: outdatedCount > 0 ? "btn--primary" : undefined,
          disabled: running || updaterReady !== true || upgradingAll,
          title: running
            ? "目标应用正在运行，请先停止"
            : outdatedCount === 0
              ? "还没有可升级的插件：先点「检测更新」"
              : `逐个升级这 ${outdatedCount} 个有更新的联网插件`,
        }),
        button("刷新", "refresh", undefined, { className: "btn--ghost" }),
      ],
    ),
    hint(
      "一页管全部插件：把插件加入或移出插件层（启用 / 禁用）、卸载到隔离区、打开它的目录或主页，以及装卸和升级（直接对 Profile 跑 pnpm）。" +
        "改动前会自动创建检查点，可随时回滚。" +
        (running ? " 目标应用正在运行，写入类操作已暂时禁用。" : ""),
    ),
    incompatibleRows.length > 0
      ? hint(
          `「不兼容」表示${runtimeVersion === undefined ? "当前 DSH 版本" : `当前 DSH ${runtimeVersion}`}会拒绝这些插件：` +
            "列在插件层里的会在启动时被静默跳过（面板仍显示已启用），其它插件行会在组合时被禁用。" +
            "升级到声明了该版本的插件、或让作者放宽 engines.dsh，才是解决办法；" +
            "在 profile 的 compatibility.json 里登记精确版本豁免会让 DSH 放行，但风险由你自己承担。",
        )
      : undefined,
    running
      ? card({
          danger: true,
          title: "请先退出 DSH",
          desc: `应用正在运行（PID ${runningPidText(state.running)}）。请用下方「停止」或直接退出 DSH（含托盘图标），然后刷新本页。运行中写入会被应用退出流程覆盖。`,
        })
      : undefined,
  ];

  if (updaterReady !== true) {
    nodes.push(
      hint(
        `无法读取这个 Profile 的插件更新数据，安装 / 升级 / 修复暂时不可用：${info?.reason ?? "状态中没有插件更新信息"}。` +
          "上面的插件列表仍然可用。",
      ),
    );
  }

  // --- what went wrong last time ------------------------------------------
  // Only the update half knows this: the market's own log and the lock files it
  // leaves behind. Shown before the list because it is why someone opened the
  // page in the first place.
  if (stuck.length > 0) {
    nodes.push(
      card({
        title: "上次操作卡住了",
        desc: "这些操作只有开始、没有结果。若 pnpm 日志已经写完，说明卡点在 pnpm 之后的宿主重组，而不是包管理器。",
        tags: [chip(`${stuck.length} 项`, "warn")],
        body: list(
          stuck.map((entry) =>
            row({
              name: entry.name,
              mono: true,
              sub: joinSub(
                entry.at === undefined ? undefined : new Date(entry.at).toLocaleString("zh-CN"),
                entry.event,
                entry.pnpmFinished ? "pnpm 已完成" : "pnpm 未确认完成",
                entry.logDir,
              ),
              side: [
                chip(entry.pnpmFinished ? "卡在 HMR" : "原因待定", entry.pnpmFinished ? "warn" : undefined),
                button("重新升级到最新", "plugin-update", entry.name, { className: "btn--primary", disabled: running }),
              ],
            }),
          ),
        ),
      }),
    );
  }

  if (stale.length > 0) {
    nodes.push(
      card({
        title: "残留的锁与运行记录",
        desc: "上一次操作留下的写入锁或运行记录会挡住市场后续的所有操作。修复会清掉它们（仍在运行的进程持有的会保留）。",
        body: list(
          stale.map((item) =>
            row({
              name: item.label ?? item.kind,
              sub: joinSub(item.path, item.pid === undefined ? undefined : `PID ${item.pid}`, item.alive ? "进程仍在运行" : "进程已退出"),
              side: [chip(item.alive ? "保留" : "可清除", item.alive ? "warn" : "ok")],
            }),
          ),
        ),
      }),
    );
  }

  if (inconsistent.length > 0) {
    nodes.push(
      card({
        title: "不一致的插件",
        desc: "这些问题会让下一次启动组不起插件，或在重启后发现「插件不见了」。",
        tags: [chip(`${inconsistent.length} 个`, "warn")],
        body: list(
          inconsistent.map((entry) =>
            row({
              name: entry.name,
              mono: true,
              sub: entry.problems.join("；"),
              side: [
                button("重新安装", "plugin-install", entry.name, { disabled: running }),
                button("检查", "plugin-check", entry.name, { className: "btn--ghost" }),
              ],
            }),
          ),
        ),
      }),
    );
  }

  // --- the plugins themselves ---------------------------------------------
  //
  // 内置组件 are not shown. They ship inside the application, cannot be
  // toggled or uninstalled, and every profile always has the same two — listing
  // them pushed the plugins the user can actually act on below the fold.
  // Their count stays in the summary bar so nothing looks hidden.
  //
  // Within each group, disabled rows sink to the bottom: the enabled ones are
  // what the page is for, and a long list otherwise buries them among plugins
  // the user already turned off.
  const byEnabledThenName = (left, right) => {
    const leftOff = left.enabled === true ? 0 : 1;
    const rightOff = right.enabled === true ? 0 : 1;
    if (leftOff !== rightOff) return leftOff - rightOff;
    return left.name.localeCompare(right.name, "en");
  };

  if (bundles.length === 0) {
    nodes.push(card({ title: "插件", desc: `Profile ${detail.name} · 清单 ${detail.manifestPath}`, body: empty("这个 Profile 还没有启用任何插件。") }));
  }

  if (localPlugins.length > 0) {
    const sorted = [...localPlugins].sort(byEnabledThenName);
    const offCountLocal = sorted.filter((plugin) => plugin.enabled !== true).length;
    nodes.push(
      card({
        title: `本地插件（${localPlugins.length}）`,
        icon: "📁",
        desc:
          "用 link: / 符号链接指向本机工作副本的插件，代码在它自己的文件夹里。「打开文件夹」定位到那本目录，改代码立即生效。这里不提供升级 —— pnpm 升级会把这个链接换成 registry 下载的副本，你的工作副本就被断开了。" +
          (offCountLocal > 0 ? ` 已禁用的 ${offCountLocal} 个排在最后。` : ""),
        tags: [chip(`${localPlugins.length} 个`, "ok")],
        body: list(sorted.map((plugin) => pluginRow(plugin, updaterByName.get(plugin.name), running, versionByName.get(plugin.name)))),
      }),
    );
  }

  if (registryPlugins.length > 0) {
    const sorted = [...registryPlugins].sort(byEnabledThenName);
    const noHome = registryPlugins.filter((plugin) => typeof plugin.homepage !== "string").length;
    const offCountRegistry = sorted.filter((plugin) => plugin.enabled !== true).length;
    nodes.push(
      card({
        title: `联网插件（${registryPlugins.length}）`,
        icon: "🌐",
        desc:
          `从 npm 安装进 Profile 的插件：「打开官网」打开项目主页，「升级」用 pnpm 重新解析最新版本（包括固定版本号的那些），装完再校验入口文件与插件层条目。${registryPlugins.length} 个` +
          (noHome > 0 ? `，其中 ${noHome} 个没有声明 homepage / repository，无法打开主页` : "") +
          (offCountRegistry > 0 ? `；已禁用的 ${offCountRegistry} 个排在最后。` : "。"),
        tags: [chip(`${registryPlugins.length} 个`)],
        body: list(sorted.map((plugin) => pluginRow(plugin, updaterByName.get(plugin.name), running, versionByName.get(plugin.name)))),
      }),
    );
  }

  if (others.length > 0) {
    nodes.push(
      card({
        title: "其他依赖",
        desc: "这些包不是插件组合包（未声明 dsh.bundle.patch），无法作为插件层启停，只列出以便确认安装状态。",
        body: list(
          others.map((plugin) =>
            row({
              name: plugin.name,
              mono: true,
              muted: true,
              sub: joinSub(
                plugin.categoryLabel,
                plugin.version,
                plugin.installedLocal === true ? undefined : "未安装在本地",
                plugin.source === "local" ? plugin.sourcePath ?? plugin.spec : undefined,
              ),
              warn: plugin.compatibility === undefined ? undefined : plugin.compatibility.reason,
              side: [
                plugin.source === "local" ? chip("本地", "ok") : undefined,
                plugin.compatibility === undefined
                  ? undefined
                  : chip(plugin.compatibility.exempted === true ? "不兼容·已豁免" : "不兼容", plugin.compatibility.exempted === true ? "warn" : "danger"),
                chip(plugin.enabled === true ? "在插件层中" : "未启用", plugin.enabled === true ? "ok" : undefined),
              ],
            }),
          ),
        ),
      }),
    );
  }

  if (detail.removed.length > 0) {
    nodes.push(
      card({
        title: "隔离区",
        desc: "已卸载的包保存在 Profile 内的 .dsh-recovery/removed 下。还原会把包目录与依赖声明一起写回 Profile。",
        body: list(
          detail.removed.map((entry) =>
            row({
              name: entry.name ?? entry.id,
              mono: true,
              sub: joinSub(entry.version, entry.removedAt === undefined ? undefined : new Date(entry.removedAt).toLocaleString("zh-CN"), entry.id),
              side: [button("还原", "restore-removed", entry.id), button("永久删除", "discard-removed", entry.id, { className: "btn--danger" })],
            }),
          ),
        ),
      }),
    );
  }

  // --- registry versions ---------------------------------------------------
  // No separate card: the version jump is rendered on each plugin row, next to
  // the version it upgrades from. What is left here is the one thing a row
  // cannot say by itself — that the scan could not reach some packages. Those
  // are NOT "up to date", and silently dropping them would be the worst possible
  // reading of a failed check.
  if (updaterReady && scanned && failedVersions.length > 0) {
    nodes.push(
      card({
        title: `插件更新：${failedVersions.length} 个包查不到版本`,
        desc:
          `registry 没有返回这些包的信息（网络问题、私有包，或这个 Profile 用了不同的 registry）。` +
          "它们**没有**被算作「已是最新」，也不在「一键升级」的范围内。" +
          (versions?.registry === undefined ? "" : ` 本次查询的 registry：${versions.registry}`) +
          (versions?.checkedAt === undefined ? "" : `，时间：${new Date(versions.checkedAt).toLocaleString("zh-CN")}`) +
          "。",
        tags: [chip(`${failedVersions.length} 个`, "danger")],
        body: list(
          failedVersions.map((entry) =>
            row({
              name: entry.name,
              mono: true,
              muted: true,
              sub: joinSub(entry.installed, entry.error),
            }),
          ),
        ),
      }),
    );
  }

  // --- the market itself: install it, or update it -------------------------
  // Two different situations, one card. A profile without the market has no
  // in-app entry to install it (the market IS the install entry), so the
  // console is the only place that can put it there; a profile with the market
  // cannot update it from inside either. Which button shows is decided by
  // `market.installed`, never by guessing from the row list.
  if (updaterReady) {
    const market = info.market ?? { name: "dshmarket", installed: false };
    nodes.push(
      card({
        icon: "🛒",
        title: market.installed ? "更新插件市场本身" : "安装插件市场",
        desc: market.installed
          ? "桌面端的市场不能在自己发起的请求里更新自己（会先把市场从运行中的组合里摘掉，补装那一步就执行不到了），应用内也没有更新入口。这一项只能在这里做。"
          : "这个 Profile 里没有插件市场（dshmarket）。市场本身就是应用内安装插件的入口，缺了它应用里就没有任何安装页面 —— 所以只能在这里装上。",
        body: metrics([
          market.installed ? ["当前版本", market.version ?? "—"] : ["状态", "尚未安装"],
          ["声明", market.declared ?? "—"],
          ["插件层", market.inBundles ? "已启用" : market.installed ? "未在插件层" : "—"],
        ]),
        actions: market.installed
          ? [button("升级到最新", "plugin-update", market.name, { className: "btn--primary", disabled: running }), button("检查安装", "plugin-check", market.name)]
          : [
              button("安装插件市场", "plugin-install-market", undefined, { className: "btn--primary", disabled: running }),
              button("预览安装", "plugin-install-market-preview", undefined, { className: "btn--ghost", disabled: running }),
            ],
      }),
    );
  }

  // --- install by name or by repository -----------------------------------
  nodes.push(
    card({
      title: "安装一个插件",
      desc:
        "填 npm 包名（dsh-connect-workbuddy、name@1.2.3、@scope/name），或直接粘贴 GitHub 地址" +
        "（https://github.com/owner/repo）。GitHub 地址会先读出该仓库发布的包名，再从 npm 安装它 —— " +
        "装的是仓库发布的正式版本，而不是仓库源码。装完若该包声明了 dsh.bundle，会自动加入插件层。",
      body: el("div", { class: "field-row" }, [
        el("input", {
          class: "input",
          type: "text",
          placeholder: "包名 / name@version / https://github.com/owner/repo",
          id: "plugin-install-input",
          spellcheck: "false",
          disabled: running,
        }),
        button("安装", "plugin-install", undefined, { className: "btn--primary", disabled: running }),
        button("预览", "plugin-install-preview", undefined, { className: "btn--ghost", disabled: running }),
      ]),
    }),
  );

  // --- what may make this update slow --------------------------------------
  // An update can legitimately take a while (lockfile policy check, no hard
  // links, a stale lock). Saying so up front is the difference between "slow"
  // and "it froze"; the run itself is bounded by a timeout either way.
  if (risks.length > 0) {
    nodes.push(
      card({
        title: "更新前需要知道的情况",
        desc: "这些不是错误，但会让本次更新变慢或容易失败。更新本身有超时上限，不会无限卡住。",
        tags: [chip(`${risks.length} 项`, risks.some((risk) => risk.level === "warn") ? "warn" : undefined)],
        body: list(
          risks.map((risk) =>
            row({
              name: risk.text,
              muted: risk.level !== "warn",
              side: [chip(risk.level === "warn" ? "建议先处理" : "说明", risk.level === "warn" ? "warn" : undefined)],
            }),
          ),
        ),
      }),
    );
  }

  if (notes.length > 0) {
    nodes.push(card({ title: "日志说明", desc: "以下情况已经不需要处理，仅作记录。", body: list(notes.map((note) => row({ name: note, muted: true }))) }));
  }

  return nodes.filter((node) => node !== undefined);
}

/**
 * One plugin row: what it is, where to open it, and both halves of its actions.
 *
 * 升级 appears only for a registry package that is both installed and declared.
 * A `link:` working copy must never get it — `pnpm add name@latest` would
 * replace the link with a registry download and silently detach the folder the
 * user actually edits — and pnpm has nothing to upgrade when the package is not
 * on disk. Such rows get 检查 instead, which is the only useful verb there.
 */
function pluginRow(plugin, updaterRow, running, versionInfo) {
  const core = plugin.core === true;
  const cannotUninstall = core || plugin.quarantinable !== true;
  const local = plugin.source === "local";
  const builtin = plugin.source === "builtin" || plugin.source === undefined;
  // The profile summary and the updater read the same manifest, so either one
  // can supply the verdict; the profile's copy is preferred because it covers
  // rows the updater skips (built-ins, packages outside the dependency list).
  const compatibility = plugin.compatibility ?? updaterRow?.compatibility;
  const incompatible = compatibility !== undefined;
  // The row's "open" target follows the source: a local working copy opens its
  // folder, a registry plugin opens its homepage. Both are decided in the
  // backend from the same row data, so this only has to know whether one is
  // available at all.
  const canOpen = local || builtin ? plugin.installedLocal === true || typeof plugin.sourcePath === "string" : typeof plugin.homepage === "string";
  const problems = updaterRow?.problems ?? [];
  const upgradable = !local && !builtin && updaterRow !== undefined && updaterRow.version !== undefined && updaterRow.declared !== undefined;
  // The registry scan's verdict for this package, if it was part of the scan.
  // Rendered inline (「0.5.32 → 0.5.34」) instead of in a separate card: the
  // version jump belongs next to the version it upgrades from, and a separate
  // list meant reading the same package name twice.
  const latest = versionInfo?.latest;
  const installedNow = plugin.version ?? updaterRow?.version;
  // Trust the versions over the flag: a stale scan can say `outdated` while the
  // installed copy has already caught up.
  const outdated = versionInfo?.outdated === true && isNewerVersion(latest, installedNow);
  return row({
    name: plugin.name,
    mono: true,
    plugin: true,
    muted: problems.length > 0,
    sub: joinSub(
      plugin.categoryLabel,
      // `joinSub` drops undefined parts, so the arrow only appears when a newer
      // version actually exists.
      outdated ? `${installedNow} → ${latest}` : plugin.version,
      plugin.installedLocal === true ? undefined : "未安装在本地",
      outdated ? "有新版本" : undefined,
      local ? plugin.sourcePath ?? plugin.spec : undefined,
      problems.length > 0 ? problems.join("；") : undefined,
    ),
    // A compatible plugin says nothing: only the refused requirement is worth a
    // line, and printing "兼容" on every one of thirty rows is noise.
    warn: incompatible ? compatibility.reason : undefined,
    side: [
      chip(plugin.enabled === true ? "已启用" : "已禁用", plugin.enabled === true ? "ok" : undefined),
      outdated ? chip(`可升级 +${latest}`, "warn") : undefined,
      incompatible
        ? chip(compatibility.exempted === true ? "不兼容·已豁免" : "不兼容", compatibility.exempted === true ? "warn" : "danger")
        : undefined,
      button(local || builtin ? "打开文件夹" : "打开官网", "open-plugin", plugin.name, {
        className: "btn--ghost",
        disabled: canOpen !== true,
        title:
          canOpen !== true
            ? local || builtin
              ? "找不到该插件的目录"
              : "package.json 里没有 homepage / repository"
            : local || builtin
              ? `在文件管理器中定位 ${plugin.sourcePath ?? plugin.installedPath ?? ""}`
              : `在浏览器中打开 ${plugin.homepage}`,
      }),
      upgradable
        ? button("升级", "plugin-update", plugin.name, { className: "btn--primary", disabled: running })
        : local
          ? button("检查", "plugin-check", plugin.name, { className: "btn--ghost" })
          : undefined,
      button(plugin.enabled === true ? "禁用" : "启用", "toggle-bundle", plugin.name, {
        disabled: running || (core && plugin.enabled === true) || (plugin.enabled !== true && plugin.declared !== true),
        title: core
          ? "启动必需的组件，不能禁用"
          : plugin.enabled !== true && plugin.declared !== true
            ? "该包不在 Profile 依赖中，请先用 DSH 安装"
            : undefined,
      }),
      button("卸载", "uninstall-bundle", plugin.name, {
        className: "btn--danger",
        disabled: running || cannotUninstall,
        title: core ? "内置组件不可卸载" : plugin.quarantinable !== true ? "包不在本地，无法移入隔离区" : undefined,
      }),
    ],
  });
}

// --- panel: 收录插件 (awesome-dsh-plugin submission) ----------------------

function renderAwesome() {
  const info = state.awesome;
  if (info === undefined) return [hint("收录插件数据尚未读取，请点「刷新」。")];

  const check = info.lastCheck;
  const listReady = info.list?.available === true;
  const dirReady = info.repoExists === true;

  const nodes = [
    hint(
      "按 awesome-dsh-plugin 的 contributing.md 逐条核对一个插件仓库，生成可直接提交的 data/plugins/<owner>__<repo>.yml，" +
        "并（在指定了列表克隆时）把它写进克隆。检查只读，不需要停止 DSH。",
    ),
    card({
      icon: "📥",
      title: "收录到 awesome-dsh-plugin",
      desc: "一个插件一条：目录文件永不冲突，两个 README 由脚本生成，不要手改。",
      tags: [
        chip(listReady ? `列表克隆 ${info.list.entries} 条` : "未指定列表克隆", listReady ? "ok" : "warn"),
        chip(dirReady ? "已指定插件仓库" : "未指定插件仓库", dirReady ? "ok" : "warn"),
      ],
      body: [
        el("div", { class: "field-row" }, [
          el("input", {
            class: "input",
            type: "text",
            id: "awesome-repo-input",
            placeholder: "插件仓库目录，例如 D:\\Workspace\\DeepSeek Harness\\my-plugin",
            spellcheck: "false",
            value: info.repoDir ?? "",
          }),
          button("选择目录…", "awesome-choose-repo", undefined, { className: "btn--primary" }),
          info.repoDir === undefined ? undefined : button("清除", "awesome-forget-repo", undefined, { className: "btn--ghost" }),
        ]),
        el("div", { class: "field-row" }, [
          el("input", {
            class: "input",
            type: "text",
            id: "awesome-list-input",
            placeholder: "awesome-dsh-plugin 的本地克隆（可选：启用重复检查与写入）",
            spellcheck: "false",
            value: info.listDir ?? "",
          }),
          button("选择克隆…", "awesome-choose-list", undefined, { className: "btn--ghost" }),
          info.listDir === undefined ? undefined : button("清除", "awesome-forget-list", undefined, { className: "btn--ghost" }),
        ]),
        hint(
          listReady
            ? "列表克隆可用：会做重复检查，并允许把条目直接写进 data/plugins/。"
            : info.list === undefined || info.list.available === true
              ? "没有列表克隆也能检查，只是跳过重复核对、不能写入。"
              : `列表克隆不可用：${info.list.reason ?? "未知原因"}`,
        ),
      ],
      actions: [
        button("检查并生成条目", "awesome-check", undefined, { className: "btn--primary", disabled: !dirReady }),
        button(check === undefined ? "复制条目 YAML" : "重新复制 YAML", "awesome-copy", undefined, {
          className: "btn--ghost",
          disabled: check?.yaml === undefined,
        }),
        button("写入列表克隆", "awesome-write", undefined, { className: "btn--primary", disabled: !listReady || check?.ok !== true }),
      ],
    }),
  ];

  if (check !== undefined) {
    nodes.push(...renderAwesomeResult(info, check));
  } else {
    nodes.push(
      card({
        title: "尚未检查",
        desc: dirReady
          ? "点「检查并生成条目」开始。检查会读取仓库清单、补丁、源码、图标与截图声明，并（联网时）核对仓库年龄与 topic。"
          : "先指定要收录的插件仓库目录，再执行检查。",
      }),
    );
  }

  nodes.push(renderAwesomeFields(info, check));

  nodes.push(
    card({
      title: "规则与限制",
      desc: "取自 contributing.md。列表收插件、不收纯聚合包；一个 PR 最多 3 条。",
      body: list(
        Object.entries(info.rules ?? {}).map(([id, title]) =>
          row({
            name: title,
            sub: RULE_NOTES[id],
            side: [],
          }),
        ),
      ),
      actions: [],
      actionsEnd: true,
    }),
  );

  return nodes;
}

// One-line reminders for the rules a human (or an AI) is most likely to get wrong.
const RULE_NOTES = {
  singleFile: "只新增 data/plugins/<owner>__<repo>.yml；README 自动生成",
  bundle: "package.json 必须声明 dsh.bundle；只有 dsh.client 无法安装",
  patch: "dsh.bundle.patch 指向的 cordis.patch.yml 必须存在并真的 insert",
  code: "占位、空壳、纯 README 仓库不收",
  age: "仓库创建满 1 天（CI 自动检查）",
  topic: "仓库要加 dsh-plugin topic",
  description: "单行、以句号结尾、只说功能；含「: 」要加引号",
  category: "选贴合实际行为的分类；选不准维护者会改，不会打回",
  naming: "文件名 owner__repo.yml；monorepo 用 owner__repo--路径.yml",
  icon: "仅 GitHub 托管的 png/jpg/webp；SVG 与第三方图床被拒",
  screenshots: "1-8 张，写在插件仓库的 screenshots.json 里",
  count: "一个 PR 最多 3 条，超过 CI 直接拒",
  duplicate: "先到者保留位置，但更好的一方可以取代",
  meta: "纯聚合包不单独收录：收插件，不收聚合包",
  upstream: "聚合包依赖必须指回原作者，不能依赖自己转存的副本",
  peer: "官方 @deepseek-ai/* 用 peerDependencies，范围要带预发布分支",
  readme: "不要手工编辑生成的 README",
  maintained: "停止维护、归档、长期停更的条目会被移除",
};

function renderAwesomeResult(info, check) {
  const nodes = [];
  const verdictChip =
    check.ok === true
      ? chip(check.counts?.warn > 0 ? `通过（${check.counts.warn} 项需确认）` : "通过", "ok")
      : chip(`${check.counts?.fail ?? 0} 项必须修正`, "danger");

  nodes.push(
    card({
      icon: check.ok === true ? "✅" : "⛔",
      title: "检查结果",
      desc: check.checkedLabel === undefined ? undefined : `检查于 ${check.checkedLabel}`,
      tags: [verdictChip, chip(`${check.counts?.ok ?? 0} 项通过`, "mono")],
      body: [
        metrics([
          ["条目文件", check.fileName ?? "—", true],
          ["分类", check.category ?? "—"],
          ["仓库", check.identity?.owner === undefined ? "—" : `${check.identity.owner}/${check.identity.repo}`],
          ["源码", check.code === undefined ? "—" : `${check.code.count} 个文件`],
        ]),
        check.git?.remote === undefined ? undefined : hint(`git remote：${check.git.remote}${check.git.lastCommit === undefined ? "" : ` · 最近提交 ${check.git.lastCommit.slice(0, 10)}`}`),
      ],
    }),
  );

  const fails = check.findings.filter((item) => item.level === "fail");
  const warns = check.findings.filter((item) => item.level === "warn");
  const oks = check.findings.filter((item) => item.level === "ok");

  if (fails.length > 0) {
    nodes.push(
      card({
        danger: true,
        title: "必须修正",
        desc: "这些项会让 PR 被拒或让条目名不副实。修好后重新检查。",
        tags: [chip(`${fails.length} 项`, "danger")],
        body: list(fails.map(findingRow)),
        // The whole point of this card is that its contents get handed to
        // someone else (a person or an AI) to fix, so both copies carry every
        // field needed to act: rule, what is wrong, and how to fix it.
        actions: [
          button("复制给 AI 修改", "awesome-copy-fixes", "prompt", { className: "btn--primary" }),
          button("复制问题清单", "awesome-copy-fixes", "list", { className: "btn--ghost" }),
        ],
      }),
    );
  }
  if (warns.length > 0) {
    nodes.push(
      card({
        title: "需要人工确认",
        desc: "检查器无法自动判定，或依赖网络信息。提交前请逐条看过。",
        body: list(warns.map(findingRow)),
      }),
    );
  }

  if (check.manualChecklist?.length > 0) {
    nodes.push(
      card({
        title: "评审会看什么",
        desc: "CI 通过只是前置条件；维护者会实际读仓库。以下几条必须人工完成。",
        body: list(
          check.manualChecklist.map((item) =>
            row({
              name: item.text,
              muted: true,
              sub: item.detail.length === 0 ? undefined : `相关声明：${item.detail.join("、")}`,
            }),
          ),
        ),
      }),
    );
  }

  if (check.yaml !== undefined) {
    nodes.push(
      card({
        title: `条目文件 data/plugins/${check.fileName}`,
        desc: "直接提交这一个文件即可；两个 README 会在合并后自动重新生成。",
        body: el("pre", { class: "code-block", text: check.yaml }),
        actions: [
          button("复制 YAML", "awesome-copy", undefined, { className: "btn--primary" }),
          check.prBody === undefined ? undefined : button("复制 PR 说明", "awesome-copy-pr", undefined, { className: "btn--ghost" }),
          info.list?.available === true && info.lastCheck?.ok === true
            ? button("写入列表克隆", "awesome-write", undefined, { className: "btn--primary" })
            : undefined,
        ],
      }),
    );
  }

  if (oks.length > 0) {
    nodes.push(
      card({
        title: "已通过的检查",
        desc: "记录实际读到的内容，便于复核。",
        body: list(oks.map((item) => row({ name: `${item.rule} · ${item.title}`, sub: item.detail, muted: true }))),
      }),
    );
  }

  if (check.screenshots?.present === true) {
    nodes.push(
      card({
        title: "截图声明",
        desc: "来自插件仓库的 screenshots.json（市场详情页按它展示）。",
        body: list(check.screenshots.images.map((image) => row({ name: image, mono: true }))),
      }),
    );
  }

  nodes.push(
    card({
      title: "提交",
      desc: "分支 → 提交 → 推送 → 开 PR。反馈会以 PR 评论指出要改什么。",
      body: hint(
        `git checkout -b add-${(check.identity?.repo ?? "plugin").replace(/[^A-Za-z0-9._-]/gu, "-")} && ` +
          `git add data/plugins/${check.fileName ?? "<file>"} && git commit -m "Add ${check.entry?.name ?? "plugin"}"`,
      ),
      actions: [
        button("打开 contributing.md", "awesome-open-contributing", undefined, { className: "btn--ghost" }),
        button("在 GitHub 新建条目文件", "awesome-open-new", undefined, { className: "btn--ghost" }),
      ],
    }),
  );

  return nodes;
}

function findingRow(item) {
  return row({
    name: `${item.rule} · ${item.title}`,
    sub: item.fix === undefined ? item.detail : `${item.detail}\n修法：${item.fix}`,
    side: [chip(item.level === "fail" ? "必须修正" : "待确认", item.level === "fail" ? "danger" : "warn")],
  });
}

/** The entry fields a human supplies; everything else is derived from the repo. */
function renderAwesomeFields(info, check) {
  const entry = check?.entry;
  const categories = info.categories ?? [];
  // What the list clone already holds for this plugin. It is the first place the
  // fields look, because a description written on an earlier run still exists —
  // re-typing it to satisfy the check would be busywork.
  const existing = check?.existingEntry;
  // The manifest's own description, offered as a starting point when the field
  // is still empty. It is a draft, never applied silently.
  const draft = check?.manifest?.description;
  const prefilled = existing?.description?.en !== undefined && existing.description.en !== "";
  return card({
    title: "条目字段",
    desc: "只有 description.en 是必填的；分类留空会按仓库内容推断，中文描述留空由维护者补。",
    tags: prefilled
      ? [chip(`已从 ${existing.file} 回填`, "ok")]
      : draft === undefined
        ? undefined
        : [chip("package.json 里有现成描述", "mono")],
    body: [
      el("div", { class: "field-grid" }, [
        el("label", { class: "field" }, [
          el("span", { class: "field__label", text: "仓库地址（可选：仓库没有远端时用 owner/repo）" }),
          el("input", { class: "input", type: "text", id: "awesome-ref-input", placeholder: "owner/repo 或 GitHub 链接", spellcheck: "false" }),
        ]),
        el("label", { class: "field" }, [
          el("span", { class: "field__label", text: "monorepo 分支（可选，默认 main 或当前分支）" }),
          el("input", { class: "input", type: "text", id: "awesome-ref-branch-input", placeholder: "main", spellcheck: "false" }),
        ]),
        el("label", { class: "field" }, [
          el("span", { class: "field__label", text: "分类" }),
          select("awesome-category-input", entry?.category ?? existing?.category ?? check?.category ?? "", [
            { value: "", label: "（按仓库内容推断）" },
            ...categories.map((category) => ({ value: category, label: category })),
          ]),
        ]),
        el("label", { class: "field" }, [
          el("span", { class: "field__label", text: "英文描述（必填，单行，以句号结尾）" }),
          el("input", {
            class: "input",
            type: "text",
            id: "awesome-en-input",
            placeholder: "One-line description ending with a period.",
            spellcheck: "false",
            value: entry?.description?.en ?? existing?.description?.en ?? "",
          }),
        ]),
        el("label", { class: "field" }, [
          el("span", { class: "field__label", text: "中文描述（可选）" }),
          el("input", {
            class: "input",
            type: "text",
            id: "awesome-zh-input",
            placeholder: "一句话描述，以句号结尾。",
            spellcheck: "false",
            value: entry?.description?.zh ?? existing?.description?.zh ?? "",
          }),
        ]),
        el("label", { class: "field" }, [
          el("span", { class: "field__label", text: "图标 URL（可选，GitHub 托管的 png/jpg/webp）" }),
          el("input", {
            class: "input",
            type: "text",
            id: "awesome-icon-input",
            placeholder: "https://raw.githubusercontent.com/owner/repo/main/assets/icon-180.png",
            spellcheck: "false",
            value: entry?.icon ?? "",
          }),
        ]),
        el("label", { class: "field" }, [
          el("span", { class: "field__label", text: "预构建 tarball（可选，GitHub Release 上的 .tgz）" }),
          el("input", {
            class: "input",
            type: "text",
            id: "awesome-tarball-input",
            placeholder: "https://github.com/owner/repo/releases/latest/download/plugin.tgz",
            spellcheck: "false",
            value: entry?.tarball ?? "",
          }),
        ]),
      ]),
      hint("填完后点上面的「检查并生成条目」。检查会读这些字段，并重新生成 YAML。"),
    ],
    // Only offered when there is something to offer: a one-click fill of the
    // repo's own wording beats retyping it, and it is still the user's call.
    actions:
      draft === undefined
        ? undefined
        : [button("用 package.json 的描述填入", "awesome-use-draft", undefined, { className: "btn--ghost" })],
    actionsEnd: true,
  });
}

/** Read a text/select field out of the panel current render. */
function valueOf(id) {
  const node = document.getElementById(id);
  if (node === null) return undefined;
  const value = typeof node.value === "string" ? node.value.trim() : "";
  return value === "" ? undefined : value;
}

/** Copy through the main process: the renderer runs with contextIsolation on. */
async function copyText(text, message) {
  try {
    const response = await api.copyText(text);
    if (response?.ok === false) toast(response.error ?? "复制失败", "error");
    else toast(message, "ok");
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
}

// --- panel: rollback ------------------------------------------------------

function renderCheckpoints() {
  const running = state.running.isRunning;
  const rows = state.checkpoints.map((entry, index) =>
    row({
      name: `槽位 ${index + 1}`,
      sub: joinSub(
        entry.timeLabel,
        entry.label,
        entry.files.length === 0 ? "无配置文件" : `${entry.files.length} 个配置文件`,
        entry.bytesLabel,
        entry.metaValid === true ? undefined : "元数据缺失",
      ),
      side: [
        chip(entry.trigger === "manual" ? "手动" : "自动", entry.trigger === "manual" ? "ok" : undefined),
        button("恢复此检查点", "restore-checkpoint", entry.id, { className: "btn--primary", disabled: running }),
        button("删除", "delete-checkpoint", entry.id, { disabled: running }),
      ],
    }),
  );

  const totalBytes = state.checkpoints.reduce((sum, entry) => sum + (typeof entry.bytes === "number" ? entry.bytes : 0), 0);
  return [
    panelBar(
      state.checkpoints.length === 0 ? "暂无检查点" : `共 ${state.checkpoints.length} 个检查点 · ${formatBytes(totalBytes)}`,
      [
        button("立即创建检查点", "create-checkpoint", undefined, { className: "btn--primary", disabled: running }),
        button("一键删除全部", "delete-all-checkpoints", undefined, {
          className: "btn--danger",
          disabled: running || state.checkpoints.length === 0,
          title: running
            ? "目标应用正在运行，请先停止或重启应用"
            : state.checkpoints.length === 0
              ? "当前没有检查点"
              : `永久删除全部 ${state.checkpoints.length} 个检查点`,
        }),
        button("在文件夹中显示", "open-path", state.checkpointRoot),
      ],
    ),
    hint("检查点只保存 Profile 的配置文件（package.json、cordis.patch.yml、cordis.yml、锁文件），不含 node_modules，因此创建与恢复都很快。恢复前会自动为当前状态再建一个检查点。"),
    card({
      title: "回滚",
      desc: `共 ${state.checkpoints.length} 个检查点，保存在 ${state.checkpointRoot}`,
      tags: running ? [chip("应用运行中", "warn")] : undefined,
      body: rows.length === 0 ? empty("还没有检查点。执行插件改动时恢复器会自动创建，也可以现在手动创建一个。") : list(rows),
    }),
  ];
}

// --- panel: environment backup --------------------------------------------

const BACKUP_GROUP_LABEL = {
  profile: "Profile 与插件清单",
  "plugin-state": "插件设置与数据",
  agent: "Agent 与专家",
  workspace: "工作区",
  instructions: "用户指令",
  secret: "凭据",
};

function renderBackup() {
  const section = state.environmentBackup ?? { available: false, files: [], reason: "尚未读取" };
  const plan = section.plan;
  const running = state.running.isRunning;
  const node = [];

  if (section.available !== true) {
    node.push(
      hint(`无法读取备份清单：${section.reason ?? "未知原因"}`),
      card({
        title: "环境备份",
        desc: "读取 DSH 数据目录失败。修复数据目录后刷新即可。",
        body: metrics([
          ["数据目录", state.home.path, true],
          ["备份目录", section.dir ?? "—", true],
        ]),
        actions: [button("打开数据目录", "open-path", state.home.path), button("刷新状态", "refresh")],
      }),
    );
    return node;
  }

  if (plan !== undefined) {
    const groups = new Map();
    for (const group of plan.groups) {
      if (!groups.has(group.group)) groups.set(group.group, []);
      groups.get(group.group).push(group);
    }
    const groupNodes = [...groups.entries()].map(([key, entries]) => {
      const totalFiles = entries.reduce((sum, entry) => sum + entry.fileCount, 0);
      const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
      const secret = key === "secret";
      return el("div", { class: "list" }, [
        el("div", { class: "row row--muted" }, [
          el("div", { class: "row__main" }, [
            el("div", { class: "row__name", text: BACKUP_GROUP_LABEL[key] ?? key }),
            el("div", { class: "row__sub", text: `${totalFiles} 个文件 · ${formatBytes(totalBytes)}` }),
          ]),
          el("div", { class: "row__side" }, [secret ? chip("敏感", "danger") : undefined, chip(`${entries.length} 项`, "mono")]),
        ]),
        ...entries.map((entry) => row(rowIncluded(entry))),
      ]);
    });
    node.push(
      hint(
        "导出的是「配置」而不是运行产物：Profile 清单、补丁层（各插件的设置）、各插件自己的设置文件与数据（含提示词库）、技能目录（符号链接按目标内容打包）以及本地插件的源码。node_modules、会话历史、回滚快照、附件与缓存都不进包 —— 它们要么能用 pnpm 重新装出来，要么属于历史记录。",
      ),
      card({
        icon: "🧳",
        title: "打包这些内容",
        desc: `共 ${plan.dependencies} 个依赖、${plan.bundles} 个启用的插件层、${plan.skillCount} 个技能；不含凭据时约 ${plan.sizeLabel}${plan.withSecretsLabel === undefined ? "" : `，含凭据约 ${plan.withSecretsLabel}`}。`,
        tags: [chip(`${plan.registryPlugins.length} 个联网插件`, "ok"), chip(`${plan.localPlugins.length} 个本地插件`), chip(`${plan.skillCount} 个技能`)],
        body: groupNodes,
        actions: [
          button("导出备份（不含凭据）", "backup-export", "no-secrets", { className: "btn--primary" }),
          button("导出备份（含凭据）", "backup-export", "secrets", { className: "btn--danger" }),
          button("打开备份目录", "open-path", section.dir),
        ],
      }),
      plan.withSecretsLabel === undefined
        ? undefined
        : hint("「含凭据」会把 .credentials.yaml、WorkBuddy 登录令牌、华为云 accessKey、豆包账号与本地网关 Key 一并写入：那个文件等同于你的账号密码，不要上传到公开位置或发给别人。豆包账号的密封会话在 Windows 上用 DPAPI 当前用户密钥加密，换机/换用户后需要重新登录。"),
    );

    if (plan.localPlugins.length > 0) {
      node.push(
        card({
          title: "本地插件（源码随包）",
          desc: "这些插件是 `link:` 指向的本机工作副本。源码目录（不含 node_modules、.git、_prev）会随备份打包；恢复时目录不存在会先把源码写回原路径，有 remote 的也可 clone。",
          body: el(
            "div",
            { class: "list" },
            plan.localPlugins.map((plugin) =>
              row({
                name: plugin.name,
                mono: true,
                sub: joinSub(
                  plugin.path ?? "路径未记录",
                  plugin.bundled === true ? `源码随包 ${plugin.sourceFiles ?? "?"} 个文件 · ${formatBytes(plugin.sourceBytes ?? 0)}` : undefined,
                  plugin.cloneable ? `可从 ${plugin.remote} 恢复${plugin.commit === undefined ? "" : ` @ ${plugin.commit}`}` : "没有 git remote",
                ),
                side: [
                  plugin.exists === true ? chip("目录在", "ok") : chip("目录缺失", "warn"),
                  plugin.bundled === true ? chip("源码随包", "ok") : undefined,
                  plugin.cloneable ? chip("可 clone", "ok") : chip("手动", "warn"),
                ],
              }),
            ),
          ),
        }),
      );
    }

    if (plan.skillRoots.some((root) => root.skills.length > 0)) {
      node.push(
        card({
          title: "技能",
          desc: "每个技能目录整体打包（不止 SKILL.md，随附的脚本与资料一起走）。恢复时写回同名目录。",
          body: el(
            "div",
            { class: "list" },
            plan.skillRoots.flatMap((root) =>
              root.skills.map((skill) =>
                row({
                  name: skill.displayName ?? skill.name,
                  sub: joinSub(root.label, skill.name, skill.version === undefined ? undefined : `v${skill.version}`, `${skill.fileCount} 个文件 · ${skill.sizeLabel}`),
                  side: [chip(skill.name, "mono")],
                }),
              ),
            ),
          ),
        }),
      );
    }

    if (plan.notes.length > 0 || plan.excluded.length > 0) {
      node.push(
        card({
          title: "没有进包的内容",
          desc: "备份会明确列出它没带什么，而不是让你以为都带上了。",
          body: [
            ...plan.notes.map((note) => hint(note)),
            el(
              "div",
              { class: "list" },
              plan.excluded.map((entry) => row({ name: entry.match, mono: true, sub: entry.reason, muted: true })),
            ),
          ],
        }),
      );
    }
  }

  const files = section.files ?? [];
  const latest = files[0];
  node.push(
    card({
      icon: "📦",
      title: "恢复",
      desc:
        files.length === 0
          ? "还没有备份。先在上一张卡里导出一份，换电脑或重装后回到这里选择它恢复。"
          : `备份目录 ${section.dir}，共 ${files.length} 份。恢复前会先创建检查点，可随时回滚；恢复只改配置文件，插件要重新安装。`,
      tags: files.length === 0 ? undefined : [chip(`${files.length} 份`, "ok")],
      body:
        files.length === 0
          ? undefined
          : el(
              "div",
              { class: "list" },
              files.map((file) =>
                row({
                  name: file.name,
                  mono: true,
                  sub: joinSub(
                    file.timeLabel,
                    file.sizeLabel,
                    file.error === undefined ? undefined : `无法读取：${file.error}`,
                    file.error === undefined ? `${file.pluginCount ?? "?"} 个插件 · ${file.skillCount ?? "?"} 个技能` : undefined,
                    file.profileName === undefined ? undefined : `Profile ${file.profileName}`,
                  ),
                  side: [
                    file.includesSecrets === true ? chip("含凭据", "danger") : chip("无凭据"),
                    button("预览", "backup-preview", file.file),
                    button("恢复", "backup-restore", file.file, { className: "btn--danger", disabled: running }),
                    button("删除", "backup-delete", file.file, { className: "btn--ghost" }),
                  ],
                }),
              ),
            ),
      actions: [button("从文件恢复…", "backup-choose-file", undefined, { className: "btn--primary", disabled: running })],
    }),
  );

  if (running) {
    node.push(hint("目标应用正在运行：导出仍然安全，但恢复会先要求你停止应用 —— 应用的退出流程会重写 Profile，覆盖恢复结果。"));
  }

  if (section.lastRestore !== undefined) {
    node.push(
      card({
        title: "上次恢复的结果",
        desc: section.lastRestore.message,
        body: metrics([
          ["来源备份", section.lastRestore.file, true],
          ["写入文件", String(section.lastRestore.written ?? 0)],
          ["恢复前检查点", section.lastRestore.checkpointId ?? "—", true],
          ["联网插件", section.lastRestore.install === undefined ? "未执行" : section.lastRestore.install.ok === true ? "已重新安装" : "未装完"],
        ]),
        actions: [section.lastRestore.checkpointId === undefined ? undefined : button("回滚到恢复前", "restore-checkpoint", section.lastRestore.checkpointId, { className: "btn--ghost" })],
      }),
    );
  }

  return node;
}

function rowIncluded(group) {
  const label = group.included === false ? `${group.label}（未勾选）` : group.label;
  return {
    name: label,
    sub: group.desc,
    muted: group.included === false,
    side: [
      group.secrets === true ? chip("凭据", "danger") : undefined,
      group.fileCount === 0 ? chip("本机没有") : chip(`${group.fileCount} 个 · ${group.sizeLabel}`, "mono"),
    ],
  };
}

// --- panel: data ----------------------------------------------------------

function renderData() {
  const running = state.running.isRunning;
  const config = state.config;
  // Profile switching lives here rather than in its own tab: a profile is a
  // subdirectory of the data directory, so "which profile am I repairing" and
  // "which directory holds the profiles" are the same question asked twice.
  const profileRows = state.profiles.map((entry) => {
    const current = entry.name === state.selectedProfile;
    return row({
      name: entry.name,
      mono: true,
      sub: joinSub(
        entry.dir,
        entry.exists !== true ? "目录不存在" : `${entry.plugins.length} 个插件 · ${entry.patchEntries.length} 条补丁`,
      ),
      side: current ? [chip("当前 Profile", "ok")] : [button("选择", "select-profile", entry.name, { disabled: false })],
    });
  });

  return [
    hint(
      "查看或更改 DSH 数据目录，并选择恢复器要查看与修复哪个 Profile。" +
        "Profile、插件、设置和会话等数据都保存在数据目录里；更改目录不会删除原目录中的数据。",
    ),
    card({
      icon: "🗄",
      title: "数据管理",
      desc: `来源：${state.home.sourceLabel}${state.home.envValue === undefined ? "" : `（DSH_HOME=${state.home.envValue}）`}`,
      body: metrics([
        ["当前数据目录", state.home.path, true],
        ["默认数据目录", state.home.defaultPath, true],
        ["目录是否存在", state.home.exists === true ? "是" : "否"],
        ["Profile 根目录", state.home.profilesDir, true],
      ]),
      actions: [
        button("更改数据目录", "choose-home", undefined, { className: "btn--primary" }),
        button("使用默认目录", "reset-home"),
        button("打开数据目录", "open-path", state.home.path),
        button("打开 Profile 根目录", "open-path", state.home.profilesDir),
        button("打开恢复器配置", "open-path", config.file),
      ],
    }),
    card({
      title: "选择 Profile",
      desc:
        `共 ${state.profiles.length} 个 Profile。切换只改变恢复器查看与修复的对象；` +
        "目标应用实际启动哪个 Profile 由它自己的命令行与配置决定。" +
        "恢复器不会自行新建 Profile：可用的 Profile 需要 pnpm 装好依赖与组合包，" +
        "请用 DSH 自身的 profile 初始化流程（例如 `dsh plugin` / `--from-default-profile`），之后回到这里修复它。",
      tags: state.profiles.length === 0 ? undefined : [chip(`当前 ${state.selectedProfile}`, "mono")],
      body: profileRows.length === 0 ? empty("数据目录下还没有任何 Profile。") : list(profileRows),
      actions: [button("刷新", "refresh", undefined, { className: "btn--ghost" })],
      actionsEnd: true,
    }),
    card({
      icon: "⚠",
      title: "恢复出厂设置",
      desc: "把当前 DSH 数据目录整体移入回收站，然后重新启动应用即可创建新的默认 Profile。此目录以外的项目文件会保留；需要时可以从回收站恢复。",
      danger: true,
      tags: running ? [chip("应用运行中，不可执行", "warn")] : undefined,
      actions: [
        button("重置数据并重启", "reset-data", undefined, {
          className: "btn--danger",
          disabled: running || state.home.exists !== true,
          title: state.home.exists === true ? undefined : "数据目录不存在",
        }),
        button("打开数据目录", "open-path", state.home.path),
      ],
      actionsEnd: true,
    }),
  ];
}

// --- panel: restart button patch ------------------------------------------

const PATCH_ACTION_LABEL = { apply: "安装", revert: "还原", verify: "校验" };
const PATCH_LAYOUT_LABEL = { root: "工具根目录", scoped: "按目标归档", explicit: "显式指定" };
const chipKind = (tone) => (tone === "ok" || tone === "warn" || tone === "danger" ? tone : undefined);

function renderRestartButton() {
  const patch = state.restartButton;
  const running = state.running.isRunning;
  const nodes = [
    hint(
      "重启按钮补丁直接改写目标应用 app.asar 里的两个文件（lib/main.js 与 lib/preload-app.cjs）：在「应用」「编辑」右侧加一个「重启」按钮，内含刷新页面 / 重启应用与Host / 重启到恢复模式，并把这两项从「应用」菜单移除。" +
        "两个条目改写后与原始字节数完全相同，因此应用正在运行时安装或还原也是安全的；改动在重启 DeepSeek Harness 之后生效。",
    ),
  ];

  if (patch === undefined || patch.available !== true) {
    nodes.push(
      card({
        title: "补丁工具不可用",
        danger: true,
        desc: patch?.reason ?? "状态中没有补丁信息。",
        body: patch?.archive === undefined ? undefined : metrics([["app.asar", patch.archive, true]]),
        actions: patch?.toolDir === undefined ? undefined : [button("打开工具目录", "open-path", patch.toolDir)],
      }),
    );
    nodes.push(
      hint("补丁工具位于恢复器目录的 restart-button 子目录，命令行入口为 install.cmd / status.cmd / verify.cmd / revert.cmd，可在 DSH 无法启动时使用。"),
    );
    return nodes;
  }

  const unknown = patch.entries.some((entry) => entry.verdict === "unknown");
  const stale = patch.entries.some((entry) => entry.verdict === "stale" || entry.hasStaleBackup === true);
  const hasBackup = patch.entries.some((entry) => entry.hasBackup === true);

  nodes.push(
    card({
      icon: "🔁",
      title: "重启按钮补丁",
      desc: patch.installed
        ? `已安装：${patch.installedCount}/${patch.entryTotal} 个条目是补丁内容，重启 DeepSeek Harness 后界面上出现「重启」按钮。`
        : stale
          ? "DeepSeek Harness 更新过，补丁被整体替换掉了：现在这两个条目是官方的新内容，重新安装即可。旧备份属于更新前的版本，长度不同不能还原，安装时会自动归档。"
          : unknown
            ? "两个条目的内容与补丁载荷、原始备份都不一致：可能被其它工具或官方更新改写。可以先校验，再决定是否安装或还原。"
            : "未安装：当前是两个条目的原始内容，「应用」菜单仍是刷新页面 / 重启应用与Host。",
      tags: [
        chip(patch.installed ? "已安装" : stale ? "更新后失效" : unknown ? "内容未知" : "未安装", patch.installed ? "ok" : unknown || stale ? "warn" : undefined),
        patch.installedAt === undefined ? undefined : chip(`安装于 ${new Date(patch.installedAt).toLocaleString("zh-CN")}`),
        running ? chip("应用运行中（可安全改写）", "warn") : undefined,
      ],
      body: [
        metrics([
          ["补丁条目", `${patch.installedCount} / ${patch.entryTotal}`],
          ["目标 app.asar", patch.archive, true],
          ["工具状态布局", PATCH_LAYOUT_LABEL[patch.layout] ?? patch.layout],
        ]),
        list(
          patch.entries.map((entry) =>
            row({
              name: entry.entryPath,
              mono: true,
              sub: joinSub(
                `${formatBytes(entry.size)} · 载荷 ${formatBytes(entry.payloadSize)}`,
                `文件哈希 ${entry.hashLabel}`,
                `头部哈希 ${entry.headerHashLabel}`,
                entry.integrityOk ? "头部 integrity 一致" : `头部 integrity 不一致（${entry.integrityDetail}）`,
                entry.lengthMismatch ? "载荷长度与条目长度不一致" : undefined,
                entry.hasStaleBackup === true
                  ? `旧备份 ${formatBytes(entry.backupSize ?? 0)} 属于更新前的版本，不能还原（安装时自动归档）`
                  : entry.hasBackup
                    ? "有原始备份"
                    : "无原始备份",
              ),
              side: [chip(entry.verdictLabel, chipKind(entry.verdictTone))],
            }),
          ),
        ),
      ],
      actions: [
        button("安装补丁", "restart-button-apply", undefined, {
          className: "btn--primary",
          disabled: patch.installed === true,
          title: patch.installed === true ? "已经安装了" : undefined,
        }),
        button("校验内容", "restart-button-verify"),
        button("还原补丁", "restart-button-revert", undefined, {
          className: "btn--danger",
          disabled: patch.installed !== true && hasBackup !== true,
          title: patch.installed !== true && hasBackup !== true ? "没有可还原的内容（缺少原始备份）" : undefined,
        }),
      ],
    }),
  );

  const payloads = patch.payloads.filter((payload) => payload.exists === true);
  nodes.push(
    card({
      title: "补丁工具",
      desc: "界面与命令行使用同一份实现（restart-button\\lib\\patch.cjs）。命令行入口适合在 DSH 无法启动时使用。",
      body: metrics([
        ["工具目录", patch.toolDir, true],
        ["工具版本", patch.toolVersion],
        ["状态文件", patch.stateFile, true],
        ["备份目录", patch.backupDir, true],
        ["载荷文件", payloads.map((payload) => `${payload.entryPath} ${formatBytes(payload.size)}`).join(" · ") || "缺失"],
      ]),
      actions: [
        button("打开工具目录", "open-path", patch.toolDir),
        patch.stateExists === true ? button("打开状态文件", "open-path", patch.stateFile) : undefined,
        patch.backupExists === true ? button("打开备份目录", "open-path", patch.backupDir) : undefined,
      ],
    }),
  );

  const last = patch.lastRun;
  if (last !== undefined) {
    nodes.push(
      card({
        title: `上一次运行：${PATCH_ACTION_LABEL[last.action] ?? last.action ?? "补丁操作"}${last.ok === true ? "成功" : "失败"}`,
        desc: `${last.timeLabel ?? ""} ${last.message ?? ""}`.trim(),
        body: Array.isArray(last.lines) && last.lines.length > 0 ? el("pre", { class: "log", text: last.lines.join("\n") }) : empty("没有输出。"),
      }),
    );
  }

  return nodes;
}

// --- panel: diagnostics ---------------------------------------------------

function renderDiagnostics() {
  const latest = state.diagnostics.latest;
  const detail = state.selectedProfileDetail;
  const settings = `${state.home.path}\\settings.yaml`;
  return [
    hint("诊断包保存在本地，不会自动上传。"),
    card({
      icon: "🧭",
      title: "安装位置",
      desc:
        state.targets.filter((target) => target.manual === true).length === 0
          ? "自动扫描只覆盖常见安装目录。如果 DeepSeek Harness 装在别处（例如其他盘符或自定义目录），可以在这里直接选择安装目录或应用主程序，恢复器会把该位置记住。"
          : "下列位置已加入恢复器的目标清单。手动指定的安装可以随时移除；自动发现的会在卸载后自行消失。",
      body: metrics([
        ["当前目标应用", state.selected?.exe ?? "未找到", true],
        ["已发现的安装", String(state.targets.length)],
        ["手动指定的安装", String(state.targets.filter((target) => target.manual === true).length)],
      ]),
      actions: [
        state.targets.length < 2
          ? undefined
          : select("target", state.selectedTargetId, state.targets.map((target) => ({ value: target.id, label: `${target.label}（${target.appVersion ?? "?"}）` }))),
        button("选择安装目录…", "choose-target", undefined, {
          className: state.selected?.exe === undefined ? "btn--primary" : undefined,
        }),
        button("选择应用主程序…", "choose-target-exe"),
        state.selected?.manual === true
          ? button("移除此手动指定的安装", "forget-target", state.selectedTargetId, { className: "btn--ghost" })
          : undefined,
      ],
    }),
    card({
      title: "诊断包",
      desc:
        state.diagnostics.count === 0
          ? "还没有生成过诊断包。诊断包内含恢复器环境、Profile 清单、插件列表、补丁条目、检查点索引、进程列表与日志片段。"
          : `最近生成：${latest?.name ?? "—"}（${formatBytes(latest?.bytes)}）· 保存在 ${state.diagnostics.dir}`,
      tags: state.diagnostics.count === 0 ? undefined : [chip(`${state.diagnostics.count} 个`, "ok")],
      body: state.diagnostics.count === 0 ? undefined : metrics([
        ["诊断包", latest?.name, true],
        ["大小", formatBytes(latest?.bytes)],
        ["生成时间", latest?.modifiedAt === undefined ? undefined : new Date(latest.modifiedAt).toLocaleString("zh-CN")],
      ]),
      actions: [
        button("生成诊断包", "export-diagnostics", undefined, { className: "btn--primary" }),
        button("在文件夹中显示", "open-path", state.diagnostics.dir),
        latest === undefined ? undefined : button("定位诊断包", "show-item", latest.file),
      ],
    }),
    card({
      title: "配置文件",
      desc: "查看或编辑当前 Profile 的配置与 DSH 数据目录中的共享配置。更改后需重启应用才能生效。",
      actions: [
        button("打开 settings.yaml", "open-path", settings),
        detail === undefined ? undefined : button("打开 Profile 清单", "open-path", detail.manifestPath),
        detail === undefined ? undefined : button("打开插件补丁", "open-path", detail.patchPath),
        button("打开 Profile 目录", "open-profile-dir"),
        button("打开数据目录", "open-path", state.home.path),
      ],
    }),
    selfUpdateCard(),
    card({
      title: "运行环境",
      body: metrics([
        ["恢复器版本", `v${state.console.version}`],
        ["Electron / Node", `${state.console.electron} / ${state.console.node}`],
        ["系统", state.console.platform],
        ["恢复器目录", state.console.root, true],
        ["应用版本", state.selected?.appVersion ?? "—"],
        ["应用 Electron", state.selected?.electronVersion ?? "—"],
        ["数据目录来源", state.home.sourceLabel],
        ["恢复器配置", state.config.file, true],
      ]),
    }),
  ];
}

/**
 * Updating the console itself.
 *
 * The console runs out of a git working copy (`.runtime/resources/app` is a
 * junction into it) and has no build step, so "update" is a fast-forward of that
 * copy — see backend/self-update.js. The card says which of the two situations
 * applies before offering a button: a copy without `.git` (someone unzipped it)
 * cannot self-update at all, and pretending otherwise would just produce a
 * confusing failure.
 */
function selfUpdateCard() {
  const info = state.selfUpdate;
  if (info === undefined) {
    return card({ title: "更新恢复器", desc: "状态里没有恢复器更新信息。" });
  }
  const check = info.lastCheck;
  if (info.available !== true) {
    return card({
      icon: "🔄",
      title: "更新恢复器",
      desc:
        info.reason ??
        "这不是一份 git 工作副本，无法自动更新。请重新克隆仓库，或用新版覆盖。",
      tags: [chip(`v${info.version ?? "?"}`, "mono")],
      body: metrics([["恢复器目录", info.root, true]]),
    });
  }

  const behind = check?.behind ?? 0;
  const dirty = check?.dirty === true;
  let headline;
  if (check === undefined) headline = "还没检查过更新";
  else if (check.ok !== true) headline = "检查失败（见下方原因）";
  else if (check.hasUpdate === true) headline = `有新版本：落后远端 ${behind} 个提交`;
  else headline = "已经是最新版本";

  const body = [];
  if (check?.ok === true && Array.isArray(check.commits) && check.commits.length > 0) {
    body.push(
      card({
        title: `远端新增的提交（${check.commits.length}）`,
        desc: "这些就是更新会带进来的改动。",
        body: list(check.commits.slice(0, 30).map((line) => row({ name: line, mono: true }))),
      }),
    );
  }
  if (dirty) {
    body.push(
      hint(
        `工作区有 ${check.dirtyFiles} 个未提交的改动，自动更新会拒绝执行 —— 快进合并会和你本地的修改冲突。请先提交或撤销这些改动。`,
      ),
    );
  }
  if (check?.ok === false) body.push(hint(`无法检查更新：${check.error ?? "未知原因"}`));

  return card({
    icon: "🔄",
    title: "更新恢复器",
    desc:
      "恢复器直接从这个 git 工作副本运行（.runtime/resources/app 是指向它的目录联接），没有打包安装包，也没有构建步骤 —— 所以更新就是把这个工作副本快进到远端最新提交。只做快进合并：工作区有未提交改动、或本地有自己的提交时会拒绝。",
    tags: [
      chip(`当前 v${info.version ?? "?"}`, "mono"),
      check?.upstreamVersion === undefined ? undefined : chip(`远端 v${check.upstreamVersion}`, check.hasUpdate === true ? "warn" : "ok"),
      check === undefined ? undefined : chip(headline, check.hasUpdate === true ? "warn" : check.ok === false ? "danger" : "ok"),
      dirty ? chip("工作区有改动", "danger") : undefined,
    ].filter(Boolean),
    body: [
      metrics([
        ["当前版本", `v${info.version ?? "?"}`],
        ["远端分支", check?.branch ?? "—"],
        ["落后 / 领先", check === undefined ? "—" : `${behind} / ${check.ahead ?? 0}`],
        ["代码体积", info.sizeLabel ?? "—"],
        ["远端", check?.remote ?? "—"],
      ]),
      ...body,
    ],
    actions: [
      button(check === undefined ? "检查更新" : "重新检查", "self-update-check", undefined, {
        className: check?.hasUpdate === true ? undefined : "btn--ghost",
      }),
      button("立即更新", "self-update-apply", undefined, {
        className: "btn--primary",
        disabled: check?.ok !== true || check.hasUpdate !== true || dirty,
        title:
          check === undefined
            ? "先点「检查更新」"
            : check.ok !== true
              ? "检查失败，无法更新"
              : check.hasUpdate !== true
                ? "已经是最新版本"
                : dirty
                  ? "工作区有未提交的改动，自动更新会拒绝执行"
                  : `快进到 ${check.upstreamVersion === undefined ? "远端最新提交" : `v${check.upstreamVersion}`}，完成后需要重启恢复器`,
      }),
    ],
    actionsEnd: true,
  });
}

// --- footer ---------------------------------------------------------------

/**
 * Footer buttons for one running state.
 *
 * Returns an object rather than an array so the caller can never append a hole
 * to the DOM: a stopped application has no "停止" button, and passing `undefined`
 * to the *native* `ParentNode.append()` renders the literal text "undefined" —
 * the bug this shape exists to make impossible.
 */
function footerActions(running) {
  return {
    refresh: { label: "刷新状态", action: "refresh", className: "btn--ghost" },
    stop: running ? { label: "停止", action: "stop" } : undefined,
    primary: running
      ? { label: "重启", action: "restart", arg: "normal", className: "btn--primary" }
      : { label: "启动", action: "launch", arg: "normal", className: "btn--primary" },
    quit: { label: "退出", action: "quit" },
  };
}

/**
 * The footer's buttons as a list with the holes already removed.
 *
 * `footerActions()` deliberately leaves a hole where a button does not apply,
 * so anything iterating the result must drop the holes *before* reading a
 * field. Doing that inline used to throw `Cannot read properties of undefined
 * (reading 'label')` whenever the application was stopped — and because every
 * action re-renders, that one throw blanked the footer AND turned each
 * successful action into an error toast.
 */
function footerButtons(running) {
  return Object.values(footerActions(running)).filter(Boolean);
}

function renderFooter() {
  const host = document.getElementById("status");
  const actions = document.getElementById("footer-actions");
  if (host === null || actions === null) return;

  const running = state.running.isRunning;
  const last = state.lastAction;
  clear(host).append(
    busy
      ? el("span", { class: "spinner" })
      : el("span", { class: `dot ${running ? "dot--on" : ""}`.trim() }),
    el("span", {
      text: busy
        ? busyLabel
        : last === undefined
          ? running
            ? `应用运行中（PID ${runningPidText(state.running)}）`
            : "就绪"
          : `${last.timeLabel ?? ""} ${last.message ?? ""}`.trim(),
    }),
  );

  // `append()` is the local helper (skips undefined/null/false); the native
  // ParentNode.append() would stringify a missing entry instead.
  append(
    clear(actions),
    footerButtons(running).map((entry) => button(entry.label, entry.action, entry.arg, { className: entry.className })),
  );
}

// --- toasts ---------------------------------------------------------------

function toast(message, kind) {
  const host = document.getElementById("toasts");
  if (host === null) return;
  const node = el("div", { class: `toast${kind === undefined ? "" : ` toast--${kind}`}`, text: message });
  host.append(node);
  while (host.childElementCount > 4) host.removeChild(host.firstChild);
  setTimeout(() => node.remove(), kind === "error" ? 9000 : 5000);
}

function setBusy(value, label) {
  busy = value;
  busyLabel = label ?? "正在执行…";
  document.body.dataset.busy = value === true ? "1" : "0";
  render();
}

// --- helpers --------------------------------------------------------------

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${index === 0 ? value : value.toFixed(1)} ${units[index]}`;
}

function readStoredTab() {
  try {
    const stored = window.localStorage.getItem("dsh-recovery.tab");
    if (stored !== null && TABS.some((tab) => tab.id === stored)) return stored;
  } catch {
    /* localStorage unavailable */
  }
  return "quick";
}

function storeTab(id) {
  try {
    window.localStorage.setItem("dsh-recovery.tab", id);
  } catch {
    /* ignore */
  }
}

// --- wiring ---------------------------------------------------------------

document.addEventListener("click", (event) => {
  const origin = event.target instanceof Element ? event.target.closest("[data-action]") : null;
  if (origin === null) return;
  const handler = ACTIONS[origin.dataset.action];
  if (handler === undefined) return;
  event.preventDefault();
  if (busy && origin.dataset.action !== "quit") return;
  void handler(origin.dataset.arg, origin);
});

document.addEventListener("change", (event) => {
  const origin = event.target instanceof Element ? event.target.closest("[data-select]") : null;
  if (origin === null || busy) return;
  const handler = SELECTS[origin.dataset.select];
  if (handler !== undefined) void handler(origin.value, origin);
});

document.getElementById("refresh-button")?.addEventListener("click", () => {
  void ACTIONS.refresh();
});

api.onStatus((next) => {
  state = next;
  render();
});

(async () => {
  try {
    state = await api.status();
    render();
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
  }
})();
