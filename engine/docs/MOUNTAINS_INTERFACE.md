# 山脉算法框架接口（候选物理版）

本文件描述 2027-01-02 实际接入的候选实现。**候选不等于已校准**：天气/气候物理
参数化已可运行并做到质量闭合，但拖曳系数仍未对照山地风观测独立校准。

## 两类数据不能混

- **Earth 校准样本**：`data/earth_mountains/`（ETOPO/WorldClim）、`data/earth-280x140-1991-2020.json`、`data/earth-560x280.json` 的 elevation；只能用于校准/验证。
- **通用世界地形**：`world.elev` / `world.ocean` / `mountain_arrangement.js` 山带生成结果；其他世界必须由这些世界状态驱动。
- `tools/calibrate_mountains.cjs` 只从 ETOPO 抽取宽度—峰高—坡度参数并写入
  `data/earth_mountains/earth_mountain_belt_fit.json`，不会把 Earth 高程场复制到其他世界。

## 1. `engine/mountain_arrangement.js`

- `applyMountainBelts(elev, W, H, belts, options)` → 修改后的 elevation。
- `belts[i]` 给 `ridgeLine` 即可；以下几何量未给出时使用 ETOPO 拟合默认值：
  `peakHeightM`（总样本峰高 p50）、`widthKm`（半宽，由 `ln(halfWidth)=a+b·ln(peak)`
  回归得到）、`plateauFraction`、`profileExponent`。
- 显式 `widthKm/peakHeightM/plateauFraction/profileExponent` 始终优先。
- `calibratedWidthKm(peak, calibration)` / `resolveBelt(belt, calibration)` /
  `describeBelts(belts, calibration)` 暴露拟合值与解析值，可做独立单测。
- 当前拟合：41 条合格 ETOPO 高地连通域，排除 |lat|≥60° 的极地冰盖，
  `corr(log peak, log halfWidth)=0.62`；默认 peak=1810 m、half-width≈65.4 km、
  plateauFraction≈0.156、profileExponent≈0.401。数值以拟合 JSON 为准。

## 2. `engine/mountain_scheme.js`

### 几何与压力

`buildMountainGeometry(world, opts)` 返回
`elevation, ocean, landFraction, bands, ridgeDistance, slopeX/Y, mountainMask, surfacePressurePa, seaLevelPressurePa, atmosphereScaleHeightM, earthCalibration`。

- `surfacePressurePa = p0·exp(-max(0,z)/H)`；
  `p0=101325 Pa × params.pressure`，`H=R_air·T_mean/(g0·gravity)`。
- 8 层 SBM 的 `columnPressureProfile(p_surface)` 使用 sigma 压力网格，
  底边界等于 `p_surface`；`makePressureState(N, surfacePressurePa)` 为每格列
  构造 `p/ph/dp` 数组。`sbmGridStep(..., pressureState)` 的最后一个可选参数
  接收该状态；未提供时仍使用历史参考 `PLEV/PHLEV/DPLEV`。
- 参考压力 101325 Pa 下 sigma 网格精确复现原 `PLEV/PHLEV/DPLEV`。

### 水汽通量地形降水 + 雨影（始终启用，替换旧 `oroP`）

- `orographicPrecipitationAmount(geometry,i,PW,u,v,Tc,isOcean,dtDays,params)`
  返回该子步的 mm：
  - 上升速度 `lift = max(0, u·grad z)`（m/s）；
  - 水汽通量 `PW·lift`（kg m⁻¹ s⁻¹）除以绝热饱和水汽尺度高度
    `H_oro = R_v T²/(L_v Γ_m)`，乘以无量纲效率并指数消耗 PW；
  - 因此量严格小于等于可用 PW，静风/背风坡直接为 0，且无独立“加倍降水”项。
- 宿主 `monthly_core` **每个水汽子步**调用此函数，把实际 `oroAmount`
  从 PW 中扣除并计入同一 `precipMonthly`，再进入土壤/雪/径流账本。
- `rainShadowFactor(...)` 只对下沉流降低大尺度凝结效率；**不销毁 PW**，
  被抑制水汽保留并随平流/蒸发继续循环。背风抑制量仅作诊断，不是降水。
- 向后兼容的 `orographicRate(...)` 现在返回同一闭合的 mm/day，不再是旧的
  `upslope*PW*0.11` 独立经验项。`params.oroScale=0` 可关闭地形降水。

### 热力、拖曳与雪（由 `params.mountainsEnabled` 或 CLI `UUZ_MOUNTAINS=1` 开关）

- `lapseRates(TK,q,params)` 用世界的 `gravity/cp/airGasConstant/meanAtmosphereTemperatureK`
  计算干绝热与湿绝热递减率；`stepMountainPhysics.dT_lapse` 只把
  `mountainLapseFraction` 指定比例的湿绝热冷却加到网格温度（避免与
  `engine/model.js` 基础环境递减率重复计算）。
- `gravityWaveDrag(...)` 用局部 Froude 数 `Fr=U/(N h)` 和浮力频率 N：
  低 Fr 为阻塞项，饱和波幅 `min(h,U/N)` 为重力波项；给出月风速衰减比例。
  系数 `gravityWaveDragCoeff=2e-8`、`gravityWaveBlockingCoeffPerDay=0.0012`
  是物理尺度初值，`calibrated:false`。`dMomentumU/V` 是 m/s 月增量。
