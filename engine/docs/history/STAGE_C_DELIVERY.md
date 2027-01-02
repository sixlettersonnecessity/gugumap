# Geo Climate Studio 2-in-1 · C 阶段修正交付 + Earth 对比图

> C9 编辑体验、C10 产品功能/导出、C11 统计口径统一；随后运行 Earth 对比图。

## 启动

```bash
cd geo_climate_studio_2in1
node server.js --port 8765
# 打开 http://127.0.0.1:8765/
```

Windows 双击 `启动.cmd`；`--reset` 忽略已保存状态重建。

## C 阶段完成内容

### C9 编辑体验
- 拖动雕刻时显示局部笔刷预览与“预览 · 松开后重烘”提示；松开后进入 Worker 异步重烘；
- 任务取消/回滚、undo/redo、reset、280↔560 切换均已完成（Stage A）；
- 两级瓦片金字塔（560×280 / 1120×560）+ 约 110 条高分辨率 RK2 流线（Stage B）。

### C10 产品功能
- **Robinson 海报**：纯 JS 计算 1600×1000 罗宾逊投影（5° 表 + 牛顿逆映射），输出 `previews/poster_robinson.png`，含标题、经纬网、边框；
- **图例**：`previews/legend.png`（温度 / 降水 / 高程 / 柯本 30 类色带）；
- **前后差异图**：编辑/撤销/重做时保留上一步 DEM，生成 `previews/diff.png`（地形升降蓝/橙）；前端预览链接显示“地形前后差异”；
- **局部 24×24 细格预览/编辑**：双击地图调用 `/api/local`，弹窗显示局部 24×24 高程放大图，可直接“局部抬高/降低 ±200 m”并触发反向重烘；
- **矢量河道烘焙**：`rivers_editable.json` 在每次重烘时烘焙进四皮肤与海报（核心测试 341 个变化像素）；
- **导出**：
  - `/api/export/heightmap.png`：Azgaar 兼容灰度高度图（海洋=0，陆地 24–255）；
  - `/api/export/rivers.geojson`：可编辑河道 GeoJSON LineString FeatureCollection；
  - `/api/export/world.json`：world 存档（含 source/seed/preset/params/engineGrid/rivers/高分辨率 DEM base64）；
  - `/api/import`：world 存档导入 API（校验 schema/尺寸，入队重烘）；
- **预览链接**：四皮肤总览、各皮肤预览、Robinson 海报、图例、地形前后差异、三个导出链接。

### C11 统计口径统一
- `MAT_land_mean / MAP_land_mean / land_cells` 改为在**引擎网格**按 `cos(lat)` 面积加权陆地统计，与 anomaly-forge v1.8 一致；
- Peel 类别统计仍基于 1120×560 呈现网格的 12 个月映射场；
- stats 中增加 `stats_grid / stats_land_cells_engine / stats_land_cells_presentation`。

## Earth 对比图（Stage C）

- 直观图：`stageC-earth-validation.png`（1800×2000，已复制到项目 `docs/stageC-earth-validation.png` 与 `reports/stageC-earth-validation.png`）；
- 指标：`reports/stageC-earth-validation.json`；
- 测试网格：ETOPO 280×140 高程（与 v1.8 Earth 验证同一份）；观测 WorldClim 2.1 (1970–2000)、NCEP (1991–2020)、HadISST (1991–2020)。

核心指标：
- 年均温：偏差 **+0.27 °C**、RMSE **6.52 °C**、r **0.949**；
- 1 月 / 7 月：RMSE 8.28 / 4.66 °C，r 0.920 / 0.970；
- 季节振幅：偏差 −1.82 °C、RMSE 7.06 °C；
- 年降水：807 vs 750 mm（+57 mm）、RMSE 1017、r **0.470**、log r **0.447**；
- 7 月年化：876 vs 898 mm（−22）、r 0.392；7 月占比 r **0.490**、均值 0.60 vs 0.59；
- 风：U r **0.726**、V r **0.222**、风向 cos 0.563、风速 3.95 vs 3.63 m/s；
- SST：年均偏差 **−0.41 °C**、RMSE **2.58 °C**、r **0.968**；季节振幅 RMSE 2.33、r 0.795；
- 云量均值 0.28；辐射反馈平均 |ΔT| 0.058 °C。

## 验证

- `tests/merge.test.cjs`：**35 项全部通过**；
- `tests/api.test.cjs`：**37 项全部通过**；
- 合计 **72 项**；压缩包解压后独立复测通过；
- 首启动约 5–8 秒（含海报/图例/两级瓦片/流线）；280 Worker 重烘约 5–9 秒；560 约 13–17 秒（本机实测）。

## 已知仍有后续项

- 2240×1120 / 4096×2048 仅注册 Grid Registry，未实际烘焙；
- 洋流仍是参数化模型（海岸距离/风生环流 + 海深加权 + 上升流指数），不是完整 Stommel–Munk/Sverdrup 求解；
- 河道→淡水/盐度耦合尚未实现；
- 世界存档导入仅 API，前端暂无上传按钮；
- 云/辐射反馈为一次诊断→订正（`radFeedbackK=0.06`），不是完整迭代辐射平衡；
- 本地 24×24 弹窗编辑为局部高斯笔刷（±200 m），不是逐个子格手绘；
- 单轨混合降水的均值 +57 mm 与风速 3.95 vs 3.63 仍需继续标定。
