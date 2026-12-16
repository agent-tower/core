import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import clsx from 'clsx';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';

import { initHomeFx } from './fx';
import { SPRITE_DEFS } from './sprite';
import './visuals.css';
import './home.css';

/*
 * The homepage tells the keynote's story as one long page. Headings and body text are ordinary page text;
 * each illustration is a piece of the original 1920×1080 slide (<Art>), scaled to its column. Entrance
 * animations wait until their section scrolls into view (fx.ts).
 */

type Vars = CSSProperties & Record<`--${string}`, string | number>;
const d = (ms: number, extra?: Vars): Vars => ({ '--d': ms, ...extra });
const at = (left: number, top: number, ms: number, extra?: Vars): Vars => ({ left, top, '--d': ms, ...extra });

function Ic({ n, className, style }: { n: string; className?: string; style?: CSSProperties }) {
  return (
    <svg className={clsx('ic', className)} style={style} aria-hidden="true">
      <use href={`#i-${n}`} />
    </svg>
  );
}

function Ag({ n }: { n: string }) {
  return (
    <svg className="agi" aria-hidden="true">
      <use href={`#ag-${n}`} />
    </svg>
  );
}

/** A crop (x, y, w, h) of a 1920×1080 slide, scaled to the width of its container. */
function Art({ x, y, w, h, className, children }: { x: number; y: number; w: number; h: number; className?: string; children: ReactNode }) {
  return (
    <div className={clsx('ab', className)} style={{ '--x': x, '--y': y, '--w': w, '--h': h } as Vars} aria-hidden="true">
      <div className="ab-in">{children}</div>
    </div>
  );
}

function Sec({ k, chapter, className, children, id }: { k: string; chapter?: [string, string]; className?: string; children: ReactNode; id?: string }) {
  return (
    <section className={clsx('hs fx', `s-${k}`, className)} id={id ?? k}>
      {chapter && (
        <div className="hs-wrap">
          <div className="hs-chap a-fade" style={d(0)}>
            <b>{chapter[0]}</b>
            <span>{chapter[1]}</span>
          </div>
        </div>
      )}
      {children}
    </section>
  );
}

const Eyebrow = ({ children, ms = 100, red }: { children: ReactNode; ms?: number; red?: boolean }) => (
  <div className={clsx('hs-eyebrow a-rise', red && 'red')} style={d(ms)}>
    {children}
  </div>
);

function Logo({ className, target }: { className?: string; target?: boolean }) {
  return (
    <div className={clsx('logo-wrap', className)} {...(target ? { 'data-logo-target': '' } : {})}>
      <div className="logo-obj" />
      <div className="logo-bloom" />
      <div className="logo-core" />
    </div>
  );
}

/* ------------------------------------------------------------------ 1 · title */
function Hero() {
  return (
    <section className="hs fx is-in s-title" id="top">
      <div className="sky" />
      <canvas className="runway" data-runway="title" data-floor="0.878" />
      <div className="hero-logo a-zoom" style={d(150)}>
        <div className="floor-glow" />
        <Logo />
      </div>
      <div className="hs-wrap hero-copy">
        <div className="hs-eyebrow a-rise" style={d(500)}>开源 · 本地优先 · 支持 11 种 Agent CLI</div>
        <h1 className="hs-display grad a-rise" style={d(650)}>Agent Tower</h1>
        <p className="hero-lede a-rise" style={d(850)}>指挥你的 AI 编程 Agent 军团的控制塔。</p>
        <div className="hs-actions a-rise" style={d(1000)}>
          <Link className="hs-btn primary" to="/docs/getting-started/quick-start">
            快速开始
          </Link>
          <Link className="hs-btn" to="/docs/intro">
            阅读文档
          </Link>
        </div>
        <div className="hs-install a-rise" style={d(1150)}>
          <span className="p">$</span> npm i -g agent-tower <span className="sep" />
          <span className="note">免费 · Apache-2.0</span>
        </div>
      </div>
      <a className="hero-more a-fade" style={d(2400)} href="#hook">
        <span>往下看，3 分钟了解它</span>
        <Ic n="chev-d" />
      </a>
    </section>
  );
}

