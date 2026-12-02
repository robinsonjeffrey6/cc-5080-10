# 目标运行时版本与实际支持范围（可由测试重现）

本文件回答任务的两项硬性要求：

1. **目标运行时版本固定、可复现** —— 每个数字都来自一次真实运行写入的报告，而不是文档声明；
2. **实际支持范围由测试锁定** —— `src/core/capabilities.js` 的能力矩阵只描述编译器真正发射、且验收 harness 真正播放/读回的内容。

配套的机器可读证据：

- [`docs/runtime-support.json`](./runtime-support.json) —— 最近一次 `npm run test:runtime` 生成的完整逐时刻数据（10 用例 × 92 时刻的全部指标与属性行）；
- `test/reports/runtime-report.json` —— 同次运行的驱动信息（Node、Chromium 可执行路径、UA、启动参数、30 张工件路径、页面错误）；
- `test/reports/gui-smoke-report.json` —— 真实工作台 20 条记录；
- `test/reports/mutation-check.json` —— 变异闸门证据；
- `test/reports/decision-experiment.json` / `.md` —— 输出决策（原生曲线 vs 采样/光栅烘焙）的真实播放器偏差与体积证据。

> `test/reports/` 与 `dist/`、`.runtime/` 都在 `.gitignore` 中；它们由下面的命令重新生成。仓库自带的 `docs/runtime-support.json` 是最后一次绿色运行的快照。

---

## 1. 固定的运行时版本

| 组件 | 版本 / 标识 | 固定方式 | 测试中的断言 |
| --- | --- | --- | --- |
| Node.js（驱动） | **v22.23.4**（本次报告 `driver.node`；`package.json` 声明 `engines.node >=20`，ESM 要求 ≥20） | 运行环境 | `runtime-report.json.driver.node` 记录实际版本；`npm test` 用 `node --test` |
| lottie-web（Lottie 真实播放器） | **5.12.2** 精确版本 | `package.json` dependencies 写死 `"lottie-web": "5.12.2"`（无 `^`）；服务器 `/vendor/lottie.js` 映射到 `node_modules/lottie-web/build/player/lottie.min.js` | GUI 徽章断言；smoke 第 1 条记录断言 `window.lottie.version === '5.12.2'`；报告 `runtime.version` |
| Chromium（两个目标的真实渲染引擎） | **Chrome/156.0.8078.114**（UA 含 `HeadlessChrome/156.0.0.0`） | rootless Debian bookworm arm64 解包到 `.runtime/root/usr/lib/chromium/chromium`；`scripts/setup-runtime.sh` 下载并 `dpkg-deb -x` 到独立目录，写 `.runtime/runtime-versions.json`，幂等 | 报告 `runtime.version / executablePath / userAgent`；`src/runtime/browser.js` 解析可执行文件并启动 |
| Puppeteer（测试驱动） | 23.10.4（devDependency） | `package.json` 固定 | 仅用于启动 Chromium；不参与任何目标渲染 |
| Node 光栅器（烘焙） | `@napi-rs/canvas ^0.1.65` | 依赖锁定 + `package-lock.json` | `test/compiler.test.js` 真实生成 PNG 并校验尺寸/字节 |
| PNG 编解码 | `pngjs 7.0.0` | 依赖固定 | 测试与报告工件读取 |

Chromium 启动参数统一在 `src/runtime/browser.js` 的 `launchOptions()`：`--no-sandbox --disable-dev-shm-usage --disable-gpu --force-color-profile=srgb`（外加 headless 与窗口尺寸），并把 `.runtime/root/usr/lib/aarch64-linux-gnu` 注入 `LD_LIBRARY_PATH`。报告的 `runtime.launchOptions` 字段指向该函数，`driver.launchOptions` 同源于 GUI smoke。

**在其他机器上复现运行时**：

```bash
npm install
npm run setup:runtime          # 同类 Debian/Ubuntu arm64 上 rootless provision Chromium 156
# 或使用自备 Chromium：
MX_CHROME_BIN=/path/to/chromium npm run test:runtime
```

`setup:runtime.sh` 只从 Debian 官方仓库下载 .deb 并解包到 `$MX_RUNTIME_DIR`（默认 `<repo>/.runtime`，即环境中的 `/home/node/mx-runtime` 符号链接目标），不以 root 安装；下载的压缩包/解包数据位于独立目录。x86_64 机器可直接用 `MX_CHROME_BIN` 指向本机 Chromium（版本差异会改变像素包络，此时应按 `src/core/thresholds.js` 的校准流程重标，属性行与编译契约不受影响）。

---

## 2. 一键复现全部证据

