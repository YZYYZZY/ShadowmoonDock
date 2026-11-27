import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { PreferenceControls, useI18n } from "./lib/i18n";
import { isShell } from "./lib/format";

interface WindowInfo {
  hwnd: number;
  title: string;
  process: string;
  path: string;
  minimized: boolean;
  active: boolean;
}

type Menu = { hwnd: number; x: number; y: number } | null;
type Toast = { kind: "ok" | "bad"; text: string } | null;

/* ---- 鱼眼参数：决定放大手感 ---- */
const ICON = 46; // 基础图标尺寸
const GAP = 9; // 基础间距
const MAX_SCALE = 1.6; // 光标正下方图标的放大倍数
const SIGMA = 48; // 影响半径（高斯标准差）

const DEMO_WINDOWS: WindowInfo[] = [
  { hwnd: 1, title: "Shadowmoon 设计稿 — Figma", process: "Figma.exe", path: "", minimized: false, active: true },
  { hwnd: 2, title: "index.tsx — Visual Studio Code", process: "Code.exe", path: "", minimized: false, active: false },
  { hwnd: 3, title: "Shadowmoon 文档 — Chrome", process: "chrome.exe", path: "", minimized: false, active: false },
  { hwnd: 4, title: "Spotify Premium", process: "Spotify.exe", path: "", minimized: true, active: false },
  { hwnd: 5, title: "Windows Terminal", process: "WindowsTerminal.exe", path: "", minimized: false, active: false },
  { hwnd: 6, title: "Shadowmoon 待办", process: "shadowmoon-todo.exe", path: "", minimized: false, active: false },
  { hwnd: 7, title: "微信", process: "WeChat.exe", path: "", minimized: false, active: false },
];

/** 固定色板：按色相计算时 Code.exe 和 chrome.exe 会撞色，色板能保证区分 */
const PALETTE: [string, string][] = [
  ["#4a9fd8", "#2d6fa8"],
  ["#58c99a", "#2f8a68"],
  ["#d4a53f", "#9a7320"],
  ["#a07bd8", "#6f4fa8"],
  ["#e05a5a", "#a83434"],
  ["#4ac0c0", "#2a8a8a"],
  ["#e08a3f", "#a85f20"],
  ["#d85a9a", "#a83268"],
  ["#6f8fd8", "#4462a8"],
  ["#8fb83f", "#638a20"],
  ["#c0603f", "#8a3a20"],
  ["#5a8a7a", "#37604f"],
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
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [menu, setMenu] = useState<Menu>(null);
  const [toast, setToast] = useState<Toast>(null);
  const [mx, setMx] = useState<number | null>(null);
  const alive = useRef(true);
  const appsRef = useRef<HTMLDivElement>(null);
  /** 已请求过的 exe 路径，避免反复取同一个图标 */
  const tried = useRef<Set<string>>(new Set());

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

  /* ---------- 图标：只对没取过的 exe 请求一次 ---------- */
  useEffect(() => {
    if (demo) return;
    const pending = [...new Set(wins.map((w) => w.path))].filter(
      (p) => p && !tried.current.has(p)
    );
    if (pending.length === 0) return;
    pending.forEach((p) => tried.current.add(p));

    let cancelled = false;
    void (async () => {
      const got: Record<string, string> = {};
      for (const p of pending) {
        try {
          const url = await invoke<string | null>("icon_for", { path: p });
          got[p] = url ?? "";
        } catch {
          got[p] = "";
        }
      }
      if (!cancelled) setIcons((prev) => ({ ...prev, ...got }));
    })();
    return () => {
      cancelled = true;
    };
  }, [wins, demo]);

  /* ---------- 鱼眼布局 ----------
   * 缩放只取决于「光标到未缩放中心」的距离（高斯衰减）。
   * 先按未缩放位置算缩放，再累积左侧偏移，得到「放大后互相推开」的效果。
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
      const gap = GAP + (scale - 1) * 12;
      const item = { w, scale, size, x };
      x += size + gap;
      return item;
    });

    const idleWidth = wins.length * (ICON + GAP) - GAP;
    const grownWidth = items.length ? items[items.length - 1].x + items[items.length - 1].size : 0;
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
    () => Math.round(Math.max(180, Math.min(900, layout.idleWidth + 150))),
    [layout.idleWidth]
  );

  useEffect(() => {
    if (demo) return;
    void invoke("dock_place", { width: winWidth, height: 120, margin: 8 }).catch(() => undefined);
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
        <div className="apps" ref={appsRef} onMouseMove={onMove} onMouseLeave={() => setMx(null)}>
          {wins.length === 0 && <span className="dock-empty">{t("没有打开的窗口")}</span>}

          <div className="track" style={{ width: Math.max(layout.idleWidth, layout.grownWidth) }}>
            <div className="track-inner" style={{ transform: `translateX(${-layout.shift}px)` }}>
              {layout.items.map(({ w, scale, size, x }) => {
                const [c1, c2] = colorOf(w.process);
                const icon = icons[w.path];
                return (
                  <button
                    key={w.hwnd}
                    className={`app${w.active ? " active" : ""}${w.minimized ? " minimized" : ""}`}
                    style={{ left: x, width: size, height: size, zIndex: Math.round(scale * 10) }}
                    onClick={() => void activate(w)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ hwnd: w.hwnd, x: e.clientX, y: e.clientY });
                    }}
                    title={`${w.title} — ${w.process}`}
                  >
                    {icon ? (
                      <img className="glyph-img" src={icon} alt="" draggable={false} />
                    ) : (
                      <span
                        className="glyph"
                        style={{
                          background: `linear-gradient(155deg, ${c1}, ${c2})`,
                          fontSize: size * 0.42,
                        }}
                      >
                        {glyphOf(w.process)}
                      </span>
                    )}
                    <span className="refl" style={{ background: `linear-gradient(155deg, ${c1}, ${c2})` }} />
                  </button>
                );
              })}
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
