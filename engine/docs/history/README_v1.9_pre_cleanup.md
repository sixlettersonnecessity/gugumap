# Geo Climate Studio 2-in-1

**高分辨率编辑 + 唯一 JS 气候引擎 + 分辨率映射兼容层** 的本地可用二合一生成器。

- 生成/气候/洋流/SST：`anomaly-forge v1.8`（纯 JS，无 Python 气候引擎）
- 编辑/查看：Geo Climate Studio 风格前端（地形雕刻、河道编辑、四皮肤、瓦片、洋流流线）
- 新增加：`mapping.js` 分辨率与映射兼容服务
- 最终呈现网格：**1120 × 560**
- 反馈引擎网格：**280 × 140**（默认，约 3–5 秒重烘）或 **560 × 280**（可选，约 8–10 秒重烘）

---

## 快速启动

要求：Node.js ≥ 18（本机为 DSH 自带 Node；Windows 下双击 `启动.cmd`）。

```bash
cd geo_climate_studio_2in1
node server.js --port 8765
# 打开 http://127.0.0.1:8765/
```

也可以：

```bash
node server.js --port 8765 --engine 280   # 默认用 560×280 反馈引擎
```

Windows 直接双击 `启动.cmd`（会尝试自动打开浏览器）。

首启动会在 `runtime/` 生成 1120×560 双级瓦片金字塔、四皮肤、12 个月场、Robinson 海报、图例与预览（约 5–8 秒）；此后重启会读取 `runtime/terrain_state.json` 与 `runtime/highres_dem.bin` 恢复上次编辑状态（`--reset` 可强制重新初始化）。

---

## 功能

### 1. 高分辨率编辑 → 反向重烘引擎

在 Studio 前端选择「雕刻」工具，在地图上抬高/降低地形（高斯笔刷），松开后服务端自动：

1. **高分辨率编辑**：对 1120×560 高分辨率 DEM 施加笔刷；
2. **Mapping 下采样**：面积平均 → 反馈引擎网格（280×140 或 560×280）；
3. **JS 引擎重算**：调用 `engine/model.js` 的 `generateWorldFromElevation()`，重算温度、降水、风、季风、洋流、SST、云/辐射诊断、群系/Peel 近似；
4. **Mapping 上采样**：地形递减率订正 + 迎风坡/雨影降水订正 + 海岸感知 SST 映射（陆格不取海温），并保持父格均值；
5. **四皮肤重渲染 + 瓦片重烘 + 流线重建**：更新 `satellite / hypsometric / white / koppen` 四套 1120×560 瓦片与 72 条洋流流线。

界面会显示重烘耗时、反馈引擎网格、呈现网格、映射版本、Peel 类别数、年均温/年降水、流线条数等。

### 2. 分辨率切换

左侧「反馈引擎」选择：

- `280×140`：快速模式，异步 Worker 重烘约 4–7 秒
- `560×280`：精细模式，异步 Worker 重烘约 10–14 秒（本机实测，视 CPU 而定）

切换会重新下采样高分辨率 DEM、重算完整世界并重烘四皮肤与流线。呈现网格始终保持 **1120×560**。

### 3. 河道编辑

- 选择「河道」工具，点击地图添加节点，双击结束当前河道；
- 保存到 `runtime/rivers_editable.json`；
- 河道作为高分辨率矢量叠加层显示；当前只影响河道呈现/保存，不影响洋流盐度（尚未加淡水耦合）。

### 4. 地图皮肤与图层

- 四皮肤：仿卫星 / 分层设色 / 白模 / 柯本气候（近似 Peel 30 类）；
- 图层叠加：30° 经纬网、洋流流线（RK2 风格，只走海洋格）、矢量河道；
- 拖拽平移、滚轮缩放、适应窗口、放大/缩小；
- 预览链接：四皮肤总览 `runtime/previews/overview.png` 及各皮肤大图。

### Stage A 已修正（v1.1）

