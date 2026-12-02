# 交换约定（坐标 · 变换 · 时间 · 颜色 · 裁剪 · 度量）

本文件是 Motion Exchange 所有实现（`src/core`、两个编译器、GUI 读回、验收测试）共同遵守的约定。
测试 `test/unit.test.js`、`test/compiler.test.js`、`test/runtime.acceptance.js` 把这些约定锁定为可执行断言。

- 内部模型：`format: "motion-exchange"`，`version: 1`（见 `src/core/model.js`）。
- 所有时间字段单位为**秒（float）**；`fps` 为整数帧速率（交付样例均为 60）。
- 所有颜色为 `#rrggbb` **sRGB** 十六进制；流水线是 sRGB 直通，不做色彩空间转换。

---

## 1. 画幅与坐标

- 画幅由 `project.width / project.height` 给出（整数，校验范围 16..4096）；五个样例与全部验收捕获均使用 **960 × 600**。
- 坐标系：**画布像素，原点在左上角，x 向右，y 向下（y-down）**。
- 角度：**正值在屏幕上为顺时针**。`rotationDeg(90)` 把局部点 `(1,0)` 映到 `(0,1)`（向右的方向转到向下），把 `(0,-1)`（向上）映到 `(1,0)`（见 `unit.test.js` 的断言）。
- 背景：`project.background`（如 effect-bake 的 `#141225`）由一个铺满画幅的底层节点/背景层绘制；参考与目标捕获均为不透明 960×600 RGBA。

### 仿射矩阵字段顺序

内部统一使用六字段仿射：

```
M = { a, b, c, d, e, f }   对应 Canvas2D / SVG / DOMMatrix 的 matrix(a, b, c, d, e, f)
```

列向量约定下（点为列向量 `[x,y,1]ᵀ`）：

```
x′ = a·x + c·y + e
y′ = b·x + d·y + f
```

即矩阵数组形式为 `[[a, c, e], [b, d, f], [0, 0, 1]]`。这与 Canvas `ctx.setTransform(a,b,c,d,e,f)`、SVG `transform="matrix(a b c d e f)"`、浏览器 `DOMMatrix` 完全同序；Lottie 播放器 `finalTransform.mProp.v.props` 的 14 个浮点中取 `p[0]=a, p[1]=b, p[4]=c, p[5]=d, p[12]=e, p[13]=f`（见 `web/capture.js` 的 `lottieOwnMatrix`）。

乘法 `multiply(m1, m2) = m1 · m2`（先施加 `m2`，再施加 `m1`）。

---

## 2. 节点变换、锚点与嵌套顺序

每个节点的局部矩阵固定为（`src/core/math.js` 的 `nodeMatrix`）：

```
M_node = T(position) · R(rotationDeg) · S(scaleX, scaleY) · T(-anchor)
```

- `position = {x,y}`：锚点在父坐标系中的落点（画布像素）。
- `anchor = {x,y}`：节点局部几何坐标系中的锚点（像素）。锚点处的几何点经过 `T(-anchor)` 后回到局部原点，因此 `M_node · anchor = position`（单测锁定：`anchor=(5,5)` 时锚点映到 `(100,200)`，几何原点映到 `(95,195)`）。
- `scale = {x,y}`：百分比语义的倍率（`{x:1,y:1}` 为 100%），在锚点之后施加，因此缩放绕锚点进行。
- `rotation`：度，y-down 顺时针为正，绕锚点。
- 缺省值：`position={0,0}`、`anchor={0,0}`、`scale={1,1}`、`rotation=0`、`opacity=1`。

场景求值（`src/core/eval.js` 的 `evalScene`）按 DFS 前序遍历，记录每个节点的 `localMat` 与世界矩阵：

```
M_world(node) = M_world(parent) · M_node(node)     // 根节点的父矩阵为单位阵
```

### 到两个目标的逐项映射

**SVG（`src/compile/to-svg.js`）**：每个节点输出四层嵌套 wrapper，DOM 外→内顺序严格为

