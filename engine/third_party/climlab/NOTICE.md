# climlab (MIT) — 使用说明（当前版核对）

本项目参考了 climlab 0.9.2 的公式/结构（未包含 climlab 源码、Python 运行时或编译扩展）：

- `radiation/transmissivity.py` / `radiation/greygas.py`：辐射通量/发射框架；
- `radiation/aplusbt.py` / `radiation/boltzmann.py`：线性长波 `OLR = A + B·T`；
- `radiation/water_vapor.py` + `utils/thermo.py`：饱和比湿/水汽；
- `convection/simplified_betts_miller.py`：Betts–Miller 参数参考；
- `surface/turbulent.py`：块体感热/潜热；
- `process/limiter.py` / `process/implicit.py`：限幅/阻尼思想。

## 当前代码状态（2027-01-01）

- `engine/model.js` 已实现 RH 三层云量诊断 + AplusBT 风格 OLR / 短波净通量诊断（`world.radiation`）；
- 云量/辐射**不再只是诊断**：`finishWorld()` 已有迭代辐射-对流反馈（`radiativeBalance.iterations / maxResidual / converged`）；`engine/monthly_core.js` 的逐月主耦合循环会以云辐射异常反哺温度/SST，再重新计算风、蒸发、PW 和降水；
- 尚未实现 climlab 的完整 RRTMG/CAM3 多波段辐射；不声称与 climlab 数值逐项一致；
- JS 重写，不包含 climlab 源码、Python 运行时或编译扩展。

原项目：climlab 0.9.2，作者 Brian E. J. Rose（MIT，见本目录 `LICENSE`）。保留原始版权与许可声明。
