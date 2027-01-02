# 通用地理 / 气候 / 水文编辑器 · 联合数据接口协议（Contract v1.0）

**文档编号：** GEO-CONTRACT-001  
**协议版本：** v1.0  
**制定日期：** 2026-12-31  
**适用双方：** **须知**（16K 交互前端、地形生成与渲染管线） ↔ **uuz**（通用物理气候与海洋核心引擎）  

---

## 一、总体边界与协作模式

1. **职责边界：**
   - **须知**：负责 16K 地形创作、手绘雕刻/河道编辑、矢量湖泊与水系预处理、高分辨率瓦片金字塔渲染（仿卫星/分层设色/白模/柯本气候中文图例）、AI/光追接口、罗宾逊海报导出，以及人工局部气候覆写（`climate_overrides.json`）。
   - **uuz**：负责无前端依赖的纯物理大气、水文、洋流与海洋混合层计算核心，接收标准工程高程与矢量河网，输出 12 个月物理气候与海洋流场。
2. **解耦原则：** 双方不相互修改对方内部私有源码，通过统一的标准工程目录 `projects/<project_name>/` 交换数据；核心物理场全部采用 **IEEE-754 小端序 `Float32Array`（`.bin`）+ `JSON / GeoJSON`**（Python NumPy 与 Node.js Float32Array 均可毫秒级零依赖直读）。

---

## 二、空间坐标与通用物理约定

1. **投影与数组排布：**
   - 统一采用 **等距圆柱投影（Equirectangular）**。
   - 二维栅格按行优先展平：`index = y * width + x`（三维月序列按 `[m][y][x]` 展平，`m = 0..11` 对应 1 月～12 月）。
   - 行序：**自北向南**（`y = 0` 为 `+90°N` 顶边，`y = height - 1` 为 `-90°S` 底边）。
   - 列序：**自西向东**（`x = 0` 为 `-180°W` 左边，`x = width - 1` 为 `+180°E` 右边），东西经周期无缝连通。
2. **网格尺寸开放（禁止写死 2:1）：**
   - 引擎与呈现网格不再强制锁定 `2:1`（同时支持 `16384×8192`、`16384×7168`、`560×280`、`560×245` 等任意合理宽高比），以 `project.json` 显式声明为准。
3. **物理计量单位：**
   - 高程：`米 (m)`（陆地 `> 0.0`，海域/水体 `<= 0.0`）
   - 气温 / 海温：`°C`
   - 降水 / 径流：`mm/month` 或 `mm/year`
   - 风速 / 洋流速度：`m/s`（`u` 向东为正，`v` 向北为正）
   - 海水盐度：`PSU`
   - 空值约定：纯陆地格的海洋专属场（如 `sst`、`salinity`）严格写入 `NaN`，**严禁写 `0`**。

---

## 三、目录与标准文件规范（`projects/<project_name>/`）

    projects/<project_name>/
    ├── project.json                  # 工程清单、网格规格与行星参数（须知写，uuz读）
    ├── dem_highres.bin               # 高分辨率工作高程 float32_le（须知维护）
    ├── dem_engine.bin                # 引擎网格面积加权高程 float32_le（须知写，uuz读）
    ├── land_fraction_engine.bin      # 引擎网格陆地面积占比 0~1 float32_le（须知写，uuz读）
    ├── rivers.geojson                # 可编辑矢量河网（须知写，uuz读并耦合水文）
    ├── water_lakes.geojson           # 内陆真湖泊多边形（须知写，uuz区分湖/海）
    ├── climate_overrides.json        # GM/用户手动气候覆写（仅须知读写，uuz禁止触碰）
    └── climate_output/               # uuz计算输出目录（uuz写，须知只读并降尺度）
        ├── climate_meta.json
        ├── temp_monthly_c.bin
        ├── precip_monthly_mm.bin
        ├── sst_monthly_c.bin
        ├── wind_u_monthly.bin
        ├── wind_v_monthly.bin
        ├── ocean_u.bin
        ├── ocean_v.bin
        ├── upwelling.bin
        ├── salinity_psu.bin
        ├── soil_moisture.bin
        └── cloud_cover.bin

---

## 四、须知侧输出 → uuz 侧输入规范

### 4.1 `project.json`

    {
      "schema_version": "geoeditor-project-v1.0",
      "project_name": "gross_world",
      "bounds_deg": [-180.0, 180.0, -90.0, 90.0],
      "sea_level_m": 0.0,
      "planet_params": {
        "radius_km": 6371.0,
        "gravity_g": 1.0,
        "axial_tilt_deg": 23.5,
        "insolation_scale": 1.0,
        "rotation_rate": 1.0,
        "surface_pressure_atm": 1.0,
        "greenhouse_scale": 1.0,
        "retrograde": false,
        "tidal_locked": false,
        "monsoon_strength": 1.0,
        "current_strength": 1.0
      },
      "grids": {
        "highres": { "width": 16384, "height": 7168, "dem_path": "dem_highres.bin", "dtype": "float32_le" },
        "engine":  { "width": 560,   "height": 245,  "dem_path": "dem_engine.bin", "land_fraction_path": "land_fraction_engine.bin", "dtype": "float32_le" }
      },
      "inputs": {
        "rivers_path": "rivers.geojson",
        "lakes_path": "water_lakes.geojson"
      }
    }