```
<g data-mx-wrapper="<id>">                         <!-- 节点边界 -->
  <g transform="translate(px py)">  <animateTransform type="translate" .../>   <!-- position -->
    <g transform="rotate(r)">         <animateTransform type="rotate" .../>      <!-- rotation（度，1:1） -->
      <g transform="scale(sx sy)">   <animateTransform type="scale" .../>       <!-- scale -->
        <g id="mx-<id>" data-mx-node="<id>" [transform="translate(-ax -ay)"]
             [opacity=...] [style="mix-blend-mode:..."] [filter="url(#mx-filter-<id>)"]>
          <animate attributeName="opacity" .../>      <!-- 透明度轨道 -->
          <animateTransform type="translate" .../>    <!-- 锚点轨道（值取 -a） -->
          几何 / 子节点
        </g>
      </g>
    </g>
  </g>
</g>
```

id 钩子 `mx-<id>` 是**最内层（锚点）组**：它的 `getCTM()` 包含本节点锚点变换与全部外层组件及祖先节点，因此在读回归一化后恰好等于 `rec.worldMat`。透明度、混合模式、duotone 滤镜都挂在该钩子上，对整个节点子树生效（与内部渲染器的组合成一致）。

**Lottie（`src/compile/to-lottie.js`）**：每个项目节点成为一个图层，`ks.p / ks.r / ks.s / ks.a` 分别承载 position / rotation / scale（百分数）/ anchor；变换矩阵的编码契约为 `T(p) R S T(-a)`（文档 `meta.convention` 中以正则 `/M=T\(p\)R S T\(-a\)/` 锁定）。嵌套树用 Lottie 的 `ind` 与 `parent` 表达（编译器反转绘制顺序，layers 数组顶层在前）；`ty:3` 空层对应 `group`，`ty:4` 形状层对应 `shape`，形状层 items 顺序为 `sh / fl / st / tr`。祖先组透明度链在编译期按帧采样复合进每个后代图层的 `o`（Lottie 没有组透明度继承）。

> GUI 中实时 SVG 舞台被 CSS 设为 `.stage svg { width:100%; height:100% }`，`getCTM()` 返回的是 `V·W`（`V` 为根 `<svg>` 的 viewBox→CSS 视口映射，含等比缩放与 `preserveAspectRatio` 居中偏移）。`web/capture.js` 的 `readHookMatrix` 用根 svg 的 `getCTM()` 作为 `V`，计算 `W = V⁻¹·C` 还原画布单位矩阵。固定 960×600 的验收 harness 中 `V=I`，路径完全不变（探针实测自然尺寸挂载与模型最大偏差 7e-6）。

---

## 3. 时间单位、关键帧与缓动

### 时间映射

| 内部模型 | Lottie | SVG / SMIL |
| --- | --- | --- |
| 秒 `t` | 帧 `f = Math.round(t · fps)`；文档 `fr = project.fps`、`ip = 0`、`op = Math.round(duration · fps)`（3.2s@60 → op=192；3.0s → op=180） | 直接使用秒；`dur="{duration}s"`；`keyTimes = t / duration`（6 位小数） |
| 关键帧 `{t, v, ease}` | `k.t = round(t·fps)`；标量静态值裸 `k:number`；**关键帧标量必须编码为 `s:[v]` 单元素数组**，切线用 `o:{x:[x1],y:[y1]}` / `i:{x:[x2],y:[y2]}`（逐维数组）；二维向量 `s:[x,y]`，手柄同样逐维数组；形状关键帧 `s:[shape]`，其切线为**裸对象** `o:{x:number,y:number}` | `values` 按关键帧求值后列出；`keyTimes` 同序；`calcMode="spline"` + `keySplines`；hold 用离散/步阶 |
| 任意时刻寻址 | `anim.goToAndStop(Math.round(t·fps), true)`（钳到 `[0, op-1]`）+ 双 rAF | 像素：把编译串里每个 `animate*` 注入 `begin="-<t>s"` 的时间偏移副本，经 Blink 解码光栅化；属性： live SVG `svg.setCurrentTime(t)` 后读 CTM / computed opacity |