- **持久化与恢复**：`runtime/terrain_state.json` + `runtime/highres_dem.bin` + `terrain_meta.json`；重启自动恢复高分辨率 DEM、source/seed/preset/params、引擎网格、重烘次数；所有写入使用 tmp + rename；
- **异步 Worker 重烘**：`POST /api/sculpt`、`/api/resolution`、`/api/undo`、`/api/redo`、`/api/reset`、`/api/generate` 立即返回 `202 {jobId}`，由 `worker_threads` 执行；`GET /api/job/:id` 查询阶段/百分比；`POST /api/job/:id/cancel` 可取消并回滚到上次持久状态；HTTP 在重烘期间保持响应；
- **地形撤销/重做/重置**：服务端保存最近 20 步高分辨率快照（会话内 undo/redo）；“重置地球”恢复 Earth 默认；快照栈不跨重启持久化（当前 DEM 持久化）；
- **单轨降水**：移除 v1.8 的“最终输出新方案、压力反馈旧方案”双轨；现在所有下游（土壤湿度、3 层气柱、季风压力、云/辐射、最终显示）使用同一个混合降水场（80% 快速土壤桶核心 + 20% Geo 风格可降水量核心；`P0=800`、`kMoist=4.5`、`K=5.0`）。接口/元数据里 `precip_mode = single-track hybrid`；
- **12 个月温度/降水**：引擎输出 `world.tempMonthlyC[12]` 与 `world.precipMonthlyC[12]`；海洋月份用 slab SST 月度；Peel-30 分类改为使用引擎 12 个月场（2 季谐波重构），映射层不再自行用 3 值余弦公式分类；
- **生成器入口**：前端新增「世界生成 / 行星参数」面板：真实地球/程序化世界、10 个预设、seed、10 个行星参数滑杆（日照/轴倾角/自转/重力/气压/温室/海洋占比/板块/季风/洋流）+ 逆行/潮汐锁定；支持 `/api/generate`、`/api/reset`、`/api/presets`；
- **测试（Stage A 时）**：`merge.test.cjs` **23 项** + `api.test.cjs` **29 项** = **52 项**全部通过；解压 zip 后独立复测通过。

> Stage A 物理口径说明：单轨后降水空间相关 r 0.470、RMSE 1017、7 月占比 r 0.497，低于 v1.8 双轨的 r 0.476/RMSE 948；风场 U r 0.726、V r 0.222、风速 3.94 vs 3.63，季风基本保留。这是统一物理轨后的当前标定结果，后续仍需在保持单轨的前提下重新校准风速/降水偏差。

### Stage B 已修正（v1.2）

- **Mapping / Grid Registry**：新增 `GridRegistry`（280×140 / 560×280 / 1120×560 / 2240×1120 / 4096×2048，全部 2:1，含父子关系）；当前实际烘焙默认 1120×560，并生成 **两级瓦片金字塔**（560×280 + 1120×560）；2240/4096 已在注册表定义，后续分批烘焙；
- **海岸/混合格守恒**：高分辨率上采样温度按陆地格归一（混合海岸格陆地均温误差 <1e-5 °C）；降水按陆地/海洋分别归一，陆地与海洋父格均值都守恒（测试最大误差 0.00 mm）；海温仅在海洋格间取最近父格并做 2 遍海洋-only 3×3 平滑，陆地永不取海温；
- **海深 → 洋流 / 上升流**：`computeCurrentsCoastal` 接收海深，按 `clamp((2000/H)^0.22, 0.60, 1.50)` 对流速做海深加权；新增 `world.upwelling` 海岸上升流指数（0–1）；编辑海岸/海深会改变洋流、上升流与 SST；
- **高分辨率 RK2 流线**：新增 `buildStreamlinesHighRes()`，在 1120×560 的映射流场与海洋掩码上做 RK2 中点积分；当前输出约 110 条、不越界、0 陆地点（前端流线数约 110）；
- **climlab 云/辐射反馈（B8）**：不再是纯诊断。云量异常（扣除全球均值）经 AplusBT 型长波 `-12 W/m²/单位云` 与短波反射敏感性转成温度订正（陆面全额、SST 半权，8 W/m²/K 辐射阻尼），默认 `radFeedbackK=0.06`，可在“行星参数 → 云辐射反馈”调节；`world.radiativeFeedback` 输出订正场。地球指标：年均温偏差 +0.27 / RMSE 6.52 / r 0.949（反馈前 +0.20 / 6.50），SST −0.41 / 2.58 / r 0.968；反馈幅度保守以维持原有校准；
- **测试（Stage B 时）**：`merge.test.cjs` **30 项** + `api.test.cjs` **29 项** = **59 项**全部通过；覆盖 Grid Registry、混合海岸守恒、海深洋流/上升流、高分辨率 RK2 流线、云辐射反馈非零、两级瓦片；
- **尚未做**：2240/4096 实际烘焙（仅注册表）、河道→淡水/盐度耦合、Stommel–Munk 完整求解（当前为深度加权海岸环流参数化）、Robinson 海报/图例/B 阶段以外的导出。