```bash
npm install
npm run setup:runtime          # 可选；若 .runtime 已由环境提供则跳过
npm test                       # 83/83 Node 契约/编译/烘焙/CLI 测试
npm run test:runtime           # 10 用例真实运行时验收 → 重写两份报告 + 30 张 PNG + docs/runtime-support.json
npm run test:gui               # 20/20 真实工作台冒烟 → gui-smoke-report.json + 2 张截图
npm run test:mutations         # 5 Node 拒绝路径 + 9 变异检出 → mutation-check.json
npm run experiment:decision    # 真实播放器复算两条输出路径的偏差/体积 → decision-experiment.json/.md
npm run build:assets            # 重新生成 dist/（10 资产 + manifest + 10 报告）
```

`npm run test:all` 顺序执行前三个（Node 单测 → 运行时验收 → GUI 冒烟）；最近一次合并日志 `test/reports/test-all.log` 末尾为 `TESTALL_EXIT=0`。变异套件不在 `test:all` 内，需单独运行（它自带服务器与浏览器驱动）。

各命令的退出码即闸门：任何用例/时刻/属性行失败、页面错误、GUI 记录失败或变异漏检都会以非零退出。

### 验收 harness 如何确保证据来自真实运行时

`test/runtime.acceptance.js` 启动 `src/server.js`（`MX_PORT=0` 或 `MX_PORT` 指定端口，仅 127.0.0.1），用锁定 Chromium 打开 `test/harness.html`（固定 960×600 的 `#stage-host`），等待 `window.__MX_RUN__` 完成全部 10 个用例。每个用例：

- **参考帧**：同构内部 Canvas2D 渲染器 `captureReferenceFrame`（仅作参考侧）；
- **Lottie**：页面内 `import` 编译流水线产出文档 → `lottie.loadAnimation`（`/vendor/lottie.js`，5.12.2，SVG renderer）→ 每个检查帧 `goToAndStop(round(t*60),true)` + 双 rAF → 序列化真实 SVG → 光栅化为 ImageData；属性从 `anim.renderer.elements` 的 `finalTransform` 模型读回并复合祖先链；
- **SVG**：编译串的时间偏移副本（注入 `begin="-t s"`）经 Blink 原生 SMIL 求值后 `<img>` 光栅化；属性从 live 注入 SVG 的 `getCTM()`（经根 CTM 归一化）与 computed opacity 读回；
- 每时刻计算 `pixelMetrics` + `buildPropertyRows`，应用 `thresholdsFor(project,target)` 与 `<=tol` 属性判定；
- 每用例在 `t=0` 由 `__MX_CAPTURE_ARTIFACTS__(key,0)` 落盘 `*.ref.png / *.target.png / *.heat.png`（共 **30 张**，10 用例 × 3，已核对目录计数）。

---

## 3. 两个目标的实际支持范围（与 `capabilities.js` 一致）

下列矩阵是编译器**已实现并被测试覆盖**的范围；未列出的能力（如 Lottie 表达式、蒙版、Mattes、Effects 面板的其它效果、SVG `<script>`/外部资源、滤镜其它原语）不在支持子集内，模型中出现未知效果/节点会在校验或能力检查阶段被定位诊断拦截，而不是被静默忽略。

### 3.1 Lottie JSON（lottie-web 5.12.2，SVG renderer）

