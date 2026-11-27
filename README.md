# Shadowmoon Dock

> Nexus 风格停靠栏：真实图标、鱼眼放大、倒影

参考 Winstep Nexus。视觉上的差别只有一个：鼠标靠近时，附近图标按距离递进放大。

属于 **Shadowmoon** 桌面应用家族。每个应用都能单独使用，接入协作总线后可与其它应用联动 ——
散是满天星，聚是一个整体。

## 功能

- 枚举运行中的窗口（五道过滤剔除幽灵窗口）
- 鱼眼放大：高斯衰减，邻居被带动
- 真实图标：从 exe 提取 HICON 转 PNG
- 图标倒影、活跃项金色标记、最小化半透明
- 点击切换 / 右键最小化 / 关闭

## 技术栈

- **外壳**：Tauri 2（Windows 原生窗口 + WebView2）
- **前端**：React 19 + TypeScript + Vite
- **后端**：Rust

窗口枚举走 `EnumWindows`；图标链路 `ExtractIconEx` → `DrawIconEx` → PNG。

## 开发

```bash
npm install

npm run dev        # 前端开发服务器，默认 http://localhost:1433
npm run tauri dev  # 启动桌面外壳（会自己拉起上面的 dev server）
```

后端测试：

```bash
cd src-tauri
cargo test
```

## 打包

```bash
npm run tauri build
```

产物在 `src-tauri/target/release/bundle/` 下（NSIS 安装包）。

## 许可

[MIT](LICENSE)