验收检查时刻取自各样例的 `checkFrames`（帧号），如 nested 为 `[0,13,37,61,89,127,151,188]`、effect-bake 为 `[0,11,37,68,103,141,178]`；GUI 额外测试奇数帧 `t=11/60`。所有导出在这些任意时刻都产生动画帧，而非第一帧静态图。

### 缓动

- 内部求解器 `src/core/math.js` 的 `cubicBezier(x1,y1,x2,y2)` 与 CSS/SMIL/Lottie 的三次贝塞尔计时同构；预设 `linear / ease / ease-in / ease-out / ease-in-out / back-out / hold` 解析为控制点（`back-out` = `cubic-bezier(0.34, 1.56, 0.64, 1)`，在 0.5 处约 1.0874，单测锁定）。
- **Lottie**：控制点 1:1 写入 `o/i` 手柄（Lottie 允许 y 越界过冲）；`hold` 关键帧写 `h:1`；线性段写零手柄契约（`compiler.test.js` 递归 walker 校验所有 `a===1` 属性的数组契约与形状裸切线）。
- **SVG 安全 spline**：当一段的四个控制点坐标全部位于 `[0,1]`（x 单调、y 不越界）时，输出 `keySplines="x1 y1 x2 y2;…"`（段间以 `;` 连接，与关键帧段一一对应）。编译资产中的实测字符串：`ease-in-out` 段为 `0.42 0 0.58 1`（nested-transforms 齿轮的两段旋转、path-morph 波浪的 3 个 `d` 关键帧两段 morph 均输出 `keySplines="0.42 0 0.58 1;0.42 0 0.58 1"`；effect-bake 子树的 6 条动画同此）；`linear` 段为 `0 0 1 1`（如波浪的 opacity 轨道）；`ease-out` 为 `0 0 0.58 1`、`ease-in` 为 `0.42 0 1 1`；nonlinear 样例另有一条项目自定义 `0.55 0 0.45 1`。这些字符串由 `test/compiler.test.js` 按样例锁定。
- **SVG 不安全回退（稠密 60fps 线性槽）**：SMIL `keySplines` 一旦含越界坐标（Chromium 会拒绝整个动画元素），编译器改为在项目帧率网格上稠密采样：`f = 0..round(duration·fps)` 共 `N+1` 个槽（3s → **181 槽**，3.2s → **193 槽**），每槽 `value` 由内部缓动求解器在 `f/fps` 处求值，槽间 `calcMode="linear"`、无 `keySplines`，`keyTimes` 均匀。受影响样例：`ballBack` 位置 y1=1.56（181 槽）、`blob` path morph 过冲 y1=1.4（193 槽，两个 `<animate attributeName="d">` 标签之一）。这样过冲曲线在 SMIL 下仍被保真播放，而不是被丢弃或被浏览器拒绝。

### 节点时间重映射（timeRemap）与采样网格

