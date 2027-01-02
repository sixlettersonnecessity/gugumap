# uuz 侧第一阶段开发任务书：通用物理气候、洋流与水文耦合核心引擎

**任务编号：** UUZ-ENGINE-P1-001  
**协作定位：** 物理气候与海洋计算核心组（**uuz**）  
**对接契约：** 严格遵守《联合数据接口协议 v1.0》（`GEO-CONTRACT-001`）  
**联调伙伴：** **须知**（负责 16K 交互前端、手绘地形/河流及高精度瓦片渲染）

---

## 一、背景与审计基线清理（Must Fix First）

前期源码联审已明确现版 `geo_climate_studio_2in1` 存在以下影响通用化的硬伤，须在本阶段优先消除：

1. **剥离受损演示壳，输出标准无头计算引擎：**
   - 主编辑器前端已由 **须知** 侧统一承接；请将 `engine/model.js` 抽离为纯计算内核，按协议提供标准无头命令：`node engine_cli.js --project <dir> --out <dir>/climate_output`（及可选 `/api/physics/solve`）。
   - *(附带修复原包 `web/index.html:641-642` 重复 `function draw() {` 语法错，确保原包自身测试健康。)*
2. **修复降水双重缩放 BUG 并移除地球过拟合回归硬编码：**
   - 当前 `simulatePrecipitation()` 乘 `0.95` 后，P0 代码（`2236` 行）又乘固定 `0.928676`，导致 Earth 实际 `MAP_land_mean` 跌至 `696.6 mm`（与报告 `750.21 mm` 不符）；
   - **必须删除 `engine/model.js:2212-2259` 硬编码的 8 因子地球 WorldClim 回归系数（`p0Coef / p0Mu / p0Sd / 0.9287 / p0JulGain=1.06`）**——通用地理编辑器必须能真实模拟任意轮廓的架空大陆与行星参数，绝不能用地球回归系数硬拉架空世界数据。
3. **打破 `2:1` 固定网格硬编码 & 清理死代码/空转算力：**
   - 将 `engine/model.js` 模块级全局 `W / H / N / GEO` 改为依据 `project.json` 动态实例化（支持非 `2:1` 网格，正确按纬度网格算 `cos(lat)` 与单元面积）；
   - 删除无调用的死代码 `computeCurrents()`（880-975 行），以及每次空算 61 万子格却无人读取的 `autoRefineAbrupt()`。
4. **同步文档与地球验证基线诚实口径：**
   - 修正 `README.md` 与 `third_party/` 中前后自相矛盾的旧描述（如“42+42=81”实为 42+39=81、单轨/双轨、未收敛状态等）；禁止不同阶段验证 JSON/PNG 复用同一文件。

---

## 二、物理内核实质升级（从“2季统计近似”升级为“通用真物理”）

1. **真 12 个月大气与水汽平流循环：**
   - 替换当前仅跑 7 月、1 月再做余弦谐波重构的近似方案，真正逐月积分计算海陆热力滞后、蒸发、水汽平流、地形迎风坡抬升与背风雨影降水，输出真实的 12 个月栅格（`temp_monthly_c.bin`、`precip_monthly_mm.bin`、`wind_u/v_monthly.bin`）。
2. **季风湿反馈真收敛 + 完整经向环流（V 风提升）：**
   - 修复当前 `monsoonFeedback` 固定跑 2 轮即退出的不收敛问题（实测 `converged: false, maxDeltaU=1.744 m/s`），调整松弛/迭代判据直到真正收敛（`converged: true` 并如实写进 `climate_meta.json`）；
   - 恢复 `THERMAL_WIND_GAIN` 热力风效应并补齐 Hadley/Ferrel 经向环流质量守恒与季风槽经向分量，提升真实地球风场 V 分量相关性（当前仅 `0.276`）。
3. **100% 纯正 Stommel–Munk 洋流核心 + 许可合规：**
   - 修复当前 `solveStommelMunk()` 中 `wv` 恒为 0、curl 盲目按 `maxCurl` 归一丧失量级的问题：传入真实 2D 月风应力（`u, v` 齐全）与按行星半径/自转缩放的物理 `β` 项；
   - 结合 `dem_engine.bin` 真实海深与温和浅海底摩擦（如 `r_eff = r0 * clamp((2000/H)^0.4, 1, 4)`）**彻底替代源自 `PolyForm Noncommercial` 的 `computeCurrentsCoastal()` 65% 混合**，保留并输出表层洋流与沿岸上升流 `upwelling.bin`（陆地速度严格 `0.0`）。
4. **“矢量河道 → 真水文反馈”闭环（核心新增！）：**
   - 读取 `rivers.geojson`（**须知**侧传入的手绘与自动河网）及 `water_lakes.geojson`；
   - 将矢量河道按 `tier`（1/2/3）与 `width_scale` 光栅化到引擎网格，使其**真实参与地表径流、局地土壤湿度（`soil_moisture.bin`）、蒸发增湿，以及入海口淡水盐度羽流（`salinity_psu.bin`）**；
   - 若同时保留引擎内部自动河网计算（`computeRivers`），请升级为 Priority-Flood 填洼 + D8（支持内陆湖泊与内流盆地）。
5. **保留并适配优质原有模块：**
   - 保留 `slabOcean()` 变混合层（15–75 m）+ 短波穿透、`finishWorld()` 辐射迭代闭合、`land_fraction_engine.bin` 混合海岸海陆守恒处理（陆地永不取海温），以及 `explainCell()` 物理解释逻辑。

---

## 三、验证、测试与交付标准

1. **纯物理地球风洞基准测试：**
   - 在完全不含任何地球回归补丁的前提下，用 `earth-560x280.json` 跑通完整验证，生成全新、真实对应的 `earth_physics_validation.json` 与对比图（诚实汇报纯物理模型对 NCEP / HadISST / WorldClim 的 `MAT / MAP / Wind U&V / SST` 实测相关度与误差）。
2. **自动化测试（全部通过）：**
   - `engine_cli.js` 在 `280×140` / `560×280` 网格上稳定运行并原子输出全部符合 `Contract v1.0` 的 `.bin` 与 `climate_meta.json`；
   - 硬断言：`monsoonFeedback.converged === true`、`radiativeBalance.converged === true`、纯陆地 `ocean_u/v == 0` 且 `sst/salinity` 为 `NaN`、非 `2:1` 网格输入运行正常；
   - **水文耦合验证：** 向同一干旱地形输入一条横穿内陆的 `tier=1` `rivers.geojson` 前后对比，输出 `soil_moisture.bin` 沿河显著上升且河口 `salinity_psu.bin` 明显下降。
3. **交付：** 更新后的无头计算源码、CLI 测试脚本、与 **须知** 侧联调用的 Earth 与架空示例 `climate_output/` 数据包。