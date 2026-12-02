# Motion Exchange · 动态图形资产编译器 / 动画交换台

把一份**内部可编辑的矢量动画模型**（`motion-exchange@1`，纯 JSON）编译到用户**明确选定的目标格式及其真实播放器**：

- **Lottie JSON（`.lottie.json`）** — 由锁定版本的 **lottie-web 5.12.2**（UMD，SVG renderer）真实播放；
- **独立动画 SVG（`.svg`）** — 由浏览器**原生 SMIL + SVG2**（`animate` / `animateTransform` / `animate d` + `feColorMatrix`）播放，不依赖任何动画库。

导出前先做**目标能力检查**：无法原生表达的内容给出带 `node` / `path` / `time` 的定位诊断。导出器对每段内容**逐段决策**——能 1:1 表达的缓动/关键帧保留原生曲线，时间重映射等目标无法表达的子图按可配置网格做**矢量采样烘焙**（几何仍可编辑），叠加 duotone/非常态混合或显式要求时才退到**最小子树 60fps PNG 光栅序列**；无法无损回导的节点写入报告 `lossyRoundTrip` 并在 GUI 标注，绝不静默删除。验收是**双闸门**：关键属性逐项读回比对（世界矩阵 / 透明度 / 烘焙放置）+ 在独立目标运行时的**多个任意时刻**做真实像素度量；阈值按锁定运行时的实测余量校准，并有变异测试证明闸门真的能抓错。两条输出路径的实测画面偏差/体积取舍见 [`docs/DECISION-PROTOTYPE.md`](docs/DECISION-PROTOTYPE.md)。

> 内部 Canvas2D 渲染器只充当**参考侧**；任何目标兼容性证据都来自 lottie-web / Chromium SMIL 的真实输出，绝不用内部播放器加载原项目来声称兼容。

---

## 图形入口（主要使用方式）

```bash
npm install            # 安装依赖（含锁定的 lottie-web@5.12.2、@napi-rs/canvas、pngjs）
npm run setup:runtime  # 可选但推荐：无 root  provision 锁定的 Chromium 156 到 ./.runtime
npm start              # 启动动画交换台 → 浏览器打开 http://127.0.0.1:4173/
```

`npm start`（等价于 `npm run serve` / `node src/cli.js serve`）只绑定 `127.0.0.1`，默认端口 `4173`，可用 `--port <n>` 或环境变量 `MX_PORT` 覆盖。启动后终端会打印图形入口与健康检查地址 `http://127.0.0.1:4173/api/health`。

界面（`web/index.html` + `web/app.js` + `web/capture.js`，原生 ESM、无打包器）提供：

1. **样例与目标选择**：5 个强制样例 × 2 个目标卡片；顶部徽章显示锁定的 lottie-web / SMIL / Chromium 版本。
2. **JSON 编辑器**：可直接粘贴/修改 `motion-exchange@1` 项目并应用；模型校验错误与编译诊断（含定位）显示在诊断面板和顶部异常条，不会静默失败。
3. **时间轴**：播放/暂停、任意拖动时间滑块、`#1…#7` 检查帧快捷 chips；每次改变时间都会重新导出比对（防抖 + 纪元令牌，避免陈旧结果）。
4. **双舞台**：左侧是内部 Canvas2D 参考帧，右侧是**真实目标播放器**（Lottie 挂载 lottie-web；SVG 注入编译产物并 `setCurrentTime` 寻址）。
5. **结果区（全部为实际运算）**：
   - 4 张像素指标卡（MAE / RMSE / 最大通道差 / 差异像素占比）+ 校准阈值与通过横幅；越过阈值的卡片描边高亮；
   - 差异热图（`src/core/diff.js` 真实计算）与 bbox、每通道最大差；**差异异常横幅**在目标 vs 原图形越闸时列出逐项越界指标与 bbox；
   - **属性逐项比对表**：每个节点的六分量世界矩阵（期望 vs 从目标运行时读回的实际矩阵、Δ、判定），以及透明度链/节点透明度、烘焙层放置行；
   - **输出决策面板**：逐段表达决策（保留曲线 / 矢量采样 / 光栅烘焙）、策略诊断码（`CAP_REMAP_VECTOR_SAMPLED` 等），并对无法无损回导的节点打「不可无损回导」标签、列出丢失的编辑语义；
   - **运行状态指示灯**：导出过程 `running → ok / error` 可见，避免在比对未完成时误读结果；
   - **烘焙卡片**：根节点、原因、帧数、fps、裁剪矩形、PNG 体积；**诊断列表**（`CAP_BAKE_PLANNED` / `CAP_NATIVE_FILTER` 等，带 `node=…` 定位）；
   - 下载目标资产与该次导出的 `.report.json`（导出/比对完成后才启用）；
   - 运行日志与异常横幅（JSON 解析失败、编译被阻止、帧捕获失败等都会上浮到 UI）。

