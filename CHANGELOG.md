## v1.9.3

### 🐞 升级更托底：自动检查失败会提示、装坏能回滚、卸载项信息补全

- **自动检查失败轻提示（F6）**：启动自动检查因网络失败时不再静默，给一次轻提示「自动检查更新没成功（连接超时），可在更新窗手动点【检查更新】」；同一次运行只提示一次。
- **升级前备份与失败回滚（P1）**：安装版升级前把当前安装目录整份备份到临时目录；装失败或装坏时自动把备份盖回安装目录，并在提示里写明「已用升级前备份回滚」；装成功即删除备份，不占空间。
- **安装后自检（P3）**：升级成功不再只看版本号——还会校验 `resourcespp.asar` 存在且非空，装出空壳则按装坏处理并回滚。
- **卸载项信息补全（P2）**：启动时补写注册表 `InstallLocation`；增量补丁成功后同步 `DisplayVersion`，不再出现「程序已经是新版本、卸载项还写旧版本」。
- **不变的部分**：业务逻辑与更新链路（增量/校验/续传/镜像选源）不变。
- **发布前验证**：`node --check` 全过；`scripts/verify-*.js` 32/32 通过。

## v1.9.2

### 🐞 过期的下载残件不再反复提示

- **清理过期残件（F7）**：启动或打开更新窗时会检查上次留下的半截安装包；若它的目标版本**不高于当前版本**（说明早已装过），连同同名 `.part.json` 一并清理，不再反复提示「上次下载未完成」。修掉「升级到 1.9.1 后每次启动都提示已下 14.3 MB」的误报。
- **保持不变**：1.9.1 的启动自动提示与 1.9.0 的四项更新链路修复（空格目录提示、增量残件、退出保残件、reason 码转人话）全部不变，业务零改动。
- **仍待办**：自动检查失败时的一次性轻提示（F6）；安装器备份回滚、注册表 InstallLocation、安装后自检（P1–P3）。

## v1.9.1

### 🐞 退出重开后，没下完的安装包会主动提示

- **启动即提示（F5）**：应用启动 1.2 秒后检查有没有上次退出留下的半截安装包；有就直接打开更新窗，显示「上次下载未完成，已下 XX MB，可继续」+ 主按钮【继续下载】，不必自己再去点【检查更新】。同一进程只提示一次，避免反复弹窗。
- **保持不变**：1.9.0 的四项修复（安装目录含空格提示、增量残件不再作废、退出保留残件、reason 码转人话）与全部业务逻辑不变。
- **仍待办**：自动检查失败时给一次性轻提示（F6）；安装器备份回滚、注册表 InstallLocation、安装后自检（P1–P3）。

## v1.9.0

### 🐞 更新链路四修：提示不再被吞、增量不再因残件作废、退出后可续传

- **安装目录含空格（N1）**：`commitInstaller` 直接判失败时，主进程不再把它改写成「安装助手没有返回启动回执」——真实原因与文案原样透传；更新窗新增「安装目录含空格，无法自动升级」状态，并给出「点【打开安装包】→ 装到不含空格的路径」的出路。
- **增量回退全量（N2）**：staging 目录改为每次唯一（`dfl-pack-<版本>-<时间戳>`），解包前用带重试的递归清理；两次解包失败后立即清掉 staging。1.8.9 真机那条「增量包解压失败 → 74.9 MB 全量」不再复现：清掉残留后同一机器增量一次成功（595,680 B / 10.9 秒）。
- **退出即丢残件（N3）**：退出程序不再删除半截安装包与 `.part.json`；重开更新窗优先提示「上次下载未完成，已下 XX MB，可继续」+ 主按钮【继续下载】，点它从断点续，不从头重下。
- **失败文案转人话（UX）**：检查失败里的内部 reason 码（`remote-timeout`、`remote-dns` 等）统一转成「连接超时」「域名解析失败」，未知码保留原文不丢定位。
- **不变的部分**：歌词、缓存、曲库、识别、悬浮窗与设置业务零改动；增量打包、校验、镜像选源与续传策略不变。
- **发布前验证**：`node --check` 58 文件全过；`scripts/verify-*.js` 32/32 通过（其中 9 个在 Electron 内运行）；随语义更新的三处用例 `verify-delta-181` 32/0、`verify-update-15` 116/0、`verify-update-158` 154/0。

## v1.8.9

### 🔧 空版本取证：只升版本号，让 1.8.8 的空格目录保护与三态界面在真机生效

- **本版代码零改动**：`package.json` 由 1.8.8 → 1.8.9，`js/**`、`renderer/**`、`main.js`、`preload.js` 与 1.8.8 逐字节一致，功能完全相同；不升级也不影响使用。
- **为什么必须发一个空版本**：1.8.8 新增的「安装目录含空格即判失败」在 `js/updater.js` 的 `commitInstaller` 里，由**当前安装的那一版**执行——1.8.7 作接收端时仍是旧代码，所以 1.8.7→1.8.8 那一跳拍不到这条保护；存在 1.8.9 之后，1.8.8 才能在真机当接收端走一次真实更新。
- **本版真机取证点**：① 1.8.8 装在含空格目录 → 更新被拦下并提示改到无空格路径（不写 ps1、不拉起助手）；② 无空格目录 → 正常增量升级（记录下载量与本版 `FileVersion`）；③ 断网 / 中断 → 失败态单主按钮【重试下载】/【继续下载】、三态内容居中；④ 已是最新态。
- **不变的部分**：增量打包、下载、校验、续传、镜像源、歌词与缓存业务零改动；不发布预发布版；目录整理不涉及。
- **发布前验证**：`node --check` 56 个文件全过；1.8.8 五个新用例复跑 `verify-release-assets-188` **30/0**、`verify-settings-migrate-188` **17/0**、`verify-version-188` **30/0**、`verify-dirspace-188` **16/0**、`verify-pipeline-log-188` **14/0**；主回归 `verify-update-158` **154/0**、`verify-update-160` **34/0**、`verify-update-ui-186` **63/0**、`verify-update-ui-15` bad **33** / trunc **34** / latest **25** / interrupted **22**；其余 `verify-asar-183` **10/0**、`verify-role-15` **145/0**、`verify-close-14` **39/0**、`verify-layout` **13/0**、`verify-ui-113` **10/0**、`verify-delta-181` 全通过；打包后 `verify-release-assets-188` **30/0**（六件齐备、zip 与 pack 的 size/sha256 逐项一致）。

## v1.8.8

### 🧹 发布侧与卫生：缺件不再静默发布，死配置字段随下次保存清掉，日志不再无限长

- **发布侧（R13）**：`scripts/make-version-json.js` 生成清单前硬校验 `pack-<ver>.json` 与 `files-<ver>.zip` 齐备、zip 的 size/sha256 与 pack 清单逐项相等——缺件、字节不一致或解析失败即列出缺失项并中止（exit 1），不写 `version.json`；删掉「读不动就静默退回纯全量清单」的旧分支。
- **安装目录含空格（N6）**：NSIS 的 `/D=` 不能加引号、只能放命令行最后，安装目录含空白必定装坏。`commitInstaller` 现在直接返回失败并提示「请手动双击已下载的安装包，并把安装目录改到不含空格的路径」，不写助手脚本、不拉起助手。
- **预发布版本排序（N7）**：`parseVersion`/`compareVersions` 支持 `-alpha` < `-beta` < `-rc` < 其它后缀（字典序）< 正式版，编号按数字比（`rc.10 > rc.2`）；`notifyOnMismatch` 触发的提示改说「版本不一致，是否立即更新？」，安装确认框首句同步换词。仍不发布预发布版。
- **死配置字段（N4）**：`settings.load()` / `save()` 剔除已废弃的 `updateSourceUrl` / `updateSourceDir`，旧用户配置下一次保存时清掉；其它键（含未知历史键）与顺序不变。
- **日志轮转（N8）**：`pipeline.log` 超过 256 KB 轮转为 `pipeline.log.1`（与增量诊断日志同款，保留一份备份），不再无限增长。
- **不变的部分**：更新窗口交互、下载、校验、续传、增量替换、镜像源与业务代码（歌词/缓存/曲库/识别）零改动；目录整理 W1–W4 未动，另需逐项确认。
- **发布前验证**：新增 5 个用例 `verify-release-assets-188` 30/0、`verify-settings-migrate-188` 17/0、`verify-version-188` 30/0、`verify-dirspace-188` 16/0、`verify-pipeline-log-188` 14/0；回归 node 组 17 脚本 + Electron 组 7 用例全绿（158 154/0、160 34/0、ui-186 63/0、ui-15 33/34/25/22）；两处测试适配：158 V10 改为「pipeline.js 仅允许 N8 轮转」受限断言 + 放行 .docx 物料并剥离 porcelain 引号；160 夹具目录 `app dir` → `app-dir`。

## v1.8.7

### 🧭 更新窗交互与布局：失败只给一个按钮，空白收进居中，兜底链接跟着生效源走

- **问题**（1.8.6 真机与离线取证）：失败页同时摆着【重试下载】【立即更新】【打开发布页】【复制下载链接】【关闭】五个按钮，两条路互相拆台；580 宽的窗里 5 个按钮挤一行，按钮文字被压折行；镜像生效时【打开发布页】跳的仍是官方地址、【复制下载链接】给的仍是官方直链；无更新/检查失败/中断态状态行到页脚之间整片空白；官方态来源行还是一整句「官方服务器（GitHub Releases）」，与镜像态「源名 · 域名」两段式不同口径。
- **改法**：①失败态只留一个主按钮：失败在安装准备 →【立即更新】，下载中断且已有已下字节 →【继续下载】（从断点续传），其余 →【重试下载】；另一按钮隐藏，页底红框里那句「点【…】会从断点继续」与主按钮文案同源。②页脚按钮允许折行、按钮文字不折（`flex-wrap: wrap` + `justify-content: flex-end` + `white-space: nowrap`），主按钮固定在右下角最右。③【打开发布页】按当次生效源拼 `releases/latest`（镜像前缀 + 官方页面路径），拿不到源回落官方页；【复制下载链接】改按竞速胜出的源解析，下载地址与界面显示的源一致。④无更新 / 检查失败 / 中断三态内容垂直居中收起空白，窗口仍 580×480，有内容的态保持顶对齐。⑤官方态来源行统一为「官方服务器 · github.com」，完整 URL 只进悬停提示。
- **不变的部分**：镜像集合与超时、sha256 校验、Range 续传、`.part.json` 断点、增量失败回退全量的兜底顺序、窗口尺寸与 IPC 一律不动；歌词渲染、缓存、曲库、播放识别等业务代码零改动。
- **发布前验证**：新增 `verify-update-layout-187`（离线 + 真窗口走真实 `update.css`）25/0；node 组 13 个脚本、Electron 组 7 个用例回归全绿（含 `verify-update-158` 153/0、`verify-delta-181` 32/0、`verify-update-ui-186` 63/0、`verify-update-ui-15` 四场景 33/34/25/22）；同步改写 3 处 1.8.6 遗留的陈旧断言（`verify-update-158` 的 `openExternal` 参数随新签名、`verify-delta-181` 改匹配 `setStageStatus('fallback-full'`、两个 UI 脚本改判单主按钮）。

## v1.8.6

### 🪟 更新窗收口：按钮说什么、状态说什么，都跟当前阶段一致

