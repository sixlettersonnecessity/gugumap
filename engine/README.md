# uuz · Geo Climate Studio 2-in-1（P1 候选山脉物理版）

> 当前有效版本：`1.9.3-mountains-candidate`。这是**候选物理闭合版**，不是“山脉算法已校准完成”的声明。旧图、旧 JSON 只留作历史追溯。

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

详细接口与限制见 [docs/MOUNTAINS_INTERFACE.md](docs/MOUNTAINS_INTERFACE.md) 和
[docs/HANDOFF_MOUNTAINS.md](docs/HANDOFF_MOUNTAINS.md)。

## 当前验证（2027-01-02，实测）

正式命令：

```powershell
$env:UUZ_SST_FLUX_DRIVEN='1'
$env:UUZ_MOUNTAINS='1'
node engine_cli.js --project examples/earth_280x140 --out examples/earth_280x140/climate_output
node tools/validate_mountains.cjs
python tools/render_mountains_validation.py
```

当前验证 JSON：[reports/current/mountains_earth_280x140.json](reports/current/mountains_earth_280x140.json)

当前对比图：[docs/mountains_earth_validation.png](docs/mountains_earth_validation.png)
（副本 `reports/current/mountains_earth_validation.png`）

- 运行：exit 0，`elapsed_ms=89769`，`model_version=1.9.3-mountains-candidate`。
- `run_config`：`mountainsEnabled=true, sstFluxDriven=true, earthPreset=false`。
- 月耦合：8 轮 Anderson，最大残差 **0.09551 K < 0.1 K**，`converged=true`。
- 辐射平衡、季风反馈 `converged=true`。
- 7 项账本全部 `passed=true`，最大月残差：

| 账本 | 最大绝对残差 |
|---|---:|
| PW `waterBudget` | 7.86e-7 mm |
| `soilBudget`（含雪融水） | 7.54e-6 mm |
| `snowBudget` | 3.95e-6 mm |
| `lakeBudget` | 0.01956 mm |
| `routingBudget` | 0.02206 mm |
| `saltBudget` | 17.18 PSU·mm（相对残差 2.50e-10） |
| `sstEnergyBudget` | 2.98e-5 J/m² |

地球样本诊断（不是调参目标，也不是预测技巧证明；模型陆海掩膜、cos 纬度加权）：

- 年均温：模型 8.90 vs 观测 9.55 °C，bias −0.65，RMSE 6.31，r 0.938
- 年降水：模型 558.5 vs 观测 716.3 mm，bias −157.8，RMSE 1396.0，r 0.221
- 7 月降水：模型 51.1 vs 观测 69.1 mm，bias −18.0，r 0.072
- 地形降水年累计约 9.46e5 mm（网格求和，占总降水 3.58%）；雪、压力、拖曳指标均可在
  JSON 的 `mountainDiagnostics` 查看。

## 回归与重跑命令

```powershell
node tests/merge.test.cjs       # 39 passed
node tests/mountains.test.cjs   # 47 passed
node tests/cli.test.cjs         # 40 passed（原 29 项 + 新增 11 项山脉契约）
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
