# 动画输出决策原型 (animation output decision prototype)

本文档记录「保留原生动画表达」与「按误差限采样烘焙」两条输出路径的真实取舍。
所有**画面偏差**与**产物体积**数字都由代码在锁定的真实播放器里复算，不允许手填或估算：

- 复算入口：`node scripts/decision-experiment.mjs`
- 浏览器侧运行器：`test/decision-experiment.js`（挂载真实 lottie-web 5.12.2 SVG 渲染器与 Blink 原生 SMIL，目标像素取自真实播放器，参考侧才用内部 Canvas2D）
- 原始证据：`test/reports/decision-experiment.json`
- 人类可读表：`test/reports/decision-experiment.md`
- 全样例验收：`npm run test:runtime`（10/10 用例，92 个时刻，7518 行属性读回，0 页面错误）

被测项目 `time-remap-nested`（960×600，60fps，4s）在常速预览下两条路径画面重合，并同时包含：

1. 一个**可编辑形变路径** `warpMorph`（8 顶点圆→星→不规则→圆，含 back-out/overshoot 尖锐缓动）；
2. 一个**目标端无法原生表达的时间重映射** `warpRoot.timeRemap`（半速 ramp → 1s 停顿/冻结 → 1.5x 追帧 → 近似恒速尾段）；
3. 复合变换嵌套（父组位移/缩放、子组旋转、卫星组轨道位移 + 720° 自转）。

---

## 1. 导出器逐段决策（per-segment expression decision）

`checkExport()`（`src/core/capabilities.js`）遍历节点，对每段内容三选一，并把决策写进报告的
`expressionDecisions`，把无法无损回导的节点写进 `lossyRoundTrip`：

| 决策 | 触发条件 | 保留的可编辑性 | 诊断码 |
| --- | --- | --- | --- |
| `native-curve`（保留曲线） | 目标能 1:1 表达该缓动/关键帧（Lottie 接受 y∉[0,1] 的 overshoot；SMIL 仅接受 keySplines∈[0,1]） | 关键帧时间、切向、缓动全部保留 | 普通 map 记录 |
| `vector-baked`（矢量采样烘焙） | 时间重映射子树，或 SMIL 遇到 back-out 等越界 spline | 几何/填充/描边仍矢量可编辑；关键帧时间、切向、时间重映射曲线丢失 | `CAP_REMAP_VECTOR_SAMPLED` |
| `raster-baked`（光栅烘焙） | Lottie 下子树同时带 duotone/非常态混合，或显式 `vectorBake:false` | 全部子树语义丢失，只剩 PNG 帧序列 | `CAP_REMAP_RASTER_BAKED` |

关键规则（与参考求值器 `evalTimeRemap` 一致）：**重映射拥有者自身的变换仍按父级（墙）时间走原生曲线，
只有其子树按重映射后的本地时间求值**。因此 `warpRoot` 的位移/缩放保留原生 spline，被冻结的只是子树内容。

无法无损回导的节点由 `lossyRoundTrip` 明确记账，本项目为 `warpRoot`（reason=`time-remap`），
丢失语义列出三项：关键帧切向/缓动、子树关键帧时间、时间重映射曲线本身。

---

## 2. 实测取舍（真实播放器，代码复算）

下表来自 `decision-experiment.md`（一次运行的实测；重新运行脚本即刷新，数字以 JSON 证据为准）。
on-grid = 11 个作者检查帧（在任何网格上都恰好命中采样点）；off-grid = 8 个 +0.25/+0.5 帧偏移探针，
专门暴露粗网格在**两个采样点之间**的线性插值误差。

| 目标 | 策略 | 网格 | 产物体积 | on-grid MAE(max)/maxCh | off-grid MAE(max)/maxCh | diffRatio 峰值 |
| --- | --- | --- | --- | --- | --- | --- |
| lottie | vector-baked | 60fps | 276.2 KiB | 0.306 / 127 | 1.708 / 245 | 2.60% |
| lottie | vector-baked | 30fps | 141.9 KiB | 0.306 / 127 | 1.710 / 245 | 2.62% |
| lottie | vector-baked | 15fps | 74.8 KiB | 0.306 / 127 | 1.690 / 245 | 2.60% |
| lottie | raster-baked | 60fps | 15.31 MiB | 0.064 / 101 | 1.871 / 245 | 9.33% |
| lottie | raster-baked | 30fps | 7.65 MiB | 0.287 / 245 | 1.964 / 245 | 9.30% |
| lottie | raster-baked | 15fps | 3.82 MiB | 1.881 / 245 | 2.052 / 245 | 10.51% |
| svg | native-curve | 60fps | 120.7 KiB | 0.030 / 35 | 0.090 / 245 | 1.60% |
| svg | vector-baked | 30fps | 63.1 KiB | 0.041 / 80 | 0.099 / 245 | 1.68% |
| svg | vector-baked | 15fps | 34.5 KiB | 0.088 / 142 | 0.120 / 236 | 1.69% |