| 维度 | 实际映射（测试锁定） |
| --- | --- |
| 时间单位 | 秒 → 帧：`fr=project.fps(60)`，`ip=0`，`op=round(duration·fps)`（3.2s→192，3.0s→180）；关键帧 `k.t=round(t·fps)`；寻址 `goToAndStop(frame,true)` |
| 缓动 | `linear` 零手柄；预设/自定义 cubic-bezier 控制点 1:1 写入 `o:{x:[x1],y:[y1]}, i:{x:[x2],y:[y2]}`（逐维数组）；`hold` → `h:1`；允许 y 越界过冲（back-out y1=1.56 由播放器原生播放） |
| 标量/向量编码 | 静态标量裸 `k:number`；关键帧标量 `s:[v]`；二维 `s:[x,y]` 配逐维手柄；形状关键帧 `s:[shape]` 配**裸切线** `o:{x,y}`（`compiler.test.js` 递归 walker 校验全部 `a===1` 属性契约） |
| 锚点 | `ks.a` 为层局部像素；矩阵契约 `M=T(p)·R(r)·S(s%)·T(-a)`；世界矩阵从播放器 `finalTransform.mProp.v.props` 的 `[0,1,4,5,12,13]` 读回并按 `ind/parent` 链复合 |
| 变换顺序 | position → rotation（度，y-down 顺时针正）→ scale（百分数）→ anchor，与内部 `nodeMatrix` 同序 |
| 嵌套变换 | `group` → `ty:3` 空层 + `ind/parent`；`shape` → `ty:4`；layers 数组顶层在前；harness 逐节点比对六分量世界矩阵（tol 0.02） |
| 透明度 | 层 `ks.o` 为 0..100；**祖先组透明度链在编译期按帧复合**进每个后代层（Lottie 无组透明度继承）；读回 `mProp.o.v` 与链积比对（tol 0.015） |
| 形状 | `rect`→`rc`、`ellipse`→`el`、单轮廓 `path`→`sh`（`v/i/o`），支持 `M/L/C/Q/Z`；`fl/st` 颜色为 `r/255` 全精度数组；`sw` 像素宽；`lc/lj` 枚举 |
| 路径动画 | 同顶点/手柄结构的 path 关键帧 → 关键帧 `sh.k`；8/10 个检查时刻真实 morph |
| 混合模式 | 形状层 `bm` 映射 normal/multiply/screen/overlay/darken/lighten；**group 非普通 blend 的 `ty:3` 空层不绘制 → 触发最小子树烘焙**（`CAP_BAKE_PLANNED`） |
| Duotone | Lottie 子集无原生 duotone 效果 → **最小子树 60fps PNG 序列烘焙**：每帧一个 `assets[]` data-URI（`e:1`）+ 一个 `ty:2` 层（`ln=mx-bake-<root>-<j>`，`ip:j,op:j+1`），放置 `p=[cropCenter]`、`a=[halfSize]`；`bake:false` 时 `CAP_BAKE_DISABLED` 错误拒绝导出 |
| 时间重映射 | 无原生墙→本地时间曲线 → 重映射**子树**在 `sampleFps`（默认 60）网格上矢量采样烘焙（`CAP_REMAP_VECTOR_SAMPLED`），拥有者自身变换保留原生曲线；子树另带 duotone/非常态混合或显式 `vectorBake:false` 时退到 PNG 序列（`CAP_REMAP_RASTER_BAKED`）；无法无损回导节点写入 `lossyRoundTrip` |
| 嵌入资产 | 仅烘焙 PNG（data URI）；普通矢量资产无外部文件依赖 |

### 3.2 独立动画 SVG（Blink 原生 SMIL + SVG2）

| 维度 | 实际映射 |
| --- | --- |
| 时间单位 | 秒直出；根 `<svg width height viewBox="0 0 960 600">`；`dur=duration s`；`keyTimes=t/duration`（6 位小数） |
| 缓动 | 控制点全在 `[0,1]` 时 `calcMode="spline"` + `keySplines="x1 y1 x2 y2;…"` 1:1（如双段 `0.42 0 0.58 1;0.42 0 0.58 1`）；含越界控制点时回退 **60fps 稠密线性槽**（3s=181 槽、3.2s=193 槽，内部求解器逐槽求值），避免 Chromium 拒绝整个动画元素 |
| 锚点/变换序 | 每节点四层嵌套 wrapper，外→内 `translate(position)` → `rotate(deg)` → `scale(sx sy)` → 钩子组 `translate(-ax -ay)`；组件各带 `<animateTransform>` |
| 嵌套变换 | 字面 `<g>` 树镜像模型；钩子 `#mx-<id>` 的归一化 CTM 即世界矩阵（GUI 缩放嵌入时用根 CTM 的逆剔除 viewBox→视口映射 `V`，见 CONVENTIONS §2） |
| 透明度 | 钩子组 `opacity` 属性 + `<animate attributeName="opacity">`；computed style 读回（tol 0.015）；原生组继承与参考合成一致 |
| 形状/路径 | 原生 `rect/ellipse/path`；path morph 用 `<animate attributeName="d">`（同命令结构关键帧；过冲走 193 稠密槽） |
| 描边 | presentation `stroke / stroke-width / stroke-linecap / stroke-linejoin` |
| 混合模式 | 钩子组 `style="mix-blend-mode:<mode>"`（六种） |
| Duotone | **原生滤镜** `#mx-filter-duotoneCard`：`feColorMatrix` Rec.601 亮度三行 + `feComponentTransfer` 双端点线性斜坡（系数见 CONVENTIONS §4）；诊断为 `CAP_NATIVE_FILTER` info + map `svg-filter:duotone`，不烘焙 |
| 时间重映射 | SMIL 无法对一棵子树改时间轴 → 重映射**子树**在 `sampleFps` 网格上稠密矢量槽采样（重映射后代强制走 `remapSampler`，`CAP_REMAP_VECTOR_SAMPLED`）；合法 spline 的拥有者自身仍保留原生 `keySplines`；节点写入 `lossyRoundTrip`，几何/填充/描边保持矢量可编辑 |
| 播放依赖 | 无任何脚本/库；文件可直接由现代浏览器打开，SMIL 由 Blink/WebKit/Gecko 原生实现；验收与 GUI 读回均在锁定 Chromium 中完成 |