- **问题**（1.8.5 真机截图）：已经是「已是最新版本」，右下按钮还写着【以后再说】——没有「以后」；来源行把「标签 + 完整代理 URL」拼成一句，被单行省略号截成 `https://gh-proxy.com/https://github…`，看不出走的哪个域名；状态行下面只有一句「已是最新版本」，看不出什么时候查的、跟谁比的；【立即升级】就绪的说明刚写完就被自己藏掉；增量准备阶段没有独立呈现，进度条与文案互相打架；失败一律说「下载不完整」，分不清是检查失败还是下到一半断了。
- **改法**：①新增视图状态 `viewMode`（空闲/下载中/准备中/已就绪/失败/中断/安装准备）与按钮意图 `btnIntent`（更新/重试/提交），不再靠「按钮上的字」反推语义。②状态行按阶段优先级粘性：低优先级事件不会覆盖高优先级（「已改用完整安装包」「从断点继续」写完就站住）。③安装包信息随阶段重渲染：增量下载中「正在下载变化部分（约 X）」→ 改下全量「已改用完整安装包（约 Y）」→ 就绪「本次只替换 N 个文件」。④失败文案与失败阶段同源：检查失败只说「更新检查失败，尚未开始下载」，下载中断写清「已下多少 / 可继续」。⑤增量准备独立成「正在准备增量文件（替换 N 个文件）」阶段，配不确定进度条。⑥【立即升级】就绪时的说明不再被自己藏起来。⑦右下按钮随状态换文案：无更新/失败→【关闭】，下载中→【后台继续，稍后再看】，已就绪→【以后再说】，准备安装→隐藏；文案集中到一处常量。⑧来源行改「源名 · 域名」两段式（如 `国内镜像 · gh-proxy.com`），完整 URL 只进鼠标悬停提示。⑨无更新态补收尾行「刚刚完成检查 · 远端最新 vX.Y.Z」。⑩首帧不再写死「正在检查更新…」，改空状态 + 骨架，恢复状态后再落文案。⑪体积文案统一加「≈」。
- **不变的部分**：镜像集合与超时参数、sha256 校验、Range 续传、`.part.json` 断点、增量失败回退全量的兜底顺序、用户侧无任何更新源配置入口，一律不动；歌词渲染、缓存、曲库、播放识别等业务代码零改动。
- **仍待下一版**：无更新态/失败态窗口中部那片空白（内容顶对齐 + 固定 580×480），留 1.8.7 做紧凑布局。

## v1.8.5

### 🔧 链路止血：增量清单不再超时、增量失败不再锁死、慢网不再被判失败

- **问题**：1.8.4 加了镜像后仍会「连接更新源超时」并回退全量——增量包清单（`pack-<ver>.json`）走的是串行 4 个源 × 8 秒、且没有任何重试，真机日志实测 25 秒才放弃；一次增量失败会在本次运行内永久禁用增量，点【重试下载】也只走 78 MB 全量；下载总时长按 8 KB/s 折算，网速低于它必被判超时，与「慢可接受但不能失败」相反；失败时界面拿不到「已下多少、卡在哪一段」，只能一律说「下载不完整」。
- **改法**：①增量包清单改为全部候选同时竞速（3 个镜像 8 秒、官方 25 秒，先成功者胜），镜像网络类错误重试 1 次，官方不重试；主清单竞速并发由 2 提到 3。②增量禁用改为「只有确定性失败才记」（解包失败/哈希不符/内容不符/内核变化/整包），网络与超时类不禁用；点【重试下载】/【立即更新】即重新给增量一次机会。③下载总时长上限由「按 8 KB/s 折算」改为固定 6 小时，失败只看 20 秒无数据停滞。④失败载荷新增 `phase` 与 `loadedBytes`，界面能分清「尚未开始下载」与「下到一半中断」。⑤`update:source` 返回 `sourceName/sourceLabel`，走镜像时源徽标如实显示。⑥增量件纳入保留计数、清理 staging 壳与超过 7 天的断点 sidecar；⑦安装助手日志改为轮转（保留 `dfl-update.log.1`），跨版本证据不再被清空。
- **不变的部分**：镜像集合与超时参数、sha256 校验、Range 续传、`.part.json` 断点、增量失败回退全量的兜底顺序、用户侧无任何更新源配置入口，一律不动。

## v1.8.4

### 🚀 更新加速：内置国内镜像源，检查更新与下载不再卡在 GitHub

- **问题**：本机到 `github.com` 的出网链路会间歇不可达（TCP SYN 无应答 → 25 秒定时器超时），点「检查更新」经常转圈后报「连接更新源超时」；同一时刻 `api.github.com` 却是通的，说明是单域链路问题而非断网。
- **改法**：新增 `js/update-sources.js`，内置 3 个实测可用的国内镜像（`gh-proxy.com` / `gh-proxy.cn` / `ghproxy.net`）。检查更新时**官方源与第一个镜像同时开跑、先拿到合法清单的胜出**（镜像 8 秒超时、官方 25 秒），两个都失败再按序试其余镜像；**完整安装包与增量小包共用同一套候选列表（镜像优先、官方兜底）**，一个源失败自动换下一个，残件与 `.part.json` 保留、换源后从已落盘字节续传，最终仍由 sha256 把关。
- **界面与日志**：更新窗口的源徽标显示「国内镜像」并标出实际使用的域名；`dfl-delta.log` 的 `start` / `pack-ok` 记录 `source=`，下载失败文案带上「已尝试：某源：失败码」，下次排障不必再猜走的哪条路。
- **不变的部分**：用户侧仍无任何更新源配置入口（沿用 r92 裁定）；第三方自建源（非 GitHub 域）行为完全不变；sha256 校验、Range 续传、`.part.json` 断点、增量失败回退全量的兜底顺序一律不动。
- **镜像可用性（2026-12-25 实测）**：清单 1.8 KB 走镜像 2–6 秒；增量包 546 KB 完整且 sha256 一致（5.8–47.8 秒）；setup 大文件 Range 实测 `gh-proxy.com` 77 KB/s、`gh-proxy.cn` 52 KB/s、`ghproxy.net` 10 KB/s；`ghproxy.imciel.com` 对 setup 直接 403，未纳入清单。另外 14 个常见镜像域名当时全部不可用（超时 / 429 / 停放页）。
- **风险已知**：镜像是第三方前缀代理，理论上可篡改清单并给出自洽的包与 sha256；本版按用户决定「暂不加清单签名」，仅靠 sha256 与多源交叉，风险记入交付说明。

## v1.8.3

### 🔧 修复：增量更新每次都退回完整安装包（Electron asar 补丁拦截 `.asar` 写入）

- **真因**：1.8.1 作接收端那一跳留下的 `dfl-delta.log` 给出决定性文本 —— `extract-failed attempt="1" msg="Invalid package C:\...\dfl-pack-1.8.2\resources\app.asar"`，`code`/`errno`/`syscall` 全空。这不是系统错误，而是 **Electron 主进程的 fs 被 asar 补丁接管**：任何以 `.asar` 结尾的路径都被当 asar 包处理，增量更新解包的第一步正好要写 `resources/app.asar`，于是被判「不是合法 asar 包」直接抛错，一个文件都没写成，程序只能改下完整安装包。1.7.0→1.8.0、1.8.0→1.8.1、1.8.1→1.8.2 三跳倒在同一处，完全同构。两个 Electron 主进程探针实测：普通 `fs` 对该路径读写/拷贝全部 `Invalid package`，同一路径加个 `.bin` 后缀即正常；`process.noAsar = true` 或 `original-fs` 均恢复正常。
- **改法**：新增 `js/fsx.js` —— Electron 下取 `original-fs`（未打补丁的原生实现），纯 node（单元测试、发布脚本）自动回退 `node:fs`，行为与改动前一致。增量链路里所有触碰 `.asar` 的读写统一走它：`js/zip.js` 解包写 staging、`js/patch.js` 算哈希 / 遍历 / 扫描安装目录 / 校验解包结果。`dfl-delta.log` 的 `manifest-ok` 增记 `fsMode`（`original-fs` / `node-fs`），下一跳若再出问题一眼可见走的是哪套接口。
- **不改的部分**：业务代码、更新流程顺序、安装助手的搬文件逻辑（`commitDelta` 由独立 PowerShell 进程执行，本来没有 asar 补丁）。不采用全局 `process.noAsar = true` —— 那是进程级开关，增量阶段（读 44 MB `app.asar` 分块哈希 + 扫描数百文件）持续较久，期间应用其它代码动态 require 会因 asar 支持被关掉而失败。
- **前三轮排查为何跑偏**：离线复现脚本都跑在纯 node 下，天然没有 asar 补丁，永远复现不出真机失败；本版把「增量端到端必须跑在 Electron 主进程内」定为验收口径。
- **发布前验证**：新增 `scripts/verify-asar-183.js`（Electron 主进程内）10/0 —— 断言本进程 fsx 取到 `original-fs`、反证普通 `node:fs` 仍抛 `Invalid package`、`extractTo` 写出 `resources/app.asar` 且字节一致、`readdir` 把它当普通文件、`verifyStaging` 通过并能报出篡改、`scanInstallDir` 得到正确 size/sha256 且不展开成目录。
- **真实产物演练**：以 `dist/win-unpacked-1.8.2` 作安装目录、真实 1.8.3 产物（546,496 B 增量包）在 Electron 内跑完整 `stageDelta` —— `mode:'delta'`、`fsMode=original-fs`、`extract-ok files="8"`、`verify ok="true"`、`scan ok="true"`、只写 `resources/app.asar`（483,784 B）、7 文件不变、0 删除、exe 补丁 1 段、日志八阶段 9 行、345 ms、无 `.part.json` 残留。
- **回归**：`verify-delta-181` 32/0、`patch-diff/dir/rollback` 全 OK、`verify-update` 30/0、`update-158` 151/0/1、`160` 34/0、`161` 32/0、`165` 32/0、`update-15` 116/0、`update-ui-15` bad 33/0 · trunc 33/0 · latest 25/0、`cache-flow` 36/0/1、`ui-113` 10/0、`ui-180` 16/0、`role-15` 145/0、`layout` 13/0、`node --check` 全通过。
- **测试脚本一处适配（非产品代码）**：`verify-update-158` 的改动白名单补 `js/fsx.js`（它同属更新链路模块）。

## v1.8.2

### 🧪 验证版：让 1.8.1 当接收端，把增量失败的真实错误取回来

- **背景**：1.8.0 → 1.8.1 真机升级再次出现「先下 543 KB 增量包、随即改下 74.8 MB 完整包」。取证把范围收窄到一点：增量包本身完好（sha256 与清单一致、8 个文件逐个校验全对、独立解包能完整写出 542,113 B），staging 目录也建出来了，但 **0 个文件落地** —— 断在「解包写首个文件 `resources/app.asar`」。1.8.0 把错误吞了（`rmSync`/`mkdirSync`/`extractTo` 三步共用一个 catch，只回 `pack-extract-failed`、不落盘），真机上没留下任何 code/errno/path。1.8.1 已内置 `dfl-delta.log` 与「解包失败重试一次」，但这两项只在「1.8.1 接收更新」时才生效。
- **本版做法**：业务与更新链路代码**零改动**，只升版本号。变量唯一，结果才能归因 —— 重试救回即说明增量打通；仍失败则日志留下两行完整错误，1.8.3 据此定向修。
- **发布前验证**：以 `dist/win-unpacked-1.8.1` 作安装目录、真实 1.8.2 产物跑完整 `stageDelta` —— `mode:'delta'`、只写 `resources/app.asar`（480,867 B）、7 个文件不变、0 删除、exe 补丁 1 段、`dfl-delta.log` 八阶段 9 行、总耗时 130 ms、无 `.part.json` 残留。说明增量包与客户端逻辑都没问题，变量在运行环境。
- **不承诺下载体积**：是否走增量、下多少，取决于这次真机实测结果，下一版据实给结论。

### 🧪 测试

