# 重启按钮补丁（`dsh-recovery\restart-button`）

> 原独立工具名 `dsh-restart-button-patch`，现已并入恢复器仓库，成为 `dsh-recovery\restart-button\`：
> 同一份实现既提供**恢复器界面里的「重启按钮」页签**（一键安装 / 校验 / 还原），
> 也保留下面这套**命令行入口**（DSH 完全起不来、连恢复器都不想开时用）。

给官方 **DeepSeek Harness** 桌面壳（`@deepseek-ai/dsh-desktop` 0.2.2-rc.5）的标题栏菜单栏
加一个 **「重启」** 按钮，位置在「应用」「编辑」右侧。

菜单结构变化（只动这两处）：

| 菜单 | 改前 | 改后 |
| --- | --- | --- |
| 应用 | … / 分隔线 / **刷新页面** / **重启应用与 Host** / 分隔线 / … | … / 分隔线 / 分隔线 / … |
| 编辑 | 撤销、重做、剪切、复制、粘贴、删除、全选 | 不变 |
| **重启**（新增） | — | **刷新页面** / **重启应用与 Host** / **重启到恢复模式** |

- 「刷新页面」「重启应用与 Host」原先是开发模式专属条目（`development ? [...] : []`），
  现在移出应用菜单、改由「重启」菜单提供，**在任何构建里都可见**。
- 「重启到恢复模式」是新条目：先拉起 **DSH 恢复器**（本工作区 `dsh-recovery`），成功后再退出 DSH；
  拉起失败时弹错误框并**保持 DSH 运行**，不会把应用关掉。
- 按钮文案复用现有本地化键：中文「重启」、英文 `Restart`。

## 快速开始

**方式一（推荐）：恢复器界面**。启动 `dsh-recovery.cmd`，切到「重启按钮」页签：
状态卡会显示两个条目的当前内容（已安装 / 未安装 / 内容未知）、头部 integrity 是否一致、
是否有原始备份，并提供**安装补丁 / 校验内容 / 还原补丁**三个按钮；「补丁工具」卡里还能直接
打开工具目录、状态文件与备份目录。安装成功后页签会显示「已安装 2/2」，并提示重启后生效。

![「重启按钮」页签](../docs/restart-button-tab.png)

**本机当前状态（2026-12-27 复核，DSH 0.4.0-rc.1）**：两个文件都明显变大——
`lib/main.js` 1050174 → **1108952 B**、`lib/preload-app.cjs` 145801 → **171673 B**。
这一版自动重建**报出锚点没命中**（`去掉 applicationItems 里的开发块` 匹配 0 次），所以人工更新了编辑表
（见下文「上游改动对补丁的影响」）。重建并 `apply` 后回读通过，`status` 报两个条目「已安装（= 载荷）」，
填充 74 B / 36 B；rc.5 的旧备份已归档到 `backup/stale-0.3.0-rc.5-2166715e06e8-…`，新备份对应 rc.1。

**2026-12-31 复核（DSH 0.4.0-rc.2，`327753d5d265`）**：更新后补丁再次被整包替换掉，但这次**自动重建成功**——
长度与 rc.1 相同（1108952 / 171673 B），`main.js` 官方 sha256 变为 `beacb2c0…`，preload 仍 `e5e5ac29…`；
载荷自动生成在 `.runtime\payload\0.4.0-rc.2-327753d5d265\` 并安装（main 补丁后 `3e3419d9…`，preload `9b0a28ce…`），
仓库里的 `payload/` 仍是 rc.1（自动重建不进仓库）。rc.1 的旧备份归档到 `backup/stale-0.4.0-rc.1-ffc697bec91f-…`。

**从 v1.12.0 起不用再手动适配**：`apply` 发现仓库载荷的 `build.json` 构建标识与归档的
`version+commit` 不一致时，会按归档里的官方条目自动重建载荷到 `.runtime\payload\<版本>\`
再安装；恢复器「快速恢复」面板顶部也有「加入重启按钮」按钮。只有自动重建报出锚点没命中时，
才需要按下面的「上游改动对补丁的影响」更新编辑表。

（0.3.0-rc.4 / rc.5 两次更新都靠自动重建装回，没有改代码；0.4.0-rc.1 是 v2.0.0 人工适配的那次。）

旧备份一律不能跨版本还原——见「升级流程」第 2 步，以及后面「应用更新后补丁消失」。

**方式二：命令行**（本目录）：

```bat
cd "D:\Workspace\workshop\dsh-recovery\restart-button"
status.cmd     :: 只读：当前 asar 是原始内容还是补丁内容
install.cmd    :: 写入补丁（可在 DSH 运行中执行）
verify.cmd     :: 只读：回读两个条目、校验头部 integrity 与语法
revert.cmd     :: 还原为安装前的字节
```

安装后**重启 DeepSeek Harness**（或「应用 → 退出」再打开）即可看到「重启」按钮。

也可以直接调用：

```bat
node lib\apply.cjs status  [--archive <app.asar>]
node lib\apply.cjs verify  [--archive <app.asar>]
node lib\apply.cjs apply   [--archive <app.asar>] [--backup-dir <dir>] [--state <file>]
node lib\apply.cjs revert  [--archive <app.asar>] [--backup-dir <dir>] [--state <file>]
```

默认目标：`D:\Dev Tools\DeepSeek Harness\resources\app.asar`（可在 `config.cmd` 里用 `DSH_ASAR` 覆盖）。
恢复器界面不用这个默认值：它按自己解析出的目标应用，取 `<安装目录>\resources\app.asar`。

`lib\patch.cjs` 是库本体（界面与命令行共用），**所有函数都能在 Electron 里安全调用**：

```js
const patch = require("…\\dsh-recovery\\restart-button\\lib\\patch.cjs");
patch.status({ archive });   // 只读：条目内容判定 + 头部 integrity
patch.verify({ archive });   // 只读：integrity + 载荷比对 + node --check
patch.apply({ archive });    // 等长原地写入（可在应用运行时执行）
patch.revert({ archive });   // 用备份字节还原
```

- 备份/状态文件的落点由 `patch.pathsFor(archive)` 决定：默认归档走**工具根目录**（`backup\` +
  `state.json`）；其它路径的归档走**按目标归档**布局（`backup\<路径哈希前 12 位>\` +
  `state-<哈希>.json`），这样多个安装目录互不干扰。
- 在 Electron 进程里调用时，库自己会临时设置 `process.noAsar = true`：Electron 打过补丁的
  `fs` 会把任何含 `.asar` 的路径当成虚拟目录，不绕过就会 `ENOENT`。

## 为什么要「等长原地改写」

`app.asar` 的头部是一张 JSON 表，记录每个文件在归档里的 `offset` 与 `size`。
运行中的应用**只读一次头部**并缓存，之后按需用这些偏移懒读文件（Web 客户端分块、插件等）。

因此任何改变文件长度的写法都会平移后续所有条目，**正在运行的窗口会开始读到错位数据**；
新增文件同样会让头部 JSON 变长、平移全部偏移。本工具因此只做一件事：

> 用**长度完全等于头部 `size`** 的字节，原地覆盖 `lib/main.js`（838520 B）与
> `lib/preload-app.cjs`（128716 B），并把头部里这两个条目的 `integrity.hash` / `blocks[]`
> 哈希串替换为新内容的 sha256（同为 64 个十六进制字符，长度不变）。

结果是：**偏移、长度、头部结构全部不变**，所以可以在 DSH 运行中直接安装，
不会破坏当前会话，只需重启应用生效。

为了凑出「等长」，载荷还做了一点无害的取舍：删掉若干**纯文档 JSDoc 注释**
（`writeFileAtomic`、`DesktopHostProcess` 构造函数、共享纹理适配器探测、
`syncWindowFullscreen`、`installWindowsMenu`），
并用一行 `// dsh-restart-button-patch:====...`（README 指针）精确补齐剩余差量。
（这行字面量里的 `dsh-restart-button-patch` 是**已装进线上 asar 的载荷内容**，改名会让载荷哈希
与线上内容不再相等，所以刻意不改。）
`lib/build-payload.cjs` 会打印每一条的字节增量、断言每条替换**恰好命中一次**、断言最终长度等于目标长度。

