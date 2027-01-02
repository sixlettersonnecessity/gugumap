# 山脉算法接续文件（2027-01-02 候选物理版）

## 当前状态

- 版本：`1.9.4-contract-integration`。**整体目标仍未宣布“算法已校准完成”**；
  这是一版可运行、账本闭合、带真实 Earth 280×140 输出的候选物理实现。
- **`UUZ_MOUNTAINS` 仍默认关闭**；设为 `1` 才开启热力递减/雪反照率/SWE 储库/
  逐格 8 层压力柱/Froude 拖曳。质量闭合地形降水与背风抑制替换旧 `oroP`，
  默认与开启模式都生效，不再有“旧经验 oroP 仍叠加”的路径。
- Earth 是校准样本，不是其他世界固定输入；ETOPO 只拟合几何参数。

## 本轮实际改动（均已落入代码，不是占位接口）

1. **水汽通量地形降水/雨影**
   - `engine/mountain_scheme.js`：`orographicPrecipitationAmount` 用
     `PW * max(0,u·grad z)` 上升水汽通量 / 绝热饱和水汽尺度消耗 PW；
     量严格不超过可用 PW，静风/背风不产生该项。
   - `rainShadowFactor` 对下沉流只抑制凝结，不销毁 PW；保留水汽继续平流/蒸发。
   - `monthly_core.js` 每个水汽子步扣减 PW 并计入同一 `precipMonthly`，
     再进土壤/雪/径流/湖泊/盐度账本；旧内联经验式调用已移除。
2. **雪储量/反照率/水文反馈**
   - `snowStorage`（mm SWE）在月度核心跨子步保存，并进入 `warmState` 跨外层迭代；
   - 混相降雪→雪仓，度日融雪→土壤/超蓄径流，土壤蒸发/基流/湖泊路由照常；
   - `snowCoverFromStorage` 生成反照率覆盖，`dT_albedo=-1.2K·cover` 反馈温度；
   - 新增 `snowBudget`、`snowMonthly` 等返回数组与 `snow_water_equivalent_mm.bin`。
3. **8 层压力柱随地形**
   - `sbm_kernel.js` 新增 `columnPressureProfile`/`makePressureState`（sigma 网格，
     底压等于地表气压）；`sbmGridStep(..., pressureState)` 使用每格 `p/ph/dp`；
   - 参考 101325 Pa 时精确复现原 `PLEV/PHLEV/DPLEV`；
   - `surfacePressurePa=p0·exp(-z/H)` 使用世界气压/重力/气体常数，非固定海平面柱。
4. **重力波拖曳/阻塞**
   - `gravityWaveDrag`：局部稳定度 N、Froude 数、低 Fr 阻塞项与饱和波幅
     `min(h,U/N)`；风向逆风拖曳、空地/静风为零、高度/风速响应有单测。
   - **未完成观测校准**：`gravityWaveDragCoeff=2e-8`、
     `gravityWaveBlockingCoeffPerDay=0.0012` 是物理尺度初值；meta 写 `calibrated:false`。
5. **ETOPO 真正生成拟合参数**
   - 新增 `tools/calibrate_mountains.cjs`（720×360 ETOPO 子集，259200 格）：
     8 邻域高地连通域、排除 |lat|≥60° 冰盖、PCA 半宽、峰高—半宽对数回归、
     坡度分位数/高原比例、剖面指数；
   - 输出 `data/earth_mountains/earth_mountain_belt_fit.json`：
     41 条合格山带，相关 0.617；默认 peak 1810m、半宽 65.43km、
     profileExponent 0.4012、plateauFraction 0.1561；
   - `mountain_arrangement.js` 未给参数时用拟合值；显式参数覆盖。
6. **发现并修复的实测问题**
   - 原基线 CLI 在 Earth 输出上有 5 个海洋格点盐度 <20 PSU；现混合层施加淡水受
     20.1 PSU 夹带下限约束，盐账本按实际施加量闭合；CLI 的导出 plume 单独诊断。
   - 合成世界强风下 PW 超 220mm 上限被 `clamp` 静默丢弃（约 3mm/月泄漏）；
     现在超限部分作为凝结降水进入水/土壤/雪账本，有回归断言。
   - 雪反馈使原松弛 0.35 振荡（24 轮 0.126K 未收敛）；默认改 32 轮上限、
     松弛 0.20，不改变固定点方程/0.1K 容差。
7. **须知侧联调阻断/收尾（2027-01-02 晚间）**
   - `--explain` 只读快路径：同时兼容 `--explain --lon <x> --lat <y>` 与
     `--explain <lon>,<lat>`；只查已有输出/DEM/项目，不重建、不重算、不写文件。
     缺输出返回 `available:false`。Earth 上内层约 5.5ms（整进程实测 95ms）。
   - `water_lakes.geojson`：Polygon/MultiPolygon 光栅化，湖泊格为淡水（SST/盐度
     NaN、洋流0）并进入湖泊储库/D8，湖/路由/水预算通过。
   - 进度：stdout `PROGRESS n%` + `GEO_EDITOR_PROGRESS` JSONL（stage/percent/message）
     两条通道；主耦合按月报进度，结束100%。
   - 季风：严格网格无关 `tolU=0.08, tolPrecipRel=0.03`，至少2轮；Earth 280×140
     用松弛0.06在89轮收敛。`model.js` 的 `THERMAL_WIND_GAIN=0` 有意保留为零，
     月核心已以 `thermalWindGainMonthly=24` 施加，避免双计。
   - 洋流：最终 Stommel–Munk 由模拟的1/7月年均风场直接计算应力旋度；去掉
     `1.5e8` curl 常数，meta 记录 `windForcing.source=final_simulated_jan_jul_wind_mean`。
   - 清理：删掉 `engine_cli.js` 未用两季谐波代码；删除仓库示例 `.bin` 生成物和
     校准 zip；`tools/example_inputs.cjs` 从 `data/*.json` 按需重建输入。