> MAE 列取该组探针中的**最差帧 `maeMax`**（而非均值），是更保守的偏差口径；同组均值（`maeMean`）与逐帧数据见 `decision-experiment.json` 的 `onGrid / offGrid / perFrame`。maxCh 同样取组内最大单通道差。

读数（均为实测，不是推测）：

- **体积随网格近似线性下降**：Lottie 矢量 276→142→75 KiB（每降一档约减半），SVG 121→63→35 KiB。
  光栅烘焙体积比矢量大一个数量级以上（15.31 MiB vs 276 KiB，约 **57×**），因为整棵子树被压成 PNG 序列。
- **SVG 的网格误差单调可见**：off-grid MAE 从 native-curve 的 0.090 升到 30fps 的 0.099、15fps 的 0.120，
  on-grid maxChannel 从 35 升到 80、142。这是粗网格线性插值的直接代价。
- **Lottie 矢量的网格误差几乎不随帧率变**：on-grid MAE 恒为 0.306，off-grid MAE 在 1.69–1.71 间波动。
  原因是其残差主要来自 lottie SVG 管线相对 Canvas2D 的描边抗锯齿（~1px 边带），网格插值误差被抗锯齿噪声淹没；
  即便如此降帧仍稳定换来约一半体积，且检查帧零属性失败。
- **Lottie 光栅在 15fps 出现真实陈旧**：on-grid MAE 从 0.064（60fps）恶化到 1.881（15fps），
  maxChannel 在停顿结束的跳变帧（t=1.5、3.5、3.983）冲到 245——粗 PNG 网格在快速运动段滞后最多一帧。
- **maxChannel=245 的含义**：出现在高对比描边边缘的单像素通道差，是跨光栅器边带现象；
  SVG native-curve 在 t=2.404 同样出现 245，说明它不是某条策略的映射错误。映射正确性由近精确的
  矩阵/透明度属性行独立闸门保证（本实验各策略 0 属性失败）。

### 原型选定的默认策略

- **SVG 目标**：`native-curve`（合法 spline 保留）+ 重映射子树 60fps 矢量采样。体积最小、偏差最低，且无需嵌入资源。
- **Lottie 目标**：重映射子树默认 **60fps 矢量烘焙**（保持矢量可编辑、体积可控、检查帧精确）；
  仅当子树还带 duotone/非常态混合，或调用方显式要求 `vectorBake:false` 时才退到光栅烘焙。
- 采样帧率通过 `exportAsset(project, target, { sampleFps })`（矢量）/ `{ bakeFps }`（光栅）暴露，
  让「误差↔体积」滑块由调用方按真实帧图决定，而不是写死。

---

## 3. 父级时长变更后的表达校验

`test/unit.test.js` 的「parent duration change preserves the chosen remap expression」用代码验证：
把墙时间轴整体缩放 ×1.5 后，停顿平台从 1–2s 平移到 1.5–3s；在平台内取跨越冻结的实际位置，
- 子树本地矩阵 `localMat` 在平台内逐点相等（内容冻结），本地时间切线为 0；
- 恢复段切线重新变为非零且方向朝前；
- 重映射拥有者自身仍随墙时间移动（用 `localMat` 而非 `worldMat` 断言，避免把父组位移误判成冻结失败）。

这证明所选「子树按重映射本地时间采样」的表达在父级时长被编辑后仍然成立，而不是只在原始时长下巧合对齐。

---

## 4. 待验（pending verification）假设

以下是设计取舍中**尚未被本仓库证据覆盖**的假设，单独列出，不得在对外结论中当作已验证事实：

1. **其它播放器/版本**：所有像素证据仅来自锁定的 Chromium 156 + lottie-web 5.12.2 SVG 渲染器与 Blink SMIL。
   lottie 的 Canvas/HTML 渲染器、Bodymovin 生态其它版本、Safari/WebKit 与 Firefox 的 SMIL 实现未测；
   跨引擎的抗锯齿边带与 maxChannel 余量可能不同（待验）。
2. **更长时长/更多子树的体积外推**：体积随网格近线性的结论基于单个 4s、单棵重映射子树样例。
   多棵重映射子树、minified 资产或 gzip/CDN 传输后的实际字节曲线未测（待验）。
3. **15fps 以下网格**：实验只覆盖 60/30/15 三档。更粗网格在快速 back-out 段的插值误差拐点、
   以及 Lottie 光栅陈旧是否进一步放大，未测（待验）。
4. **光栅烘焙的色彩管理**：PNG 序列经 lottie `<image>` 再光栅化的 sRGB 通路在非 `--force-color-profile=srgb`
   环境下是否保持一致，未测（待验）。
5. **真实生产接入的动画交换联系人/审批流**：本仓库只实现可加载原型与证据；上线目标格式清单、
   谁有权合并新目标策略等生产流程联系人信息需由动画交换生产对接方确认（待验）。

---

## 5. 复算方式

```bash
npm test                 # 单元 / 编译器 / 差异度量（83 项）
npm run test:runtime     # 全样例 × 双目标真实播放器验收（10/10）
node scripts/decision-experiment.mjs   # 刷新本文第 2 节的偏差/体积证据
npm run test:mutations   # 证明校准闸门真能抓住故意破坏
```