/* ------------------------------------------------------------------ 2 · one agent, one terminal */
function Hook() {
  return (
    <Sec k="hook" chapter={['01', '问题']}>
      <div className="hs-wrap hs-split wide-art">
        <div className="hs-text">
          <Eyebrow>大多数人这样用 AI Agent</Eyebrow>
          <h2 className="hs-h1 a-rise" style={d(250)}>
            一个 Agent，
            <br />
            一个终端。
          </h2>
          <p className="hs-sub a-rise" style={d(1500)}>
            外加一个
            <br />
            盯着它打字的人。
          </p>
        </div>
        <Art x={900} y={220} w={940} h={600}>
          <div className="term a-right" style={d(400)}>
            <div className="term-bar">
              <span className="tl r" />
              <span className="tl y" />
              <span className="tl g" />
              <span className="t">claude — ~/shop-web</span>
            </div>
            <div className="term-body">
              <span className="hook-line">
                <span className="p">{'$ '}</span>
                <span data-type="" data-type-delay="900" data-type-speed="42">
                  claude "fix the flaky checkout test"
                </span>
              </span>
              <span className="hook-line a-fade" style={d(2900)}>
                <span className="w">{'● '}</span>I'll start by exploring the codebase.
              </span>
              <span className="hook-line a-fade c" style={d(3500)}>
                {'  └ Read 214 files'}
              </span>
              <span className="hook-line a-fade" style={d(4300)}>
                <span className="o think">{'● '}</span>Thinking…
              </span>
              <span className="hook-line a-fade" style={d(6600)}>
                <span className="o think">{'● '}</span>Still thinking…
              </span>
              <span className="hook-line a-fade" style={d(8600)}>
                <span className="o think">{'● '}</span>Still thinking…
              </span>
              <span className="hook-line">
                <span className="cursor" />
              </span>
            </div>
          </div>
          <div className="watch a-pop" style={d(2200)}>
            <Ic n="clock" />
            你已经盯着看了 <b data-clock="00:23:41">00:23:41</b>
          </div>
        </Art>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 3 · more terminals */
const rollOf = (lines: string[]) => {
  const once = `${lines.join('\n')}\n`;
  return once + once;
};
const W = '<span class="w">● Waiting for your input…</span>';
const CHAOS: { left: number; top: number; r: number; d: number; sp: number; title: string; lines: string[]; hot?: boolean }[] = [
  { left: 880, top: 96, r: -3, d: 150, sp: 6, title: 'claude — checkout', lines: ['● Editing src/cart.ts', '  └ +18 −4', '● Running npm test', '  <span class="g">✓ 41 passed</span>  <span class="r">✗ 1 failed</span>', '● Retrying checkout.spec.ts', '● Editing src/cart.ts'] },
  { left: 1320, top: 118, r: 2.5, d: 300, sp: 7.5, title: 'codex — auth', lines: ['› Reading src/auth/session.ts', '› Applying patch (3 hunks)', '› npm run lint', "  <span class=\"y\">warning: unused var 'token'</span>", '› Applying patch (1 hunk)', '› Thinking…'] },
  { left: 1470, top: 330, r: -1.5, d: 450, sp: 8, title: 'gemini — docs', lines: ['* Translating docs/guide.md', '* 12 / 48 sections', '* Writing docs/ja/guide.md', '* 13 / 48 sections', '* Writing docs/ja/api.md', '* 14 / 48 sections'] },
  { left: 960, top: 372, r: 1.8, d: 600, sp: 5.5, title: 'claude — refactor', lines: ['● Renaming CartItem → LineItem', '  └ 37 files changed', '● Updating imports', '● Editing src/cart.ts', '● Running tsc', "  <span class=\"r\">error TS2304: 'CartItem'</span>"] },
  { left: 1230, top: 556, r: -2.2, d: 720, sp: 7, title: 'cursor — ui', lines: ['Updating Button.tsx', 'Updating theme.css', 'Starting dev server :5173', '<span class="r">Port 5173 is already in use</span>', 'Retrying on :5174', 'Updating Button.tsx'] },
  { left: 840, top: 650, r: 2.8, d: 840, sp: 6.5, title: 'codex — api', lines: ['› npm test -- api', '  <span class="g">PASS api/orders.test.ts</span>', '  <span class="r">FAIL api/cart.test.ts</span>', '› Reading src/cart.ts', '› Applying patch (2 hunks)', '› npm test -- api'] },
  { left: 1500, top: 690, r: 1.2, d: 950, sp: 6, title: 'claude — cart', hot: true, lines: ['● Editing src/cart.ts', '  <span class="r">└ file changed on disk</span>', '● git stash', '● git checkout feature/cart', '  <span class="r">error: would be overwritten</span>', '● Editing src/cart.ts'] },
  { left: 1120, top: 226, r: -0.8, d: 1040, sp: 9, title: 'qwen — i18n', lines: ['→ Extracting strings', '→ 214 keys found', '→ Writing locales/de.json', '→ Writing locales/fr.json', '→ Writing locales/ja.json', '→ Done? (y/n)'] },
  { left: 1360, top: 420, r: 3.5, d: 1120, sp: 10, title: 'claude — ???', lines: [W, '', W, '', ''] },
];

function Chaos() {
  return (
    <Sec k="chaos">
      <div className="hs-wrap hs-split">
        <div className="hs-text">
          <Eyebrow red>后来我们学聪明了</Eyebrow>
          <h2 className="hs-h1 a-rise" style={d(250)}>
            于是我们
            <br />
            开了更多终端。
          </h2>
          <ul className="hs-pains">
            {['分不清哪个窗口在干什么', '多个 Agent 互相覆盖文件', '想看进度，就得守在电脑前', '每个任务都在烧最贵的模型'].map((t, i) => (
              <li className="a-left" key={t} style={d(1500 + i * 350)}>
                <span className="x">
                  <Ic n="x" />
                </span>
                {t}
              </li>
            ))}
          </ul>
        </div>
        <Art x={820} y={80} w={1120} h={960} className="ab-chaos">
          <div className="chaos-field">
            {CHAOS.map((m) => (
              <div className={clsx('mt', m.hot && 'hot')} key={m.title} style={at(m.left, m.top, m.d, { '--r': `${m.r}deg`, '--sp': `${m.sp}s` })}>
                <div className="term-bar">
                  <span className="tl r" />
                  <span className="tl y" />
                  <span className="tl g" />
                  <span className="t">{m.title}</span>
                </div>
                <div className="scr">
                  <div className="roll" dangerouslySetInnerHTML={{ __html: rollOf(m.lines) }} />
                </div>
              </div>
            ))}
            <div className="conflict" style={at(930, 560, 2100, { '--r': '-2deg' })}>
              <b>CONFLICT</b> (content): Merge conflict in src/cart.ts
            </div>
            <div className="conflict" style={at(1290, 930, 2700, { '--r': '1.5deg' })}>
              <b>error:</b> your local changes would be overwritten
            </div>
            <div className="sticky" style={at(1570, 196, 3200, { '--r': '5deg' })}>
              到底哪个窗口在修结账？？
            </div>
            <div className="bill" style={at(880, 946, 3600)}>
              <span className="lbl">Token 账单</span>
              <span className="v">
                $
                <span data-count="347.90" data-dec="2" data-count-from="84" data-count-delay="3700" data-count-dur="3600">
                  347.90
                </span>
              </span>
              <span className="up">▲</span>
            </div>
          </div>
        </Art>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 4 · reveal */
function Reveal() {
  return (
    <Sec k="reveal" chapter={['02', '认识 Agent Tower']}>
      <canvas className="particles" data-particles="" />
      <div className="reveal-logo">
        <Logo target />
      </div>
      <div className="hs-wrap reveal-copy">
        <h2 className="hs-h2">
          <span className="a-rise" style={d(2100)}>
            如果 Agent 能像团队一样协作，
          </span>
          <span className="l2 a-rise" style={d(2700)}>
            而<span className="lime">你坐镇控制塔</span>呢？
          </span>
        </h2>
        <div className="hs-meet a-fade" style={d(3700)}>
          <span className="dot-live" />
          认识一下 <b>Agent Tower</b>
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 5 · board */
const AGENTS: [string | null, string][] = [
  ['claude', 'Claude Code'], ['codex', 'Codex'], ['gemini', 'Gemini CLI'], ['cursor', 'Cursor Agent'], ['qwen', 'Qwen Code'],
  ['kiro', 'Kiro CLI'], ['opencode', 'OpenCode'], ['pi', 'Pi'], ['grok', 'Grok Build'], ['deepseek', 'DeepSeek'], [null, 'Minion Code'],
];

function Board() {
  return (
    <Sec k="board" chapter={['03', '基础']}>
      <div className="hs-wrap hs-split wide-art">
        <div className="hs-text">
          <Eyebrow>一个看板</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            所有 Agent，
            <br />
            所有任务，
            <br />
            一屏掌握。
          </h2>
          <p className="hs-lede a-rise" style={d(450)}>
            创建任务，选一个 Agent，点开始。输出、进度和代码改动实时可见。Agent 完成后，任务自动进入<b>待审查</b>，合不合并由你决定。
          </p>
        </div>
        <Art x={760} y={140} w={1060} h={720}>
          <div className="app a-right" style={d(300)}>
            <div className="app-side">
              <div className="app-brand">
                <span className="mark" />
                <span className="wm">
                  agent<span className="hy">-</span>tower
                </span>
                <span className="proj">/ 全部项目</span>
              </div>
              <div className="app-nav">
                <Ic n="pen" />
                新建任务
              </div>
              <div className="app-nav">
                <Ic n="search" />
                搜索
              </div>
              <div className="app-nav">
                <Ic n="chat" />
                对话
              </div>
              <div className="grp">
                <div className="grp-h review">
                  <span>待审查</span>
                  <span className="n">
                    <span className="swap-out" style={d(6300)}>2</span>
                    <span className="swap-in" style={d(6300)}>3</span>
                  </span>
                </div>
                <div className="trow arrive" style={d(6300)}>
                  <span className="st rev" />
                  <span className="tt">报表页增加 CSV 导出</span>
                  <span className="unread" />
                </div>
                <div className="trow">
                  <span className="st rev" />
                  <span className="tt">文档翻译成日文</span>
                  <span className="ago">4m</span>
                </div>
                <div className="trow">
                  <span className="st rev" />
                  <span className="tt">公开 API 增加限流</span>
                  <span className="ago">12m</span>
                </div>
              </div>
              <div className="grp">
                <div className="grp-h">
                  <span>进行中</span>
                  <span className="n">
                    <span className="swap-out" style={d(6300)}>4</span>
                    <span className="swap-in" style={d(6300)}>3</span>
                  </span>
                </div>
                <div className="trow sel leave" style={d(6100)}>
                  <span className="st run" />
                  <span className="tt">报表页增加 CSV 导出</span>
                  <Ag n="codex" />
                </div>
                <div className="trow">
                  <span className="st run" />
                  <span className="tt">修复不稳定的结账测试</span>
                  <Ag n="claude" />
                </div>
                <div className="trow">
                  <span className="st run" />
                  <span className="tt">设置页支持深色模式</span>
                  <Ag n="gemini" />
                </div>
                <div className="trow">
                  <span className="st run" />
                  <span className="tt">升级到 Vite 7</span>
                  <Ag n="cursor" />
                </div>
              </div>
              <div className="grp">
                <div className="grp-h">
                  <span>待处理</span>
                  <span className="n">3</span>
                </div>
                <div className="trow">
                  <span className="st pend" />
                  <span className="tt">每周用量报告</span>
                </div>
                <div className="trow">
                  <span className="st pend" />
                  <span className="tt">审计 npm 依赖</span>
                </div>
              </div>
              <div className="grp">
                <div className="grp-h">
                  <span>已完成</span>
                  <span className="n">27</span>
                </div>
              </div>
            </div>
            <div className="app-main">
              <div className="app-head">
                <div className="crumb">
                  <span className="pdot" />
                  shop-web <span>/</span> <span className="br">at/7f3a2c91</span>
                </div>
                <div className="app-title">
                  <h4>报表页增加 CSV 导出</h4>
                  <span className="pill">
                    <span className="s-run swap-out" style={d(6000)}>
                      <i />
                      进行中
                    </span>
                    <span className="s-rev swap-in" style={d(6000)}>
                      <i />
                      待审查
                    </span>
                  </span>
                </div>
              </div>
              <div className="log">
                <p className="a-rise-sm" style={d(1200)}>
                  我先看看报表页如何加载数据，然后加一个流式 CSV 接口和导出按钮。
                </p>
                <div className="tools a-rise-sm" style={d(2000)}>
                  <Ic n="chev-r" className="chev" />
                  <b>工具调用</b>
                  <span className="cnt">4</span>Read reports/api.ts · Read ReportsPage.tsx · Search "toCsv"
                </div>
                <p className="a-rise-sm" style={d(2900)}>
                  新增分块流式输出的 <code>GET /reports/export.csv</code>，并加上导出按钮。正在写测试。
                </p>
                <div className="tools a-rise-sm" style={d(3800)}>
                  <Ic n="chev-r" className="chev" />
                  <b>工具调用</b>
                  <span className="cnt">3</span>Edit api.ts · Edit ReportsPage.tsx · Run npm test
                </div>
                <div className="ok-line a-rise-sm" style={d(5000)}>
                  <Ic n="check" />
                  48 个测试全部通过，可以审查了。
                </div>
              </div>
              <div className="composer">
                <div className="ph">给 Agent 发消息…</div>
                <div className="bar">
                  <Ic n="clip" />
                  <span className="sp" />
                  <span className="agent">
                    <Ag n="codex" />
                    Codex
                  </span>
                  <span>18.9K / 7%</span>
                  <span className="pill" style={{ height: 30 }}>
                    <span className="stop swap-out" style={d(6000, { padding: 0, height: 30 })}>
                      <i />
                    </span>
                    <span className="send swap-in" style={d(6000, { padding: 0, height: 30 })}>
                      <Ic n="arrow-up" />
                    </span>
                  </span>
                </div>
              </div>
            </div>
          </div>
        </Art>
      </div>
      <div className="hs-wrap">
        <div className="hs-agents a-fade" style={d(900)}>
          <span className="lbl">支持</span>
          {AGENTS.map(([id, name]) => (
            <span className="ag" key={name}>
              {id ? <Ag n={id} /> : <span className="glyph">M</span>}
              {name}
            </span>
          ))}
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 6 · isolation */
const LANES = [
  'M170 905 C170 600 220 520 320 520 H1380 C1480 520 1530 600 1530 905',
  'M240 905 C240 680 290 610 390 610 H1450 C1550 610 1600 680 1600 905',
  'M310 905 C310 760 360 700 460 700 H1520 C1620 700 1670 760 1670 905',
  'M380 905 C380 840 430 790 530 790 H1590 C1690 790 1740 840 1740 905',
];
const LANE_LABELS: [string, string, string][] = [
  ['claude', '修复不稳定的结账测试', 'at/7f3a'],
  ['codex', '增加 CSV 导出', 'at/91c2'],
  ['gemini', '设置页深色模式', 'at/2be4'],
  ['cursor', '升级到 Vite 7', 'at/c80d'],
];
const DIFFS: [string, string][] = [['+42', '−17'], ['+318', '−24'], ['+156', '−61'], ['+87', '−93']];

function Isolation() {
  return (
    <Sec k="iso">
      <div className="hs-wrap hs-head2">
        <div>
          <Eyebrow>隔离</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            每个任务，
            <br />
            都有自己的一份代码。
          </h2>
        </div>
        <p className="hs-lede a-rise" style={d(450)}>
          Tower 自动为每个任务创建独立的分支和目录，Agent 之间互不干扰。看完 diff，一键合并。
        </p>
      </div>
      <div className="hs-wrap">
        <Art x={100} y={440} w={1720} h={560}>
          <svg className="graph" viewBox="0 0 1920 1080">
            <path className="main" d="M120 905 H1800" />
            <path className="main-glow" d="M120 905 H1800" />
            {LANES.map((p, i) => (
              <path className="br" data-lane={i} key={`br${i}`} style={d(i * 350)} d={p} />
            ))}
            {LANES.map((p, i) => (
              <path className="br-lit" data-lane={i} key={`lit${i}`} style={d(i * 350)} d={p} />
            ))}
          </svg>
          {LANES.map((_, i) => (
            <div className="comet" data-lane={i} key={`c${i}`} style={d(i * 350)} />
          ))}
          {LANE_LABELS.map(([ag, t, br], i) => (
            <div className="lane-lbl a-fade" key={br} style={at(340 + i * 70, 476 + i * 90, 700 + i * 350)}>
              <Ag n={ag} />
              {t}
              <span className="br-name">{br}</span>
            </div>
          ))}
          {DIFFS.map(([add, del], i) => (
            <div className="diff" key={add} style={at(1140 + i * 70, 470 + i * 90, i * 350)}>
              <span className="add">{add}</span>
              <span className="del">{del}</span>
              <span className="ok">
                <Ic n="check" />
                已审查
              </span>
            </div>
          ))}
          {[0, 1, 2, 3].map((i) => (
            <div className="merge-ring" key={i} style={at(1530 + i * 70, 905, i * 350)} />
          ))}
          <div className="main-lbl a-fade" style={d(300)}>
            <Ic n="branch" />
            main
          </div>
          <div className="iso-foot a-fade" style={d(6600)}>
            基于 git worktree<i>·</i>自动运行初始化脚本、复制 .env<i>·</i>合并前发现冲突
          </div>
        </Art>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 7 · cost */
const ROUTES = [
  { k: '规划', t: '设计新的计费系统', ag: 'claude', model: 'Claude Opus', on: 5, premium: true },
  { k: '实现', t: '实现 API 和测试', ag: 'codex', model: 'Codex', on: 3 },
  { k: '翻译', t: '翻译产品文档', ag: null, model: 'MiniMax', on: 2 },
  { k: '杂活', t: '写 commit message', ag: 'deepseek', model: 'DeepSeek', on: 1 },
];

function Cost() {
  return (
    <Sec k="cost">
      <div className="hs-wrap hs-split flip">
        <div className="hs-text">
          <Eyebrow>成本控制</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            贵的模型，
            <br />
            用在刀刃上。
          </h2>
          <p className="hs-lede a-rise" style={d(450)}>
            每个任务都能单独选 Provider，对话中途也能切换。再也不用等一个任务跑完才能改配置。
          </p>
        </div>
        <Art x={940} y={170} w={880} h={530}>
          <div className="routes">
            {ROUTES.map((r, n) => (
              <div className={clsx('route a-right', r.premium && 'premium')} key={r.k} style={d(500 + n * 250)}>
                <div className="task">
                  <span className="k">{r.k}</span>
                  <span className="t">{r.t}</span>
                </div>
                <div className="wire" style={d(500 + n * 250)}>
                  <i />
                </div>
                <div className="model">
                  {r.ag ? <Ag n={r.ag} /> : <span className="glyph">M</span>}
                  {r.model}
                </div>
                <div className="cost" style={d(500 + n * 250)}>
                  {[0, 1, 2, 3, 4].map((i) => (
                    <i className={i < r.on ? 'on' : undefined} key={i} style={{ '--i': i } as Vars} />
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Art>
      </div>
      <div className="hs-wrap">
        <div className="hs-stat glass a-rise" style={d(1700)}>
          <div className="num" data-count="1130" data-count-delay="1900" data-count-dur="1800">
            1,130
          </div>
          <div className="txt">
            条 commit message 由低价模型自动生成，昂贵的额度全部留给真正的工作。
            <small>一台真实服务器 · 5 周 · 2026 年 11–12 月</small>
          </div>
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 8 · team */
const MEMBERS = [
  { cls: 'av-lead', role: '负责人', duty: '拆解任务，推动进度', ag: 'claude', via: 'Claude Code', left: 230, top: 470, a: 'a-left', d: 800 },
  { cls: 'av-dev', role: '开发', duty: '在独立分支上写代码', ag: 'codex', via: 'Codex', left: 1230, top: 470, a: 'a-right', d: 950 },
  { cls: 'av-rev', role: '审查', duty: '逐行审 diff，不合格就打回', ag: 'claude', via: 'Claude Code', left: 230, top: 790, a: 'a-left', d: 1100 },
  { cls: 'av-test', role: '测试', duty: '实际跑一遍，报告问题', ag: 'gemini', via: 'Gemini CLI', left: 1230, top: 790, a: 'a-right', d: 1250 },
];
const SPOKES = [
  'M690 546 C780 546 810 625 858 663',
  'M1230 546 C1140 546 1110 625 1062 663',
  'M690 866 C780 866 805 815 848 790',
  'M1230 866 C1140 866 1115 815 1072 790',
];
const MSGS: [number, string][] = [
  [1300, 'M690 546 C780 546 810 625 858 663'],
  [1900, 'M1062 663 C1110 625 1140 546 1230 546'],
  [2500, 'M1072 790 C1115 815 1140 866 1230 866'],
  [3300, 'M1230 866 C1140 866 1115 815 1072 790'],
  [3900, 'M1230 546 C1140 546 1110 625 1062 663'],
  [4500, 'M848 790 C805 815 780 866 690 866'],
];

function Team() {
  return (
    <Sec k="team" chapter={['04', '团队']}>
      <div className="hs-wrap hs-center">
        <Eyebrow>团队模式</Eyebrow>
        <h2 className="hs-h2 grad a-rise" style={d(250)}>
          别只雇一个 Agent，雇一支团队。
        </h2>
        <p className="hs-lede a-rise" style={d(450)}>
          每个成员都是独立的 Agent，各有各的记忆，一个成员聊跑偏，不会带偏全队。他们在同一个群里沟通、互相 @，还能私聊。
        </p>
      </div>
      <div className="hs-wrap">
        <Art x={200} y={420} w={1520} h={540}>
          <div className="team-net">
            <svg className="spokes" viewBox="0 0 1920 1080">
              {SPOKES.map((p) => (
                <path d={p} key={p} />
              ))}
            </svg>
            {MSGS.map(([ms, p]) => (
              <div className="msg-dot" key={ms} style={d(ms, { offsetPath: `path('${p}')` })} />
            ))}
            <div className="hub-ring" style={d(1200)} />
            <div className="hub a-pop" style={d(700)}>
              <div className="in">
                <Ic n="chat" />
                <span className="t">团队群聊</span>
                <span className="s">共享上下文</span>
              </div>
            </div>
            {MEMBERS.map((m) => (
              <div className={clsx('member glass', m.a)} key={m.role} style={at(m.left, m.top, m.d)}>
                <div className={clsx('av', m.cls)} />
                <div>
                  <div className="role">{m.role}</div>
                  <div className="duty">{m.duty}</div>
                  <div className="via">
                    <Ag n={m.ag} />
                    {m.via}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Art>
      </div>
      <div className="hs-wrap">
        <div className="hs-chips center a-fade" style={d(1800)}>
          <span className="chip">
            <Ic n="shuffle" />
            任意 Agent 混搭成队
          </span>
          <span className="chip">
            <Ic n="check2" />
            自动或确认模式
          </span>
          <span className="chip">
            <Ic n="download" />
            团队配置可导入导出
          </span>
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 9 · team room */
const ROOM: { me?: boolean; av: string; nm: string; ag?: string; mdl?: string; time: string; tag?: 'fail' | 'pass'; tagText?: string; d: number; body: ReactNode }[] = [
  { me: true, av: 'you', nm: '我', time: '09:40', d: 700, body: '给报表页加 CSV 导出，十万行数据也要扛得住。' },
  {
    av: 'av-lead', nm: '负责人', ag: 'claude', mdl: 'Claude Code', time: '09:41', d: 1900,
    body: (
      <>
        计划：① 流式导出接口 ② 导出按钮 ③ 测试。<span className="at">@开发</span> 负责 ①②，<span className="at">@测试</span> 用十万行数据验证，
        <span className="at">@审查</span> 测试通过后审查。
      </>
    ),
  },
  { av: 'av-dev', nm: '开发', ag: 'codex', mdl: 'Codex', time: '09:58', d: 3400, body: '已在我的分支完成接口和按钮，单元测试通过。' },
  {
    av: 'av-test', nm: '测试', ag: 'gemini', mdl: 'Gemini CLI', time: '10:06', tag: 'fail', tagText: 'E2E FAILED', d: 4900,
    body: (
      <>
        导出十万行时 30 秒超时。<span className="at">@开发</span>
      </>
    ),
  },
  { av: 'av-dev', nm: '开发', ag: 'codex', mdl: 'Codex', time: '10:19', d: 6400, body: '已修复。改为分块流式输出，十万行导出只需 2.1 秒。' },
  { av: 'av-test', nm: '测试', ag: 'gemini', mdl: 'Gemini CLI', time: '10:24', tag: 'pass', tagText: 'E2E PASSED', d: 7800, body: '十万行 2.1 秒，Excel 正常打开。' },
  { av: 'av-rev', nm: '审查', ag: 'claude', mdl: 'Claude Code', time: '10:31', tag: 'pass', tagText: 'PASS', d: 9200, body: '代码干净，测试覆盖，无回归。' },
  { av: 'av-lead', nm: '负责人', ag: 'claude', mdl: 'Claude Code', time: '10:32', d: 10600, body: '全部通过，任务转入待审查。' },
];

function Room() {
  return (
    <Sec k="room">
      <div className="hs-wrap hs-split wide-art">
        <div className="hs-text">
          <Eyebrow>团队模式实况</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            Bug，
            <br />
            他们自己
            <br />
            就抓住了。
          </h2>
          <p className="hs-lede a-rise" style={d(450)}>
            测试发现问题，开发修复，审查签字通过。你只需要看一条总结。
          </p>
          <div className="hs-48 glass a-rise" style={d(700)}>
            <div className="num">
              48<small>h</small>
            </div>
            <div className="txt">连续协作，攻克复杂任务（作者实测）</div>
          </div>
        </div>
        <Art x={750} y={84} w={1080} h={920}>
          <div className="app a-right" style={d(300)}>
            <div className="room-head">
              <div className="crumb">
                <span className="pdot" />
                shop-web <span>/</span> <span className="br">at/team/91c2</span>
              </div>
              <div className="app-title">
                <h4>报表页增加 CSV 导出</h4>
                <span className="pill">
                  <span className="s-run swap-out" style={d(11400)}>
                    <i />
                    进行中
                  </span>
                  <span className="s-rev swap-in" style={d(11400)}>
                    <i />
                    待审查
                  </span>
                </span>
              </div>
            </div>
            <div className="room-feed">
              {ROOM.map((m) => (
                <div className={clsx('rm', m.me && 'me')} key={m.d} style={d(m.d)}>
                  <div className={clsx('av', m.av)}>{m.me ? '我' : null}</div>
                  <div className="b">
                    <div className="meta">
                      <span className="nm">{m.nm}</span>
                      {m.mdl && (
                        <span className="mdl">
                          <Ag n={m.ag!} />
                          {m.mdl}
                        </span>
                      )}
                      <span>{m.time}</span>
                      {m.tag && (
                        <span className={clsx('tag', m.tag)}>
                          <Ic n={m.tag === 'fail' ? 'x' : 'check'} />
                          {m.tagText}
                        </span>
                      )}
                    </div>
                    <div className="bub">{m.body}</div>
                  </div>
                </div>
              ))}
            </div>
            <div className="active-work">
              <span className="spin" />
              <b>负责人</b>正在写总结…
            </div>
            <div className="composer">
              <div className="ph">在团队群里发消息…</div>
              <div className="bar">
                <Ic n="clip" />
                <Ic n="at" />
                <span className="sp" />
              </div>
            </div>
          </div>
        </Art>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 10 · manager */
const SUBS = [
  { nm: '1 · 共享仓库监听', seq: 'q:0,r:1500,v:3200,m:4300', s: 'm', ag: 'codex', who: 'Codex · at/4e1b', d: 1000 },
  { nm: '2 · 推送更新，取消轮询', seq: 'q:0,r:1800,v:3900,m:5000', s: 'm', ag: 'codex', who: 'Codex · at/8c27', d: 1150 },
  { nm: '3 · 更快的审查面板', seq: 'q:0,r:2300,v:4700,m:5900', s: 'm', ag: 'claude', who: 'Claude Code · at/67f0', d: 1300 },
  { nm: '4 · 加固与测试', seq: 'q:0,r:3000,v:6200', s: 'v', ag: 'codex', who: 'Codex · at/d679', d: 1450 },
];
const HANDOFF: [string | null, string][] = [
  ['h1x', '# Git 轮询重构'], ['h', '## 当前状态'], [null, '第 1–3 步已合并，第 4 步待审查。'], ['h', '## 关键决定'],
  [null, '- 每个仓库一个监听器，而不是每个标签页'], [null, '- 界面改为推送更新，不再轮询'], ['h', '## 下一步'],
  [null, '1. 审查第 4 步的 diff'], [null, '2. 重新跑全量测试'], [null, '3. 部署后测量效果'],
];

function Manager() {
  return (
    <Sec k="mgr">
      <div className="hs-wrap hs-split flip">
        <div className="hs-text">
          <Eyebrow>Agent 管理 Agent</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            你的 Agent，
            <br />
            也能当经理。
          </h2>
          <p className="hs-lede a-rise" style={d(450)}>
            借助 37 个内置工具，Agent 可以创建任务、给其他 Agent 写说明、启动它们、查看 diff、合并成果。共享的交接笔记，让每个人和每个 AI 都在同一页上。
          </p>
          <div className="hs-mini a-rise" style={d(900)}>
            <span className="cap">一台真实服务器 · 5 周</span>
            <div>
              <div className="n lime" data-count="52" data-count-delay="1000">
                52
              </div>
              <div className="l">个子任务，由 Agent 完成</div>
            </div>
            <div>
              <div className="n" data-count="12" data-count-delay="1100">
                12
              </div>
              <div className="l">来自同一次重构</div>
            </div>
            <div>
              <div className="n" data-count="209" data-count-delay="1200">
                209
              </div>
              <div className="l">份持续更新的交接笔记</div>
            </div>
          </div>
        </div>
        <Art x={810} y={130} w={1030} h={750}>
          <svg className="tree" viewBox="0 0 1920 1080">
            {[202, 324, 446, 568].map((y, i) => (
              <path d={`M1260 255 C1300 255 1300 ${y} 1340 ${y}`} key={y} style={d(900 + i * 150)} />
            ))}
          </svg>
          <div className="coord glass a-pop" style={d(500)}>
            <div className="k">
              <span className="mark" />
              协调者 Agent
            </div>
            <div className="t">重构 Git 状态轮询</div>
            <div className="c">
              <Ic n="tree" style={{ width: 16, height: 16 }} />
              12 个子任务
            </div>
          </div>
          <div className="handoff a-rise" style={d(1300)}>
            <div className="hdr">
              <Ic n="file" />
              交接笔记
              <span className="live">
                <i />
                Agent 更新中
              </span>
            </div>
            <div className="md">
              <div data-type-seq="" data-type-delay="1900" data-type-speed="24">
                {HANDOFF.map(([cls, t]) => (
                  <div className={cls ?? undefined} key={t}>
                    {t}
                  </div>
                ))}
              </div>
            </div>
          </div>
          <div className="subs">
            {SUBS.map((s) => (
              <div className="sub-card glass a-right" key={s.nm} style={d(s.d)}>
                <div className="top">
                  <span className="nm">{s.nm}</span>
                  <span className="stat-chip" data-s={s.s} data-seq={s.seq}>
                    <span className="q">排队</span>
                    <span className="r">
                      <i />
                      进行中
                    </span>
                    <span className="v">待审查</span>
                    <span className="m">
                      <Ic n="check" />
                      已合并
                    </span>
                  </span>
                </div>
                <div className="bot">
                  <Ag n={s.ag} />
                  {s.who}
                </div>
              </div>
            ))}
            <div className="more a-fade" style={d(1700)}>
              + 另外 8 个子任务
            </div>
          </div>
        </Art>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 11 · wake-ups */
const EVENTS = [
  { cls: 'lit', left: 120, d: 800, card: [-60, 240], icon: 'server', pin: 'zap', title: '构建', text: <>后台启动 10 分钟构建，<br />然后睡下</>, time: '23:40' },
  { cls: 'lit', left: 400, d: 2300, card: [-80, 240], icon: 'bell', pin: 'check', title: '被叫醒', text: '构建结束，Tower 叫醒 Agent 继续干活', time: '23:52' },
  { cls: 'warn', left: 780, d: 3500, card: [-120, 240], icon: 'hourglass', pin: 'moon', title: '额度用完', text: '触发 5 小时用量上限，07:00 重置', time: '02:13' },
  { cls: 'lit', left: 1220, d: 4900, card: [-140, 240], icon: 'sun', pin: 'sun', title: '自动恢复', text: <>额度一重置，<br />Agent 从断点接着干</>, time: '07:00' },
  { cls: 'lit', left: 1520, d: 6100, card: [-180, 240], icon: 'check', pin: 'bell', title: '完成', text: '你醒来时，已在等你审查', time: '07:26' },
] as const;

function Wake() {
  return (
    <Sec k="wake" chapter={['05', '放手']}>
      <div className="hs-wrap hs-head2">
        <div>
          <Eyebrow>自主运行</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            不用人盯的 Agent。
          </h2>
        </div>
        <p className="hs-lede a-rise" style={d(450)}>
          长任务交给后台服务。Agent 先去睡，任务结束、自己定的闹钟响起、或用量额度重置时，Tower 会叫醒它。再也没人需要敲一句“继续”。
        </p>
      </div>
      <div className="hs-wrap">
        <Art x={100} y={450} w={1720} h={370}>
          <div className="night a-fade" style={d(500)}>
            <div className="stars" />
            <div className="track">
              {[
                ['awake', 40, 30, 900],
                ['sleep', 70, 270, 1300],
                ['awake', 340, 380, 2700],
                ['sleep', 720, 440, 3700],
                ['awake', 1160, 300, 5100],
              ].map(([c, l, w, ms]) => (
                <span className={`seg ${c}`} key={`${l}`} style={d(ms as number, { left: l as number, width: w as number })} />
              ))}
            </div>
            <span className="zzz" style={d(1500, { left: 236 })}>
              z z z
            </span>
            <span className="zzz" style={d(3900, { left: 960 })}>
              z z z
            </span>
            {EVENTS.map((e) => (
              <div className={`ev ${e.cls}`} key={e.time} style={d(e.d, { left: e.left })}>
                <div className="ecard" style={{ left: e.card[0], width: e.card[1] }}>
                  <b>
                    <Ic n={e.icon} style={{ width: 16, height: 16 }} />
                    {e.title}
                  </b>
                  {e.text}
                </div>
                <span className="pin">
                  <Ic n={e.pin} />
                </span>
                <span className="time">{e.time}</span>
              </div>
            ))}
            <div className="agent-dot" />
          </div>
        </Art>
      </div>
      <div className="hs-wrap">
        <div className="hs-wake a-rise" style={d(1200)}>
          <div className="big">
            <div className="num" data-count="670" data-count-delay="1400" data-count-dur="2000">
              670
            </div>
            <div className="lbl">
              次自动唤醒
              <br />
              一台服务器，5 周内
            </div>
          </div>
          <div className="parts">
            {[
              [427, 1600, '后台任务结束'],
              [174, 1700, 'Agent 给自己定的闹钟'],
              [69, 1800, '用量额度重置'],
            ].map(([n, ms, t]) => (
              <div className="part glass" key={t}>
                <div className="n" data-count={n} data-count-delay={ms}>
                  {n}
                </div>
                <div className="t">{t}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 12 · mobile */
function Mobile() {
  return (
    <Sec k="mobile">
      <div className="hs-wrap hs-split">
        <div className="hs-text">
          <Eyebrow>随时随地</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            把控制塔
            <br />
            装进口袋。
          </h2>
          <p className="hs-lede a-rise" style={d(450)}>
            一键开启安全隧道，手机浏览器就能打开完整控制台。该审查时，桌面通知和飞书消息会提醒你。
          </p>
          <div className="hs-feats">
            {[
              ['tower', '一键开启安全隧道'],
              ['lock', '内置访问密码'],
              ['chat', '随时审查，随时回复'],
            ].map(([ic, t], i) => (
              <div className="a-left" key={t} style={d(800 + i * 150)}>
                <Ic n={ic} />
                {t}
              </div>
            ))}
          </div>
        </div>
        <Art x={680} y={90} w={1100} h={910}>
          <div className="phone-glow a-fade" style={d(300)} />
          <div className="phone a-rise" style={d(250)}>
            <div className="screen">
              <div className="island" />
              <div className="sbar">
                <span>9:41</span>
                <span className="ind">
                  <i style={{ height: 6 }} />
                  <i style={{ height: 9 }} />
                  <i style={{ height: 12 }} />
                  <span className="bat" />
                </span>
              </div>
              <div className="m-head">
                <span className="mark" />
                <span>
                  agent<span className="hy">-</span>tower
                </span>
                <span className="lock">
                  <Ic n="lock" />
                  已加密
                </span>
              </div>
              <div className="m-title">
                <b>任务</b>
                <span>3 个进行中 · 2 个待审查</span>
              </div>
              <div className="m-list">
                <div className="m-grp rev">
                  <span>待审查</span>
                  <span>2</span>
                </div>
                <div className="m-row hl">
                  <span className="st rev" />
                  <span className="tt">报表页增加 CSV 导出</span>
                  <span className="unread" />
                </div>
                <div className="m-row">
                  <span className="st rev" />
                  <span className="tt">文档翻译成日文</span>
                </div>
                <div className="m-grp">
                  <span>进行中</span>
                  <span>3</span>
                </div>
                {[
                  ['修复不稳定的结账测试', 'claude'],
                  ['设置页支持深色模式', 'gemini'],
                  ['升级到 Vite 7', 'cursor'],
                ].map(([t, ag]) => (
                  <div className="m-row" key={t}>
                    <span className="st run" />
                    <span className="tt">{t}</span>
                    <Ag n={ag} />
                  </div>
                ))}
                <div className="m-grp">
                  <span>待处理</span>
                  <span>3</span>
                </div>
                <div className="m-row">
                  <span className="st pend" />
                  <span className="tt">每周用量报告</span>
                </div>
                <div className="m-row">
                  <span className="st pend" />
                  <span className="tt">审计 npm 依赖</span>
                </div>
                <div className="m-grp">
                  <span>已完成</span>
                  <span>27</span>
                </div>
              </div>
            </div>
          </div>
          <div className="notif">
            <span className="app-ic" />
            <div>
              <div className="h">
                Agent Tower<span>现在</span>
              </div>
              <div className="m">「报表页增加 CSV 导出」已可审查。</div>
            </div>
          </div>
        </Art>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 13 · language */
function Language() {
  return (
    <Sec k="lang">
      <div className="hs-wrap hs-head2">
        <div>
          <Eyebrow>语言</Eyebrow>
          <h2 className="hs-h2 grad a-rise" style={d(250)}>
            用母语思考，
            <br />
            用任何语言交付。
          </h2>
        </div>
        <p className="hs-lede a-rise" style={d(450)}>
          用你最顺手的语言写需求，Agent 收到的是地道英文，回复再译回你的语言。代码、路径、链接一字不改。
        </p>
      </div>
      <div className="hs-wrap">
        <Art x={100} y={500} w={1720} h={300}>
          <div className="flow">
            <div className="fcol a-rise" style={d(700)}>
              <div className="lbl">
                你写的<span className="tagl">中文</span>
              </div>
              <div className="ubub">给报表页加 CSV 导出，十万行也要快。</div>
            </div>
            <div className="farrow a-fade" style={d(1300)}>
              <Ic n="arrow-r" />
            </div>
            <div className="fcol a-rise" style={d(1400)}>
              <div className="lbl">
                Agent 收到的<span className="tagl">EN</span>
              </div>
              <div className="ebox">
                <span data-type="" data-type-delay="1900" data-type-speed="22">
                  Add CSV export to the reports page. It must stay fast at 100k rows.
                </span>
              </div>
            </div>
            <div className="farrow a-fade" style={d(2600)}>
              <Ic n="arrow-r" />
            </div>
            <div className="fcol a-rise" style={d(2600)}>
              <div className="lbl">
                你看到的<span className="tagl">中文</span>
              </div>
              <div className="abox">
                <div className="who">
                  <Ag n="codex" />
                  Codex
                  <span className="tr">
                    <Ic n="eye" />
                    原文
                  </span>
                </div>
                <div className="para">
                  <div className="en">
                    Done. Rows now stream in chunks, so 100k rows export in 2.1 s. See <code>api/export.ts</code>.
                  </div>
                  <div className="zh">
                    完成。数据改为分块流式输出，十万行导出只需 2.1 秒。详见 <code>api/export.ts</code>。
                  </div>
                </div>
              </div>
            </div>
          </div>
        </Art>
      </div>
      <div className="hs-wrap">
        <div className="hs-chips a-fade" style={d(4300)}>
          <span className="chip">
            <Ic n="code" />
            代码、路径、链接保持原样
          </span>
          <span className="chip">
            <Ic n="eye" />
            原文随时可看
          </span>
          <span className="chip">
            <Ic n="toggle" />
            默认关闭 · 使用你配置的翻译模型
          </span>
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 14 · everything else */
const TILES: [string, string, string][] = [
  ['terminal', '真·终端', '浏览器里的完整终端'],
  ['code', '代码编辑器', '用 Monaco 浏览和编辑文件'],
  ['merge', 'Diff 与合并', '逐行审查，一键合并'],
  ['globe', '实时预览', '随处打开 Agent 的 localhost'],
  ['server', '后台服务', '托管开发服务器和长构建'],
  ['shield', '权限模式', '询问 · 沙箱 · 完全访问'],
  ['moon', '自动休眠', '闲置工作区休眠，按需唤醒'],
  ['image', '富消息', '图片、文件、Mermaid 图表'],
  ['slash', '斜杠命令', '所有命令，一个 / 搞定'],
  ['tree', '嵌套子任务', '三层结构，各自独立分支'],
  ['monitor', '桌面 · Docker · npm', '想怎么跑都行'],
  ['folder', '任意文件夹', 'Git 仓库或普通目录都行'],
];

function Wall() {
  return (
    <Sec k="wall" chapter={['06', '更多能力']}>
      <div className="hs-wrap">
        <Eyebrow>还有更多</Eyebrow>
        <h2 className="hs-h2 grad a-rise" style={d(250)}>
          控制塔该有的，全都有。
        </h2>
        <div className="hs-wall">
          {TILES.map(([ic, t, s], i) => (
            <div className="tile glass" key={t} style={d(400 + (i % 4) * 80 + Math.floor(i / 4) * 120)}>
              <Ic n={ic} />
              <div className="tt">{t}</div>
              <div className="ss">{s}</div>
            </div>
          ))}
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 15 · proof */
const PROOF: { cap: string; ms: number; nums: [string, number, string, string?, boolean?][] }[] = [
  { cap: '代码库 · 10 个月', ms: 500, nums: [['589', 700, '次提交'], ['131', 780, '行产品代码', 'K'], ['84', 860, '行测试代码', 'K'], ['37', 940, '个 Agent 可调用的工具', undefined, true]] },
  { cap: '一台自托管服务器 · 5 周', ms: 800, nums: [['223', 1000, '个任务'], ['291', 1080, '次 Agent 会话'], ['2220', 1160, '条发给 Agent 的消息'], ['670', 1240, '次自动唤醒', undefined, true]] },
];

function Proof() {
  return (
    <Sec k="proof" chapter={['07', '实证']}>
      <div className="hs-wrap">
        <Eyebrow>真实数据</Eyebrow>
        <h2 className="hs-h2 a-rise" style={d(250)}>
          <span className="grad">Agent Tower，是用</span> <span className="tw">Agent Tower</span> <span className="grad">造出来的。</span>
        </h2>
        {PROOF.map((g) => (
          <div className="hs-proof a-rise" key={g.cap} style={d(g.ms)}>
            <div className="cap">{g.cap}</div>
            <div className="row4">
              {g.nums.map(([n, ms, l, unit, hl]) => (
                <div className={clsx('pnum glass', hl && 'hl')} key={l}>
                  <div className="n">
                    <span data-count={n} data-count-delay={ms}>
                      {Number(n).toLocaleString('en-US')}
                    </span>
                    {unit && <small>{unit}</small>}
                  </div>
                  <div className="l">{l}</div>
                </div>
              ))}
            </div>
          </div>
        ))}
        <div className="hs-metaline a-fade" style={d(2000)}>
          <span className="dot-live" />
          这个页面上的内容，从调研、写作到制作，都由一个 AI Agent 在 Agent Tower 的任务里完成。
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ real recordings */
// H.264 loops made from the original GIFs (1.1 MB -> 0.2 MB and 7.1 MB -> 1.8 MB, same frames).
// Each poster is the video's first frame, so the start of playback does not jump.
const DEMOS = [
  {
    id: 'solo',
    label: '单 Agent',
    video: '/img/demos/agent-tower-demo-zh.mp4',
    poster: '/img/demos/agent-tower-demo-zh-poster.webp',
    alt: '选择 Agent、使用 Codex 执行任务，并观察任务从运行中流转到待审查',
  },
  {
    id: 'team',
    label: '团队模式',
    video: '/img/demos/agent-tower-team-demo-zh.mp4',
    poster: '/img/demos/agent-tower-team-demo-zh-poster.webp',
    alt: 'TeamRun 中负责人拆解任务，实施、审查和测试成员依次完成工作，任务最终进入待审查',
  },
] as const;

/** Downloads nothing until it comes near the screen, plays while visible and pauses when scrolled away.
 *  With "reduce motion" it never starts by itself and shows the player controls instead. */
function DemoVideo({ demo }: { demo: (typeof DEMOS)[number] }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [near, setNear] = useState(false);
  const [still, setStill] = useState(false);
  const video = useBaseUrl(demo.video);
  const poster = useBaseUrl(demo.poster);
  useEffect(() => {
    const v = ref.current;
    if (!v) return undefined;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setStill(reduce);
    v.muted = true; // muted autoplay is always allowed; React does not put `muted` into the server HTML
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1];
        if (e.isIntersecting) {
          setNear(true);
          if (!reduce) v.play().catch(() => {});
        } else {
          v.pause();
        }
      },
      { rootMargin: '300px 0px' },
    );
    io.observe(v);
    return () => io.disconnect();
  }, []);
  return (
    <video
      aria-label={demo.alt}
      controls={still}
      loop
      muted
      playsInline
      poster={near ? poster : undefined}
      preload="none"
      ref={ref}
      src={video}
    />
  );
}

function Demo() {
  const [active, setActive] = useState<(typeof DEMOS)[number]['id']>('solo');
  const demo = DEMOS.find((x) => x.id === active) ?? DEMOS[0];
  return (
    <Sec k="demo">
      <div className="hs-wrap hs-center">
        <Eyebrow>真实录屏</Eyebrow>
        <h2 className="hs-h2 grad a-rise" style={d(250)}>
          不是概念图，是它真实的样子。
        </h2>
      </div>
      <div className="hs-wrap">
        <figure className="hs-demo a-rise" style={d(450)}>
          <div className="bar">
            <span className="dots">
              <i />
              <i />
              <i />
            </span>
            <div className="tabs" role="group" aria-label="选择演示">
              {DEMOS.map((x) => (
                <button aria-pressed={active === x.id} key={x.id} onClick={() => setActive(x.id)} type="button">
                  {x.label}
                </button>
              ))}
            </div>
          </div>
          <div className="media">
            <DemoVideo demo={demo} key={demo.id} />
          </div>
        </figure>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 16 · the new way */
const STEPS: [string, ReactNode, string, boolean?][] = [
  ['01', <>写任务，<br />而不是写提示词</>, '把每个想法都丢上看板。'],
  ['02', <>让它们<br />并行运行</>, '各自独立分支，各用合适的模型。'],
  ['03', <>让 Agent<br />组队协作</>, '拆解、实现、审查、测试、交接。'],
  ['04', <>你来审查<br />和合并</>, '在电脑前，或在手机上。', true],
];

function Way() {
  return (
    <Sec k="way" chapter={['08', '轮到你了']}>
      <div className="hs-wrap">
        <Eyebrow>新的工作方式</Eyebrow>
        <h2 className="hs-h1 grad a-rise" style={d(250)}>
          你不必再当
          <br />
          那个打字员。
        </h2>
        <div className="hs-steps">
          <div className="line" />
          {STEPS.map(([n, t, s, ghost], i) => (
            <div className={clsx('step a-rise', ghost && 'ghost')} key={n} style={d(700 + i * 300)}>
              <div className="num">{n}</div>
              <div className="tt">{t}</div>
              <div className="ss">{s}</div>
            </div>
          ))}
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ 17 · get started */
const NEXT = [
  ['01', '安装并启动', '用全局 CLI 或源码开发模式跑起 Agent Tower。', '/docs/getting-started/quick-start'],
  ['02', '理解核心工作流', '从创建任务到 agent 执行，再到审查和合并。', '/docs/guide/workflow'],
  ['03', '接入 MCP', '让 AI agent 直接读取和操作任务板。', '/docs/integrations/mcp'],
] as const;

function Finale() {
  return (
    <Sec k="cta">
      <div className="sky" />
      <canvas className="runway" data-runway="cta" data-floor="0.93" />
      <div className="cta-logo a-zoom" style={d(200)}>
        <div className="floor-glow" />
        <Logo />
      </div>
      <div className="hs-wrap cta-copy">
        <Eyebrow ms={300}>两条命令，即可开始</Eyebrow>
        <h2 className="hs-h1 a-rise" style={d(450)}>
          <span className="grad">别再盯着 AI 打字了。</span>
          <span className="l2">去指挥你的控制塔。</span>
        </h2>
        <div className="hs-term a-rise" style={d(800)}>
          <div className="term-bar">
            <span className="tl r" />
            <span className="tl y" />
            <span className="tl g" />
            <span className="t">~</span>
          </div>
          <div className="term-body">
            <span className="p">{'$ '}</span>
            <span data-type="" data-type-delay="1500" data-type-speed="45">
              npm install -g agent-tower
            </span>
            {'\n'}
            <span className="p">{'$ '}</span>
            <span data-type="" data-type-delay="3100" data-type-speed="45">
              agent-tower
            </span>
            {'\n'}
            <span className="c a-fade" style={d(3800)}>
              # 然后打开 <span className="lime">http://localhost:12580</span>
            </span>
            <span className="cursor" />
          </div>
        </div>
        <div className="hs-actions a-rise" style={d(1300)}>
          <Link className="hs-btn primary" to="/docs/getting-started/quick-start">
            快速开始
          </Link>
          <Link className="hs-btn" href="https://github.com/agent-tower/core">
            <Ic n="github" />
            GitHub
          </Link>
        </div>
        <div className="hs-foot a-fade" style={d(1600)}>
          <span>免费开源</span>
          <span className="sep" />
          <span>Apache-2.0</span>
          <span className="sep" />
          <span>Node.js 22.19+</span>
        </div>
      </div>
      <div className="hs-wrap">
        <div className="hs-next">
          {NEXT.map(([n, t, s, to], i) => (
            <Link className="glass a-rise" key={n} style={d(1800 + i * 120)} to={to}>
              <span className="n">{n}</span>
              <strong>{t}</strong>
              <p>{s}</p>
            </Link>
          ))}
        </div>
      </div>
    </Sec>
  );
}

/* ------------------------------------------------------------------ page */
export default function HomeStory() {
  const ref = useRef<HTMLDivElement>(null);
  const vars = {
    '--logo': `url(${useBaseUrl('/img/home/logo-760.webp')})`,
    '--logo-sm': `url(${useBaseUrl('/img/home/logo-96.webp')})`,
    '--av-lead': `url(${useBaseUrl('/img/home/av-03-tester.webp')})`,
    '--av-dev': `url(${useBaseUrl('/img/home/av-01-developer.webp')})`,
    '--av-rev': `url(${useBaseUrl('/img/home/av-15-reviewer.webp')})`,
    '--av-test': `url(${useBaseUrl('/img/home/av-04-devops.webp')})`,
  } as Vars;
  const logoUrl = useBaseUrl('/img/home/logo-760.webp');

  useEffect(() => (ref.current ? initHomeFx(ref.current, { logoUrl }) : undefined), [logoUrl]);

  return (
    <div className="at-home" ref={ref} style={vars}>
      <svg aria-hidden="true" dangerouslySetInnerHTML={{ __html: SPRITE_DEFS }} height="0" style={{ position: 'absolute' }} width="0" />
      {/* without JavaScript: no entrance animations, text only */}
      <noscript>
        <style>{'.at-home .fx *{animation:none!important}.at-home .ab{display:none}'}</style>
      </noscript>
      <Hero />
      <Hook />
      <Chaos />
      <Reveal />
      <Board />
      <Isolation />
      <Cost />
      <Team />
      <Room />
      <Manager />
      <Wake />
      <Mobile />
      <Language />
      <Wall />
      <Proof />
      <Demo />
      <Way />
      <Finale />
    </div>
  );
}
