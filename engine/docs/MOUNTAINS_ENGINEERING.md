# 山脉生成工程记录（交接用）

## 目的
山脉生成是世界生成的一部分：先生成 elevation/uplift，再走现有的 elevation → landFraction → generateWorldFromElevation → monthly_core → hydrology 路径。
**不是**在粗气候图上直接叠“地形降水修正”。

## 陆地—海洋与气候原则
- 地形、海洋 mask、海岸线、坡度、河流与湖泊随世界变化。
- 其余大气/海洋/恒星参数目前沿用 Earth-like 默认，并须标注为默认值。
- Earth 的 Trenberth Qflux、MLD、HadISST/CMAP、CERES/OAFlux 只能用于 Earth preset 的校准/验证，不能作为其他世界的固定输入。
- 底层逻辑：<docs/PRINCIPLES.md>。

## 山脉布局设定
山脉用山带（belt）而不是随机格点：
```text
mountainBelt = {
  ridgeLine: [[lon,lat], ...],
  widthKm, peakHeightM, asymmetry, plateauFraction,
  age, erosionRate, gaps[]
}
```
生成规则：
1. 构造背景：汇聚边界→山弧；大陆碰撞→高原；俯冲→窄线状弧；裂谷肩/热点→断块山/火山链；
2. 沿脊线 `taper(s)` × 横向剖面 `crossProfile(n)`；
3. 多主脊/次脊叠加以分形噪声，振幅随离脊距离衰减；
4. 侵蚀、山口、迎风/背风不对称、可选高原平台；
5. 输出 elevation 以及 ridgeDistance、slope/aspect、elevation bands 等辅助场。

## 现有真实地球山脉数据
已录入：`data/earth_mountains/`
- `etopo2022_30s_subset.csv`
- `wc2.1_10m_elev.zip`
- `manifest.json`

用途：仅用于校准山带宽度—高度、坡度/高原面积/迎风背风统计；不可直接复用为 Earth 以外世界的地形场。

## 接入状态（2027-01-02，候选物理版）
- [x] 设计记录与真实 Earth elevation 数据落盘
- [x] 新增 `engine/mountain_arrangement.js` 山带剖面/噪声/山带叠加函数（可选项）
- [ ] 将 mountain belts 的 uplift 与现有 `buildTerrain` 构造/侵蚀更深整合（下一步）
- [x] 用 ETOPO 统计拟合山带半宽—峰高、坡度形状与高原比例；见
  `tools/calibrate_mountains.cjs` 与 `data/earth_mountains/earth_mountain_belt_fit.json`
- [x] 次网格/格点尺度山地参数化：逐格 8 层 sigma 压力柱、世界重力/湿度相关
  干湿绝热递减、质量闭合水汽通量地形降水、背风凝结抑制、Froude 拖曳
- [x] 旧 `oroP` 已替换为从 PW 扣除同一笔水量的 `orographicPrecipitationAmount`；
  PW/土壤/雪/湖/路由/盐/SST 七项预算在 Earth 候选运行与小尺度合成世界均闭合
- [x] 把雪从“诊断冷却”升级为宿主内的 mm SWE 状态：降雪分配、度日融雪、
  土壤/径流/湖泊入账、反照率温度反馈和 warm-state 跨迭代记忆
- [ ] 拖曳/阻塞系数没有独立山地风观测校准；当前是物理尺度初值，输出显式
  `calibrated:false`
- [ ] 雪层能量平衡仍是诊断温度强迫，不是独立能量闭合的雪模式（但储库和质量闭合）

## 交接注意
- 当前默认 `generateWorld` 不强行加入随机山带；只有 `userParams.mountains` 显式提供时才调用 mountain_arrangement。Earth elevation 输入路径不受影响。
- 后续做次网格山地算法时，不要将孤立山地修正直接叠加到已经闭合的水账本中；必须从 PW 水汽消耗并汇总到土壤/径流/湖泊，并调整气压柱对高程的响应。
- 当前质量闭合地形降水/背风抑制默认生效并已替代旧 `oroP`；`UUZ_MOUNTAINS=1`
  再开启递减、雪反照率/储量反馈、逐格压力柱与拖曳。默认关闭的是后一组反馈，
  不要再写“山脉代码是 no-op”或“`oroP` 仍是旧式”的过时表述。
- 约束条件：`normalize/clamp` 不得静默丢水。E2E 合成回归发现 >220mm PW 上限
  截断会造成约 3mm/月泄漏，现已把超限部分作为凝结降水并记入水/土壤/雪账。