GUI 的冒烟驱动 `test/gui.smoke.js` 用 Puppeteer 在**真实工作台页面**里走完上述流程（含浏览器内 180 帧烘焙、t=11/60 奇数帧、SVG 滤镜、非法 JSON 报错、时间重映射停顿帧、决策面板与一次确定性注入的目标捕获异常横幅），并写截图与 JSON 报告。

---

## 五个内置样例（覆盖任务强制项）

| 项目 id | 名称 | 画布 / 时长 | 覆盖的强制能力 |
| --- | --- | --- | --- |
| `nested-transforms` | 嵌套变换 · 齿轮总成 | 960×600 @60fps · 3.2s（192 帧） | 三层 `group` 嵌套（machine → gear → gearBody）、`ind/parent` 层级、位置+旋转+缩放（backOut）、12 齿路径齿轮、两段拼接 cubic-bezier、描边/填充/线帽连接 |
| `nonlinear-easing` | 非线性时间曲线 · 四球竞速 | 960×600 @60fps · 3.0s（180 帧） | 同一位置轨道上的 `linear / ease-in / ease-out / back-out`（过冲控制点 y1=1.56）与 0→720° 旋转；验证 Lottie 原生手柄与 SVG 不安全 spline 的 60fps 稠密槽回退（181 槽） |
| `path-morph` | 路径动画 · 形变有机体 | 960×600 @60fps · 3.2s（192 帧） | 同命令结构的 4 个 path 关键帧（圆→八角星→不规则形→圆），过冲 y1=1.4 → SVG 193 稠密槽；波浪开放折线 3 关键帧安全 spline  morph（`keySplines` 1:1） |
| `effect-bake` | 能力差 · 双色调子树烘焙 | 960×600 @60fps · 3.0s（180 帧） | `duotone` 效果子树 `duotoneCard`（含 5 个动画子节点）：→ Lottie 烘焙为 180 帧 PNG 序列（裁剪 `{x:266,y:95,w:415,h:403}`）；→ SVG 编译为原生 `feColorMatrix`(Rec.601)+`feComponentTransfer` 双色调滤镜 |
| `time-remap-nested` | 嵌套时间重映射 · 输出决策样例 | 960×600 @60fps · 4.0s（240 帧） | 常速预览两路径画面重合，但同时含**可编辑形变路径** `warpMorph` 与目标端不能原生表达的**节点时间重映射** `warpRoot.timeRemap`（半速 ramp → 1s 停顿冻结 → 1.5x 追帧 → 恒速尾段）；嵌套复合变换 + back-out 尖锐缓动；导出器逐段决定保留曲线 / 矢量采样 / 光栅烘焙并记录无法无损回导节点，详见 [`docs/DECISION-PROTOTYPE.md`](docs/DECISION-PROTOTYPE.md) |

样例数据是**完整可编辑的模型**（`src/core/projects.js`），不是空壳；`dist/assets/` 里是编译后的**可打开资产**。

---

## CLI（仅辅助；图形入口是上面的 `npm start`）

```bash
npm run doctor                 # 环境自检：Node、lottie-web 版本、@napi-rs/canvas、锁定 Chromium、10 个样例×目标能力矩阵
npm run list                    # 列出内置项目、检查帧与两个目标的真实运行时版本

# 导出单个项目（内置 id 或自定义 project.json 路径）
npm run export -- nested-transforms --target svg --out dist/exports
npm run export -- effect-bake --target lottie --out dist/exports
npm run export -- effect-bake --target lottie --no-bake   # 能力缺口变错误：CAP_BAKE_DISABLED，退出码 1

# 时间重映射 / 帧组合子树的「误差↔体积」采样网格（矢量默认按项目 fps）
npm run export -- time-remap-nested --target lottie --sample-fps 30   # 更粗矢量网格，约减半体积
npm run export -- time-remap-nested --target lottie --raster-bake     # 强制重映射子树退到 PNG 序列

# 在真实播放器里复算「保留原生曲线 vs 采样/光栅烘焙」的画面偏差与产物体积
npm run experiment:decision     # 写 test/reports/decision-experiment.json + .md

# 构建全部交付资产树：dist/assets/（10 个资产 + manifest.json）与 dist/reports/（10 份报告）
npm run build:assets
```