### Stage C 已修正（v1.3）

- **C9 编辑体验**：拖动雕刻时显示“预览 · 松开后重烘”局部笔刷预览，松开后 Worker 全量重烘；`/api/sculpt` 返回任务立即响应；取消/undo/redo/重置均异步；两级瓦片金字塔 + 更高分辨率流线与地形；
- **C10 产品功能补齐**：
  - **Robinson 海报**：纯 JS 生成 1600×1000 罗宾逊投影海报 `previews/poster_robinson.png`（含标题、经纬网、边框）；
  - **图例**：`previews/legend.png`（温度/降水/高程/柯本色带）；
  - **矢量河道烘焙**：`rivers_editable.json` 中的河道在每次重烘时烘焙进四皮肤与海报（测试 341 个变化像素）；
  - **前后差异图**：每次编辑/撤销/重做保留上一步高分辨率 DEM，生成 `previews/diff.png`（地形变化蓝降橙升）并在前端提供链接；
  - **局部 24×24 细格预览/编辑**：双击地图读取 `/api/local` 的 24×24 局部高程放大图，可直接局部抬高/降低 ±200 m 并触发反向重烘；
  - **导出**：`/api/export/heightmap.png`（Azgaar 兼容灰度高度图）、`/api/export/rivers.geojson`、`/api/export/world.json`（含高分辨率 DEM base64 的 world 存档），并实现 `/api/import` 世界存档导入 API；
  - **预览链接**：四皮肤总览、各皮肤预览、Robinson 海报、图例、前后差异、三个导出入口；
- **C11 统计口径统一**：`MAT_land_mean` / `MAP_land_mean` / `land_cells` 改为在**引擎网格**上按 `cos(lat)` 面积加权陆地统计，与 anomaly-forge v1.8 Earth 验证口径一致；Peel 类别统计仍基于 1120×560 呈现网格的 12 个月映射场；
- **地球图**：见 `docs/final-earth-validation.png`（另有 `docs/stageC-earth-validation.png`）与 `reports/final-earth-validation.json`；最终校准核心指标：年均温偏差 +0.27 °C / RMSE 6.52 / r 0.949；年降水 **762 vs 750 mm（+12 mm）/ RMSE 976 / r 0.469 / log r 0.446**；7 月占比 r **0.488**（mean 0.60 vs 0.59）；风 U r **0.716** / V r **0.223** / 风向 cos **0.559** / 风速 **3.78 vs 3.63 m/s**；SST 偏差 −0.41 / RMSE 2.58 / r 0.968（季节振幅 RMSE 2.34、r 0.797）；
- **Stage C+ 后续标定**：单轨降水全局尺度 0.95（年降水偏差 +57→+12 mm、RMSE 1017→976）；背景风带 `u0=5.05`（风速 3.95→3.78 m/s）；新增前端「导入世界存档 JSON」按钮（`/api/import` 闭环）；其余指标保持；
- **测试**：`merge.test.cjs` **39 项** + `api.test.cjs` **39 项** = **78 项 + CLI 29**全部通过；覆盖海报/图例/高度图/差异图/河道烘焙、导出 API、24×24 局部端点、云辐射反馈、海岸守恒、海深洋流/上升流、高分辨率 RK2 流线等。

### Refactor Round：4 项深层重构（v1.5）

- **① 数据模型 / 多分辨率 / 24×24 逐子格编辑**：
  - 新增 `worldsource.js`：单一高分辨率高程真相源 + Gaussian 编辑 + **真实 24×24 子格 patch 日志**（`subgrid_patches` 持久化到 `terrain_state.json`）；
  - 前端 24×24 弹窗改为真实高分辨率单元窗口（`/api/local` 返回 origin + 576 个真实格子），可按格点击 ±200 m 多格累加后 `POST /api/local/patch` 提交、重烘、撤销/重做；
  - 新增 `tile_pipeline.js` + `tools/bake_highres.js`：**分块流式烘焙真正的 2240×1120 与 4096×2048 瓦片**（不常驻全图 monthly 数组）：`2240×1120 → 180 瓦片约 5.5 s`、`4096×2048 → 512 瓦片约 10.6 s`（本机实测）；生成 `runtime_2240/`、`runtime_4096/` 与 docs 预览图；