---

## 4. 最近一次最终代码的验收结果（2026-12-02 UTC）

`runtime-report.json.summary`：

```json
{ "totalCases": 10, "passedCases": 10, "totalMoments": 92,
  "passedMoments": 92, "totalPropertyRows": 7518,
  "failedPropertyRows": 0, "casesWithErrors": 0 }
```

即 **5 样例 × 2 目标 = 10 用例；92 个任意检查时刻；7518 个属性分量行（世界矩阵六分量 + 透明度链/节点透明度 + 烘焙放置）全部通过；浏览器 console/page 错误为 0**。

下表的“最大包络”是该用例全部检查时刻中最差值（由 `docs/runtime-support.json` 逐时刻数据汇总）；“闸门阈值”是 `src/core/thresholds.js` 对该 `project:target` 的覆盖值（四项均严格 `>` 判负）。

| 用例 | 检查帧（@60fps） | 时刻数 | 属性行 | max MAE | max RMSE | max 通道差 | max 差异占比 | 闸门 (mae/rmse/maxCh/diffRatio) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| nested-transforms : lottie | 0,13,37,61,89,127,151,188 | 8 | 840/840 | 0.6247 | 8.779 | 229 | 1.95% | 1.2 / 12 / 245 / 3% |
| nested-transforms : svg | 同上 | 8 | 840/840 | 0.0095 | 0.458 | 69 | 0.36% | 0.05 / 1.5 / 90 / 1% |
| nonlinear-easing : lottie | 0,9,27,45,63,88,112,140,170,179 | 10 | 1400/1400 | 0.1471 | 3.733 | 164 | 1.53% | 0.5 / 6 / 200 / 2.5% |
| nonlinear-easing : svg | 同上 | 10 | 1400/1400 | 0.0007 | 0.077 | 40 | 0.05% | 0.02 / 0.5 / 60 / 0.5% |
| path-morph : lottie | 0,11,33,58,75,102,128,150,176,191 | 10 | 280/280 | 0.3362 | 5.188 | 126 | 13.48% | 1 / 8 / 160 / 18% |
| path-morph : svg | 同上 | 10 | 280/280 | 0.0865 | 0.589 | 52 | 12.61% | 0.3 / 1.5 / 80 / 16% |
| effect-bake : lottie | 0,11,37,68,103,141,178 | 7 | 189/189 | 0.0042 | 0.132 | 52 | 1.11% | 0.02 / 0.6 / 80 / 3% |
| effect-bake : svg | 同上 | 7 | 441/441 | 0.1203 | 1.001 | 72 | 13.90% | 0.3 / 2 / 100 / 16% |
| time-remap-nested : lottie | 0,24,48,72,90,108,132,156,180,210,239 | 11 | 924/924 | 0.3060 | 5.237 | 127 | 1.72% | 0.6 / 8 / 140 / 2.5% |
| time-remap-nested : svg | 同上 | 11 | 924/924 | 0.0295 | 0.471 | 35 | 1.29% | 0.08 / 1 / 45 / 2% |

读法（为什么差异占比高仍判通过）：

- **映射正确性由属性行独立保证**：矩阵六分量在全部 92 时刻的偏差 ≤ 0.02（烘焙放置 ≤ 0.5），透明度 ≤ 0.015。任何时间/锚点/变换序/层级/时间重映射错误都会先在属性闸门爆炸，而不是靠像素阈值放过。
- 像素残差主要是**跨光栅器的系统性边差**：Canvas2D 与 Blink-SVG/lottie-SVG 对描边 AA、0.94 alpha 合成取整、duotone 滤镜边缘覆盖的实现不同。path-morph 与 effect-bake:svg 的差异像素占比约 12–14%，但这些像素的通道差通常只有 1–2 级（path-morph:lottie 内部 `perChannelMax=[126,93,14,0]`，最大差集中在 5px 描边带），所以 MAE/RMSE 极低；阈值按锁定运行时的实测包络校准且余量很小（变异测试证明篡改会越界）。
- SVG 目标整体比 Lottie 更贴近 Canvas2D 参考（同一 Blink 家族的几何/AA 管线），nested/nonlinear 的 SVG MAE 分别低至 0.0095 / 0.0007。

### GUI 与变异证据（同一最终代码）

