# 微材质来源与署名（SOURCES）

本目录共 11 组无缝微材质（每组 albedo + micro_height）：

| 尺寸 | 组数 | 来源 | 许可 |
|---|---|---|---|
| 1024×1024 | 10 | EOX Sentinel-2 cloudless 2016 | CC BY 4.0 |
| 1024×1024 | 1 | Poly Haven / AmbientCG 开源材质 | CC0 1.0 |

## 一、卫星派生材质（CC BY 4.0）

**Sentinel-2 cloudless – https://s2maps.eu by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2016)**

- 数据源：EOX Sentinel-2 Cloudless 2016 WMTS 图层 s2cloudless_3857（免 API Key）
- 服务地址：https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg
- 许可协议：[Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/)
- 项目主页：https://s2maps.eu / https://cloudless.eox.at
- 说明：Sentinel-2 cloudless 2016 图层在 EOX 当前 WMTS 能力文档中的标识为 s2cloudless_3857。

### 修改说明（CC BY 4.0 要求注明）

- 从上述 WMTS 下载 3×3（新增组为 5×5）瓦片拼接后，裁切目标尺寸区域；
- 经半幅 offset 平移 + 非对称余弦羽化混合与对比度恢复，生成首尾零接缝、无镜像对称的可平铺纹理；
- 按材质用途做亮度/饱和度/色温分级（雪与洋底为专项着色；积雪对卫星源做重度平滑并叠加各向同性周期风雪纹，避免冰川蓝冰条纹）；农田拼布取自意大利翁布里亚真实卫星小块不规则田垄，叠加轻度冷暖色斑与田块尺度微高度；
- micro_height 由真实卫星影像亮度的中尺度细节派生，并叠加整数波数的各向同性周期纹理（首尾严格无缝），供 WebGL2 Height-Blend 与微法线使用。

### 新增 4 组（XUZHI-ART-POLISH-001 第二部分第 1 条）

- 诺曼底 / 卢瓦尔河谷碎田林篱：法国诺曼底犁谷小地块 + 树篱分割的碎田拼布；
- 托斯卡纳丘陵田地：意大利托斯卡纳缓丘葡萄园 / 橄榄园小块拼布；
- 川西林盘农区：成都平原林盘（树丛圆盘 + 稻田）肌理；
- 三组新增卫星材质均由 5×5 瓦片拼接后裁切 1024×1024，并施加半幅 offset + 非对称余弦羽化无缝混合与轻度冷暖色斑 / 中尺度微高度派生；
- 裁切窗口按“最小残余云量”确定性选取（2016 cloudless 合成在四川盆地仍残留云；中心窗口云量已低于阈值时保持居中裁切）。
- 川西林盘一组的采样点由建议的 (103.75°, 30.85°) 调整到 (103.65°, 30.70°)：原建议点位于成都城与龙泉山之间的国有林场 + 城市扩张带，非林盘农区。
- 原有 7 组（512×512，由 3×3 瓦片裁切）已统一上采样为 1024×1024 以便与新增组共用同一纹理尺寸；未重新下载卫星数据，仅做重采样。

## 二、开源材质（CC0）

**Poly Haven - farm_soil (https://polyhaven.com/a/farm_soil), CC0 1.0**

- 材质 ID：cc0_tilled_soil（开源 CC0 耕土 / 田垄瓦面）
- 许可协议：[CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/)
- 许可：CC0 1.0 Universal
- 彩色直链：https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/farm_soil/farm_soil_diff_1k.jpg
- 位移直链：https://dl.polyhaven.org/file/ph-assets/Textures/displacement/1k/farm_soil/farm_soil_disp_1k.jpg

### 修改说明（CC0 组）

- 取开源素材的 1K（1024×1024）彩色贴图与位移贴图各一张；
- 彩色贴图做轻度分级（gain / gamma / 饱和度 / 冷暖 tint / 对比度）以贴合地形材质色域；
- micro_height 由该开源位移贴图（Displacement）派生：R = 8-bit 高度，G/B = 微法线 xy（g*2-1），与既有材质通道约定一致；
- 全部分辨率统一为 1024×1024 并保持首尾无缝（自检：首尾行 / 列像素差中位数 < 12/255）。

## 材质清单

| 材质 ID | 说明 | 采样区域 (lon, lat) | WMTS zoom | 尺寸 | albedo | micro_height |
|---|---|---|---|---|---|---|
| plains_fertile | 温带冲积平原 / 草地 / 农田斑驳肌理 | (33.00°, 49.00°) | 11 | 1024 | plains_fertile_albedo.png | plains_fertile_micro_height.png |
| forest_canopy | 温润针阔叶森林深层微冠层肌理 | (-62.00°, -3.50°) | 12 | 1024 | forest_canopy_albedo.png | forest_canopy_micro_height.png |
| steppe_arid | 干旱草原 / 暖赭黄土与冲积砂砾 | (100.00°, 43.00°) | 11 | 1024 | steppe_arid_albedo.png | steppe_arid_micro_height.png |
| rock_alpine | 高山花岗岩峭壁 / 深凉灰褐碎石 | (7.66°, 45.98°) | 12 | 1024 | rock_alpine_albedo.png | rock_alpine_micro_height.png |
| snow_ice | 洁白积雪 / 微风雪纹 | (-73.50°, -49.50°) | 11 | 1024 | snow_ice_albedo.png | snow_ice_micro_height.png |
| ocean_bed | 深海沉积 / 玄武岩洋底微纹 | (-78.50°, 25.00°) | 11 | 1024 | ocean_bed_albedo.png | ocean_bed_micro_height.png |
| farmland_patchwork | 前现代欧亚古镇不规则农田拼布 | (12.30°, 43.00°) | 12 | 1024 | farmland_patchwork_albedo.png | farmland_patchwork_micro_height.png |
| normandy_hedgerow | 诺曼底 / 卢瓦尔河谷碎田林篱 | (-0.45°, 49.15°) | 12 | 1024 | normandy_hedgerow_albedo.png | normandy_hedgerow_micro_height.png |
| tuscany_hills | 托斯卡纳丘陵葡萄园 / 橄榄园碎块 | (11.35°, 43.30°) | 12 | 1024 | tuscany_hills_albedo.png | tuscany_hills_micro_height.png |
| cc0_tilled_soil | 开源 CC0 耕土 / 田垄瓦面 | —（开源素材，无地理采样） | None | 1024 | cc0_tilled_soil_albedo.png | cc0_tilled_soil_micro_height.png |
| sichuan_linpan | 川西林盘 / 成都平原林盘农区 | (103.65°, 30.70°) | 12 | 1024 | sichuan_linpan_albedo.png | sichuan_linpan_micro_height.png |

## 手动素材兜底

若外网下载失败，可将任意干净的真实摄影样本保存为 scripts/materials_raw/<材质ID>.png（或 .jpg/.webp），然后运行 python scripts/prepare_materials.py --from-raw 重新生成。

生成脚本：scripts/prepare_materials.py（原有 7 组）、scripts/prepare_polish_materials.py（新增 4 组 1024×1024）、scripts/prepare_art_polish_library.py（整库 1024 统一 + CC0 耕土位移混合）；重跑命令：python scripts/prepare_polish_materials.py（可加 --proxy http://127.0.0.1:7890），随后 python scripts/prepare_art_polish_library.py。