- 雪物理状态以 **mm SWE** 存在宿主 `snowStorage`，并通过 `warmState.snowStorage`
  跨外层耦合迭代/暖启动保存：
  - `snowFractionAt(Tc)`：4°C→0°C 线性混相，降雪进雪仓、降雨进土壤；
  - `snowMeltPotential(storage,Tc,dtDays)`：3.5 mm/day/K 度日融化，
    不超过雪储量；融水进土壤，超出田间持水量进 runoff；
  - `snowCoverFromStorage(storage)`：1-exp(-SWE/20mm) 得到反照率覆盖；
    `stepMountainPhysics` 给出 `dT_albedo=-1.2K·cover` 并计入 dT_lapse，
    温度降低反过来影响后续降雪/融化，形成储库反馈。
- `stepMountainPhysics` 仅在 `mountainsEnabled:true` 时改变热力/拖曳/云；
  `dP_orographic` 与 `dPW` 仍严格反号，`dq_rainShadow=-dP·g/p_surface`。
  `dSnow` 是传入 `inputFields.precip` 时的降雪减融雪诊断（mm/次调用）；
  宿主实际融雪/降雪按子步记账，输出见下。

### 返回的月度诊断（宿主写入 `climate_meta.json.diagnostics`）

- `waterBudget`：增加 `orographicMonthlyPrecipMm`、`orographicSinkEqualsPrecip:true`，
  月度残差为全网格平均 mm；超 220 mm PW 数值上限的部分现在作为凝结降水记账。
- `soilBudget`：`Δsoil·180mm + evap − precip + snowfall − snowmelt + runoff + baseflow = 0`。
- `snowBudget`：`Δsnow − snowfall + snowmelt = 0`（mm，陆地格点月均）。
- `lakeBudget/routingBudget/saltBudget/sstEnergyBudget`：沿用原有实测闭合口径；
  盐度混合层使用 20.1 PSU 夹带的数值下限，盐账本用实际施加的淡水。
- `mountains`：`enabled/calibrated`、`orographic` 年总量与占比、`pressure`
  （逐格表面气压、SBM 顶/底压力范围）、`snow`（年降雪/融雪/峰值 SWE/平均覆盖）、
  `drag`（平均/最大月衰减、未校准标记）。
- CLI 额外写出 `snow_water_equivalent_mm.bin`（12×H×W，海洋为 0）。

## 3. 默认与开关

- **`UUZ_MOUNTAINS` 默认关闭**；设 `1` 才开启热力递减/雪反照率/雪储库/逐格压力柱/拖曳。
- 质量闭合的地形降水与背风抑制替换旧 `oroP`，在默认与开启模式都生效；
  这样可以先单独验证水量闭合，再开启余下山脉反馈。
- Earth 当前验证命令：
  `UUZ_SST_FLUX_DRIVEN=1 UUZ_MOUNTAINS=1 node engine_cli.js --project examples/earth_280x140 --out examples/earth_280x140/climate_output`

## 3.1 与须知侧联调接口（1.9.4）

- `engine/explain_reader.js`：`readExplain(projectDir,outDir,lon,lat)` 仅从已有
  `climate_output` + `project.json`/`dem_engine.bin` 构造点查询结果，不构建 world、
  不调用月度模拟、不写任何文件。`engine_cli.js` 支持
  `--explain --lon <x> --lat <y>` 和 `--explain <lon>,<lat>`；缺输出时打印
  `{"available":false,"reason":"climate_output_missing",...}` 并退出 0。
  正常结果含 `annual_temp_c,coldest_month_c,hottest_month_c,annual_precip_mm,
  winter_wind,summer_wind,ocean_distance_note,rain_shadow,soil_moisture,explanation`。
- `engine_cli.js` 全量模式的进度：stdout `PROGRESS n%`；若设 `GEO_EDITOR_PROGRESS`，
  同时写 JSONL `{stage,percent,message}`，由主耦合月循环、输出阶段驱动至 100%。
  `--explain` 不打印进度，不触碰输出。
- `water_lakes.geojson` 在 CLI 解析 Polygon/MultiPolygon（含孔洞）为布尔掩膜，传入
  `generateWorldFromElevation(...,lakeMask)`。湖泊格覆盖 DEM 海平面判定：elevation
  至少 1m 的陆面物理、`world.ocean=0`、`world.lakeMask=1`；由此纯湖格 SST/盐度 NaN、
  洋流 0，不进入盐度混合层。`hydrology.buildDrainage(...,lakeMask)` 将其标记为湖泊，
  由月度 lakeStorage 参与路由/湖泊预算。
- `model.js` 季风收敛阈值固定为 `tolU=0.08`、`tolPrecipRel=0.03` 且至少 2 轮，
  `monsoonFeedback.history` 保留每轮残差。`THERMAL_WIND_GAIN=0` 是有意：
  `monthly_core` 的 `thermalWindGainMonthly=24` 已对同一温度梯度施加风异常。
- `computeOceanCurrentsSM(...,windU,windV)` 在季风结束后以模拟的1/7月年均风场
  重算 Stommel–Munk 输出洋流；curl 按 `ρw·Hmix` 转物理量纲，不再使用 1.5e8 经验缩放。

## 4. 仍不能宣称的部分

- 拖曳/阻塞系数未经独立山地风观测校准，只完成方向、量级、质量/能量预算回归。
- 雪反照率是绑定真实 SWE 的诊断温度强迫，不是完整的雪层能量平衡；但已进入
  土壤/径流/湖泊储库链并按预算闭合。
- 次网格地形高度分布仍由格点 elevation 近似（`bands` 接口存在但当前未用）。
- 风生洋流是在温度/降水反馈后单向重算，并未再把新的洋流温度效应迭代回整场
  （输出洋流已由真实模拟风驱动；不是全耦合海洋环流的完整不动点）。
- 560×280 仍延后，见 `docs/experiments/560_DEFERRED.md`。