### 4.2 栅格与矢量输入
1. `dem_engine.bin`：长度 `engine.width * engine.height` 的 `float32_le`，保留真实海底负深度（如 `-4000`）与陆地正海拔。
2. `land_fraction_engine.bin`：同尺寸 `float32_le`，值域 `[0.0, 1.0]`，用于混合海岸格海陆守恒处理。
3. `rivers.geojson`：标准 GeoJSON `FeatureCollection`（`LineString`），每条要素 `properties` 必须包含：
   - `river_id` (string)、`name` (string)、`tier` (`1`=主干大江 / `2`=一级支流 / `3`=细溪)、`width_scale` (float)、`source_type` (`"auto_d8" | "manual"`)。
4. `water_lakes.geojson`：标准 GeoJSON `Polygon / MultiPolygon`，标记内陆淡水湖（避免引擎将内陆大湖误当含盐大洋）。

---

## 五、uuz 侧调用方式与输出规范

### 5.1 标准无头调用接口
uuz 侧提供标准命令行入口（同时可选提供本地 HTTP `POST /api/physics/solve`）：

    node engine_cli.js --project <project_dir> --out <project_dir>/climate_output

**写入安全：** 所有输出文件必须先写临时文件再原子重命名（`tmp + rename`），防止须知侧读到半截文件。

### 5.2 `climate_output/climate_meta.json`

    {
      "schema_version": "geoeditor-climate-output-v1.0",
      "engine_grid": { "width": 560, "height": 245 },
      "months": 12,
      "elapsed_ms": 8420,
      "diagnostics": {
        "radiativeBalance": { "iterations": 3, "maxResidualK": 0.00001, "converged": true },
        "monsoonFeedback":  { "iterations": 4, "maxDeltaU": 0.03, "maxDeltaPrecip": 0.008, "converged": true },
        "oceanMetrics": {
          "landMaxSpeed": 0.0,
          "westBoundaryMeanMs": 0.31,
          "eastBoundaryMeanMs": 0.12,
          "westEastRatio": 2.58,
          "riverSalinityCoupled": true
        },
        "stats": { "MAT_land_mean_c": 14.2, "MAP_land_mean_mm": 760.5 }
      },
      "warnings": []
    }

### 5.3 `climate_output/*.bin` 清单
| 文件名 | 维度 (`float32_le`) | 物理内容与边界约束 |
|---|---|---|
| `temp_monthly_c.bin` | `12 × H × W` | 1–12 月陆地近地面气温（°C）；海面可选填海表气温或 `NaN` |
| `precip_monthly_mm.bin` | `12 × H × W` | 1–12 月降水量（mm/month），`≥ 0` |
| `sst_monthly_c.bin` | `12 × H × W` | 1–12 月表层海温（°C）；**纯陆地格（`land_fraction == 1`）严格填 `NaN`** |
| `wind_u_monthly.bin` | `12 × H × W` | 1–12 月表层纬向风（m/s，东正） |
| `wind_v_monthly.bin` | `12 × H × W` | 1–12 月表层经向风（m/s，北正） |
| `ocean_u.bin` | `H × W`（或 `12×H×W`） | 表层洋流纬向分量（m/s）；**纯陆格严格为 `0.0`** |
| `ocean_v.bin` | `H × W`（或 `12×H×W`） | 表层洋流经向分量（m/s）；**纯陆格严格为 `0.0`** |
| `upwelling.bin` | `H × W` | 沿岸上升流指数（`0.0 ~ 1.0`） |
| `salinity_psu.bin` | `H × W` | 表层海水盐度（PSU）；**纯陆格严格为 `NaN`** |
| `soil_moisture.bin` | `12 × H × W` 或 `H × W` | 归一化土壤湿度（`0.0 ~ 1.0`，须反映 `rivers.geojson` 径流贡献） |
| `cloud_cover.bin` | `12 × H × W` 或 `H × W` | 云量（`0.0 ~ 1.0`） |

### 5.4 可选单元格物理解释接口
uuz 侧可选提供 CLI/HTTP 查询：`explain(lon, lat)`，返回该点年均温、最冷/最热月温、年降水、冬夏风向、距海/海流影响、雨影效应及主导气候成因文本，供须知侧前端悬停展示。

---

## 六、人工覆写隔离规则（`climate_overrides.json`）

* `climate_overrides.json` 完全由 **须知** 侧前端与后端维护，**uuz 侧禁止修改或删除该文件**。
* 每次 **uuz** 引擎重算只更新 `climate_output/` 下的纯物理基线；**须知** 侧在 16K 降尺度呈现时自动在其上方叠加 `climate_overrides.json`，确保用户手工调整或超自然生态设定在重算物理地形后永不丢失。