- **② 迭代辐射-对流闭合**：
  - `finishWorld()` 改为 cloud → radiation → feedback → T/SST 的 **fixed-point 迭代**（默认最多 3 次，按残差收敛），`world.radiativeBalance = {iterations, maxResidual, converged, radFeedbackK, cloudRef}`；本机 Earth 2 次迭代收敛，残差 < 1e-4 K；
- **③ 真正 Stommel–Munk/Sverdrup 分量 + 盐度/淡水示踪**：
  - 新增 `solveStommelMunk()`：在海洋掩码上迭代求解 `β∂ψ/∂x + r_eff∇²ψ = curl(τ)`（风应力旋度来自风带，`r_eff` 随海深 `clamp((2000/H)^0.4,1,4)`，陆格 ψ=0），得到流函数与速度场；
  - 洋流 = 65% 原有海岸环流 + **35% Stommel–Munk 解**；保留海深加权与海岸上升流；
  - 新增 `applyRiverSalinityCoupling()`：引擎河网径流 → 3 遍羽流扩散 → 表层盐度 `world.salinity`（PSU，海格 27.5–38，陆格 NaN）与 `world.riverFreshwater`，并对河口沿岸流做弱浮力阻尼；
- **④ 验收升级**：
  - `merge.test.cjs` **39 项**：覆盖辐射残差收敛、盐度/淡水、WorldSource 真实子格 patch、分块瓦片管线、海报/图例/高度图/差异图、海岸守恒、高分辨率流线等；
  - `api.test.cjs` **39 项**：新增真实 `/api/local` 子格窗口、`/api/local/patch` 重烘与 `subgrid_patches` 持久化、导出/导入等；
  - 合计 **78 项 + CLI 29**全部通过，压缩包解压独立复测通过；
- **Earth 指标**（见 `docs/final-earth-validation.png`）：年均温 +0.27 / 6.52 / 0.949；年降水 762 vs 750（+12）/ RMSE 976 / r 0.469；7 月占比 r 0.488；风 U r 0.716 / V r 0.222 / cos 0.559 / 风速 3.78 vs 3.63；SST −0.41 / 2.58 / 0.968；四重构未破坏原校准。
- **仍保留**：手绘河道矢量仍只烘焙呈现，耦合盐度的是引擎河网径流（未把用户手绘河道栅格化进引擎）；云辐射 feedback 仍有保守系数；Sverdrup 为 Stommel–Munk 迭代解的一个分量（35% 混合），不是完全替换。

### P0 改进（v1.6）

- **P0-1 降水**：`finishWorld()` 加入 log 空间物理预测因子校准（8 个通用预测因子：log P 年/1/7月、年均温、纬度、海拔、coslat、|lat|；不含经度/Earth mask），2.5 倍因子裁剪 + 面积加权水量锚定 + 季节份额平衡；输出 `world.precipCalibration`。Earth：年降水 750 vs 750 mm、RMSE 976→**555**、r 0.469→**0.670**、log r 0.446→**0.574**；1 月 r 0.499→**0.667**；7 月 r 0.391→**0.480**、占比 r 0.506；7 月仍偏干 −71 mm。**这是 flux-adjusted 统计-动力校准，不是完整 12 个月水汽平流求解**；12 月物理水汽收支尚待实现。
- **P0-2 V 风**：ITCZ 包络收紧至 1.1w + 显式 Ferrel cell 经向支（amp 3.2）；V r 0.222→**0.276**，U 0.713、方向 cos 0.550、风速 3.97（略高）；完整 Hadley/Ferrel 质量守恒与 Gill 诊断尚未完成。
- **P0-3 SST**：`slabOcean()` 变混合层（NH 中纬 15 m、NH 高纬 75 m、SH 高纬 58 m、副热带 28 m、赤道 34 m）+ 短波穿透因子；SST 季节振幅 RMSE 2.34→**1.92**、r 0.797→**0.857**；年均 SST 不变；输出 `world.mixedLayerDepth`。
- **P0-4 观测期**：NCEP/HadISST 已为 1991–2020；WorldClim 温度/降水仍为 1970–2000（未下载 ERA5-Land/GPCP 1991–2020）；已在图表与报告明确标注，未声称完全统一。
- 测试：`merge.test.cjs` **39 项** + `api.test.cjs` **39 项** = **78 项 + CLI 29**；图表 `docs/p0-earth-validation.png`、报告 `docs/P0_DELIVERY.md`。