- 模型在节点上可选 `timeRemap: { keyframes: [{ t, v, ease }] }`：`t` 是**父级（墙）秒**，`v` 是该节点子树的**本地秒**，`ease:'hold'` 表达冻结停顿。`src/core/eval.js` 的 `evalTimeRemap` 是唯一求值器（普通缓动用 `cubicBezier`，hold 段取前一关键帧值）。
- **拥有者自身的变换仍按进来的墙时间走原生曲线，只有其子树内容按重映射后的本地时间求值**；嵌套重映射由外向内 `reduce` 复合。`evalSubtree` 返回 `rootLocalT`，`renderSubtree` 用它绘制根节点，子节点 `drawNodePlain` 再各自套用本节点的 `evalTimeRemap`。
- 两个目标都没有原生时间重映射：Lottie 无法表达墙→本地时间曲线，SMIL 也无法对一棵子树改时间轴。导出器因此对**重映射子树**做逐段决策（`src/core/capabilities.js` 的 `expressionDecisions`）：拥有者自身可 1:1 表达的缓动保留 `native-curve`；子树内轨道在重映射后的本地时间网格上稠密采样为 `vector-baked`（Lottie/SVG 均如此，诊断 `CAP_REMAP_VECTOR_SAMPLED`）；Lottie 下若子树还带 duotone/非常态混合或调用方显式 `vectorBake:false`，退到 `raster-baked` PNG 序列（`CAP_REMAP_RASTER_BAKED`）。
- **采样网格帧率参数化**：`compileLottie/compileSvg(project, { sampleFps })` 决定稠密矢量槽的网格（默认等于 `project.fps`）；光栅序列用 `bakeFps`。矢量烘焙在 `f = 0..round(duration·sampleFps)` 上取**重映射后的本地时间**求值，再把关键帧钉回墙帧 `secondsToFrame(wallT, project.fps)`；`sampleFps < project.fps` 时槽更稀、体积更小，但 off-grid 时刻由目标在两槽间线性插值（误差由 `experiment:decision` 的 off-grid 探针实测）。
- 无法无损回导的节点写入报告 `lossyRoundTrip`（`time-remap-nested` 为 `warpRoot`，reason=`time-remap`，丢失语义：关键帧切向/缓动、子树关键帧时间、时间重映射曲线本身），GUI 决策面板据此打「不可无损回导」标签。

---

## 4. 颜色约定

- 作者颜色仅接受 `#rrggbb`（`model.js` 的 `COLOR_RE`）；`parseColor` 得到 0..255 通道，`colorToUnit` 得到 **0..1 全精度浮点**（如 `#f2b134 → [242/255, 177/255, 52/255]`，不做两位小数截断）。
- Canvas2D 参考侧使用 `rgba(r,g,b,a)`；Lottie `fl`/`st` 的 `c.k` 使用上述全精度 0..1 数组；透明度在 Lottie 变换 `o.k` 中为 **0..100**（播放器乘 0.01），在 SVG 中为 **0..1** 的属性/SMIL。
- 样例关键色：齿轮填充 `#f2b134`、描边 `#ffe3a3`（g=227/255）；四球 `#7cf5a3 / #5b8cff / #ffd166 / #ff6b9d`；blob `#5b8cff` + 描边 `#dce7ff`；波浪 `#4cc9f0`；effect-bake 背景 `#141225`，duotone 暗/亮 `#141225 → #ffd166`。

### SVG duotone 滤镜的精确数学

`effect-bake` → SVG 时，`duotoneCard` 钩子携带 `filter="url(#mx-filter-duotoneCard)"`，滤镜定义为：

- 滤镜区域 `x="-30%" y="-30%" width="160%" height="160%"`，`color-interpolation-filters="sRGB"`（在 sRGB 编码值上做 Rec.601 亮度，与参考渲染器一致）；
- `feColorMatrix type="matrix"`，前三行均为 Rec.601 亮度行 `0.299 0.587 0.114 0 0`（R=G=B=L），末行 `0 0 0 1 0`（保留 alpha）；
- 随后 `feComponentTransfer` 的 `feFuncR/G/B` 线性斜坡把亮度 `L∈[0,1]` 映射到双色调端点：`out_c = slope_c · L + intercept_c`，系数由端点颜色直接算出并保留 4 位小数：

| 通道 | 暗色 `#141225` | 亮色 `#ffd166` | slope = (亮−暗)/255 | intercept = 暗/255 |
| --- | --- | --- | --- | --- |
| R | 20 (`0x14`) | 255 (`0xff`) | `0.9216` | `0.0784` |
| G | 18 (`0x12`) | 209 (`0xd1`) | `0.7490`（输出 `0.749`） | `0.0706` |
| B | 37 (`0x25`) | 102 (`0x66`) | `0.2549` | `0.1451` |

