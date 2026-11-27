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

const DEMO_WINDOWS: WindowInfo[] = [
  { hwnd: 1, title: "Shadowmoon 设计稿 — Figma", process: "Figma.exe", minimized: false, active: true },
  { hwnd: 2, title: "index.tsx — Visual Studio Code", process: "Code.exe", minimized: false, active: false },
  { hwnd: 3, title: "Chrome", process: "chrome.exe", minimized: false, active: false },
  { hwnd: 4, title: "Spotify Premium", process: "Spotify.exe", minimized: true, active: false },
  { hwnd: 5, title: "Windows Terminal", process: "WindowsTerminal.exe", minimized: false, active: false },
];

/** 固定色板：比起按色相算，色板能保证任意两个 App 颜色不会撞得太近 */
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

/** 进程名 → 稳定色对。同一个 App 每次打开都是同一个颜色 */
function colorOf(process: string): [string, string] {
  let h = 0;
  for (let i = 0; i < process.length; i++) h = (h * 131 + process.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** 图标占位用的字形：取进程名首个字母数字 */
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
  const [updatedAt, setUpdatedAt] = useState(() => Date.now());
  const alive = useRef(true);

  const notify = useCallback((kind: "ok" | "bad", text: string) => setToast({ kind, text }), []);

  // 浏览器预览时铺一块深色底，否则透明窗口看不出边界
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
    if (demo) {
      setUpdatedAt(Date.now());
      return;
    }
    try {
      const list = await invoke<WindowInfo[]>("list_windows");
      if (alive.current) {
        setWins(list);
        setUpdatedAt(Date.now());
      }
    } catch {
      /* 枚举失败（如前台锁）不打断轮询 */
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

  // 窗口变多时自适应宽度（每个图标 56px + 内边距）
  const width = useMemo(() => Math.max(140, Math.min(720, wins.length * 56 + 64 + 96)), [wins.length]);

  useEffect(() => {
    if (demo) return;
    void invoke("dock_place", { width, height: 88, margin: 12 }).catch(() => undefined);
  }, [width, demo]);

  const menuWin = wins.find((w) => menu && w.hwnd === menu.hwnd);

  return (
    <div className="dock-wrap">
      <div className="dock" style={{ minWidth: width }}>
        <div className="apps">
          {wins.length === 0 && <span className="dock-empty">{t("没有打开的窗口")}</span>}
          {wins.map((w) => (
            <button
              key={w.hwnd}
              className={`app${w.active ? " active" : ""}${w.minimized ? " minimized" : ""}`}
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
                  background: `linear-gradient(150deg, ${colorOf(w.process)[0]}, ${colorOf(w.process)[1]})`,
                }}
              >
                {glyphOf(w.process)}
              </span>
              <span className="dot" />
              <span className="tip">{w.title}</span>
            </button>
          ))}
        </div>

        <div className="side">
          <span className="stamp mono">{wins.length}</span>
          <PreferenceControls />
        </div>
      </div>

      {menuWin && menu && (
        <div className="ctx-menu" style={{ left: Math.min(menu.x, window.innerWidth - 168), top: Math.max(8, menu.y - 88) }}>
          <div className="ctx-title">{menuWin.process}</div>
          <button onClick={() => void activate(menuWin)}>{t("切换到")}</button>
          <button onClick={() => void doMinimize(menuWin.hwnd)}>{t("最小化")}</button>
          <div className="ctx-sep" />
          <button className="danger" onClick={() => void doClose(menuWin.hwnd)}>{t("关闭")}</button>
        </div>
      )}

      {toast && <div className={`toast ${toast.kind}`}>{toast.text}</div>}
      {demo && <div className="demo-note">{t("预览模式：需要桌面外壳才能枚举窗口")}</div>}
      <span className="sr-only">{t("更新于")} {new Date(updatedAt).toLocaleTimeString()}</span>
    </div>
  );
}