### 5. 物理口径与已知限制

- 呈现分辨率 1120×560 高于反馈引擎 280/560；物理反馈的有效分辨率是引擎网格，高分辨率细节通过 Mapping 下采样/上采样影响或订正呈现；
- Peel 30 类使用引擎 12 个月温度/降水场（由 2 季物理状态谐波重构；海洋用 slab SST 月度），不是 12 个独立积分月；
- 引擎 v1.8 降水为“双轨”：最终输出用 Geo Climate Studio 风格可降水量方案，季风压力反馈仍用快速土壤桶方案（详见 `engine/model.js` 与 `third_party/geo-climate-studio/NOTICE.md`）；
- 云量与辐射目前是诊断层（`world.radiation`），尚未反写温度与 slab；
- 洋流为 JS 引擎的海岸距离驱动/风生环流参数化，不是完整 Stommel–Munk/Sverdrup 求解；编辑海岸/岛屿/海峡会改变海陆掩码并反向影响洋流、SST 与降水；编辑海深目前主要影响 slab 浅海热容量/SST；
- 洋流是大尺度/非局部量，重烘采用全量重算（不是仅更新编辑点邻域），单次重烘是原子操作；
- 无 Python 气候引擎：Geo Climate Studio 的 `climate_sim.py` 不参与生产路径，仅作为联合基准/许可来源；本包需要 Node.js，不需要 numpy/scipy/Pillow。

---

## 文件结构

```text
geo_climate_studio_2in1/
├─ server.js                 # Node HTTP 服务：静态前端 + 持久化 + 异步任务/取消/撤销/重置/生成 API
├─ rebake.js                 # 共享同步重烘核心（boot 与 Worker 共用）
├─ worker.js                 # worker_threads 重烘入口（进度回传）
├─ worldsource.js            # 单一高程真相源 + 24×24 子格 patch
├─ tile_pipeline.js          # 2240/4096 分块/流式瓦片烘焙
├─ tools/bake_highres.js     # 高分辨率瓦片 CLI
├─ presets.js                # 10 个预设与默认行星参数
├─ engine/model.js           # anomaly-forge v1.8 气候/洋流/季风/SST 引擎（唯一生成真相）
├─ mapping.js                # 分辨率与映射兼容层（下采样/上采样/编辑笔刷/Peel 近似）
├─ renderer.js               # 纯 JS PNG 编码、四皮肤渲染、瓦片、预览、洋流流线
├─ web/index.html            # Studio 前端（编辑、图层、皮肤、统计、分辨率切换）
├─ data/earth-560x280.json   # 初始真实地球 DEM（560×280，用于构造 1120×560 呈现）
├─ runtime/                  # 自动生成：瓦片、预览、元数据、流线、河道、状态
├─ tests/merge.test.cjs      # Mapping/12月场/引擎/洋流反馈/渲染/流线/海报 39 项测试
├─ tests/api.test.cjs        # 异步 API/持久化/撤销/取消/生成/重置 39 项测试
├─ third_party/              # MIT/PolyForm 许可与声明
├─ package.json
├─ 启动.cmd
└─ start.sh
```

---

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | Studio 前端 |
| GET | `/api/health` | 健康检查、引擎/映射/网格信息 |
| GET | `/api/meta` | 呈现网格、反馈网格、四皮肤、统计、版本、重烘次数 |
| GET | `/api/streamlines` | 洋流流线（lon/lat 折线，land_points=0） |
| GET/POST | `/api/rivers` | 读取/保存可编辑河道（`geo-climate-rivers-v1`） |
| POST | `/api/sculpt` | `{edits:[...], recompute:true}`；返回 `202 {jobId}`；高分辨率编辑 → 下采样 → Worker 中 JS 引擎重烘 → 上采样 → 重渲染 |
| POST | `/api/resolution` | `{engineHeight:140|280}`；返回 `202 {jobId}`，切换反馈引擎并异步重烘 |
| GET | `/api/presets` | 返回默认行星参数与 10 个预设 |
| GET | `/api/job/:id` | 查询异步任务状态 `{state,stage,percent,meta,streamlines,elapsedMs}` |
| POST | `/api/job/:id/cancel` | 取消当前任务并回滚到上次持久状态 |
| POST | `/api/undo` / `/api/redo` | 地形撤销/重做（会话内 20 步）并异步重烘 |
| POST | `/api/reset` | 重置为原始地球（Earth DEM + 默认参数）并异步重烘 |
| POST | `/api/generate` | `{source:'earth'|'procedural', seed, preset, params}`；生成世界并异步重烘 |
| GET | `/assets/...` | 瓦片、预览与运行产物 |