端点校验：`L=0 → (20,18,37)=#141225`；`L=1 → (255,209,102)=#ffd166`。该滤镜输出与内部 `render.js` 的 duotone 逐像素映射同源，验收像素差仅来自 Blink 滤镜边缘覆盖与取整（见 `docs/RUNTIME-SUPPORT.md` 包络）。

---

## 5. 裁剪边界与子树烘焙

### 何时烘焙

- 目标能力检查（`src/core/capabilities.js` 的 `checkExport`）在导出前运行：模型校验 + 逐节点效果/混合检查。
- Lottie 子集没有原生 duotone 效果映射 → 对携带 `duotone` 的节点生成**最小子树烘焙计划**（`bakePlan[].rootId`、`reason:"effect:duotone"`、`scope:"minimal subtree"`、`bakeFps`），并推 `CAP_BAKE_PLANNED` 警告诊断（`loc.nodeId`、`loc.path`）。`options.bake === false` 时同一缺口升级为 `CAP_BAKE_DISABLED` 错误，`exportAsset` 抛 `CompileError`——效果永远不会被静默删除。
- group 节点的非普通 `blend` 在 Lottie 中无法由 `ty:3` 空层表达（空层不绘制），同样烘焙该最小子树；shape 层的 blend 直接映射 Lottie `bm`。
- SVG 侧 duotone 有原生滤镜映射（`CAP_NATIVE_FILTER` info + map `svg-filter:duotone`），不烘焙；blend 映射为 `style="mix-blend-mode:…"`。

### 裁剪矩形

`src/core/render.js` 的 `computeSubtreeCrop` 对根节点子树在烘焙帧序列上的覆盖范围求整数 AABB 并加 **8 px padding**，坐标位于**项目画布坐标系（原点左上）**。样例 `duotoneCard`（3s、180 帧）的裁剪经数学核验与测试锁定为：

```
crop = { x: 266, y: 95, w: 415, h: 403 }
```

### 烘焙产物与 Lottie 放置

- `src/compile/bake.js`：`BAKE_FPS = 60`；`bakeFrameTimes(duration, 60)` 产生 `round(duration·60)` 个时刻 `j/60`（3s → 180 帧，j=0..179）。每帧用共享 `renderSubtree` 把**根节点子树**（含其世界变换与效果）渲染到裁剪尺寸的整数画布，编码 PNG data URL（Node 用 `@napi-rs/canvas`，浏览器 GUI 用 document canvas + `toDataURL`）。
- 报告 `report.bakes[0] = { rootId:"duotoneCard", reason:"effect:duotone", scope:"minimal subtree", fps:60, frameCount:180, crop:{…}, pngBytes }`（本次 `pngBytes=3,042,057`）。
- Lottie 文档中每个烘焙帧是一个独立图片资产：`assets[j] = { id:"mx-bake-duotoneCard-<j>", w:415, h:403, u:"", p:"data:image/png;base64,…", e:1 }`；对应图层 `ty:2`、`ln:"mx-bake-duotoneCard-<j>"`、`refId` 同名、`ip:j, op:j+1`（最后一帧 op=180=文档 op），变换固定为

```
ks.p.k = [crop.x + w/2, crop.y + h/2] = [473.5, 296.5]
ks.a.k = [w/2, h/2]                     = [207.5, 201.5]
```

  即图片锚点居中、位置落在裁剪中心，播放器合成矩阵等价于纯平移 `{a:1,d:1,e:crop.x,f:crop.y}`；属性表的 `bake-placement:duotoneCard` 行以 tol **0.5** 校验该放置。
- 烘焙根及其全部后代从矢量图层中移除；其余节点保持矢量。交付的 `effect-bake.lottie.json` 仅剩 `mx-bg / mx-safeFrame / mx-accent` 三个矢量层 + 180 个烘焙层。
- 双验收含义：**可编辑性** = 烘焙范围最小且报告/诊断明示，范围外节点全部仍是可编辑矢量；**渲染差** = 烘焙序列在真实 lottie 播放器中逐时刻参与像素闸门，且放置行独立校验。

---

## 6. 像素度量与验收闸门

