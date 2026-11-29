/* focus-dim-spotlight · 聚焦压暗切换 —— 原始 Remotion 源码存档（v2.7 移植来源）
 *
 * 本流水线渲染层为 HyperFrames（WAAPI），此 Remotion 源码未直接执行；
 * 其动效本体（聚光窗口 box-shadow 压暗 + 发光描边 + 行间跳转 + 撑到整卡 + 恢复）
 * 已移植到 lib/compose-template.js 的 renderFocusDimSpotlight / case 'focus-dim-spotlight'。
 * 时间轴参数对应关系：dimIn=300ms / jump=200ms / morph=450ms / restore=400ms / ringIn=300ms；
 * 目标行时刻改由 film.json bullets 的 appearAt（字幕句首）驱动，实现音画对齐。
 * 主持人视频、演示表格等 demo 语境元素不属于动效本体，未移植。
 */
import React from "react";
import { AbsoluteFill, Loop, OffthreadVideo, useCurrentFrame } from "remotion";

export const meta = { width: 960, height: 540, fps: 30, durationInFrames: 275 };

const FPS = meta.fps;

const CONFIG = {
  startDelay: 0.45, dimTo: 0.40, dimIn: 0.30, ringIn: 0.30, ringFrom: 0.95,
  jump: 0.20, hold: 1.00, firstHold: 1.25, glowHalf: 1.60, glowFrom: 0.35,
  focusInsetX: 12, focusPadY: 3, cardPad: 6, morph: 0.45, wideHold: 1.50, restore: 0.40,
};

type Box = { x: number; y: number; w: number; h: number };
const TARGETS: Box[] = [
  { x: 143, y: 169, w: 674, h: 63 },
  { x: 143, y: 226, w: 674, h: 63 },
  { x: 143, y: 283, w: 674, h: 63 },
  { x: 143, y: 340, w: 674, h: 63 },
];
const WIDE: Box = { x: 124, y: 122, w: 712, h: 327 };

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const tw = (t: number, t0: number, d: number, ease: (x: number) => number) =>
  ease(clamp01((t - t0) / d));
const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const power2Out = (x: number) => 1 - Math.pow(1 - x, 3);
const power3Out = (x: number) => 1 - Math.pow(1 - x, 4);
const sineInOut = (x: number) => -(Math.cos(Math.PI * x) - 1) / 2;
const lerpBox = (a: Box, b: Box, p: number): Box => ({
  x: lerp(a.x, b.x, p), y: lerp(a.y, b.y, p), w: lerp(a.w, b.w, p), h: lerp(a.h, b.h, p),
});

const Host: React.FC<{ src?: string }> = ({ src }) => (
  <div style={{ position: "absolute", inset: 0, display: "flex",
                alignItems: "flex-end", justifyContent: "center", background: "#fff" }}>
    {src ? (
      <Loop durationInFrames={13 * FPS}>
        <OffthreadVideo src={src} muted transparent style={{
          position: "absolute", bottom: 0, left: "50%",
          transform: "translateX(-50%)", height: "88%" }} />
      </Loop>
    ) : (
      <div style={{ width: "42%", height: "78%", background:
        "radial-gradient(ellipse 46% 26% at 50% 13%, #e3e3e6 60%, transparent 61%)," +
        "radial-gradient(ellipse 50% 62% at 50% 84%, #ececef 60%, transparent 61%)" }} />
    )}
  </div>
);

const CSS = `
* { margin: 0; padding: 0; box-sizing: border-box; }
.doc-eyebrow { position: absolute; left: 130px; top: 96px; font-size: 13px; letter-spacing: 3px; color: #8a8a8a; }
.table-card { position: absolute; left: 130px; top: 128px; width: 700px; padding: 10px 0 4px;
  border: 1px solid #e0e0e0; border-radius: 10px; background: #ffffff; color: #1d1d1f; }
.trow { display: grid; grid-template-columns: 1.6fr 1fr 0.85fr 0.85fr; align-items: center; padding: 15px 26px; }
.trow > span + span { text-align: right; font-variant-numeric: tabular-nums; }
.trow.head { font-size: 12.5px; letter-spacing: 2px; color: #8a8a8a; padding: 4px 26px 12px; }
.trow.data { font-size: 19px; border-top: 1px solid #f0f0f0; }
.trow.data > span:first-child { font-weight: 600; }
.card-foot { padding: 12px 26px 8px; font-size: 12px; color: #8a8a8a; border-top: 1px solid #f0f0f0; }
.host-badge { position: absolute; left: 30px; bottom: 28px; width: 96px; height: 96px;
  border-radius: 50%; border: 1px solid #e0e0e0; overflow: hidden; background: #fff; }
.spot { position: absolute; left: 0; top: 0; border-radius: 8px;
  box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.40); pointer-events: none; z-index: 5;
  will-change: transform, width, height; }
.ring { position: absolute; left: 0; top: 0; border: 2.5px solid #ffb020; border-radius: 8px;
  pointer-events: none; z-index: 6; will-change: transform, width, height; }
.ring-glow { position: absolute; inset: -1px; border-radius: 9px;
  box-shadow: 0 0 20px 3px rgba(255, 176, 32, 0.55); pointer-events: none; }
.ch-label { position: absolute; right: 130px; top: 96px; font-size: 12.5px; letter-spacing: 1.5px;
  color: #8a8a8a; text-align: right; z-index: 7; }
`;

