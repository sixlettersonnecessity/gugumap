# uuz · Geo Climate Studio 2-in-1（P1 候选山脉物理版）

> 当前有效版本：`1.9.4-contract-integration`。这是**候选物理闭合版**，不是“山脉算法已校准完成”的声明。旧图、旧 JSON 只留作历史追溯。

## 当前实际接入

- 核心仍是 2-D 柱状月气候模式（降水汽、热力风、SBM、PW、土壤、D8/湖泊、盐度、SST 能量）；
  不是完整 3-D GCM。
- `engine/mountain_scheme.js` 不再是 no-op：
  - **质量闭合地形降水**：用实际 `u·grad z` 的上升水汽通量除以绝热饱和水汽尺度
    消耗 PW；静风/背风不直接产雨，下沉只抑制凝结、不销毁 PW；旧 `oroP` 已删除调用。
  - **雪储量反馈**：mm SWE 跨子步/暖启动保存；4→0°C 混相降雪、度日融雪、
    融水进土壤/超蓄径流、按 SWE 生成反照率覆盖与 `-1.2K·cover` 温度反馈。
  - **逐格 8 层 SBM 压力柱**：`columnPressureProfile(p_surface)` 的 sigma 网格底压
    等于地表气压；高原/海洋不再共用同一个 20–101 kPa 固定柱。
  - **拖曳**：局部 Froude 数低 Fr 阻塞 + 饱和重力波拖曳，取代固定 `0.06·h` 衰减。
  - **干/湿绝热递减**用世界 `gravity/cp/airGasConstant` 与湿度计算，未直接套 Earth 常数。
- `engine/mountain_arrangement.js` 缺省几何参数来自 ETOPO 统计回归：
  `tools/calibrate_mountains.cjs` → `data/earth_mountains/earth_mountain_belt_fit.json`；
  Earth 高程只做宽度—峰高—坡度校准，不复制到通用世界。
- `UUZ_MOUNTAINS=1` 开启热力递减、雪反照率/储量、逐格压力柱、拖曳；**默认关闭**。
  质量闭合地形降水与背风抑制始终启用并替代旧项。
- 额外产物：`snow_water_equivalent_mm.bin`（12×H×W）与 `climate_meta.json` 中的
  `diagnostics.snowBudget`、`diagnostics.mountains`、`run_config`。

### 须知侧联调补齐（1.9.4）

- **`--explain` 只读快路径**：支持 `--explain --lon <x> --lat <y>` 与旧调用
  `--explain <lon>,<lat>`。只读取已有 `climate_output` 和工程 DEM，不重建 world、
  不运行月物理、不写文件；缺少输出时输出 `{"available":false,...}`，退出码 0。
  返回 studio 所需的温度/降水/风/雨影/土壤湿度/explanation 等字段。
- **`water_lakes.geojson` 淡水掩膜**：光栅化 Polygon/MultiPolygon（含孔洞），湖泊格
  不再按 `elev<=0` 判为海洋；SST/盐度输出 `NaN`、洋流为 0，并作为淡水湖储库
  参与 D8/湖泊路由，盐度与湖泊/路由预算保持闭合。
- **进度双通道**：全图运行向 stdout 写 `PROGRESS <n>%`，同时把
  `GEO_EDITOR_PROGRESS` 指定的 JSONL 写为 `{stage,percent,message}`，覆盖工程读取、
  基础气候、逐月耦合、写输出到 100%。`--explain` 不产生进度行。
- **季风反馈严格网格无关**：`tolU=0.08 m/s`、`tolPrecipRel=0.03`、至少 2 轮；
  Earth 280×140 用更强的 0.06 松弛在 89 轮收敛，560/280 不再靠网格变松判收敛。
- **风生 Stommel–Munk**：最终洋流由模拟的 1/7 月风场年均值计算应力旋度，
  `oceanMetrics.windForcing.source=final_simulated_jan_jul_wind_mean`；移除了
  1.5e8 经验 curl 缩放。`THERMAL_WIND_GAIN=0` 是**有意为零**：月核心
  `thermalWindGainMonthly=24` 已施加同一温度梯度，避免双计。
- **体积清理**：移除了未使用的两季谐波死代码。仓库不再提交通用示例 `.bin`
  生成物/输入或校准 zip；由 `tools/example_inputs.cjs` 从 `data/*.json` 按需重建
  输入，运行 Earth 流程会重新产出输出。

详细接口与限制见 [docs/MOUNTAINS_INTERFACE.md](docs/MOUNTAINS_INTERFACE.md) 和
[docs/HANDOFF_MOUNTAINS.md](docs/HANDOFF_MOUNTAINS.md)。

## 当前验证（2027-01-02，实测）

示例二进制不提交到仓库；先由校验过的参考 JSON 重建输入，再运行正式命令：