CLI 与 GUI、测试共用同一套 `src/` 流水线；`export` 成功后在输出目录写 `<projectId>.<target>.report.json`（诊断、烘焙计划、裁剪、字节数、运行时版本）。

---

## 测试与证据（版本与支持范围可由测试重现）

| 命令 | 内容 | 最近一次结果（本仓库最终代码） |
| --- | --- | --- |
| `npm test` | `node --test`：仿射约定/锚点/变换序、缓动求解、时间映射（含父级时长变更后的重映射表达）、路径解析与 morph/Lottie 形状转换、颜色、模型校验、**编译契约**、真实 Node 烘焙、CLI 端到端 | **83/83 通过** |
| `npm run test:runtime` | 锁定 Chromium + 真实 lottie-web/SMIL 跑 `test/harness.html`：5 项目 × 2 目标 × 各自检查帧，逐时刻像素 + 属性读回；写 `test/reports/runtime-report.json`、`test/reports/artifacts/*.png`、`docs/runtime-support.json` | **10/10 用例、92/92 时刻、7518/7518 属性分量行全部通过，0 页面错误** |
| `npm run test:gui` | Puppeteer 驱动**真实工作台** `web/index.html` 的 20 条记录（徽章、落地自动导出、浏览器烘焙、奇数帧寻址、SVG 矩阵读回、滤镜 DOM、下载启用、时间重映射停顿帧、输出决策面板、注入异常的差异横幅、非法 JSON 报错、零页面错误） | **GUI_SMOKE_PASS，20/20**；证据 `test/reports/gui-smoke-report.json`、`gui-smoke.png`、`gui-smoke-json-error.png`、`gui-smoke.log` |
| `npm run test:mutations` | 变异闸门：Node 拒绝路径 + 植入变异（改矩阵/时间/颜色/路径/阈值等）必须全部被抓， pristine 基线必须全过 | **全部 Node 检查通过、变异全检出、0 基线失败、0 页面错误**；`test/reports/mutation-check.json` |
| `npm run experiment:decision` | 真实播放器复算两条输出路径（原生曲线 vs 60/30/15fps 矢量 / 光栅烘焙）的画面偏差与产物体积，含 on-grid/off-grid 探针 | 写 `test/reports/decision-experiment.json` + `.md`；结论见 [`docs/DECISION-PROTOTYPE.md`](docs/DECISION-PROTOTYPE.md) |
| `npm run test:all` | 依次跑 `npm test` + `test:runtime` + `test:gui` | **TESTALL_EXIT=0**（日志 `test/reports/test-all.log`） |

运行时版本固定且由测试记录：

- **lottie-web 5.12.2**（`package.json` 依赖精确版本；服务器把 `/vendor/lottie.js` 映射到 `node_modules/lottie-web/build/player/lottie.min.js`；GUI 徽章与 `window.lottie.version` 均断言 `5.12.2`）。
- **Chromium 156.0.8078.114**（Debian bookworm arm64，rootless 解包到 `.runtime/`；`npm run setup:runtime` 可在同类环境复现，或用 `MX_CHROME_BIN` 指向自备 Chromium）。`src/runtime/browser.js` 统一启动参数（`--no-sandbox --disable-dev-shm-usage --disable-gpu --force-color-profile=srgb` 等）并注入 `LD_LIBRARY_PATH`。

详细坐标/颜色/时间/裁剪约定见 **[`docs/CONVENTIONS.md`](docs/CONVENTIONS.md)**；运行时支持范围、复现步骤与逐用例指标包络见 **[`docs/RUNTIME-SUPPORT.md`](docs/RUNTIME-SUPPORT.md)** 与机器可读的 [`docs/runtime-support.json`](docs/runtime-support.json)。

---

## 交付资产 `dist/`（由 `npm run build:assets` 生成；该目录在 `.gitignore` 中）

```
dist/
├── assets/
│   ├── manifest.json                         # 10 条清单：项目/目标/文件名/字节/诊断计数/烘焙摘要/报告相对路径
│   ├── nested-transforms.svg / .lottie.json
│   ├── nonlinear-easing.svg / .lottie.json
│   ├── path-morph.svg / .lottie.json
│   ├── effect-bake.svg                       # 9.4 KB，原生 SMIL + duotone 滤镜
│   ├── effect-bake.lottie.json               # 4.1 MB：v=5.12.2 fr=60 ip=0 op=180，
│   │                                          #   180 个 data-URI PNG 资产 + 180 个 mx-bake-* 逐帧层
│   ├── time-remap-nested.svg                 # 123.6 KB：重映射子树 60fps 稠密矢量槽 + 原生 SMIL
│   └── time-remap-nested.lottie.json         # 282.8 KB：重映射子树矢量采样烘焙（无 PNG），其余层保留可编辑
└── reports/
    └── <projectId>.<target>.report.json       # 10 份完整导出报告（诊断/bakes/expressionDecisions/lossyRoundTrip/运行时/字节）
```