- `node --check` 60 文件全通过；`verify-delta-181` 32/0（用 1.8.0 配套输入跑，跑完复原 `version.json` 并核 sha 一致）；`patch-diff/dir/rollback` 全 OK 无失败行；`verify-update` 30/0、`update-158` 153/0、`160` 34/0、`161` 32/0、`165` 32/0；增量清单 `pack-1.8.2.json` 8 文件、`exePatch.runs=1`、`diffBytes=511`、`fullOnly=false`，zip 内逐文件哈希与清单 8/8 全等。
- 测试脚本一处适配（非产品代码）：`verify-delta-181` 的 T32 版本断言由「== 1.8.1」放宽为「1.8.x 且 ≥1.8.1」，否则空版本必然误报。

## v1.8.1

### 🩺 修复：增量更新失败后查不到原因（诊断 + 自愈）

- **背景**：1.7.0 → 1.8.0 真机升级先下了 533 KB 增量包，随后突然改下 74.8 MB 完整安装包。事后只剩一个空的 `dfl-pack-1.8.0\resources\` 目录与残留的 `.part.json`，没有 `patch-plan.json`，而应用对增量各阶段不落任何日志——失败瞬间的系统错误文本无法取证，只能确定失败在「解包写首个文件」这一步。
- **改法 1：全程留痕**。新增 `js/delta-diag.js`，把清单、下载、SHA-256 校验、解包、内容校验、扫描安装目录、求差、建计划每个阶段写进更新临时目录的 `dfl-delta.log`（独立文件，不被安装助手在 commit 前清空重写）；失败时记 `reason`、`code`、`errno`、`syscall`、`path`、原始错误文本与耗时，超过 256 KB 自动轮转一份 `.1`。写日志失败一律吞掉，绝不影响升级。
- **改法 2：先自愈再回退**。解包写文件失败时清空 staging 重解一次（瞬时占用、杀软实时扫描这类一次性原因即可恢复），两次都失败才回退完整安装包，并把两次的错误都记进日志。
- **改法 3：原因上界面**。回退时更新窗不再只说「正在改用完整安装包」，而是写明具体原因（如「增量更新不可用（增量包解压失败），正在下载完整安装包…」），便于用户截图回传。
- **改法 4：清残留**。增量包下载并校验通过后清掉 `.part.json`，避免 sidecar 长期残留误导下次续传判断。

### 🧪 测试

- 新增 `verify-delta-181`（32 项：日志格式/压平/轮转/不抛、reason 文案、真实 1.8.0 增量包在 1.7.0 安装目录上的三类解包场景——正常、两次失败回退、首次失败重试成功——以及成功后清 sidecar、阶段日志齐全、主进程与渲染层文案接线）。
- 既有回归全绿：`update-158` 153/0/0、`update-160` 34/0、`update-161` 32/0、`update-165` 32/0、`verify-update` 30/0、`update-15` 116/0、`update-ui-15` bad 33/0 · trunc 34/0 · latest 25/0、`patch-diff` 30/0、`patch-dir` 25/0、`patch-rollback` 16/0、`cache-flow` 36/0/1、`ui-113` 10/0、`ui-180` 16/0、`role-15` 145/0、`layout` 13/0、`node --check` 45 文件全通过。
- 口径修正两处（测试脚本，非产品代码）：`verify-update-158` 的改动范围白名单补入 `js/delta-diag.js`；`verify-update` 的助手拉起通道断言从 `powershell.exe` 跟到 1.6.5 起的默认通道 `wscript.exe`（兜底路径由 `verify-update-165` 覆盖）。

### ⚠️ 说明

- 本版只增强增量链路的可观测性与自愈，不改升级时序与校验规则；增量不成立仍会自动回退完整安装包，升级不会失败。
- 真机增量生效要等下一次「本版 → 下一版」的跳转（1.8.0 → 1.8.1 这一步的客户端是 1.8.0，仍会先试增量）。

## v1.8.0

### ✨ 新增：修改歌词界面内嵌「导入 / 修正片段」

- 缓存歌词编辑窗口底部新增导入框（与识别预览窗右栏同形态）：粘贴标准格式片段（`主音轨 [00:00:01.00] 文本 [00:00:03.00]` / `副音轨 [00:00:02.00] 和声 [00:00:05.00]`，空行分组），点「导入」解析后追加进上方列表。
- 解析规则与识别预览窗一致；非法行逐行报错并带行号，一行不合格不影响其他有效行。追加时不动已有行，手工切过的行不会被重新分组。
- 复制不额外加按钮：行内输入框本身可以选中复制。

### ✨ 新增：识别后预览框每行显示「第几句」

- 标准格式预览每行行首显示序号：1–20 为 ①…⑳，21–50 为 ㉑…㊿，第 51 行起显示 `(51)`；删行、新增、导入后自动重排，分组间隔不占号。

### ✨ 新增：识别预览窗标题栏「–」最小化

- 对齐歌词窗标题栏新增普通最小化按钮，点「–」最小化到任务栏、点任务栏图标还原；常态仍不占任务栏（最小化瞬间临时放开、还原后收回），不加托盘菜单等额外入口。

### 🧪 测试

- 新增 `verify-ui-180`（16 项：导入解析、非法行报错带行号、serialize↔parse 往返一致、追加后原行零改动、非法导入不动列表、空框提示、提交沿用序列化、序号 ①②③ 与边界 ①⑳㉑㉟㊱㊿(51)、删行重排、最小化按钮回传、最小化/还原真实行为、两页均无 console 报错）。
- 既有回归全绿：`cache-flow` 36/0/1（E5 历史未验证）、`ui-113` 10/0、`role-15` 退出码 0、`layout` 13/0、`update-165` 32/0、`node --check` 43 文件全通过。

## v1.7.0

### ✨ 新增：增量更新（只下载变化部分，不再每次拉 78 MB）

- **背景**：v1.6.x 每次升级都要完整下载 setup（约 78 MB）。实测 1.6.4 → 1.6.5 两版 81 个文件里只有 2 个真的变了（`桌面悬浮歌词.exe`、`resources/app.asar`），exe 那 172 MB 中也只有末尾几百字节的版本资源不同——其余 79 个文件字节完全相同，属于重复搬运。
- **改法**：新增文件级增量链路。发布侧生成 `pack-<ver>.json`（逐文件大小与 SHA-256、exe 块补丁、运行时基线）与 `files-<ver>.zip`（本版业务文件，约 0.5 MB）；客户端扫描安装目录 `resources/**`、与新清单求差集，只下载这个小包，程序退出后由安装助手按计划「备份 → 覆盖/新增 → 删除旧版多余文件 → 落账 → 启动」，任何一步失败立即按备份回滚。
- **体积**：1.6.5 的增量包 484,172 B，exe 块补丁 511 B；相对 78 MB 全量约 1/190。
- **边界与兜底**：只动 `resources/**`（dll/pak/locales 等运行时文件不碰，歌词缓存、曲库与设置也不在范围内）；Electron 内核变化、清单标 `fullOnly`、包校验不符、差异面超阈值——任一条成立都自动回退完整安装包，升级依旧不会失败。已知限制：增量新增的文件不在 NSIS 卸载清单里，卸载后可能残留，删安装目录即可清干净。
- **升级观感不变**：仍是零终端窗口的助手、断点续传、三重校验、下载速率与剩余时间；日志仍是首行 `helper start`（增量流程标 `mode=patch`）、末行带版本结论。

### 🧪 测试

- 新增 `verify-patch-diff`（30 项：业务区边界、差异四类、超阈值回退、解包校验、计划排序、zip 往返与路径穿越拒绝）、`verify-patch-dir`（25 项：合成 prev→next 走完整增量，终态与目标版逐文件 SHA-256 全等、旧文件被删、重复检查零改动）、`verify-patch-rollback`（16 项：复制失败与 exe 补丁失败两条路径都逐文件复原，助手脚本可编译）。
- 既有回归全绿：update-160 / 158 / 161 / 165 / update-15 / UI（bad + interrupted）/ role-15。

### ⚠️ 说明

- 本版客户端仍是 v1.6.5 的升级代码，所以「1.6.5 → 1.7.0」这一步必然走完整安装包；增量链路从下一个版本开始生效，届时再验证实机下载量与零闪窗。

## v1.6.5

### 🩺 修复：升级重启阶段控制台窗口一闪

- **现象**（1.6.4 实机反馈）：安装阶段没有闪窗，但程序重启、新版弹出的那一瞬，屏幕上闪过一个终端窗口。
- **成因**：v1.6.3 起助手由 `cmd.exe /c start "" /b powershell.exe` 中继拉起。cmd 中继虽然不新建窗口，但助手脚本运行的这几秒里该控制台仍存在于会话中；应用窗口在前台时被遮住（安装阶段看不出），应用退出、桌面暴露后（重启瞬间）就闪出来。
- **改法**：默认通道改为 `wscript.exe` + VBS（`sh.Run "<命令>", 0, False`，GUI 子系统 + SW_HIDE），v1.6.3 已实测这条通道不闪窗、握手同样齐全；`cmd` 中继降为 wscript 不可用（组策略禁用 / ENOENT）时的兜底。日志握手的观感不变：`dfl-update.log` 仍是首行 `helper start`、末行 `installed version=…`。

### ✨ 新增：下载阶段显示下载速度与预计剩余时间

- 进度行改为 `42% · 32.1 MB / 74.8 MB · 4.2 MB/s · 剩余 10 秒`，随进度实时刷新。
- 速率取 3 秒滑动窗口的平均值（跨度过短不显示，避免首帧数字乱跳）；进度停滞、断点续传回退、重试从 0 起时自动重建窗口，不会出现负速度或虚高速度。
- 极慢网导致 ETA 超过 1 小时时显示「剩余时间较长」，不硬编一个大数字。
- 计算抽到独立模块 `js/rate.js`（纯函数），由新增专项 `scripts/verify-update-165.js` 覆盖边界口径。

## v1.6.4

### 🔧 维护性更新（空版本）

- **本版只升版本号**：业务代码、更新链路代码、界面与配置**零改动**（代码文件 `git diff` 为空，仅 `package.json` / `CHANGELOG.md` 与文档变更）。
- **用途**：在已手动装好 v1.6.3 的机器上验证完整在线升级链路——检查更新 → 下载 → 三重校验 → 确认 → 安装助手执行（`dfl-update.log` 至少两行）→ 程序重启 → 装后 `FileVersion` 复测为 1.6.4。
- **升级方式**：v1.6.3 起【立即更新】可自动完成，不再需要手动安装。

## v1.6.3

### 🩺 修复：升级时安装助手被「静默拉起失败」——cmd 中继 + wscript 兜底

- **背景**（1.6.1 实机升 1.6.2 的现场）：安装包已完整下载（78,446,630 B，哈希与产物一致）、助手脚本已写盘（BOM 在位、语法无误），但 `dfl-update.log` 一行都没有、安装目录零写入，界面报「安装助手进程提前退出（code=0, signal=null）」并误标成「下载不完整」。
- **根因（实测，非推测）**：`spawnHelper()` 用 `detached: true` 拉起 `powershell.exe`。`detached` 让子进程以「无控制台」方式创建，而 powershell 是控制台子系统程序，缺控制台时约 160 ms 内以 code=0 正常退出且**脚本一行不执行**。对照实验里唯一变量就是 `detached`：去掉它脚本能跑完，保留它必然空退；父进程存活与否、有没有 `-WindowStyle Hidden`、是否 8.3 短名、杀软拦截、下载完整性全部排除。
- **改法（两条通道）**：主路径改为 `cmd.exe /c start "" /b powershell.exe …` 中继——中继自己 60–80 ms 就退出，但它已经把 powershell 交给系统正常创建，父进程随即退出也不影响；`spawn` 同步抛错或 `error` 事件时自动改用 `wscript.exe` + VBS（`sh.Run "<命令>", 0, False`，隐藏窗口、不等待）兜底。VBS 以 UTF-16LE + BOM 落盘，中文路径不会按 ANSI 解码乱码。
- **`exit` 不再当失败判据**：中继进程几十毫秒即正常退出属于设计行为，旧代码会把它立刻误报成「提前退出」。现在 `exit` 只写日志留痕，成败交给日志握手（首行 `helper start`）与总超时判定。
- **握手超时 3 s → 5 s**：powershell 冷启动约 600 ms，余量留给杀软扫描。
- **清历史日志**：两处 commit 在写助手脚本前先删 `dfl-update.log`。旧日志里残留的 `helper start` 会让新一次握手误判成功（跨版本累积时尤其明显）。
- **诊断留痕**：助手首行日志补 `ps=<PowerShell 版本> host=<宿主名>`；首行同时记录 `mode`/`expected`，便于区分「脚本没跑」和「脚本跑了但失败」。
- **文案纠正**：助手类失败（`helper-not-started`/`helper-exit`/`spawn-error`/`launch-failed`/`no-receipt`）不再套用「下载不完整，旧版继续运行」，改走「安装助手未能启动，旧版继续运行」，保留【打开安装包】【重试下载】【打开发布页】等一键动作，并显示助手日志绝对路径（日志为空即说明脚本没执行）。

### 保留

- 下载链路（Range 续传、按体积给足时长、停滞 20 秒、跨 App 重启续传、三重校验、失败态【复制下载链接】）与 v1.6.2 完全一致，本版只动「拉起助手 + 失败态分流」。
- 更新源仍为内置官方 `releases/latest`，用户侧无配置入口；已发布产物不原地覆盖。
- 歌词渲染、缓存、曲库、播放识别业务代码零改动。

### 自测

- `scripts/verify-update-160.js` 33 项全通过，新增两组：J 组断言 wscript 兜底真的写出 VBS（UTF-16LE BOM `ff fe`、`sh.Run "…", 0, False`、`-ExecutionPolicy Bypass`）；K 组断言 commit 前历史 `dfl-update.log` 被清空。
- `scripts/verify-update-158.js` 151 通过 / 0 失败 / 1 跳过（V1 联网项）；`verify-update-161.js` 全绿；`verify-update-15.js` 115 通过。
- 更新窗实机（Electron）`bad` 30/0、`interrupted` 19/0；`verify-role-15` 145/0（含主副音轨切换与排版全量回归）。
- 探针回归（`测试文件夹/spawn-probe/`）：cmd 中继与 wscript 中继均两行日志齐全，现行 detached 直拉仍空退（作为反例保留）。
- 真实端到端（T3）需先手动装一次 1.6.3（1.6.1/1.6.2 内置的是同一份坏代码，自动升级必然失败），再用下一版空版本验证完整在线升级。

## v1.6.2

### 📦 维护性更新：仅升版本号，用于验证升级链路

- **无功能变更**：业务代码、更新链路代码、UI 与文案均与 v1.6.1 完全一致，本版唯一目的是提供一份新的安装包，让 v1.6.1 实机能够走一遍真实的在线升级流程。
- **本版验证目标**：检查更新能否识别新版本；慢网下下载能否按 Range 断点续传（中途断网/断连后进度不归零）；三重校验（体积 + SHA-256 + 版本号）能否通过；确认后安装助手能否拉起并完成替换；重启后 exe `FileVersion` 是否为 1.6.2。
- **不改动项**：更新源仍为内置官方 `releases/latest`；清单 25 秒超时 + 2 次重试、下载停滞 20 秒、按体积给足总时长、跨 App 重启续传（`*.part.json`）、失败态【复制下载链接】、助手启动自证与升级意图对账全部保持 v1.6.1 行为。

## v1.6.1

### 🐌 修复：慢网升级不再失败——断点续传 + 按体积给足时长

- **背景**（真实慢网现场）：78.4 MB 的安装包在 21 KB/s 下 30 分钟只下到 48.8%，被固定 30 分钟总上限截断；重试又因没有 Range 请求头而从 0 重下，那 38.2 MB 全部作废。慢本身不是问题，「下到一半作废」才是。
- **断点续传**：下载改为带 `Range: bytes=<已下>-` 续传，写流以追加方式落盘；`Content-Range` 起点与请求不一致时丢弃该响应重下，绝不把错位字节接到残件后面；服务端忽略 Range（返回 200）时自动截断重下，行为与 v1.6.0 等价；416 视为残件已到声明大小，直接进入校验。
- **校验强度不变**：续传后增量哈希覆盖不到前半段，改为下载完成后整体重算 SHA-256 再与清单比对，坏包照样被挡住。
- **总时长按体积给足**：由固定 30 分钟改为 `max(60min, 体积/8KB/s)`（78.4 MB 约 163 分钟），且每次续传尝试单独计时；停滞仍按 20 秒判定——无数据才是真失败。
- **重试不再作废**：停滞 / 超时型失败放宽到 10 次，每次从断点前进；大小不符等仍按 3 次收口。
- **跨 App 重启续传**：残件旁写 `*.part.json`（版本 + 声明大小 + 已下字节），重启后版本与大小对上就接着下；`pruneKeptPackages()` 不再清理本次要续传的件与 sidecar。
- **复制下载链接**：失败态新增【复制下载链接】，把当前版本直链写进剪贴板，可丢进浏览器 / 下载器断点续传，不受本程序时长与重试次数约束（零成本兜底，不引入任何付费托管）。
- **界面文案**：失败态显示「已下载 X，点【重试下载】会从断点继续」；续传开始与重试中分别提示「从断点继续」。

### 保留

- 更新源仍为内置官方 `releases/latest`，用户侧无配置入口；清单 25 秒超时 + 2 次重试不变。
- 安装前解锁、两处 ps1 的 UTF-8 BOM、三重校验、v1.6.0 的助手自证与版本复测、升级意图对账均未改动。
- 歌词渲染、缓存、曲库、播放识别业务代码零改动。

### 自测

- 新增 `scripts/verify-update-161.js`（纯 Node，32 项）：首轮断流后带 Range 续传、服务端忽略 Range 时降级重下、416 归一到 already-complete、残件已达/超过声明大小时不续传、总时长按体积推算、停滞重试、跨 App 重启续传（sidecar 命中与版本不符）、进度连续性。
- `scripts/verify-update-158.js` 153 项、`verify-update-160.js` 28 项、`verify-update-15.js` 115 项、`verify-update` 30 项全部通过。
- 更新窗四场景 `bad` 30 / `trunc` 31 / `latest` 22 / `interrupted` 19 全通过；`verify-layout` 13、`verify-ui-113` 10、`verify-close-14` 39、`verify-role-15` 145 全通过；`verify-cache-flow` 36 通过 / 1 未验证（E5 实机拖进度条，历史遗留项）。
- 用例侧同步（行为变更所致，非产品回退）：158 的 V4 段假源改走 `UPDATE_SOURCE_URL` 调试环境变量注入、V10 的 git 命令补 `core.quotepath=false`（否则中文文档被判越界）；update-15 两条「重试前删残件」断言按续传语义改写。

## v1.6.0

### 🔧 修复：升级链路「静默失败」——助手没跑起来、装完没生效都不再无声无息

- **背景**（1.5.9 真机现场）：安装包下载与三重校验全对，助手脚本也已写盘（1,861 B、BOM 在位、0 语法错），但 `spawnHelper` 拉起的 powershell 一行未执行——日志零行、安装目录零写入，程序却照常退出。用户看到的是「点了升级、程序关了、版本没变」，没有任何报错。
- **助手启动需自证**：脚本首行写 `helper start pid=<pid> mode=installer|portable expected=<version>`，主进程 3 秒内每 150 ms 轮询该行，出现才算启动成功；`spawn` 同步异常、`child.on('error')`、提前非零退出三类直接判失败。`spawn` 返回进程句柄不再当作成功依据。
- **拉不起就不退出**：`commitUpdate()` 改为等待回执；失败时不退出程序，更新窗报「升级未完成，旧版继续运行」，写明具体原因并给出【打开安装包】——把已通过校验的安装包复制到「下载」文件夹（规范命名 `桌面悬浮歌词-版本号-setup.exe`，同名同大小同哈希则跳过）并用资源管理器选中，退出程序后双击即可安装。只定位、不直接执行安装器（旧版占用时跑 NSIS 会失败）。
- **装完复测版本**：安装版在 `/S` 静默安装后读目标 exe 的 `VersionInfo.FileVersion`，与清单版本归一为三段再比（规避 `1.6.0` 与 `1.6.0.0` 的差异），不符写 `install version mismatch` 并 `exit 4`；便携版替换后同样核对，失败则重启旧版保留可用。
- **下次启动对上账**：点过升级就把意图（期望版本 / 安装包 / 日志 / 模式 / 时间）写进 `%TEMP%\desktop-float-lyrics-update\update-intent.json`（不往 userData 新增文件）。启动时核对：版本对上 → 清意图并删掉下载目录的兜底副本；对不上且在 10 分钟内 → 提示一次「升级未完成，当前仍为 x.y.z」；过期则静默清掉。
- **文案**：确认框按钮「立即重启升级」→「立即关闭并升级」，并写明只关本程序、不重启电脑。

### 保留

- 更新源仍为内置官方 `releases/latest`，用户侧无配置入口；清单 25 秒超时 + 2 次重试不变（已定为最终策略，不再追加）。
- 安装前解锁（结束同名实例、清理安装目录内 python、24×500 ms 锁轮询）、两处 ps1 的 UTF-8 BOM、下载 30 分钟总超时与 20 秒停滞、三重校验与保留件策略均未改动。
- 歌词渲染、缓存、曲库、播放识别业务代码零改动。

### 自测

- 新增 `scripts/verify-update-160.js`（纯 Node，28 项）：`spawn` 四条路径（同步抛错 / error 事件 / 提前退出 / 正常回执）与超时判定、ps1 内容（回执首行、FileVersion 复测、`exit 4`、BOM、解锁片段）、intent 读写。
- `scripts/verify-update-158.js` 153 项全通过；更新窗新增 `interrupted` 场景（19 项）验「升级未完成 + 打开安装包」的渲染，存量场景 `bad` 30 项、`trunc` 31 项、`latest` 22 项亦全通过。
- 回归：`verify-update-15` 115、`verify-update` 30、`verify-layout` 13、`verify-ui-113` 10、`verify-close-14` 39、`verify-role-15` 145 全部通过；`verify-cache-flow` 36 通过 / 1 未验证（E5 实机拖进度条，历史遗留项）。

## v1.5.9

### 🐛 修复：更新窗在「已是最新版本」「检查更新失败」时残留空的版本对比区

- **现象**（真实用户 19:00 截图）：状态行已显示「已是最新版本」，下方却仍渲染 `当前版本 -- → 最新版本 --`、一个空的「本次更新」绿框和「查看完整更新日志」折叠项；检查失败时同样残留，容易被读成「没连上」或「数据丢了」。
- **根因**：`renderer/update.css` 给 `.update-box` 写了 `display: flex`，而该文件是四个渲染样式表中唯一缺 `[hidden]` 兜底的。渲染层 `resetActions()` 里 `updateBox.hidden = true` 确实执行了，但作者样式表的 `display` 优先于浏览器默认样式表的 `[hidden] { display: none }`，区块因此始终可见，露出 HTML 里的 `--` 占位与空框。
- **修复**：`renderer/update.css` 顶部补 `[hidden] { display: none !important; }`，与 `cache.css` / `prompt.css` / `style.css` 同一约定。**纯样式一行**，`renderer/update.js`、`renderer/update.html` 与更新链路逻辑零改动。
- **影响范围核对**：更新窗 9 个使用 `hidden` 的元素中只有 `.update-box` 被显式设了 `display`（`.error-box` / `.progress` / `.btn` 均未设）；其余窗口排查无同类风险（`settings.html` 不用 `hidden` 属性、`settings.js` 的 `hidden` 赋值点 0 处）。Electron 探针实测：修复前 `.update-box` 在 `hidden=true` 时 computed `display=flex`，注入该兜底后为 `none`。

### 🧪 自测与回归

- **用例补强（本版新增，堵同类盲区）**：`scripts/verify-update-ui-15.js` 新增 `latest` 场景（清单版本 = 本地版本）——先断言「无新版本时不自动弹窗」（按设计只有 `hasUpdate=true` 才弹），再照抄 `main.js` 的 `openUpdateWindow` 生产参数手动开窗（等价于用户点托盘【检查更新】），断言状态行「已是最新版本」、`#updateBox` 计算样式 `display: none`、版本对比 / 本次更新框 / 日志折叠三者均未渲染（按 `getClientRects()` 判定——父级隐藏时子元素自身 computed display 仍是 `block`，只看 display 会误判）；随后把清单改指 404 并点【检查更新】，断言失败态同样不残留、窗内给出具体原因、【打开发布页】出口出现。**此前用例只读 `.hidden` 属性，正是这个取证盲区让该缺陷连过多轮回归并发布。**
- **专项** `scripts/verify-update-158.js` 新增 V13 段 8 项（兜底规则存在且带 `!important`、`.update-box{display:flex}` 未被误删、兜底先于布局声明、更新区块默认带 `hidden`、渲染层收回逻辑「一处赋值 + 两处调用」、其余三个样式表兜底未被牵连、本版仅样式改动）；V10 的改动范围断言由「四个更新链路文件都必须出现在改动清单」改为白名单口径（补丁版工作区本就不含上一版已提交的文件）。结果 **134 通过 / 0 失败 / 0 未验证**。
- **全套回归**：更新窗 `latest` **22/0**、`bad` **30/0**、`trunc` **31/0**；`verify-update-15` **115/0**、`verify-update` **30/0**、`verify-layout` **13/0**、`verify-ui-113` **10/0**、`verify-close-14` **39/0**、`verify-role-15` **145/0**、`verify-cache-flow` **36/0/1**（唯一未验证仍为 E5 实机拖动进度条，与历史基线一致）。
- **零改动实证**：`renderer/renderer.js`、`renderer/style.css`、`renderer/cache-edit.*`、`js/lyrics-cache.js`、`js/importer.js`、`js/pipeline.js`、`js/aligner.js`、`scripts/smtc-bridge.ps1` 的 `git diff --stat` 实测为空；本版产品代码改动仅 `renderer/update.css` 一个文件。

## v1.5.8

### 🆕 自动更新全套流程修正（本版只改更新链路与更新窗/设置窗，歌词、缓存、曲库、播放识别代码零改动）

- **更新源固定为官方网络地址，用户侧不可配置**：`js/settings.js` 内置常量 `DEFAULT_UPDATE_SOURCE_URL = https://github.com/Tina6914/desktop-float-lyrics/releases/latest/download/version.json`（`releases/latest` 形式，发布新版无需改客户端代码）。`js/updater.js` 的 `resolveSource()` 只有一条生效链：`环境变量 UPDATE_SOURCE_URL` → `环境变量 UPDATE_SOURCE_DIR` → **内置官方网络源**，回执标记 `sourceFrom = 'debug' | 'default'`。两个环境变量仅开发者调试用，界面不暴露。
- **删除「选本地文件夹作为更新源」这一整类能力（纠偏重点）**：真实用户机上并不存在开发者准备好的新版数据，此前 v1.5–v1.5.8 要求用户配置更新源地址、甚至挑选本地/局域网目录，逻辑上不成立。本版彻底移除该能力——设置页不再有更新源输入框、【浏览文件夹】、【恢复默认】与「高级测试功能」备注，只剩「自动检查更新」一个开关；更新窗去掉「在设置中修改…」入口，改只读显示「更新来源：官方服务器（GitHub Releases）」；主进程删除 `chooseUpdateSource()` 与 `update:choose-source` IPC，`preload.js` 删除 `chooseSource()` / `resetUpdateSource()`，`settings:update-config` 只接受 `{enabled}` 并回传 `configurable: false`。
- **历史遗留的钉版地址一律失效（实际阻塞项）**：用户 `settings.json` 里此前手填过指向某个具体版本的清单地址（如 `…/releases/download/v1.5.7/version.json`），只要该值仍被读取，客户端就永远只看到 1.5.7。本版让 `js/settings.js` 的 `get()` 对 `updateSourceUrl` / `updateSourceDir` 恒返回 `''`、`set()` 拒绝写入（**只忽略，不回写、不清改用户文件**），`DEFAULTS` 中删除 `updateSourceUrl` 字段（配置项由 9 项降为 8 项），`normalizeUpdateSourceUrl()` 也只接受 `http/https` 并自动补 `version.json`。用户无需再手动改任何东西即可收到最新版提醒。
- **更新弹窗只给「新版本号 + 简略更新内容」，不再塞整段更新日志**：清单新增可选字段 `summary`；缺失时由 `js/updater.js` 的 `pickSummary()` 从 `changelog` 自动提取首条有效正文（跳过 `## v1.5.8` 版本标题、`### 小节` 标题、纯版本号行，剥掉 Markdown 记号，限长 120 字并加省略号），全空时回退「修复若干问题并优化使用体验」，因此旧清单没有 `summary` 也不会出现空弹窗。`check()` 与 `checkRemote()` 两条路径都回传 `summary`；系统确认框正文改为「新版本 v×.×.×：<简略内容>」；更新窗首屏改为「本次更新」摘要卡（`#updateSummary`），完整更新日志移入 `<details>` 折叠区（默认收起，点「查看完整更新日志」展开），`update.css` 新增 `.summary-text` / `.log-details` / `.log-toggle` 样式。
- **本地目录读取降为开发者调试通道，报错原因码仍保留**：`readManifest` 本地分支的六类原因码（`source-missing` / `source-not-dir` / `manifest-missing` / `manifest-permission` / `manifest-parse` / `manifest-invalid`）与远程分支的 `remote-dns` / `remote-refused` / `remote-timeout` / `remote-tls` / `remote-http-<状态码>` / `remote-redirect` / `manifest-too-large` 全部保留，但本地分支现在只能由环境变量 `UPDATE_SOURCE_DIR` 触发，普通用户不会遇到；这些细分提示也不再以「更新源暂时不可用」这类笼统文案出现。
- **默认中间件不再写进程序目录**：`resolveSourceDir()` 原先在未打包/未配置时回落到「程序目录旁的 `update` 文件夹」，便携版会把清单缓存与半截安装包落进用户安装目录，属污染。本版改为返回系统临时目录下的 `desktop-float-lyrics-update-source`，且仅在调试目录源生效时使用。
- **严格拆分「下载阶段」与「安装准备阶段」**（核心时序修复）：`update:apply` 只做后台下载 + 三重校验（文件完整 + 大小 + SHA-256），全程持续上报进度（更新窗新增进度条 `progressWrap/progressFill/progressText`），**期间绝不关闭主程序、绝不弹退出提示**，悬浮窗与全部功能照常可用；只有三项校验全部通过后，才由 `promptInstallCommit()` 弹出系统确认框「需要关闭桌面悬浮歌词才能完成更新」，正文只写「新版本 v×.×.×：<简略更新内容>」与校验结论、不再出现整段更新日志（按钮【立即重启升级】/【稍后再说】），用户确认后才由 `commitUpdate()` 拉起安装脚本并退出。安装版与便携版共用同一时序，便携版的文件替换同样延后到校验通过且用户确认之后。新增 IPC `update:commit` / `update:retry` / `update:state` / `update:open-settings`，更新窗重开时可凭 `update:state` 恢复到「已校验待确认」状态。
- **下载稳定性与重试**：新增 `downloadPackage()`，触发停滞（`DOWNLOAD_STALL_MS` 20 s 无数据流）或文件大小不匹配时自动重试，最多 3 次（首次 + 3 次 = 至多 4 次尝试，重试间隔 1.5 s）；**SHA-256 校验失败不自动重试**，直接保留临时件交用户决定。重试全部失败后终止本次更新但**不静默删除半截包**：临时件按时间戳命名保留，更新窗出现【重试】按钮原地续传；`pruneKeptPackages()` 只保留最近 **1 件**失败包（开始新下载时清除更早的保留件），避免 `%TEMP%` 无限堆积。用户手动关闭 App（托盘退出 / ✕ 退出 / `before-quit`）时由 `abortActiveDownload()` 终止进行中的下载并清掉当次残件。
- **失败文案三类可区分**：`describeDownloadFailure()` 将原因写成「网络停滞中断（连接中断）」/「文件大小校验不匹配」/「哈希校验失败」，回执同时带 `reason`、`attempts`、`keptPath`，便于定位是网络、清单还是包本身的问题。

### 🆕 更新链路连通性修订（同日晚间，用户实机截图反馈「连接更新源超时」后追加）

- **清单请求超时 8 秒 → 25 秒，并对连接层失败自动重试**：`MANIFEST_TIMEOUT_MS` 由 `8000` 提到 `25000`；`readManifestRemote()` 新增 `fetchWithRetry()`，按 `MANIFEST_MAX_RETRIES = 2`（共至多 3 次尝试）、间隔 `MANIFEST_RETRY_DELAY_MS = 1200` 重试，**只重试连接层原因**（`remote-timeout` / `remote-dns` / `remote-refused` / `remote-aborted` / `remote-network`）；HTTP 状态码、JSON 解析失败、结构非法、体积超限一律不重试，不拖慢真实报错。此前清单请求一次失败就终止整个检查，而 GitHub 直连本身存在抖动，用户会看到毫无意义的「连接更新源超时」。
- **网络请求改走 Electron `net`，跟随系统代理**：新增 `pickTransport()` / `isLoopbackHost()`。主进程原先用 Node 原生 `http`/`https`，**完全不读取系统代理**——开着 VPN / 代理软件（只设系统代理）的用户，清单与安装包一律取不到，检查更新必然失败。现在远程地址在 Electron 环境走 Chromium 网络栈（自动使用系统代理，且 `releases/latest` 的 302 由内核跟随），回环地址（`127.0.0.1` / `localhost` / `::1`，即开发者自测假源）**强制直连**以免被代理劫持，纯 Node 环境（跑单测）保持原有 `http`/`https` 通道。`fetchText()` 与 `downloadFile()` 两条链路都已接入，net 通道用定时器兜住清单超时与下载停滞，并沿用 `abortBox` 取消语义，停滞 20 秒 / 总 30 分钟 / 三重校验 / 保留件等判定逻辑一字未改。
- **`net` 通道错误码归一化，不再把英文码甩给用户**：`classifyFetchError()` 新增 `net::ERR_*` 映射（`NAME_NOT_RESOLVED`→`remote-dns`、`TIMED_OUT`/`SOCKET_TIMEOUT`→`remote-timeout`、`CONNECTION_RESET`/`CONNECTION_REFUSED`/`NETWORK_CHANGED`/`NETWORK_IO_FAILED`→`remote-aborted`、`CERT_*`/`SSL_*`→`remote-tls`、`PROXY_*`→新增 `remote-proxy`，其余→`remote-network`）。net 抛出的错误没有 Node 式 `err.code`，不做这层映射时所有失败都会落到兜底文案并把 `net::ERR_NAME_NOT_RESOLVED` 原文显示给用户。
- **检查 / 下载 / 安装失败态新增【打开发布页】出口**：`js/settings.js` 新增同源常量 `DEFAULT_RELEASES_PAGE_URL`（`…/releases/latest`），主进程新增 `update:open-releases` IPC 调 `shell.openExternal()`（打不开时回降级文案并附上地址），`preload.js` 暴露 `update.openReleases()`，更新窗底栏新增 `#openPageBtn`，在「检查更新失败 / 下载校验失败 / 安装启动失败」三处显示、「校验通过 / 重置」两处收回。此前失败时只有红字与「以后再说」，网络走不通的用户没有任何出路。

### 🔒 保留（v1.5.7 修复全部在位，业务代码零改动）

`js/updater.js:95` `DOWNLOAD_STALL_MS = 20000`、`:99` `DOWNLOAD_TOTAL_MS = 30 * 60 * 1000` 原样保留（改名会破坏用户要求，常量名未动）；两处安装助手写盘仍为 `fs.writeFileSync(helperPath, '\uFEFF' + script, 'utf8')`，中文路径 `.ps1` 仍带 UTF-8 BOM；`DOWNLOAD_SPACE_MARGIN`、`MAX_REDIRECTS` 未改；`MANIFEST_TIMEOUT_MS` 已按上述修订由 8 秒提到 25 秒（旧值 8000 不再留存）。`renderer/renderer.js`、`renderer/style.css`、`renderer/cache-edit.*`、`js/lyrics-cache.js`、`js/importer.js`、`js/pipeline.js`、`js/aligner.js`、`scripts/smtc-bridge.ps1` 的 `git diff --stat` **实测为空** → 歌词排版、主副音轨切换、缓存原子写、曲库导入与播放识别一行未动。

### 🧪 自测与回归

- **语法校验**：`node --check` 覆盖 `main.js`、`preload.js`、`js/*.js`、`renderer/*.js`、`scripts/*.js` 共 **30 个文件，0 失败**。
- **新增专项** `scripts/verify-update-158.js`（对应 8 项验收清单 + 参数保留 + 业务文件零串改 + 本轮纠偏）**99 通过 / 0 失败 / 0 未验证**：V1 内置官方源与开箱可检查更新、V2 更新源不可配置（遗留 v1.5.7 钉版地址被忽略、DEFAULTS/preload/主进程无写源通道、设置页与更新窗均无编辑控件）、V3 目录源细分原因码、V4 下载阶段不退出（无 `app.quit` 调用路径、确认框仅在 `state==='verified'` 出现）、V5 停滞/大小不符自动重试与失败保留件 ≤1、V6 三类报错文案、V7 中文路径 BOM 与两个超时常量在位、V8 安装版/便携版两条提交链路、V9 用户手动关闭时中止下载、V10 更新窗与设置窗接线、**V11 本轮纠偏专项**（`pickSummary` 四种取值路径与限长、确认框不含 changelog、更新窗首屏摘要 + 日志默认折叠、两段助手脚本实测含 `Stop-Process` / `Test-FileLocked` / `exit 3`、只结束挂在安装目录内的 python 子进程、NSIS `/S` + `/D=` 顺序未变、默认目录源不再落程序目录、清单脚本支持 `--summary` 与 ASCII 资产前缀）。
- **既有回归**：`verify-update-15` 按新口径改写后 **115 / 0**（原 84/1 的长期假红项「大小不符时半截文件已删除」随保留件新行为消失）、`verify-update` **30 / 0**（两条助手脚本断言按新形态重写）、`verify-update-ui-15` bad **29 / 0** 与 trunc **30 / 0**（真实 `main.js` 链路 + 进程内假源 + 截图取证，假源改由环境变量注入，并新增「首屏简略内容非整段日志」「完整日志默认折叠」三项）、`verify-role-15` **145 / 0**、`verify-close-14` **39 / 0**（含设置字段由 9 项降为 8 项的新口径）、`verify-layout` **13 / 0**、`verify-ui-113` **10 / 0**、`verify-cache-flow` **36 / 0 / 1**（E5 实机拖动进度条仍为唯一未验证项，与历史基线一致）。全部用例的 userData、临时件与日志本次统一落 `测试文件夹\cases`、`测试文件夹\logs`（通过 `TEMP`/`TMP` 注入，未改脚本内部路径）。
- **真实用户目录零写入取证**：按任务开始时（16:29:35）建立的逐行基线（81 个文件 / 270,987,880 字节）复验，收尾实测**文件数 81、无新增无缺失、总字节 271,066,772**；其中仅 `resources/app.asar`（288,179 → 365,571）与 `Uninstall 桌面悬浮歌词.exe`（168,703 → 170,203）两件字节数变化，mtime 为 17:04:10 / 17:04:12，系**用户本人于 17:04 手动执行 1.5.8 安装包**产生的程序文件替换，其余 79 件与基线逐字节一致，本轮工具对该目录全程只读。
- **未验证项**（如实标注）：安装版与便携版在真实 GitHub 资产上的端到端升级（含中文安装目录一次成功、旧实例未关闭时仍能升级）需在**打包产物**上由用户实机验收，源码实例无法覆盖 NSIS 落地；本轮未执行任何安装，也未改动真实用户目录。
- **目录事实纠正（作废旧表述）**：真实用户目录为 `D:\desktop-float-lyrics`，任务开始时（16:29）其 `桌面悬浮歌词.exe` 实测 FileVersion **1.4.0**；此前多轮报告引用的 `D:\虚拟C盘\desktop-float-lyrics`（1.5.6）本轮实测**已不存在**，相关「已升级到 1.5.6/1.5.7」结论一律作废。另经只读解包取证，**1.4.0 包内 `js/updater.js` 没有任何远程能力**（`checkRemote` / `readManifestRemote` / `fetchText` / `stageRemote` 计数均为 0，`main.js` 无 `showMessageBox`），因此该用户必须先**手动运行一次新版安装包**，此后自动更新链路才会持续生效。**用户已于 17:04 手动装上 1.5.8**（收尾只读复测 FileVersion = 1.5.8）→ 远程检查链路已在该机器生效；因本版为同版重发，已装 17:04 版的机器需再手动执行一次新版 setup 才能拿到连通性修补。

## v1.5.7

### 🔧 更新器补丁（本版只改 `js/updater.js` 两处，渲染层与歌词业务逻辑零改动）

- **安装助手脚本补 UTF-8 BOM**：`commitInstaller`（:747）与 `commitPortable`（:770）原先均以 `fs.writeFileSync(helperPath, script, 'utf8')` 写出**无 BOM** 的 `.ps1`。Windows PowerShell 5.1 对无 BOM 脚本按系统 ANSI（GBK）解码，而本项目的安装目录与主程序名均含中文（`D:\虚拟C盘\desktop-float-lyrics\桌面悬浮歌词.exe`），脚本里的路径被解码成乱码后 NSIS 静默安装不落地——现象为「助手脚本正常结束、exit=0，但程序目录被清空或未更新」。本版两处改为写入 `'\uFEFF' + script`。实测：改造后由真实代码生成的 `dfl-install-*.ps1`（347 B）与 `dfl-portable-*.ps1`（546 B）首三字节均为 `EF BB BF`，源码内无 BOM 残留写法计数 0；此前同一份中文路径脚本在补 BOM 后即可安装成功（实测覆盖安装后 exe `FileVersion` 由 1.5.4 变为 1.5.6）。
- **下载总超时上限 10 分钟 → 30 分钟**：`DOWNLOAD_TOTAL_MS` 由 `10 * 60 * 1000` 改为 `30 * 60 * 1000`。依据是实测本机到 GitHub Release 资产的下载均速约 **0.04 MB/s**（10 MB/234 s、20 MB/464 s、30 MB/696 s），78 MB 量级的安装包需约 30 分钟，在原 10 分钟上限下必然以 `stageRemote` 返回 `timeout` 告终。**`DOWNLOAD_STALL_MS` 保持 `20000` 不变**，长时间无数据仍按原策略立即失败并删除半截临时件；`MANIFEST_TIMEOUT_MS`（8000）、`DOWNLOAD_SPACE_MARGIN`（64 MB）、`MAX_REDIRECTS`（3）均未改动。

### ✅ 保留（零改动）

`renderer/`（含 `renderer.js` / `style.css` / `cache-edit.*` / `update.*` / `settings.*`）、`js/lyrics-cache.js`、`js/importer.js`、`js/pipeline.js`、`js/settings.js`、`main.js`、`preload.js`、`scripts/smtc-bridge.ps1` 全部未动，`git diff` 对以上路径为空。清单字段与解析、SHA-256 校验、空间预检、失败静默、更新窗 UI 与 IPC 语义均保持原样。

### 🧪 自测与回归

- **语法校验**：`node --check` 覆盖 `main.js`、`preload.js`、`js/*.js`、`renderer/*.js`、`scripts/*.js` 共 **29 个文件，0 失败**。
- **BOM 专项**（`bomcheck157.js`，构造后注入空实现 `spawn`，全程不真执行 PowerShell）：由改后真实代码生成的 `dfl-install-*.ps1`（**347 B**）与 `dfl-portable-*.ps1`（**546 B**）首三字节实测均为 **`EF BB BF`**，脚本内仍含正确的中文安装目录字符串，去 BOM 后首行为 `$ErrorActionPreference = 'SilentlyContinue'`；源码中无 BOM 残留写法计数 **0**。
- **全套回归**：`verify-role-15` **145 / 0**、`verify-close-14` **39 / 0**、`verify-update-ui-15` bad **22 / 0** 与 trunc **22 / 0**、`verify-update` **28 / 0**、`verify-layout` **13 / 0**、`verify-ui-113` **10 / 0**、`verify-cache-flow` **36 / 0 / 1**（E5 实机拖动进度条项仍为唯一未验证，与历史基线一致）、`verify-update-15` **84 / 1**。
- **`verify-update-15` 唯一失败项已定性为既有环境波动，非本版回归**：失败项是 `C 大小不符时半截文件已删除`（残留件 `dfl-installer-1797768650664-setup.bin`），与 v1.5.3 / v1.5.4 / v1.5.6 三次基线**同一项**。成因为 `js/updater.js:148` 的 `tempRoot` 是全局固定目录 `%TEMP%\desktop-float-lyrics-update`，实测本次已累积 **12 件**历史 `dfl-*` 残留，而用例 `leftovers()` 仅按 `dfl-` 前缀统计、不建立本次运行基线，于是把旧残留计入。本版未改动 `downloadFile` 的写盘与清理逻辑，仅放宽总时长上限。

## v1.5.6

### 🛠 修正（副音轨样式规则，本版只改 `renderer/style.css` 两条规则）

- **主副统一靠左对齐**：`.lyric-row.main` 本就写了 `justify-content: flex-start`，而 `.lyric-row.sub` 未写、继承了 `.lyric-row` 的 `justify-content: center`，这就是共存时副行不跟主行对齐的原因。本版给副音轨规则补上 `justify-content: flex-start`，实测两行文本左边缘 x 坐标一致（容差 0.6px 内）。
- **副音轨字号由 11px 调大为 17px**：仍严格小于主音轨的 24px，主音轨 24px / 700 保持不变。共存时主在上为大字高亮、副在下为 17px 淡色小字，行间距仍由样式内的 `gap: 3px` 决定。
- **副音轨不再升级为主音轨大字**：`.lyric-row.sub.active.as-main` 原本整块复制了主音轨样式（24px / 700 / line-height 1.2 / 描边 1px / 投影），导致「主音轨播放结束后副行被放大重排」和「仅有副音轨时按主音轨样式显示」两处观感问题。本版把该规则收窄为**只改文字颜色**（`color: #ffffff`），字号、字重、行高、描边、投影、对齐全部沿用副音轨自身取值。`as-main` 类名与渲染层判定原样保留，`renderer/renderer.js` 本版只改注释、无任何逻辑改动。
- **样式结果**：主副同时有效 → 主 24px 高亮在上、副 17px 淡色靠左在下；主到期消失、副仍在区间 → 副行字号 17px 与矩形高度逐像素不变、仅文字变纯白；仅副音轨有效 → 17px / 400 / 纯白靠左；仅主音轨有效 → 24px / 700 / 纯白，与既有基线一致。
- **布局延续零干预**：仍是 flex 流式布局 + `gap: 3px`，未引入绝对定位、负 margin、`transform` 偏移或任何 JS 动态间距；渲染层关键字 `applyMultiRowGap` / `ROW_GAP_` / `marginTop` / `offsetHeight` / `clientHeight` / `.style.position` / `.style.transform` 计数依旧全为 0。

### ✅ 保留（零改动）

主副排序规则 `orderTracksByStartRole`、时间判定 `trackState` / `collectGroupTracks` / `earliestStart` / `LEAD_IN_MS = 0`、编辑面板行内 `⇄` 单行切换、缓存读写（备份 → 临时文件 → 校验 → 原子替换）、自动更新、托盘、关闭窗口行为、超长句无缝滚动全部未动，实测副音轨单独高亮时行高仍为 21.25px、主音轨单行位置仍为 `top = 89.9 / bottom = 118.7`。

### 🧪 自测

`verify-role-15.js` 新增 C8 段 28 项并同步 C6/C7 的旧口径断言，本次目录 `dfl-role15-emWLMx` **145 通过 / 0 失败**；`verify-layout.js` 两条断言原样描述的是本版已废除的旧规则（副音轨 11px、仅副时用主音轨 24px 样式），已按 v1.5.6 口径改写并复跑 **13 通过 / 0 失败**；其余回归与基线一致：`verify-update-15` 84/1、`verify-close-14` 39/0、`verify-cache-flow` 36/0/1、`verify-ui-113` 10/0、`verify-update` 28/0、更新窗 `bad` 22/0 与 `trunc` 22/0。

### 📌 备注

- `verify-update-15` 的 1 项失败与 v1.5.3 / v1.5.4 / v1.5.5 为同一项（「C 大小不符时半截文件已删除」），根因仍是更新器固定 `tempRoot` 累积历史 `dfl-*` 残留且用例缺少运行基线；`js/updater.js` 本版零改动（mtime 仍 11:47）。
- `verify-update-ui-15 trunc` 在与打包并发时出现过一次 21/1，失败项为「F 临时目录无残留半截安装包」，取证显示计入的正是并发构建产生的 `dfl-b21-a` 目录与 `dfl-21-build.txt` 日志——属测试环境串扰，单跑复验为 **22 通过 / 0 失败**。

## v1.5.5

> 注：本段所述「主音轨到期后由剩余副音轨自动升为主高亮大字」的样式行为，已按用户新要求在 **v1.5.6** 取消——副音轨改为保持自身 17px 字号、仅文字颜色高亮；同一时刻主行排在副行上方的排序规则与到期移除逻辑保留。

### 🛠 修复（多行渲染严格修正）

- **同一时刻主音轨必定排在副音轨上方**：`renderer/renderer.js` 新增 `orderTracksByStartRole()`，把同一 `startMs` 的歌词行按「主音轨在前（上）、副音轨在后（下）」稳定输出，不同 `startMs` 的句组块保持原有先后顺序。上下次序不再取决于缓存里句组的存放顺序——即使缓存中副音轨句组写在前面，画面仍是主音轨在上；只调整顺序，不做任何去重与隐藏。
- **主音轨时间到期即移除，副音轨自动升为主高亮**：有有效行时只渲染有效行，删除了「带显式结束时间的主音轨到期后仍以淡化行继续保留」的注入。主行结束后，仍在自身 `startMs ~ endMs` 区间内的副行单独展示，并因该区间内已无主音轨而自动取主音轨高亮大字样式（`as-main`）；仅有主音轨或仅有副音轨有效时同样单独高亮。无有效行时的两条淡化行兜底保持原有行为。
- **清除全部特殊定位与偏移，排版交给 CSS**：所有歌词行（主、副）统一作为 `.lyric-lines` 的普通 flex 子元素按时间条件筛选后顺序追加，行间距完全由样式内的 `gap: 3px` 决定。渲染层对歌词行不再有任何定位或间距写入，关键字计数实测全部为 **0**：`applyMultiRowGap` / `ROW_GAP_` / `marginTop` / `offsetHeight` / `clientHeight` / `.style.position` / `.style.left` / `.style.transform` / `translate(`。`renderer/style.css` 本版一字未改（包内与源文件逐字节一致）；样式语义保持主 24px 高亮、副共存时 11px 淡色、单独显示自动切换为 24px 高亮大字。

### ✅ 保留（零改动）

- 多句组收集渲染（`collectGroupTracks` / `earliestStart`）与按行自身时间区间显隐的判定（`trackState`、`LEAD_IN_MS = 0`）全部保留，同起始时间主副共存不回退。
- 一键切换主副显示格式、编辑面板行内 `⇄` 单行切换、缓存读写与「备份 → 临时文件 → 校验 → 原子替换」、自动更新、托盘、关闭行为、超长句无缝滚动（`--scroll-duration` 与 `lyric-marquee` 动画）全部维持原样。
- 单行歌词位置与原始基线逐像素一致（430×190 下 `top = 89.9` / `bottom = 118.7`），无跳动。

### 🧪 自测

- `verify-role-15.js` 新增 C7 段，逐个覆盖指定的六个场景，本次目录 `dfl-role15-y9XQW4` **112 通过 / 0 失败**：① 仅主音轨单独高亮（24px / 700 / 纯白）；② 仅副音轨单独高亮（`sub active as-main`，自动升为 24px 纯白）；③ 主副时间重叠时两行都在、主在上副在下、净间距恰为 3px、两行 computed `position = static` 且行内无 margin / transform / left、矩形不相交；④ 主到期后主行不在 DOM、副保留并变 24px 纯白高亮；⑤ 一键切换主副后行序与字号同步互换；⑥ 单行位置与基线逐像素一致且垂直居中。
- 回归全部与基线一致：`verify-close-14` 39/0、`verify-cache-flow` 36/0/1、`verify-layout` 13/0、`verify-ui-113` 10/0、`verify-update` 28/0、更新窗 `bad` 22/0 与 `trunc` 22/0。

### 📌 备注

- `verify-update-15.js` 本轮 **83 通过 / 2 失败**，失败项属「大小不符 / 截断场景遗留半截安装包」的临时件清理断言。取证：`js/updater.js` 修改时间仍为 11:47（本版零改动），更新器 `tempRoot` 使用固定目录、历史运行已累积 12 件 `dfl-*` 残留，而用例统计缺少本次运行基线 → 属测试环境残留与断言口径造成的波动，与本版渲染层改动无因果（v1.5.3 记 84/1、v1.5.4 首跑 83/2 复跑 84/1，均为同类项）。本版未修改更新模块与既有测试口径。

## v1.5.4

### 🔁 回退

- **移除 v1.5.3 引入的多行动态间距逻辑**：`applyMultiRowGap()`、其 `ROW_GAP_MIN_PX` / `ROW_GAP_MAX_PX` 常量、以及渲染后给行追加的行内 `margin-top` 注入已全部删除，`renderer/renderer.js` 里不再存在任何 JS 层面的位置或间距计算（`applyMultiRowGap` / `ROW_GAP_` / `marginTop` / `margin-top` / `offsetHeight` / `clientHeight` 关键字计数实测均为 0）。歌词排版完全交回 `.lyric-lines` 的 CSS flex 流式布局，行间距固定为样式内定义的 `gap: 3px`。本版实际只改 `renderer/renderer.js` 一个文件。

### ✅ 保留（未回退的业务能力）

- **同起始时间多句组全部渲染（v1.5.2 修复保留）**：`collectGroupTracks(units)` 仍收集全部句组的主 / 副音轨行，每行按自身 `startMs ~ endMs` 显隐，未回到「取最后一个同 `startMs` 句组、其余整组不显示」的旧 bug；`earliestStart` 兜底与单句组渲染路径的移除均保留。
- **DOM 构建与 append 顺序保留**：仍是「建节点 → `appendChild` → 超长句滚动测量」，只移除了中间的错开调用，未新增任何其他布局干预。
- 主音轨在上、副音轨紧随其下的次序由数据收集顺序天然决定；单条歌词仍垂直居中，字号 24px / 11px、高亮、描边与投影全部由 CSS 决定；`renderer/style.css` 一字未改（包内与源文件 SHA-256 逐字节一致）。
- 编辑面板单行切换、缓存读写、自动更新、托盘菜单、关闭窗口行为零改动。

### ✅ 自测

- `verify-role-15.js` 的 C6 段按回退口径重写 → **86 通过 / 0 失败**：同 startMs 一主一副两行全部显示且矩形不相交、**净间距恰为 CSS 的 3px**（无 JS 额外拉开）、两行行内均无 `margin` / `transform` 注入、主行 `24px / 700 / rgb(255,255,255)` 在上、副行 `11px` 淡显在下、单行矩形与基线一致且未被加任何行内样式、源码无 `applyMultiRowGap` / `ROW_GAP_` / `marginTop` / `offsetHeight` 残留、`collectGroupTracks` 与 `earliestStart` 仍在、DOM 构建与 append 顺序保留。
- 回归 `verify-update` 28/0、`verify-close-14` 39/0（含托盘菜单与两种关闭行为）、`verify-cache-flow` 36/0/1、`verify-layout` 13/0、`verify-ui-113` 10/0、更新窗失败静默 bad 与 trunc 各 22/0 全绿。
- `verify-update-15` **84 通过 / 1 失败**（同代码连续两次运行分别为 83/2 与 84/1，失败项在「半截临时件已删除」一类间断波动）。取证定性：`js/updater.js` mtime 仍为 11:47（本轮零改动），其 `tempRoot` 固定为 `%TEMP%\desktop-float-lyrics-update`，该目录实测已累积 **12 件** `dfl-*` 历史临时件，而用例内 `leftovers()` 无运行基线过滤会把历史残留计入 → 属**测试环境残留 + 断言口径**造成的波动项，非本版引入的功能回归。按「更新模块与用例语义保持原样」的要求，未擅自修改下载器或用例口径，如实记录。

## v1.5.3

### 🔧 修复

- **同一时刻主 / 副音轨歌词挤在同一位置、阅读困难**：v1.5.2 已让同一时刻所有命中行都参与渲染，但行与行之间仍只靠 `style.css` 里 `.lyric-lines` 的 `gap: 3px` 分隔——11px 的副音轨行紧贴 24px 的主音轨行，行数一多还会顶到歌词区上下边缘（歌词区实测可用高度仅 92px）。现由渲染层新增 `applyMultiRowGap()`：同一时刻渲染两行及以上时，按歌词区**当前可用高度自适应**追加行内 `margin-top`（上限 14px，可用高度不足则退回原间距，绝不因撑开而把行挤出可视区），使主 / 副行明确垂直错开。**普通单条歌词场景不做任何处理**，位置与改版前逐像素一致；`renderer/style.css` 一字未改，主音轨 24px 高亮、副音轨 11px 淡显的视觉区分保持原样。本版仅改 `renderer/renderer.js` 一个文件。

### ✅ 自测

- `scripts/verify-role-15.js` 新增 C6 布局段 16 项 → **84 通过 / 0 失败**：同 startMs 一主一副两行矩形不相交、净间距 ≥10px（实测 17px）、主行在副行上方、样式类仍为 `main+active` / `sub+active` 且副行不带 `as-main`、两行完整落在歌词区内不被裁切、一主两副三行两两不相交且不溢出、单行仍在歌词区内垂直居中且行内无 `margin-top`、`style.css` 的 `gap: 3px` 与主 24px / 副 11px 未变、多句组时间判定（`collectGroupTracks` / `earliestStart`）未回退。
- 回归与 v1.5.2 基线一致：`verify-update-15`（自动更新检测全分支）本轮 **84 通过 / 1 失败**——唯一失败项「大小不符时半截文件已删除」属下载器对 `size-mismatch` 半截临时件的清理时机，`js/updater.js` 本轮零改动（mtime 仍为 11:47），与本版渲染层改动无因果关系，已如实记录未掩盖；其余 `verify-update` 28/0、`verify-close-14` 39/0（含托盘菜单与两种关闭行为）、`verify-ui-113` 10/0、`verify-cache-flow` 36/0/1、`verify-layout` 13/0、`verify-update-ui-15` bad 22/0 与 trunc 22/0 全绿。

## v1.5.2

### 🔧 修复

1. 音轨切换后「同起始时间的歌词消失」：两条起始时间一致的歌词，把第二条切换为副音轨并保存后，播放时第一条（主音轨）不再显示。根因在悬浮窗播放渲染层——`renderGroup` 先用 `findGroupIndex` 按 `units[i].startMs <= posMs` 取**最后一个**满足项作为唯一"当前句组"，只渲染该句组内的行；切换后缓存里出现两个 `startMs` 相同的句组，后一个顶掉前一个，第一条歌词整组不参与渲染。现改为收集**全部**句组的主 / 副音轨行，逐行按自身 `startMs ~ endMs` 判定显隐：只要当前播放时间落在该行区间内就正常渲染，**不再依据起始时间做任何去重或隐藏**；原用于兜底的 `unit.startMs` 改为「全部行里最早的起始时间」，仅在没有任何行进入区间时保留一条淡化行。

### 🎨 样式与高亮保持原效果

- 主、副音轨高亮判定完全未动：`trackState` 区间规则、active 中优先取主音轨、该组无主音轨时由末条副音轨加 `as-main` 顶替主样式、显式结束主音轨的淡化行保留，以及 `lyric-row main/sub/active/past/future/as-main` 类名与 `renderer/style.css` 全部原样。
- 编辑面板的单行切换逻辑（v1.5.1）、缓存读写与备份原子替换、自动更新模块、托盘菜单与关闭窗口行为均零改动；本版实际仅修改 `renderer/renderer.js` 一个文件。

### ✅ 自测

- `verify-role-15.js` 新增 C5 段 13 项（同 `startMs` 两个句组时主行与副行都在 DOM 且行数=2、主行取得高亮、副行不含 `as-main`、两行样式类保持原语义、同一句组内主副同 `startMs` 两行共显、跨句组区间重叠时两行共显且高亮唯一、全部过期 / 全部未开始时各仅保留一条淡化行）：**68 通过 / 0 失败**
- 回归与 v1.5.1 基线一致：`verify-update-15` 85/0、`verify-update` 28/0、`verify-close-14`（含托盘菜单与两种关闭行为）39/0、`verify-ui-113` 10/0、`verify-cache-flow` 36/0/1、`verify-layout` 13/0、更新窗失败静默两场景各 22/0

## v1.5.1

### 🔧 修复

1. 歌词编辑面板点击行内 `⇄` 时联动修改同一时间分组内其他歌词行的问题。原实现有两处越界改动：把副音轨升为主音轨时会主动将同组原主音轨降为副并补结束时间；且切换后与点击【确认】提交前各执行一次全表重新分组（`regroup`，规则为"主音轨开新组、副音轨归时间最近的主音轨"），导致未被点击的相邻行被换组、标记与归组一起变化。现改为**严格只修改被点击的那一行**：主 → 副仅改该行标记并留在原句组（该句组可以没有主音轨）；副 → 主改该行标记并将其拆为独立句组；两处 `regroup` 调用均已移除；序列化改为按句组内最早起始时间排序输出，保证被拆出的行仍落在正确的时间位置。其他歌词行的主/副标记、起止时间与文本逐字节不变；缓存写入仍沿用备份 → 临时文件 → 回读校验 → 原子替换，歌曲主键与缓存文件名不变。

### ✅ 自测

- `verify-role-15.js` 扩充为 56 项断言（新增「同组原主仍是主音轨」「其他行标记与起止时间逐字段不变」「被点击行拆为独立句组」「重读缓存与重开面板保持」）：**56 通过 / 0 失败**
- 数据层探针 14 项通过：`副二` 升主后 `主一 / 副一 / 主二 / 副三` 四条的标记、起止时间、文本与切换前完全一致；`主二` 降副后同组 `副二 / 副三` 未被并入上一句组
- 回归与 v1.5.0 基线一致：`verify-update-15` 85/0、`verify-close-14` 39/0、`verify-cache-flow` 36/0/1、`verify-update` 28/0、`verify-layout` 13/0、`verify-ui-113` 10/0

### 📌 备注

- 本版仅改动 `renderer/cache-edit.js` 与 `renderer/cache-edit.html` 顶栏文案；v1.5 的自动更新逻辑（更新源地址、自动检查开关、远程清单、下载安装与 SHA-256 校验、失败静默）以及既有业务逻辑、缓存读写语义、关闭窗口行为均零改动

## v1.5

### ✨ 新增

1. 更新源地址可配置：设置窗口新增「更新源地址」输入框与「保存地址」「清除」操作，可填写指向 `version.json` 的 http/https 地址（填写目录地址时自动补 `/version.json`），即时写入 `settings.json` 的 `updateSourceUrl`，空值视为未配置

2. 自动更新检查开关：设置窗口新增「自动更新检查」开关（默认开启），写入 `updateCheckEnabled`；关闭后启动不再检查更新，开启时按配置的更新源地址拉取清单并与本地版本对比

3. 远程更新完整链路：检测到新版本时弹出更新窗，展示新版本号与对应更新日志；点击「立即更新」后把安装包下载到系统临时目录并复算大小 + SHA-256，校验通过才由安装程序完成覆盖升级——程序运行期间绝不直接改写正在使用的主程序文件

4. 歌词编辑面板一键切换主 / 副音轨：每行新增 `⇄` 按钮，主音轨 ↔ 副音轨 单键互换；同一句组只保留一条主音轨，把副音轨升为主音轨时原主音轨自动降为副音轨；副音轨缺少结束时间时自动补全并提示可再调整。切换结果随底部【确认】写入歌词缓存（沿用备份 → 临时文件 → 回读校验 → 原子替换），歌曲主键与缓存文件名不变，播放显示自动跟随音轨标记（本条为 v1.5.0 首次实现的描述；其中「切换时联动修改同组原主音轨」的行为已在 v1.5.1 修正为严格只改被点击的一行）


### 📌 备注

1. 失败静默口径：地址未配置、网络不通、清单请求失败或格式非法、下载中断、大小或 SHA-256 校验不通过、临时目录空间不足，一律终止更新且不弹报错框，旧版继续正常使用；只有在你主动点击「立即更新」后失败时，才在更新窗内提示「更新未完成，旧版继续运行」并给出具体原因

2. 原有业务全部保留未改动：媒体监听与 SMTC 桥（含 v1.3 分状态双阈值）、曲库匹配与识别流水线、歌词缓存读写与覆盖备份、粘贴按选区插入、本地 / 局域网更新源与托盘及更新窗入口、v1.4 关闭窗口行为与悬浮窗关闭提示动态适配

3. 设置窗口高度由 268 增至 424 以容纳新增两项；旧配置缺少新字段时按默认值处理（自动检查开启、更新源未配置），不主动重写用户配置文件

4. 本版新增自测脚本：`scripts/verify-update-15.js`（85 项通过）、`scripts/verify-role-15.js`（46 项通过）、`scripts/verify-update-ui-15.js`（真实主进程启动链路 + 进程内假更新源，安装包 404 与下载中断两场景各 22 项通过）；既有回归 `verify-close-14` 39/0、`verify-cache-flow` 36/0/1、`verify-update` 28/0、`verify-layout` 13/0、`verify-ui-113` 10/0 全部保持通过


## v1.4

### ✨ 新增

1. 独立设置窗口：托盘菜单新增「设置…」入口，打开独立设置窗口；原有【显示/隐藏窗口】【退出程序】保持不变，托盘【退出程序】依旧可直接完整退出

2. 关闭窗口行为可选：设置窗口新增下拉单选「关闭窗口行为」——「最小化到托盘」（默认选中）与「完全退出程序」；选择即时写入 `settings.json` 的 `closeWindowAction`（`tray` / `exitApp`），切换后实时生效、无需重启软件

   - 最小化到托盘：点击悬浮窗关闭按钮仅隐藏窗口，程序留在托盘后台继续监听媒体，歌词展示与缓存编辑等原有业务正常运行

   - 完全退出程序：点击悬浮窗关闭按钮执行完整退出流程，关闭全部窗口、移除托盘图标并结束全部后台监听进程

3. 悬浮窗关闭提示动态适配：右上角关闭按钮的悬停提示跟随设置变化，托盘模式显示「隐藏到托盘」，退出模式显示「退出程序」

4. 旧配置兼容与异常兜底：旧版本没有 `closeWindowAction` 字段、字段值非法或配置文件损坏时，一律按「最小化到托盘」处理，不报错、不影响现有用户数据


### 📌 备注

1. 进度同步分状态双阈值（v1.3）、歌词编辑与粘贴插入、缓存读写与覆盖备份、媒体监听与导入流程全部保留，未作改动

2. 本版新增文件：`renderer/settings.html` / `settings.css` / `settings.js` 与自测脚本 `scripts/verify-close-14.js`（自测 39 项通过，既有回归 36/0/1 + 13/0 + 10/0 全过）


## v1.3

### ✨ 优化

1. 进度条同步阈值按播放状态区分：正常播放保持 1 秒（自然播放位移不再每轮上报，上报节奏回到约 1 次/秒），暂停等非播放状态收紧到 100 毫秒；配合 300 毫秒轮询，暂停态小于 1 秒的微拖也能即时切换歌词，端到端约 0.4 秒

2. 悬浮窗尺寸、字号、对齐与滚动行为沿用 v1.1.3，无视觉参数变更

3. 缓存格式与歌曲主键（歌名|歌手）未改动，旧缓存无需迁移；覆盖安装保留本地歌词缓存与曲库配置


### 📌 备注

- 本版仅调整 SMTC 桥的上报阈值与对应校验断言，识别、导入、缓存编辑、更新流程逻辑未改动


## v1.1.3

### ✨ 优化

1. 更新 `.gitignore`，过滤打包安装包、歌词缓存目录、本地临时文件与编辑器配置，避免用户数据、产物误提交到仓库

2. 调整歌词展示字号，优化视觉观感


### 🐛 已修复

1. 拖动播放器进度条，App 歌词同步存在延迟：SMTC 桥新增播放位置跳变检测，播放与暂停状态下拖动都会立即上报新位置（同步阈值在 v1.3 进一步按播放状态细分）

2. 切换媒体源（如 B 站）切回播放器后，有缓存的歌曲歌词不自动展示，需要切歌才恢复：同曲目切回时若悬浮窗已被清空，重新命中本地缓存并显示，不再被去重逻辑跳过

3. 歌词编辑框粘贴逻辑异常，未全选文本时粘贴直接覆盖整行：改为未全选时在光标处插入、原有文字保留，仅空框或整段选中时才替换；导入弹窗与缓存编辑两处一致

4. 点击「识别」误覆盖已有缓存：识别结果先进入内存 draft 预览，确认「覆盖并保存」才写盘；覆盖前先备份原文件（每曲最多保留 5 份），再走「临时文件 → 回读校验 → 原子替换」


### 📌 备注

- 安装包升级优化：后续版本重点保证更新后**保留本地歌词缓存、曲库配置**，不再清空用户自定义数据

- 打包流程：发布前清理测试缓存、调试代码，产出安装包 + 绿色便携版