## 载荷与源码

```bat
node lib\build-payload.cjs          :: 只报告：打印每条改动与字节差
node lib\build-payload.cjs --write  :: 生成 payload\lib\{main.js,preload-app.cjs} + payload\build.json
```

- 源码基线：**`app.asar` 里的官方条目本身**。`build-payload.cjs` 直接读归档（不是在磁盘上留一份
  解包副本），所以「适配当前版本」就是一条命令：官方更新后跑 `--write` 即可，不存在「基线还停在
  上一版」的隐性错配。手工副本仍可用 `DSH_PATCH_SRC=<目录>` 指向（研究上游改动时用）。
  - 归档里如果已经是补丁内容，构建会**明确拒绝**并提示去安装或等官方更新，而不是拿自己的产物当源码。
  - 当前基线是 **0.4.0-rc.1**：`main.js` 1108952 B（sha256 `980a9c33…`）、
    `preload-app.cjs` 171673 B（sha256 `e5e5ac29…`）。
- 目标长度从 asar 头部实时读取，不写死；长度不符会直接报错中止。
- 生成的载荷已通过 `node --check`；当前载荷（0.4.0-rc.1）sha256：
  - `lib/main.js` → `c3a2a43640f8a072…`
  - `lib/preload-app.cjs` → `9b0a28ce90b84ad4…`
  - 每次重建都会变，以 `payload/build.json` 与 `state.json` 为准。