`src/core/diff.js` 的 `pixelMetrics(a,b)` 对两张同尺寸 RGBA ImageData 计算（GUI、harness、Node 测试共用同一实现）：

- `mae = Σ|ΔRGBA| / (W·H·4)`（四通道、含 alpha；两侧均不透明，alpha 差为 0）；
- `rmse = sqrt(ΣΔ² / (W·H·4))`；
- `maxChannel` / `perChannelMax[4]`：单通道最大绝对差（0..255）；
- `diffPixels` / `diffRatio`：只要该像素 **RGB 任一通道有非零差**即计为差异像素，`diffRatio = diffPixels / (W·H)`；
- `bbox`：所有差异像素的外接矩形；`meanPixelChannelDiff`：差异像素上的平均 RGB 通道差。
- 热图 `buildHeatmap` 以三通道绝对和放大着色，供 GUI 显示。

判定 `metricsPassThresholds` 对四项指标使用**严格 `>`**（等于阈值算通过）。默认阈值为 `{mae:4, rmse:8, maxChannel:24, diffRatio:0.02}`；`src/core/thresholds.js` 按最终验收报告中**锁定运行时**的实测系统边差给出 10 个 `project:target` 覆盖值（5 样例 × 2 目标，只覆盖 Canvas2D 参考与 Blink-SVG 目标捕获之间的系统性光栅器/取整边差，余量刻意保持很小）。例如 `effect-bake:svg = {mae:0.3, rmse:2, maxChannel:100, diffRatio:0.16}`，`effect-bake:lottie = {mae:0.02, rmse:0.6, maxChannel:80, diffRatio:0.03}`，新增 `time-remap-nested:lottie = {mae:0.6, rmse:8, maxChannel:140, diffRatio:0.025}`、`time-remap-nested:svg = {mae:0.08, rmse:1, maxChannel:45, diffRatio:0.02}`。

属性闸门与像素闸门**独立**：矩阵分量行 tol `0.02`（烘焙放置行 `0.5`；透明度行 `0.015`），`comparePropertyRow` 用 `|expected−actual| <= tol`。harness 把矩阵行展开为六个分量后汇总，最终运行是 **7518/7518 分量行通过**（10 用例 / 92 时刻，0 失败）。变异测试（`scripts/mutation-check.mjs`）证明：5 项 Node 拒绝路径检查通过、篡改矩阵/时间/颜色/路径/阈值等 9 种植入变异都会让合并闸门失败，而 pristine 基线全部通过。

---

## 7. 捕获路径（确保证据来自真实运行时）

- **参考帧**：`captureReferenceFrame` → 同构 `renderFrame` 用 Canvas2D 在 960×600 画布上渲染内部模型。它只代表内部模型的求值结果。
- **Lottie 目标帧**：lottie-web 5.12.2 以 SVG renderer 挂载编译文档，`goToAndStop` 寻址后双 rAF，强制 `width/height/viewBox=960 600`，`XMLSerializer` 序列化其真实 SVG → Blob → `Image` → drawImage 到 960×600 → `ImageData`。属性读回直接取播放器 `anim.renderer.elements` 中 `ln=mx-<id>` 层的 `finalTransform.mProp.v` 矩阵并按层级链复合。
- **SVG 目标帧**：编译串（含 `<?xml?>` 与根 `<svg viewBox="0 0 960 600">`）做时间偏移副本（注入负 `begin`），经 Blink 原生 SMIL 求值后由 `<img>` 光栅化；属性读回使用注入 `#targetStage`（GUI）或 `#stage-host`（harness，固定 960×600）的 live SVG，`setCurrentTime(t)` 后读归一化 `getCTM()` 与 `getComputedStyle().opacity`。
- Node 侧烘焙使用 `@napi-rs/canvas` 的 `createNodeRasterizer()`；浏览器侧烘焙使用页面 canvas + `toDataURL`（GUI 的 effect-bake 流程即此路径，smoke 已验证 180 帧完成）。