## 最终验证（2027-01-02，以文件为准）

正式命令：

```powershell
$env:UUZ_SST_FLUX_DRIVEN='1'
$env:UUZ_MOUNTAINS='1'
node tools/example_inputs.cjs
node engine_cli.js --project examples/earth_280x140 --out examples/earth_280x140/climate_output
node tools/validate_mountains.cjs --run
python tools/render_mountains_validation.py
```

- Earth 280×140：exit 0，`elapsed_ms=121618`，`model_version=1.9.4-contract-integration`。
- `monthlyCoupling`: iterations=9，maxResidualK=0.07427897 <0.1，converged=true，
  method=anderson；`radiativeBalance` converged=true。
- `monsoonFeedback`: iterations=89，maxDeltaU=0.0767314<0.08，
  maxDeltaPrecip=0.02973597<0.03，converged=true，严格网格无关阈值至少2轮。
- 7 项预算全部 passed=true（Earth）：

| 预算 | 最大绝对月残差 |
|---|---:|
| waterBudget | 7.333e-7 mm |
| soilBudget | 7.573e-6 mm |
| snowBudget | 6.646e-6 mm |
| lakeBudget | 0.02133 mm |
| routingBudget | 0.02332 mm |
| saltBudget | 16.379 PSU·mm |
| sstEnergyBudget | 3.013e-5 J/m² |

- 验证 JSON：`reports/current/mountains_earth_280x140.json`
- 对比图：`docs/mountains_earth_validation.png`（副本 `reports/current/mountains_earth_validation.png`）
- Earth 诊断（模型陆海掩膜、cos 纬度加权，不是调参目标）：
  - 年均温 8.89 vs 观测 9.55°C，bias −0.66，RMSE 6.30，r 0.938；
  - 年降水 651.1 vs 716.3mm，bias −65.2，RMSE 1487.2，r 0.262；
  - 7 月降水 58.9 vs 69.1mm，r 0.095；
  - 地形降水年累计网格求和约 1.01e6mm，占总降水 3.65%；
  - SBM 压力：顶 10.47–20.00kPa、底 53.06–101.33kPa（53.06kPa 为最高地形格）；
  - 雪：年降雪 6.82e6mm、年融雪 2.94e6mm（网格求和），最大格点 SWE 26848mm，
    陆地月均覆盖 0.383；拖曳平均月衰减 2.37%，最大 30.00%（月上限 cap）。
- 回归（最终代码、最终 Earth 产物）：`merge` 39/39、`mountains` 47/47、
  `cli` 52/52（动态重建输入；含 explain、湖泊掩膜、进度、严格阈值）、`api` 39/39。

## 仍未完成 / 禁止宣称

1. **拖曳/阻塞观测校准**：没有独立 Earth 山地风观测；当前系数是物理尺度初值，
   `diagnostics.mountains.calibrated=false`。方向、响应、质量/预算已测，不等于校准完成。
2. **雪层能量闭合**：SWE 储库、降雪/融雪、土壤/径流/湖泊质量账本与反照率温度反馈
   已实测；但雪反照率仍是诊断温度强迫，不是独立能量闭合的雪热力学层。
3. **次网格地形带**：`bands` 接口存在但当前未使用；仍以格点 elevation/flux 近似。
4. **uplift 与 buildTerrain 构造/侵蚀的更深整合**未做。
5. **560×280 继续延后**，见 `docs/experiments/560_DEFERRED.md`；本版未做 560 验证。
6. 这是 2-D 月核心，不是完整 3-D GCM；Earth 指标只是候选诊断，不得宣称预测技巧或
   “山脉物理校准全部完成”。

## 关键文件

- `engine/mountain_scheme.js`、`engine/mountain_arrangement.js`
- `engine/monthly_core.js`、`engine/sbm_kernel.js`、`engine_cli.js`
- `tools/calibrate_mountains.cjs`、`tools/validate_mountains.cjs`、
  `tools/render_mountains_validation.py`
- `tests/mountains.test.cjs`、`tests/cli.test.cjs`
- `data/earth_mountains/earth_mountain_belt_fit.json`
- `docs/MOUNTAINS_INTERFACE.md`、`docs/MOUNTAINS_ENGINEERING.md`
- `reports/current/mountains_earth_280x140.json`、`docs/mountains_earth_validation.png`

## 注意

- 不要把 no-op/常量乘法占位说成完成；不要重新引入绕过 PW 水账的孤立地形降水修正。
- 不要把 Earth 的 Qflux/MLD/HadISST 当作其他世界输入；ETOPO 只校准几何参数。
- 更改山脉/水循环后必须重跑七预算、四套回归与 Earth 验证图/JSON，并只报告实测数字。
