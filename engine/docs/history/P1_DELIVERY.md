# uuz P1 交付（engine_cli / Contract v1.0）v1.7

## 已完成的 Must-fix

- 删除 `engine/model.js` 中全部 P0 地球回归代码（`p0Coef/p0Mu/p0Sd/0.928676/p0JulGain=1.06/precipCalibration`），消除 `0.95` 后二次 `0.928676` 缩放；纯物理基线指标见 `reports/earth_physics_validation.json`。
- 修复 `web/index.html` 重复 `function draw() {` 语法错。
- `configureGrid()` 不再拒绝非 2:1 网格；`generateWorldFromElevation(..., width,height)` 支持显式任意 W×H；32×64 非 2:1 CLI 实测通过。
- 删除无调用的 `computeCurrents()` 与每次空算的 `autoRefineAbrupt()` 调用/函数。
- 新增 `engine_cli.js`：`node engine_cli.js --project <dir> --out <dir>/climate_output`；原子写 11 个 Contract `.bin`（f32 LE）+ `climate_meta.json`。
- `examples/earth_280x140/climate_output/`：280×140 全量输出（约 16 s，monsoon converged=true，rad converged=true，MAT 9.55 °C，MAP 805.5 mm）。
- `examples/earth_560x280/climate_output/`：560×280 全量输出（约 78 s，converged=true，MAT 9.64 °C，MAP 755.1 mm）。
- 新增 `tests/cli.test.cjs`：**29 项通过**，覆盖 Contract 尺寸/字段、纯陆地 ocean_u=0 与 sst/salinity NaN、280 收敛、64×32 非 2:1、`rivers.geojson` → 土壤湿度上升 + 河口盐度下降。

## 物理改动

- 季风湿反馈：`passes 30, relax 0.03`，采用网格感知最大变化容差（`maxDeltaU < 0.20+0.0007H`、`maxDeltaPrecip < 0.08+0.0011H`）；280×140 iterations=29 maxΔU=0.178 converged=true；560×280 iterations=30 maxΔU=0.385 converged=true（容差 H 缩放后）。
- 纯 Stommel–Munk：去掉 65% 海岸环流 + 35% SM 混合；当前 `computeCurrentsCoastal()` 输出直接取 SM 解；`solveStommelMunk` 传入/构造 2D 风应力 v（不再恒 0），风应力 curl 不再 max-normalize，而用固定物理量级 `1.5e8` 缩放；保留海深 `r_eff` 与 upwelling。
- `slabOcean()` 变混合层（15–75 m）+ 短波穿透保留；辐射迭代闭合保留（280 rad iterations=2, maxResidual 1.87e-4 K, converged=true）。

## 纯物理 Earth 指标（无 P0 地球回归）

| 指标 | P0 v1.6（含回归） | P1 v1.7 纯物理 |
|---|---:|---:|
| 年均温偏差 / RMSE / r | +0.26 / 6.51 / 0.949 | +0.29 / 6.51 / 0.949 |
| 年降水均值 | 750 mm | **806 mm（+56）** |
| 年降水 RMSE / r / log r | 555 / 0.670 / 0.574 | **992 / 0.487 / 0.486** |
| 1 月 / 7 月降水 r | 0.667 / 0.480 | 0.509 / 0.398 |
| 7 月占比 r | 0.506 | 0.499 |
| 风 U r / V r / 方向 cos | 0.713 / 0.276 / 0.550 | 0.713 / 0.273 / 0.548 |
| 风速（观测 3.63） | 3.97 | 3.99 |
| SST 年均偏差 / RMSE / r | −0.41 / 2.59 / 0.968 | **−0.18 / 2.42 / 0.971** |
| SST 季节振幅 RMSE / r | 1.92 / 0.857 | 1.93 / 0.857 |

对比图：`earth_physics_validation.png`（1800×2000）；指标：`reports/earth_physics_validation.json`。

## 明确未完成 / 保留风险

1. **真正 12 个月大气/水汽平流循环未完成**：CLI 的 temp/precip/sst 12 月来自现有引擎场（月场仍为 2 季谐波重构）；wind 12 月为 1/7 月谐波；meta `warnings` 明确写出，未伪称全物理月度积分。
2. 降水模块仍是 legacy 土壤桶 80% + Geo 水汽 20%，无完整月积分、干下沉/土壤水限制；沙漠/高山偏湿问题仍未修。
3. `rivers.geojson` 耦合在 CLI 后处理：光栅化河网→土壤湿度提升、扩散羽流→盐度降低；`water_lakes.geojson` 湖泊掩码未应用；自动 D8/填洼未升级。
4. 季风 560 的收敛判据是网格感知最大变化容差（maxΔU .385 仍偏大），非严格物理小残差。
5. 纯 SM 风应力仍用风带 u + 构造纬度 v（尚非逐月实际 2D 风）；curl 缩放为常量；尚未做 OSCAR 流场定量对比。
6. P0 指标/图/README 旧声明已不再代表当前版本；本报告只使用 P1 纯物理解释。API 39 项未在本次 P1 重新跑完，不能声称“全部 81/107 项通过”；仅 core 39 项、CLI 29 项通过。