### 上游改动对补丁的影响（0.2.2-rc.2 起）

升级到 0.2.2-rc.2 后 `build-payload.cjs` 的编辑表**有一处必须跟着改**，否则重建会直接报
「匹配 0 次」中止：

1. `DesktopHostProcess` 构造函数的 `primaryRuntime` 说明改写了（rc.1 是「when supplied, missing
   sibling `office-skills` resources fail Host startup」，rc.2 换成「the Host exposes it to its
   profile as `DSH_PRIMARY_RUNTIME`」）。该条编辑现在有三个候选（rc.2 / rc.1 / 更早），
   `pickCandidate()` 选「恰好命中一次」的那个。

其余锚点（开发块排版、`applicationItems`、`windowsMenu` 白名单、en/zh 文案、`createButton`、
方向键、两段被精简的注释）逐字未变——所以 0.2.2-rc.1 那次改的两个候选仍然有效，无需再动。

**0.3.0-rc.1 的差异**：又一处「等长代价」失效——`DesktopHostProcess` 的 8 行 `@param` 注释被上游
改写成一行 `options` 说明，旧候选匹配 0 次。现在这一条按 0.3.0-rc.1 的原文整块替换；
另外新增一条对「共享纹理适配器探测」注释的精简来吸收多出来的字节。开发块排版、
`applicationItems`、windowsMenu 白名单、en/zh `restartAppHostMenu` 文案、preload 的按钮数组、
方向键循环、`syncWindowFullscreen` 与 `installWindowsMenu` 两段注释都仍然逐字命中。

本次等长取舍量（0.3.0-rc.1）：`main.js` −993 B 注释、+1455 B 代码（含 −278 B 的开发块），
剩 18 B 由填充注释吃下；`preload-app.cjs` −209 B 注释、+200 B 代码，剩 9 B 同样由填充注释补齐
（都在 `MAX_PAD = 400` 以内）。

**0.4.0-rc.1 的差异（v2.0.0 人工适配）**：这是第一次自动重建真的失败（锚点 0 次命中），上游改了三处：

1. `applicationItems()` 的开发块里 `app.relaunch()` 变成
   `app.relaunch({ args: relaunchArguments(process.argv) })`——重启应用时保留启动参数。
   现在开发块有第三个候选 `MAIN_DEV_BLOCK_040`，插入的 `restartItems()` 里的「重启应用与 Host」
   也改用同样的调用。
2. `windowsMenu` 的弹窗分支从三元表达式改成 `if (name === "application") … else if (name === "terminal") …`
   （Linux 终端菜单），白名单里也多了 `!(name === "terminal" && process.platform === "linux")`。
   编辑表对这两条都保留新旧两种候选，并用 `to(from)` 按命中的候选生成对应的补丁写法。
3. 桌面语言从 2 种（en/zh）变成 **8 种**（多了日、西、法、德、俄、葡）：新增的 `restartRecoveryMenu`
   现在 8 种语言都补了文案；多出来的约 500 B 由一条新的纯文档注释精简
   （`takeOverExitedLock`，−473 B）吸收。