这些是**可打开的真实资产**：`.svg` 可直接用任意现代浏览器打开（含 SMIL 动画与滤镜）；`.lottie.json` 是标准 Lottie 5.12 文档，可由 lottie-web 5.12.2 播放（本仓库的 GUI 与验收 harness 就是这样验证的）。

---

## 目录结构

```
src/core/        模型 schema 与校验 (model.js)、仿射数学 (math.js)、时间映射 (time.js)、
                 路径解析/morph/形状转换/颜色 (path.js)、场景求值与时间重映射 (eval.js)、
                 内部 Canvas2D 渲染 + 子树裁剪 (render.js)、像素/属性度量 (diff.js)、
                 校准阈值 (thresholds.js)、能力矩阵/逐段输出决策与导出前检查 (capabilities.js)、样例 (projects.js)
src/compile/     导出编排 (index.js)、Lottie 编译器 (to-lottie.js)、SVG/SMIL 编译器 (to-svg.js)、
                 子树烘焙 (bake.js)
src/node/        Node 光栅器（@napi-rs/canvas）
src/runtime/     锁定 Chromium 解析与启动 (browser.js)
src/cli.js       list / doctor / export / build-assets / serve
src/server.js    仅 loopback 的静态 + /api/health 服务器（/、/src/、/web/、/test/、/docs/、/vendor/lottie.js）
web/             图形交换台：index.html、app.js（状态/导出/比对/表格/下载/输出决策/异常横幅）、capture.js（真实运行时捕获与读回）、styles.css
test/            unit.test.js / compiler.test.js / diff.test.js、runtime.acceptance.js、harness.html/.js、
                 gui.smoke.js、decision-experiment.html/.js（输出决策复算）、reports/（报告、截图、验收 PNG、变异与决策证据）
scripts/         setup-runtime.sh、mutation-check.mjs、decision-experiment.mjs、CTM/描边调试探针
docs/            CONVENTIONS.md、RUNTIME-SUPPORT.md、DECISION-PROTOTYPE.md、runtime-support.json（生成）
```

## 支持子集与边界（有意限制，且全部有测试锁定）

- 节点：`group` / `shape`（`rect` / `ellipse` / 单轮廓 `path`，支持 `M/L/C/Q/Z` 与同结构 morph）；属性：`position / anchor / scale / rotation / opacity`（常量或秒级关键帧 + 缓动）、`fill / stroke / strokeWidth / strokeLinecap / strokeLinejoin`、六种 `blend`、唯一效果 `duotone`。
- 超出子集的模型（坏颜色、越界/非单调时间、id 重复、morph 结构不一致、未知效果等）由 `validateProject` 给定位错误；未知目标给 `CAP_UNKNOWN_TARGET`。
- 目标无法表达的效果/混合**绝不静默删除**：Lottie 对 duotone（及 group 非普通混合）产出显式最小子树烘焙计划与警告诊断；`bake:false` 时升级为 `CAP_BAKE_DISABLED` 错误并拒绝导出。SVG 侧 duotone 用原生滤镜表达，无需烘焙。
- **节点时间重映射（`timeRemap`）**：拥有者自身变换仍按父级墙时间走原生曲线，仅其子树按重映射后的本地时间求值（嵌套重映射由外向内复合，`evalTimeRemap` 是唯一求值器）。两个目标都无原生时间重映射，导出器对重映射子树**逐段决策**：能 1:1 表达的缓动保留原生曲线，重映射/越界 spline 段做矢量采样烘焙（`CAP_REMAP_VECTOR_SAMPLED`，几何仍可编辑但关键帧时间/切向/重映射曲线丢失），Lottie 下叠加 duotone/非常态混合或显式 `--raster-bake` 时退到 PNG 序列（`CAP_REMAP_RASTER_BAKED`）；无法无损回导的节点写入报告 `lossyRoundTrip` 并在 GUI 打标签。两条路径的实测画面偏差/体积取舍见 [`docs/DECISION-PROTOTYPE.md`](docs/DECISION-PROTOTYPE.md)。
- 像素阈值是**按锁定运行时实测的跨光栅器系统边差校准**的（`src/core/thresholds.js`，严格 `>` 判负）；映射正确性由近零的属性矩阵行独立把关，变异测试证明回归会被合并闸门捕获。