export default function FocusDimSpotlight({ hostSrc }: { hostSrc?: string }) {
  const t = useCurrentFrame() / FPS;
  const C = CONFIG;

  const at: number[] = [];
  let tt = C.startDelay;
  at.push(tt);
  tt += C.dimIn + C.firstHold;
  for (let i = 1; i < TARGETS.length; i++) {
    at.push(tt);
    tt += C.jump + C.hold;
  }
  const tWide = tt;
  const tRestore = tWide + C.morph + C.wideHold;

  let ringGeo: Box = TARGETS[0];
  for (let i = 1; i < TARGETS.length; i++) {
    if (t >= at[i]) ringGeo = lerpBox(TARGETS[i - 1], TARGETS[i], tw(t, at[i], C.jump, power2Out));
  }
  const spotGeo: Box = t >= tWide ? lerpBox(TARGETS[TARGETS.length - 1], WIDE, tw(t, tWide, C.morph, power2Out)) : ringGeo;

  const spotOpacity = t < tRestore
    ? tw(t, at[0], C.dimIn, power2Out)
    : 1 - tw(t, tRestore, C.restore, power2Out);
  const ringOpacity = t < tWide
    ? tw(t, at[0], C.ringIn, power3Out)
    : 1 - tw(t, tWide, 0.25, power2Out);
  const ringScale = lerp(C.ringFrom, 1, tw(t, at[0], C.ringIn, power3Out));

  const glowLife = tWide - (at[0] + C.ringIn);
  const glowReps = Math.max(1, Math.ceil(glowLife / C.glowHalf));
  let glowOpacity = C.glowFrom;
  const gT0 = at[0] + C.ringIn;
  if (t > gT0) {
    const cyc = Math.min((t - gT0) / C.glowHalf, glowReps + 1 - 1e-6);
    const k = Math.floor(cyc);
    const p = cyc - k;
    const pp = k % 2 === 1 ? 1 - p : p;
    glowOpacity = lerp(C.glowFrom, 1, sineInOut(pp));
  }

  const chA = t < tWide ? tw(t, at[0], 0.3, power2Out) : 1 - tw(t, tWide, 0.2, power2Out);
  const chB = t < tRestore ? tw(t, tWide + 0.12, 0.3, power2Out) : 1 - tw(t, tRestore, 0.3, power2Out);

  return (
    <AbsoluteFill style={{
      background: "#ffffff", color: "#1d1d1f", overflow: "hidden",
      fontFamily: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
    }}>
      <style>{CSS}</style>
      <div className="doc-eyebrow">2024 财年 · 分部门经营数据</div>

      <div className="table-card">
        <div className="trow head">
          <span>业务板块</span><span>营收</span><span>同比</span><span>毛利率</span>
        </div>
        <div className="trow data"><span>云与 AI</span><span>412</span><span>+38%</span><span>61%</span></div>
        <div className="trow data"><span>智能硬件</span><span>268</span><span>+9%</span><span>24%</span></div>
        <div className="trow data"><span>广告营销</span><span>191</span><span>−6%</span><span>72%</span></div>
        <div className="trow data"><span>金融科技</span><span>87</span><span>+21%</span><span>48%</span></div>
        <div className="card-foot">数据来源：公司 2024 财年年报 · 单位：亿元人民币</div>
      </div>

      <div className="host-badge"><Host src={hostSrc} /></div>

      <div className="spot" style={{
        opacity: spotOpacity, width: spotGeo.w, height: spotGeo.h,
        transform: `translate(${spotGeo.x}px, ${spotGeo.y}px)`,
      }} />
      <div className="ring" style={{
        opacity: ringOpacity, width: ringGeo.w, height: ringGeo.h,
        transform: `translate(${ringGeo.x}px, ${ringGeo.y}px) scale(${ringScale})`,
        transformOrigin: "50% 50%",
      }}>
        <div className="ring-glow" style={{ opacity: glowOpacity }} />
      </div>

      <div className="ch-label" style={{ opacity: chA }}>通道③　发光描边 + 其余压暗</div>
      <div className="ch-label" style={{ opacity: chB }}>通道①　整屏压暗（无描边）</div>
    </AbsoluteFill>
  );
}