preload 侧：`syncWindowFullscreen` 的文档改成覆盖 Linux，`installWindowsMenu` 改名为
`installCaptionMenu`（文档改为 workspace caption menubar）——两条精简编辑都加了新候选；
`createButton("restart", 2)`、按钮文案、方向键循环、`buttons[1].textContent` 这些锚点未变。
`writeFileAtomic` 的文档多了三行 `@param`，但原精简段仍逐字命中（替换后保留那三行）。

本次等长取舍量（0.4.0-rc.1）：`main.js` −2151 B 注释（含 −319 B 开发块）、+2408 B 代码，剩 74 B
由填充注释吃下；`preload-app.cjs` −236 B 注释、+200 B 代码，剩 36 B 由填充注释补齐。

### 有没有永久的办法？（结论：没有，但有「自动恢复」）

**为什么必须承认做不到永久**：官方更新是**整包替换** `resources\app.asar`，而这个归档里
没有任何可以挂载外部代码的扩展点（Electron 的 `asarIntegrity` 会校验头部哈希，
也没有 `resources\app\` 未打包目录可用来覆盖）。补丁改的是归档里的两个文件，
归档被换掉，补丁就没了——这是机制决定的，不是工具写得不够好。

**能做到的是「下次启动自动补回来」**：`guard.cmd` 是一个启动守卫，
把桌面快捷方式指向它，每次启动先跑一次只读的 `verify`：

- 补丁在 → 直接启动，不写任何字节；
- 补丁不在（刚更新过）→ 自动 `apply` 重新装上，再启动。

它有三条刻意的设计，都是踩过坑之后加的：

1. **不重复启动**：先查 `DeepSeek Harness.exe` 是否已在运行，在运行就直接放行。
   早先的版本会在用户已经开着 DSH 时再点一次，导致两个实例抢同一个 profile。
2. **不因为补丁失败就不让用**：`apply` 出错只打印一行警告，应用照样启动。
   菜单没有就没有，应用不能因此打不开。
3. **不依赖 PATH**：快捷方式从资源管理器启动时环境里没有 `node`，
   所以用**应用自带的** `resources\runtime\primary-runtime\dependencies\node\bin\node.exe`。

```bat
rem 把快捷方式指向守卫（本机已完成，原始目标记录在 shortcut-original.json）
node restart-button\restore-shortcut.cjs   :: 想还原成直接启动应用时执行
```

> 这个守卫是**本机**的一部分，不在版本库里（`shortcut-original.json` 含绝对路径，已 gitignore）。
> 换机器或重装系统后需要重新指向一次，见 `guard.cmd` 顶部注释。

### 守卫曾经没生效：应用在运行时它直接放行了（v1.10.7 修复）

第一次装守卫后，DSH 又更新了一次，按钮依旧消失，而 `%TEMP%\dsh-restart-guard.log`
**根本不存在**——说明守卫压根没跑修补丁那一段。

原因是顺序写反了。旧版第一条判断是「应用在不在运行」：

```bat
tasklist ... | find "DeepSeek Harness.exe"
if not errorlevel 1 goto launch      / rem 在运行 → 直接放行，跳过补丁检查
```

而**官方更新器会把新版本自己拉起来**。所以用户下次点快捷方式时，应用早就在运行了，
守卫看到「已在运行」就跳过了整个修补流程。补丁永远修不上。

现在改成：**先检查并修补补丁，再决定要不要启动**。运行状态只影响最后那一步。

```
verify 通过        → 不写任何字节
verify 不通过      → apply 重装
然后：已在运行     → 提示「补丁已修好，重启后菜单生效」，不启动第二个实例
      未运行       → 正常启动
