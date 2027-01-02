# Geo Climate Studio 2-in-1 · 4 项深层重构交付（v1.5）

## 1. 数据模型 / 多分辨率 / 24×24 逐子格编辑

- `worldsource.js`：单一高分辨率高程真相源（`WorldSource`），支持 Gaussian 编辑、快照/恢复、真实 24×24 子格 patch 日志；
- `/api/local` 现在返回**真实高分辨率 24×24 单元窗口**（originX/originY + 576 个实际高程），不再是拉伸预览；
- 前端弹窗：点击任意小格按当前画笔 ±200 m 累加，可多格修改；“应用子格修改并重烘”调用 `/api/local/patch`，进入 Worker 重烘，并写入 `subgrid_patches` 持久化 + undo/redo；
- `tile_pipeline.js` + `tools/bake_highres.js`：**分块/流式**烘焙 2240×1120 与 4096×2048：
  - `2240×1120`：180 个 PNG 瓦片，约 **5.5 s**（本机）；
  - `4096×2048`：512 个 PNG 瓦片，约 **10.6 s**（本机），输出约 25 MB；
  - 预览：`docs/preview_2240_satellite.png`、`docs/preview_4096_satellite.png`；
  - 生成目录：`runtime_2240/`、`runtime_4096/`（不打包进 zip，可重新运行 CLI 生成）。

```bash
node tools/bake_highres.js --width 2240 --height 1120 --out runtime_2240 --engine 140
node tools/bake_highres.js --width 4096 --height 2048 --out runtime_4096 --engine 140
```

## 2. 迭代辐射-对流闭合

- `finishWorld()` 的云量/辐射/温度反馈改为 **fixed-point 迭代**（默认最多 3 次）：
  - 每次由当前 3 层气柱重算 RH 云量 → 重新计算 AplusBT 长波/短波辐射 → 计算目标反馈 `ΔT` 与已施加残差 → 更新温度/SST → 再迭代；
  - 收敛阈值 `|ΔT| < 0.005 K`；
- 输出 `world.radiativeBalance = { iterations, maxResidual, converged, radFeedbackK, cloudRef }`；
- 本机 Earth：2 次迭代收敛，最大残差约 `9.7e-5 K`；
- 指标保持：年均温偏差 +0.27 / RMSE 6.52 / r 0.949；SST −0.41 / 2.58 / 0.968。

## 3. 真实 Stommel–Munk/Sverdrup 分量 + 盐度/淡水示踪

- 新增 `solveStommelMunk()`：
  - 风带 → 风应力 `τ = ρ C_D |U| U` → 风应力旋度；
  - 在海洋掩码上迭代求解 `β ∂ψ/∂x + r_eff ∇²ψ = curl(τ)`，陆地 ψ=0；
  - `r_eff = r0 · clamp((2000/H)^0.4, 1, 4)`（随海深变化）；流函数差分得 u/v 并标定 p90；
- 洋流合成：65% 海岸环流 + **35% Stommel–Munk 解**；保留海深加权与海岸上升流指数；
- 新增 `applyRiverSalinityCoupling()`：
  - 引擎河网径流 → 3 遍羽流扩散 → 表层盐度 `world.salinity`（PSU，海格 27.5–38、陆格 NaN）与 `world.riverFreshwater`；
  - 河口低盐羽流对沿岸流施加弱浮力阻尼（最多 18%）；
- 测试确认 `world.salinity`、`world.riverFreshwater`、`salinityNote` 有效，陆格为 NaN。

## 4. 验收升级

- `tests/merge.test.cjs`：**39 项全部通过**（新增辐射迭代收敛、盐度/淡水、WorldSource 真实子格 patch、分块瓦片管线等）；
- `tests/api.test.cjs`：**39 项全部通过**（新增真实 `/api/local` 24×24 窗口、`/api/local/patch` 重烘、`subgrid_patches` 持久化）；
- 合计 **78 项**；压缩包解压后独立复测通过。

## Earth 对比图

- `final-earth-validation.png`（1800×2000；docs/reports 同步）；
- 核心指标与终版标定一致：
  - 年均温 +0.27 °C / RMSE 6.52 / r 0.949；
  - 年降水 762 vs 750 mm（+12）/ RMSE 976 / r 0.469 / log r 0.446；
  - 7 月占比 r 0.488；1 月/7 月降水 r 0.499/0.391；
  - 风 U r 0.716、V r 0.222、方向 cos 0.559、风速 3.78 vs 3.63 m/s；
  - SST −0.41 °C / RMSE 2.58 / r 0.968；季节振幅 RMSE 2.34、r 0.797。

## 仍保留的限制

- 用户手绘矢量河道仍只烘焙呈现，耦合盐度的是引擎 DEM 河网径流（尚未把手绘河道栅格化进引擎）；
- Stommel–Munk 解占洋流 35%，尚未完全替换海岸环流参数化（完整 Sverdrup 边界流待继续）；
- 2240/4096 通过 CLI 分块烘焙输出独立瓦片目录，尚未做成前端在线分辨率切换；
- 云辐射反馈系数仍保守（0.06），固定点迭代 2 次收敛；
- 24×24 弹窗已做真实逐格 ±200 m patch 与持久化，但仍是固定步长点击，不是拖动笔刷/任意数值输入。
