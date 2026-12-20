# FilmLab · 光谱胶片暗房（Web MVP）

纯前端、零依赖的物理胶片模拟暗房。照片全部在浏览器本地处理，不上传。

```bash
npm start        # http://localhost:5173 （默认载入 samples/7.jpeg）
npm test         # 胶片模型单元测试
```

需要支持 WebGL2 + `EXT_color_buffer_float` 的浏览器（桌面 Chrome / Edge / Safari 15+ / Firefox）。

## 处理管线

| 阶段 | 位置 | 做法 |
| --- | --- | --- |
| 线性化 | `renderer.js` LINEARIZE | sRGB → 线性光；二维白平衡、底片曝光；把接近截断的高光推回场景白以上（高光恢复） |
| 镜头景深 | `depth.js` + BOKEH | Depth Anything V2（transformers.js，WebGPU/WASM 本地推理）→ 图像引导的联合双边深度细化 → 薄透镜弥散圆 scatter-as-gather 散景（远处不溢出到近处）→ CoC 感知去噪 |
| 片基光晕 | THRESHOLD / BLUR | 场景白以上的溢出能量 → 两级高斯散射 → 按片基反射偏红染色加回曝光量 |
| 银盐颗粒 | FINAL | 在 log 曝光域加入空间相关噪声，颗粒尺寸随 135/120 画幅联动，迫冲加粗 |
| 光谱显影 | `film.js` → 3D LUT | RGB → 平滑光谱 → 乳剂三层光谱感光 → H&D 特性曲线（趾部/肩部）+ DIR 层间抑制 → 染料光谱吸收；负片再经相纸光谱感光/曲线印放；最后按 CIE 1931 积分回 sRGB |

`film.js` 是纯 JS（无 DOM），把光谱模型烘焙成 33³ 的 log 曝光域 3D LUT，GPU 每像素只做三线性查表。
胶片参数（`stocks.js`）为手工近似的“风格”模型，不是厂商数据。

## 效果对比（Before / After）

样张 `samples/1.JPG`（缩至 1600px）。After 为 `film.js` 烘焙的 3D LUT（默认参数）+ 轻微颗粒；未含景深、光晕。

| 原图 | Portra 400 | Gold 200 |
| --- | --- | --- |
| ![before](docs/before.jpg) | ![portra400](docs/after_portra400.jpg) | ![gold200](docs/after_gold200.jpg) |

| CineStill 800T | Velvia 50 | HP5 Plus 400 |
| --- | --- | --- |
| ![cine800t](docs/after_cine800t.jpg) | ![velvia50](docs/after_velvia50.jpg) | ![hp5](docs/after_hp5.jpg) |

## 已知局限（MVP）

- 输入为 8-bit JPEG/PNG/HEIC（视浏览器）；未接入 RAW 解码与 HDR / Display P3 导出。
- 深度模型首次需联网下载（约 30–100MB，浏览器缓存后可离线）；单目深度为相对深度。
- 导出为 JPEG，不写入任何 EXIF（含 GPS）。