```

三条不变量，`--verify` 里各有断言：

1. `apply.cjs verify` 的调用位置必须**早于** `IMAGENAME eq DeepSeek Harness.exe` 的检测；
2. `.cmd` 必须**全部是 CRLF**——`cmd.exe` 按字节偏移读批处理文件，混进裸 LF 会把注释
   切成碎片当成命令执行（症状是 `'em' is not recognized as an internal or external command`）；
3. `tasklist` 与 `find` 用**绝对路径**调用，避免被同时装了 MSYS/Git-Bash 的机器上的同名命令抢答。

### 同一版本换行号：长度相同不等于同一个构建（v1.10.4 修复）

`0.2.2-rc.2 → rc.3` 只改了一行版本字符串，两个构建的 `lib/main.js` **都是 848505 字节**。
v1.10.3 的备份判据**只比长度**，于是把 rc.2 的旧备份当成「与当前一致」保留了下来——
那一刻点「还原补丁」会把 rc.2 的内容写进 rc.3 的归档，得到一个版本号错乱的半坏状态。

现在备份归属由归档自己的 `dshBuildCommit` 判定（写在根 `package.json` 里，每次发布都变）：

- 新备份在 `manifest.json` 里记下 `buildId` 与 `version`；
- 旧工具写的、没有 `buildId` 的备份，从备份字节里扫出它的版本串（`return "0.2.2-rc.2";`）来认；
- 两者都判不出来时才退回长度比较，而不是假假设「一样长就是一样」。

### 备份里绝不能装载荷（v1.10.4 修复）

修上面那个问题时又踩到一个：`apply` 拿「当前条目内容」当备份。
当条目**已经打过补丁**时，这样存下来的备份就是载荷本身——
点「还原」等于把载荷覆盖载荷，菜单永远回不来，而状态却会显示「已还原」。

现在分两种情况：

- 条目还是原件 → 照常备份，并记下构建；
- 条目已是载荷，且没有可用备份 → **明确报 `unavailable`**：
  原始字节已经不在归档里了，伪造一份只会制造更糟的假象。

另外备份修复不再挂在「是否写入补丁」之下：`apply` 对**每个条目**都会检查备份归属，
即使补丁已经装好（这时只归档旧备份，不碰归档字节）。

### 应用更新后补丁消失（v1.10.3 修复）

官方更新会**整体替换** `app.asar`，于是两个条目回到官方内容、补丁消失，而磁盘上还留着**上一个
版本**的备份。这两个事实叠在一起会造成一个很难发现的假象：

- `status` 只检查备份文件**存不存在**，所以页面上仍写「有原始备份」；
- 但备份是旧版本的字节，长度和当前条目不同，`revert` 的长度校验必然中止。

也就是说，用户以为能回滚，直到真正需要回滚的那一刻才发现不能。现在三处一起改了：

1. **判定**：备份长度 ≠ 当前条目长度时，判定为「未安装（应用更新过，备份属于更新前的版本）」，
   而不是含糊的「未知内容」——后者会让人以为文件被什么东西写坏了。
2. **备份**：`apply` 发现旧备份长度不符时，先把它移到 `backup/stale-<字节数>-<时间戳>/`（**保留、
   不删除**，那是那个版本唯一的原始副本），再用当前字节建新备份。
3. **还原**：`revert` 遇到长度不符时给出的错误会直说「这不是补丁装坏了，而是应用更新过，
   重新执行 apply 会归档旧备份」，而不是只报一句长度不同。

`--verify` 相应新增 15 项检查，用一个小型合成 `app.asar` 覆盖「安装 → 还原 → 应用更新 →
重新安装 → 再还原」全链路，不再依赖 208 MB 的官方包。

## 改动内容（逐处）

`lib/main.js`

1. 删掉 `applicationItems()` 里的开发块（`...development ? [ 分隔线, 刷新页面, 重启应用与 Host ] : []`，各版本均为 −278 B）。
2. 新增 `RECOVERY_CONSOLE` / `launchRecoveryConsole()` / `restartItems()`（+1288 B）。
   恢复器路径**按本仓库位置推导**（`build-payload.cjs` 里由 `PROJECT/../.runtime` 算出），
   不再写死某一个工作区；运行时仍可用 `DSH_RECOVERY_CONSOLE` 覆盖：

```js
const RECOVERY_CONSOLE = process.env.DSH_RECOVERY_CONSOLE
  ?? "D:\\Workspace\\workshop\\dsh-recovery\\.runtime\\dsh-recovery.exe";

