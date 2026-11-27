import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { PreferenceControls, useI18n } from "./lib/i18n";
import { isShell } from "./lib/format";

interface WindowInfo {
  hwnd: number;
  title: string;
  process: string;
  minimized: boolean;
  active: boolean;
}

type Menu = { hwnd: number; x: number; y: number } | null;
type Toast = { kind: "ok" | "bad"; text: string } | null;

/* ---- 鱼眼参数：决定 Nexus 那种放大手感 ---- */
const ICON = 44; // 基础图标尺寸
const GAP = 8; // 基础间距
const MAX_SCALE = 1.62; // 光标正下方图标的放大倍数
const SIGMA = 46; // 影响半径（高斯标准差）：越大，邻居被带动的范围越广

const DEMO_WINDOWS: WindowInfo[] = [
  { hwnd: 1, title: "Shadowmoon 设计稿 — Figma", process: "Figma.exe", minimized: false, active: true },
  { hwnd: 2, title: "index.tsx — Visual Studio Code", process: "Code.exe", minimized: false, active: false },
  { hwnd: 3, title: "Shadowmoon 文档 — Chrome", process: "chrome.exe", minimized: false, active: false },
  { hwnd: 4, title: "Spotify Premium", process: "Spotify.exe", minimized: true, active: false },
  { hwnd: 5, title: "Windows Terminal", process: "WindowsTerminal.exe", minimized: false, active: false },
  { hwnd: 6, title: "Shadowmoon 待办", process: "shadowmoon-todo.exe", minimized: false, active: false },
  { hwnd: 7, title: "微信", process: "WeChat.exe", minimized: false, active: false },
];

/** 固定色板：按色相计算时 Code.exe 和 chrome.exe 会撞色，色板能保证区分 */
const PALETTE: [string, string][] = [
  ["#4a9fd8", "#2d6fa8"], // 蓝
  ["#58c99a", "#2f8a68"], // 绿
  ["#d4a53f", "#9a7320"], // 金
  ["#a07bd8", "#6f4fa8"], // 紫
  ["#e05a5a", "#a83434"], // 红
  ["#4ac0c0", "#2a8a8a"], // 青
  ["#e08a3f", "#a85f20"], // 橙
  ["#d85a9a", "#a83268"], // 粉
  ["#6f8fd8", "#4462a8"], // 靛
  ["#8fb83f", "#638a20"], // 橄榄
  ["#c0603f", "#8a3a20"], // 砖
  ["#5a8a7a", "#37604f"], // 墨绿
];

