# 微材质来源与署名（SOURCES）

本目录的 7 组无缝微材质（每组 albedo + micro_height，512×512）来源于：

**Sentinel-2 cloudless – https://s2maps.eu by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2016)**

- 数据源：EOX Sentinel-2 Cloudless 2016 WMTS 图层 s2cloudless_3857（免 API Key）
- 服务地址：https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg
- 许可协议：[Creative Commons Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/)
- 项目主页：https://s2maps.eu / https://cloudless.eox.at
- 说明：Sentinel-2 cloudless 2016 图层在 EOX 当前 WMTS 能力文档中的标识为 s2cloudless_3857。

## 修改说明（CC BY 4.0 要求注明）

- 从上述 WMTS 下载 3×3 瓦片拼接后，裁切 512×512 区域；
- 经半幅 offset 平移 + 非对称余弦羽化混合与对比度恢复，生成首尾零接缝、无镜像对称的可平铺纹理；
- 按材质用途做亮度/饱和度/色温分级（雪与洋底为专项着色；积雪对卫星源做重度平滑并叠加各向同性周期风雪纹，避免冰川蓝冰条纹）；农田拼布取自意大利翁布里亚真实卫星小块不规则田垄，叠加轻度冷暖色斑与田块尺度微高度；
- micro_height 由真实卫星影像亮度的中尺度细节派生，并叠加整数波数的各向同性周期纹理（首尾严格无缝），供 WebGL2 Height-Blend 与微法线使用。

## 材质清单

| 材质 ID | 说明 | 采样区域 (lon, lat) | WMTS zoom | albedo | micro_height |
|---|---|---|---|---|---|
| plains_fertile | 温带冲积平原 / 草地 / 农田斑驳肌理 | (33.0°, 49.0°) | 11 | plains_fertile_albedo.png | plains_fertile_micro_height.png |
| forest_canopy | 温润针阔叶森林深层微冠层肌理 | (-62.0°, -3.5°) | 12 | forest_canopy_albedo.png | forest_canopy_micro_height.png |
| steppe_arid | 干旱草原 / 暖赭黄土与冲积砂砾 | (100.0°, 43.0°) | 11 | steppe_arid_albedo.png | steppe_arid_micro_height.png |
| rock_alpine | 高山花岗岩峭壁 / 深凉灰褐碎石 | (7.7°, 46.0°) | 12 | rock_alpine_albedo.png | rock_alpine_micro_height.png |
| snow_ice | 洁白积雪 / 微风雪纹 | (-73.5°, -49.5°) | 11 | snow_ice_albedo.png | snow_ice_micro_height.png |
| ocean_bed | 深海沉积 / 玄武岩洋底微纹 | (-78.5°, 25.0°) | 11 | ocean_bed_albedo.png | ocean_bed_micro_height.png |
| farmland_patchwork | 前现代欧亚古镇不规则农田拼布 | (12.3°, 43.0°) | 12 | farmland_patchwork_albedo.png | farmland_patchwork_micro_height.png |

## 手动素材兜底

若外网下载失败，可将任意干净的真实摄影样本保存为 scripts/materials_raw/<材质ID>.png（或 .jpg/.webp），然后运行 python scripts/prepare_materials.py --from-raw 重新生成。

生成脚本：scripts/prepare_materials.py；重跑命令：python scripts/prepare_materials.py（可加 --proxy http://127.0.0.1:7890）。