```powershell
node tools/example_inputs.cjs
$env:UUZ_SST_FLUX_DRIVEN='1'
$env:UUZ_MOUNTAINS='1'
node engine_cli.js --project examples/earth_280x140 --out examples/earth_280x140/climate_output
node tools/validate_mountains.cjs        # --run 也能自动重建输入并执行上条 Earth 命令
python tools/render_mountains_validation.py
```

当前验证 JSON：[reports/current/mountains_earth_280x140.json](reports/current/mountains_earth_280x140.json)

当前对比图：[docs/mountains_earth_validation.png](docs/mountains_earth_validation.png)
（副本 `reports/current/mountains_earth_validation.png`）

- 运行：exit 0，`elapsed_ms=121618`，`model_version=1.9.4-contract-integration`。
- `run_config`：`mountainsEnabled=true, sstFluxDriven=true, earthPreset=false`。
- 月耦合：9 轮 Anderson，最大残差 **0.07428 K < 0.1 K**，`converged=true`。
- 季风反馈：89 轮，`maxDeltaU=0.07673<0.08`、`maxDeltaPrecipRel=0.02974<0.03`、
  `iterations>=2`，严格阈值下 `converged=true`。辐射平衡 `converged=true`。
- 7 项账本全部 `passed=true`，最大月残差：

| 账本 | 最大绝对残差 |
|---|---:|
| PW `waterBudget` | 7.33e-7 mm |
| `soilBudget`（含雪融水） | 7.57e-6 mm |
| `snowBudget` | 6.65e-6 mm |
| `lakeBudget` | 0.02133 mm |
| `routingBudget` | 0.02332 mm |
| `saltBudget` | 16.38 PSU·mm |
| `sstEnergyBudget` | 3.01e-5 J/m² |

地球样本诊断（不是调参目标，也不是预测技巧证明；模型陆海掩膜、cos 纬度加权）：

- 年均温：模型 8.89 vs 观测 9.55 °C，bias −0.66，RMSE 6.30，r 0.938
- 年降水：模型 651.1 vs 观测 716.3 mm，bias −65.2，RMSE 1487.2，r 0.262
- 7 月降水：模型 58.9 vs 观测 69.1 mm，bias −10.2，r 0.095
- 地形降水年累计约 1.01e6 mm（网格求和，占总降水 3.65%）；雪、压力、拖曳指标均可在
  JSON 的 `mountainDiagnostics` 查看。

## 回归与重跑命令

```powershell
node tests/merge.test.cjs       # 39 passed
node tests/mountains.test.cjs   # 47 passed
node tests/cli.test.cjs         # 52 passed（动态重建 Earth 输入；含 explain/湖泊/进度/严格阈值）
node tests/api.test.cjs         # 39 passed
```

`package.json` 的 `npm test` 顺序运行以上四套；`npm run calibrate:mountains` 重算 ETOPO 拟合。

本轮还修复了两个实测发现的问题：

1. 强风下 PW 超过 220 mm 的数值上限时，原 `clamp` 会静默丢水；现在超限部分作为凝结降水
   进入水/土壤/雪账，合成风场压力测试对此有断言。
2. 海岸河流无限淡水会把混合层盐度打到近 0；现在用 20.1 PSU 的夹带上限限制施加的淡水，
   盐账本仍按实际施加量闭合；CLI 的导出河口 plume 则单独作为诊断后处理，不进账本。

## 仍未完成 / 禁止宣称

- **拖曳/阻塞系数尚未用独立山地风观测校准**。当前 `gravityWaveDragCoeff=2e-8`、
  `gravityWaveBlockingCoeffPerDay=0.0012` 是物理尺度初值，输出显式 `calibrated:false`。
  已验证方向、量级、零风/平地归零和预算闭合，不等于完成观测校准。
- **雪反照率是绑定真实 SWE 的诊断温度强迫，不是独立能量闭合的雪层模式**；
  雪储量、降雪/融雪质量账本与土壤/径流/湖泊反馈已闭合，但雪层能量闭合未完成。
- 次网格 `bands` 接口存在但尚未使用；当前仍用格点 elevation/flux 近似。
- uplift 与 `buildTerrain` 构造/侵蚀的更深整合未做。
- 560×280 按约定继续延后，未纳入当前验证；见
  [docs/experiments/560_DEFERRED.md](docs/experiments/560_DEFERRED.md)。
- 这是 2-D 月核心，不是完整 3-D GCM；候选物理的 Earth 指标不代表全气候技巧。

## 历史文档

旧阶段说明与旧验证图在 `docs/history/`、`reports/history/`；`reports/current/` 里旧的
`earth_280x140_monthly_hybrid.json`、`earth_validation_current.png` 等均不代表本版。