function colorOf(process: string): [string, string] {
  let h = 0;
  for (let i = 0; i < process.length; i++) h = (h * 131 + process.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function glyphOf(process: string): string {
  const base = process.replace(/\.exe$/i, "");
  const m = base.match(/[A-Za-z0-9\u4e00-\u9fa5]/);
  return m ? m[0].toUpperCase() : "?";
}

export default function App() {
  const { t, td } = useI18n();
  const demo = !isShell();

  const [wins, setWins] = useState<WindowInfo[]>(demo ? DEMO_WINDOWS : []);
  const [menu, setMenu] = useState<Menu>(null);
  const [toast, setToast] = useState<Toast>(null);
  /** 光标相对图标区的 x；null 表示鼠标不在 dock 上 */
  const [mx, setMx] = useState<number | null>(null);
  const alive = useRef(true);
  const appsRef = useRef<HTMLDivElement>(null);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  useEffect(() => {
    if (!demo) return;
    document.body.classList.add("demo");
    return () => document.body.classList.remove("demo");
  }, [demo]);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 1800);
    return () => window.clearTimeout(id);
  }, [toast]);

  /* ---------- 轮询窗口列表 ---------- */
  const refresh = useCallback(async () => {
    if (demo) return;
    try {
      const list = await invoke<WindowInfo[]>("list_windows");
      if (alive.current) setWins(list);
    } catch {
      /* 枚举失败不打断轮询 */
    }
  }, [demo]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const id = window.setInterval(() => void refresh(), 1500);
    return () => {
      alive.current = false;
      window.clearInterval(id);
    };
  }, [refresh]);

  /* ---------- 鱼眼布局 ----------
   * 每个图标的缩放只取决于「光标到它未缩放中心」的距离（高斯衰减）。
   * 先按未缩放位置算缩放，再重新累积左侧偏移，得到「放大后互相推开」的效果。
   */
  const layout = useMemo(() => {
    const scales = wins.map((_, i) => {
      if (mx === null) return 1;
      const center = i * (ICON + GAP) + ICON / 2;
      const d = mx - center;
      return 1 + (MAX_SCALE - 1) * Math.exp(-(d * d) / (2 * SIGMA * SIGMA));
    });

    let x = 0;
    const items = wins.map((w, i) => {
      const scale = scales[i];
      const size = ICON * scale;
      // 放大时把间距也按比例拉开，避免图标叠在一起
      const gap = GAP + (scale - 1) * 10;
      const item = { w, scale, size, x };
      x += size + gap;
      return item;
    });

    const idleWidth = wins.length * (ICON + GAP) - GAP;
    const grownWidth = items.length ? items[items.length - 1].x + items[items.length - 1].size : 0;
    // 放大时整体回缩一半增长量，视觉上仍以原中心为轴
    const shift = Math.max(0, (grownWidth - idleWidth) / 2);

    return { items, idleWidth, grownWidth, shift };
  }, [wins, mx]);

  /* ---------- 操作 ---------- */
  const activate = useCallback(
    async (w: WindowInfo) => {
      setMenu(null);
      if (demo) return;
      try {
        await invoke("win_activate", { hwnd: w.hwnd });
      } catch (e) {
        notify("bad", td(String(e)));
      }
      void refresh();
    },
    [demo, notify, refresh, td]
  );

  const doMinimize = useCallback(
    async (hwnd: number) => {
      setMenu(null);
      if (demo) return;
      try {
        await invoke("win_minimize", { hwnd });
      } catch (e) {
        notify("bad", td(String(e)));
      }
      void refresh();
    },
    [demo, notify, refresh, td]
  );

  const doClose = useCallback(
    async (hwnd: number) => {
      setMenu(null);
      if (demo) return;
      try {
        await invoke("win_close", { hwnd });
      } catch (e) {
        notify("bad", td(String(e)));
      }
      window.setTimeout(() => void refresh(), 300);
    },
    [demo, notify, refresh, td]
  );

  /* ---------- 菜单关闭 ---------- */
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".ctx-menu")) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  /* ---------- 窗口宽度跟随图标数 ---------- */
  const winWidth = useMemo(
    () => Math.round(Math.max(180, Math.min(880, layout.idleWidth + 150))),
    [layout.idleWidth]
  );

  useEffect(() => {
    if (demo) return;
    void invoke("dock_place", { width: winWidth, height: 118, margin: 8 }).catch(() => undefined);
  }, [winWidth, demo]);

  const onMove = (e: React.MouseEvent) => {
    const rect = appsRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMx(e.clientX - rect.left + layout.shift);
  };

  const menuWin = wins.find((w) => menu && w.hwnd === menu.hwnd);

  return (
    <div className="dock-wrap">
      <div className="dock" style={{ width: winWidth }}>
        <div
          className="apps"
          ref={appsRef}
          onMouseMove={onMove}
          onMouseLeave={() => setMx(null)}
        >
          {wins.length === 0 && <span className="dock-empty">{t("没有打开的窗口")}</span>}

          <div className="track" style={{ width: Math.max(layout.idleWidth, layout.grownWidth) }}>
            <div className="track-inner" style={{ transform: `translateX(${-layout.shift}px)` }}>
              {layout.items.map(({ w, scale, size, x }) => (
                <button
                  key={w.hwnd}
                  className={`app${w.active ? " active" : ""}${w.minimized ? " minimized" : ""}`}
                  style={{
                    left: x,
                    width: size,
                    height: size,
                    zIndex: Math.round(scale * 10),
                  }}
                  onClick={() => void activate(w)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ hwnd: w.hwnd, x: e.clientX, y: e.clientY });
                  }}
                  title={`${w.title} — ${w.process}`}
                >
                  <span
                    className="glyph"
                    style={{
                      background: `linear-gradient(155deg, ${colorOf(w.process)[0]}, ${colorOf(w.process)[1]})`,
                      fontSize: size * 0.42,
                    }}
                  >
                    {glyphOf(w.process)}
                  </span>
                  {/* 倒影：同色块镜像 + 渐隐，Nexus 的招牌 */}
                  <span
                    className="refl"
                    style={{
                      background: `linear-gradient(155deg, ${colorOf(w.process)[0]}, ${colorOf(w.process)[1]})`,
                    }}
                  />
                </button>
              ))}
            </div>
          </div>

          {wins.length > 0 && (
            <div className="dots" style={{ transform: `translateX(${-layout.shift}px)` }}>
              {layout.items.map(({ w, x, size }) => (
                <span
                  key={w.hwnd}
                  className={`dot${w.active ? " on" : ""}${w.minimized ? " min" : ""}`}
                  style={{ left: x + size / 2 }}
                />
              ))}
            </div>
          )}
        </div>

        <div className="side">
          <span className="stamp mono">{wins.length}</span>
          <PreferenceControls />
        </div>
      </div>

      {menuWin && menu && (
        <div
          className="ctx-menu"
          style={{ left: Math.min(menu.x, window.innerWidth - 168), top: Math.max(8, menu.y - 96) }}
        >
          <div className="ctx-title">{menuWin.process}</div>
          <button onClick={() => void activate(menuWin)}>{t("切换到")}</button>
          <button onClick={() => void doMinimize(menuWin.hwnd)}>{t("最小化")}</button>
          <div className="ctx-sep" />
          <button className="danger" onClick={() => void doClose(menuWin.hwnd)}>{t("关闭")}</button>
        </div>
      )}

      {toast && <div className={`toast ${toast.kind}`}>{toast.text}</div>}
      {demo && <div className="demo-note">{t("预览模式：需要桌面外壳才能枚举窗口")}</div>}
    </div>
  );
}