const launchRecoveryConsole = () => new Promise((resolve) => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;          // 否则 Electron 会以纯 Node 模式启动，窗口不出现
  const child = spawn(RECOVERY_CONSOLE, [], { detached: true, stdio: "ignore", env });
  child.once("error", (error) => { console.error("recovery console", error); resolve(false); });
  child.once("spawn", () => { child.unref(); resolve(true); });
});
```

  `restartItems()` 返回三项：`{ role: "reload" }`、`{ click: app.relaunch() + quitWithoutConfirmation() }`
  （与原开发块逐字相同）、`{ click: 拉起恢复器 → 成功才 quitWithoutConfirmation() }`。
3. `windowsMenu` IPC 白名单加入 `"restart"`，菜单项分支变为
   `name === "application" ? applicationItems() : name === "restart" ? restartItems() : [ …编辑项… ]`。
4. en/zh 文案各加 `restartRecoveryMenu`（`Restart into Recovery Mode` / `重启到恢复模式`）。

`lib/preload-app.cjs`

1. `const buttons = [createButton("application", 0), createButton("edit", 1), createButton("restart", 2)];`
   —— 第三颗按钮由同一套 shadow DOM 样式与 `windowsMenu` IPC 渲染，位于「编辑」右侧。
2. `buttons[2].textContent = messages.restartApplication;`（中文「重启」/ 英文 `Restart`）。
3. 左右方向键导航改为 `buttons[(index + 1) % buttons.length]`，三颗按钮间循环。

## 文件与状态

| 路径 | 说明 |
| --- | --- |
| `lib/asar.cjs` | 极简 asar 读写：pickle 头解析、条目定位、原地等长写入 + 头部哈希串同步 |
| `lib/patch.cjs` | **库本体**：`status` / `verify` / `apply` / `revert` + `pathsFor` 布局解析，带日志回调与 `withoutAsar()`；恢复器界面直接 require 它 |
| `lib/build-payload.cjs` | 由原始源码 + 编辑表生成等长载荷（可重复执行、可审计） |
| `lib/extract.cjs` | 从线上 asar 解出**未打补丁**的 `lib/main.js`、`lib/preload-app.cjs` 到 `..\.dsh-src\lib\`，即升级后重建载荷的第一步 |
| `lib/apply.cjs` | 上面那个库的 `status` / `verify` / `apply` / `revert` 命令行外壳 |
| `lib/inspect.cjs`、`lib/list.cjs`、`lib/find-slack.cjs` | 侦查工具：列 asar 条目、看条目 sha256/integrity、找可裁剪的注释块 |
| `payload/lib/*`、`payload/build.json` | 生成好的载荷字节与其哈希 |
| `backup/*.orig`、`backup/manifest.json` | **安装前**两个条目的原始字节（838520 + 128716 ≈ 945 KB），`revert` 的来源 |
| `state.json` | 最近一次 `apply` 的记录（时间、哈希、头部哈希串更新处数） |
| `config.cmd`、`install.cmd`、`status.cmd`、`verify.cmd`、`revert.cmd` | 命令行入口（自动查找 node，`DSH_ASAR` 可覆盖目标） |

`revert` 之后整包会**逐字节**回到安装前状态（见下）。

## 已验证的事实

1. **等长**：载荷长度 838520 / 128716，与头部 `size` 完全一致；`apply` 对长度不符的情况直接中止，
   且在写任何字节之前完成备份。
2. **可逆（整包级别）**：在 asar **副本**上做 `revert` → `apply` → `verify`，
   两次改写各动 2 个条目，最后整包 sha256 与操作前**完全相同**：
   - 副本来自当前线上补丁态整包 `ddac77a0ef2233768885126d1076982f56c54bbf2e1dbf2f2fee75753e15741a`（213202918 B，0.2.2-rc.1）；
   - `revert`（touched 2）→ 得到官方原始整包 `5fa8a6b21bceb8f3e99e30efa2270efd0cc773a11e42aa0488f804a64b34e637`；
   - `apply`（changed 2）→ 又回到 `ddac77a0…`，`verify` failures 0；副本与临时文件随后删除。
   早期版本（0.2.0-rc.2、0.2.1-rc.2、0.2.1-rc.3、0.2.1-rc.5）上也做过同样的 `apply → verify → revert` 往返，
   当时分别复原到 `3f5cc17f99209f36799a373e0741d4890dbc384d2020877cd2755d9305c4e3a7`、
   `47874618bf5b3011fcaac10cd4c85f69da333e70d4f99b921207c78d0999512a`、
   `04b32e3a872826ba15cfb2081c6a929a8d4ecaa65e09a2543e5a6b30e2eff1f0`、
   `e1b6f25fa937da98086c3e77af77aa14791105963c4d337a1c42179d232c6915`；
   并入恢复器后又用**界面按钮走的同一套代码**（`app\backend\restart-button.js`）复测过一遍。
3. **头部自洽**：两个条目的 `integrity.hash` 与 `blocks[0]` 都被同步为新内容哈希，
   回读校验为「头部 integrity 与内容一致（1 块）」，`node --check` 通过。
4. **语义核对**：`git diff --no-index ..\.dsh-src\lib\<file> payload\lib\<file>` 的 6+3 个 hunk
   与上面的改动清单逐行一致（除此之外没有别的差异）。
5. **恢复器启动方式**：用独立 Node 探针按 `launchRecoveryConsole` 的完全相同参数
   （`detached`、`stdio:"ignore"`、删除 `ELECTRON_RUN_AS_NODE`）拉起 `.runtime\dsh-recovery.exe`，
   进程与窗口（标题「DSH 恢复器」）正常出现 —— 该探针环境里 `ELECTRON_RUN_AS_NODE=1` 确实被继承，
   所以那行 `delete` 是必需的。
6. **本机已安装**：`apply` 已写入线上 asar，`status` 报「已安装（= 载荷）」，
   恢复器页签显示「已安装 2/2 · 头部 integrity 一致 · 有原始备份」。
7. **界面自检**：恢复器带 `--ui-check`，会真的开一次窗口、点开「重启按钮」页签，
   断言九个页签、桥接口、活动面板文案与按钮可用状态，然后截图退出（见 `dsh-recovery\README.md`）。

## 注意

- **必须重启 DSH 才生效**：`lib/main.js` / `lib/preload-app.cjs` 只在启动/建窗时读取。
  重启会结束当前这个会话（我运行在 DSH 内部），所以最终效果需要你重启后确认。
- **官方更新会覆盖 asar**：DSH Desktop 升级后 `resources\app.asar` 会被替换，补丁消失，需要重打。
  正确顺序（本机 0.2.0-rc.2 → 0.2.1-rc.2 → 0.2.1-rc.3 → 0.2.1-rc.5 → 0.2.2-rc.1 都踩过）：
  1. 用 `lib/extract.cjs`（或等价的 asar 读取）把官方新的 `lib/main.js`、`lib/preload-app.cjs`
     解到 `..\.dsh-src\lib\`，覆盖旧基线；
  2. **先把旧的 `backup\` 根目录里的 `*.orig` 与 `manifest.json` 搬走**——`apply` 只保留"首份备份"。
     留着旧版备份时：长度变了 `revert` 会因长度不符失败；长度没变（如 rc.2 → rc.3）更糟，
     `revert` 会把**上一版**的字节写回去，校验还全过，但内容是错的。搬走后归档成
     `backup\v<版本>-<时间戳>\` 便于追溯；
  3. `node lib\build-payload.cjs --write`（长度从新头部读，不符会报错中止）；
  4. `node lib\apply.cjs apply`，再 `status` / `verify` 确认。asar 大小与偏移全程不变。
  0.2.1-rc.5 这次 rc.3 → rc.5 的 `lib/main.js` **只差一行**（`desktopClientVersion()` 里的版本字符串），
  `preload-app.cjs` 完全相同，所以载荷里只有 `main.js` 的哈希变了。
  0.2.2-rc.1 这次则是**大改**：两个文件都接近翻倍，编辑表里两个锚点（开发块排版、
  `DesktopHostProcess` 的 JSDoc）随之更新；照旧流程走即可，`build-payload.cjs` 会在锚点
  匹配不到时直接报错，不会静默写出错误载荷。
- **请用本工具的 `revert.cmd`**，不要用 `dsh-restart-menu-patch\revert.cmd`：后者会把 asar
  回滚到更早的原始构建，连「重启」按钮一起抹掉。
- 安装/还原只改 `resources\app.asar` 里这两个条目（外加它们头部的哈希串），
  不触碰装机目录里的其它文件；`app.asar.dsh-restart-backup`（旧工具的整包备份）保持不动。
- 恢复器路径可用环境变量 `DSH_RECOVERY_CONSOLE` 覆盖（在 DSH 的进程环境里设置）。
- 仅针对本机这个版本（`@deepseek-ai/dsh-desktop` 0.2.2-rc.1，asar 213202918 B，
  条目 lib/main.js 838520 B / lib/preload-app.cjs 128716 B）。