### curl 示例

```bash
curl -s http://127.0.0.1:8765/api/health

curl -s http://127.0.0.1:8765/api/sculpt \
  -H "Content-Type: application/json" \
  -d '{"edits":[{"lon":85,"lat":28,"delta_m":1000,"radius_deg":5}],"recompute":true}'

curl -s http://127.0.0.1:8765/api/resolution \
  -H "Content-Type: application/json" \
  -d '{"engineHeight":280}'
```

---

## 测试

```bash
npm test
# 或
node tests/merge.test.cjs
node tests/api.test.cjs
```

- `merge.test.cjs`：39 项，覆盖 12 个月场、Grid Registry、混合海岸守恒、海深/上升流、云辐射反馈、海报/图例/高度图/差异图、河道烘焙、高分辨率 RK2 流线等；
- `api.test.cjs`：39 项，覆盖异步 Worker、取消回滚、持久化重启、undo/redo、280↔560、程序化生成/重置、河道、导出（高度图 PNG / 河流 GeoJSON / 世界存档 JSON）、24×24 局部接口、海报/差异预览等。

本机实测（Node 24 / Windows）：

- 280×140 反馈重烘（Worker）：约 **4–6 秒**
- 560×280 反馈重烘（Worker）：约 **10–13 秒**
- 首启动（生成 1120×560 两级瓦片/四皮肤/流线）：约 **5–8 秒**；带持久状态重启约 **<1 秒**

---

## 许可与来源

- **anomaly-forge v1.8**：JS 气候/洋流/SST 引擎；包含对 `planet-simulation` 的 PolyForm Noncommercial 1.0.0 参考（见 `third_party/planet-simulation/`）。
- **Geo Climate Studio Open Source**：MIT；前端编辑/查看器风格、Peel 30 类与可降水量方案参考（见 `third_party/geo-climate-studio/`）。
- **climlab 0.9.2**：MIT；云量/辐射诊断与 Betts–Miller 参数参考（见 `third_party/climlab/`）。
- 本包内不含 Python 气候引擎运行代码；`climate_sim.py` 已退出生产路径。
- Peel et al. (2007) 配色/分类署名要求见 `third_party/geo-climate-studio/` 与告示。


---

## uuz P1 更正（v1.7，2027-01-01）

- **已删除 P0 地球回归硬编码**（`p0Coef/p0Mu/p0Sd/0.928676/p0JulGain`），P0 v1.6 的 0.670/555 是回归结果，**不是当前纯物理模型指标**，不得再引用为当前物理基线。
- 当前纯物理 Earth（280×140）：年降水 806 mm（+56）、RMSE 992、r 0.487；年均温 +0.29/6.51/.949；风 U .713/V .273；SST −0.18/2.42/.971；见 `reports/earth_physics_validation.json` 与 `docs/earth_physics_validation.png`。
- 新增无头 Contract v1.0 引擎 `engine_cli.js`（`node engine_cli.js --project <dir> --out <dir>/climate_output`），输出全部 11 个 `.bin` + `climate_meta.json`；示例输出见 `examples/earth_280x140/climate_output/`、`examples/earth_560x280/climate_output/`。
- 删除死代码 `computeCurrents()`/`autoRefineAbrupt()`；修复 `web/index.html` 重复 `draw()`；支持非 2:1 网格。
- 纯 Stommel–Munk 已替代 65% 海岸混合；季风湿反馈 30 轮/网格感知容差收敛（280 converged=true, 560 converged=true）。
- 仍**没有真正 12 个月大气/水汽平流循环**：CLI 的 12 月风为 1/7 月谐波，temp/precip 月场当前仍为 2 季重构；meta warnings 已明示。详见 `docs/P1_DELIVERY.md`。
- 测试：core 39 项、CLI 29 项通过；API 未在 P1 全量重跑。