- `npm run test:gui` → `gui-smoke-report.json`：`passed:true`，**20/20 步骤**，`pageErrors:[]`、`consoleErrors:[]`；覆盖版本徽章、五样例×两目标列表、落地自动导出、四指标卡与通过横幅、零失败属性行、effect-bake/lottie 的**浏览器内 180 帧烘焙**、烘焙卡与 `CAP_BAKE_PLANNED`（root=duotoneCard、180 帧）、下载启用、`t=11/60` 奇数帧、effect-bake/svg 的精确滤镜 DOM 与 `CAP_NATIVE_FILTER`、time-remap-nested 的运行状态灯（running→ok）、输出决策面板（warpRoot 矢量烘焙 + 不可无损回导标签 + 3 项丢失语义）、停顿帧 t=1.5 无异常、lottie 矢量烘焙无 PNG，以及一次确定性注入目标捕获触发的**差异异常横幅**与描边指标卡、非法 JSON 的可见错误横幅与截图。截图：`test/reports/gui-smoke.png`、`gui-smoke-json-error.png`。
- `npm run test:mutations` → `mutation-check.json`：`summary.passed:true`，**5/5 Node 拒绝路径检查、9/9 植入变异全部检出、baselineFailures:[]、undetectedMutations:[]、pageErrors:0`。变异包括矩阵分量篡改、时间寻址偏移、颜色通道、路径关键帧、阈值放宽等；这证明双闸门不是“永远绿色”的摆设。
- `npm test` → **83/83**：含仿射约定与锚点性质、y-down 顺时针符号、缓动求解与 back-out 过冲、时间/帧映射、**父级时长变更后的时间重映射表达**、路径解析与 morph 签名、颜色全精度、模型校验定位、Lottie/SVG 编译契约（含 181/193 槽、duotone 矩阵常量、烘焙放置数学、重映射采样网格）、真实 Node PNG 烘焙与 CLI 端到端（含 `--no-bake` 退出码 1、`--sample-fps` / `--raster-bake`）。
- `npm run experiment:decision` → `decision-experiment.json/.md`：在真实 lottie-web/SMIL 里对 `time-remap-nested` 复算 8 条策略（lottie 矢量 60/30/15、lottie 光栅 60/30/15、svg 原生 60、svg 矢量 30/15）的 on-grid/off-grid 像素偏差与产物体积；取舍结论与待验假设见 [`DECISION-PROTOTYPE.md`](./DECISION-PROTOTYPE.md)。

---

## 5. 交付资产与证据工件清单

`npm run build:assets` 生成 `dist/`（当前快照由最近一次构建产生，`dist/assets/manifest.json` 记录每条目的字节/诊断/烘焙摘要）：

- 10 个可打开资产：5 项目 × 2 目标（`effect-bake.lottie.json` = 4,127,088 B，含 180 个 data-URI PNG；`path-morph.svg` 79,913 B 含 193 槽稠密 morph；`effect-bake.svg` 9,390 B 含 duotone 滤镜；`time-remap-nested.svg` 123,610 B 重映射子树 60fps 矢量槽；`time-remap-nested.lottie.json` 282,816 B 矢量采样烘焙、无 PNG）；
- 10 份 `dist/reports/<projectId>.<target>.report.json`（诊断、bakePlan、expressionDecisions、lossyRoundTrip、crop、pngBytes、运行时版本）；
- `test/reports/artifacts/` 30 张 PNG：每个用例 t=0 的 `ref / target / heat` 三件套，可直接用图片查看器核对差异热图；
- 报告与日志：`runtime-report.json`、`runtime.log`、`gui-smoke-report.json`、`gui-smoke.log`、`mutation-check.json`、`mutation-check.stdout.log`、`decision-experiment.json`、`decision-experiment.md`、`test-all.log`。

## 6. 复现与校准的边界说明

- 本文所有版本号、包络与计数对应**本仓库最终代码 + 上述锁定运行时**；重新运行测试会刷新 `generatedAt` 与数值（同环境下应在表内包络附近）。
- 更换 Chromium/lottie-web 版本属于改变“目标运行时”，应重新跑 `test:runtime` 并据新包络评审 `src/core/thresholds.js`；属性行容差（0.02/0.015/0.5）是映射正确性判据，**不应**为让像素通过而放宽。
- 图形入口是 `npm start` → http://127.0.0.1:4173/ （详见 [`README.md`](../README.md)）；CLI（`doctor/list/export/build-assets/serve`）仅用于辅助与自动化。坐标、变换、颜色、裁剪、度量的完整定义见 [`CONVENTIONS.md`](./CONVENTIONS.md)。
