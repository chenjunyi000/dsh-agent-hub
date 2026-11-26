// Renders the new panels' markup with the plugin stylesheet for a geometry check.
import fs from 'node:fs';
import { chromium } from 'playwright';

const source = fs.readFileSync('client/client.js', 'utf8');
const open = 'const CSS = `';
const start = source.indexOf(open) + open.length;
const css = source.slice(start, source.indexOf('`;', start));

const chevron = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M6 3l5 5-5 5"/></svg>';

const html = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8">
<style>
:root{--dsw-alias-label-primary:#f3f4f6;--dsw-alias-bg-layer-1:#151515;--dsw-alias-state-business-primary:#4d6bfe}
body{margin:0;background:#151515;color:#f3f4f6;font-family:-apple-system,"Segoe UI","PingFang SC",sans-serif}
${css}
</style></head><body>
<div class="ah-root ah-settings">
  <header class="ah-head"><div><h2>智能体</h2></div></header>
  <nav class="ah-tabs" role="tablist">
    <button class="ah-tab is-active">智能体框架</button><button class="ah-tab">提供方</button><button class="ah-tab">智能体团队</button><button class="ah-tab">模型路由</button>
  </nav>
  <div class="ah-root">
    <section class="ah-card"><div class="ah-rows">
      <div class="ah-row"><div class="ah-row-label"><strong>Default agent</strong><small>省略 agent 参数时使用这个 harness</small></div>
        <div class="ah-row-value"><div class="ah-pick"><span class="ah-avatar" style="background:#d97757">C</span>
          <select class="ah-pick-select"><option>Claude Code</option></select><span class="ah-chevron">${chevron}</span></div></div></div>
      <div class="ah-row"><div class="ah-row-label"><strong>Project checks after turns</strong><small>每轮结束后，用你的 shell、PATH 与凭据运行项目自己的测试或检查命令；失败会排一次修复。</small></div>
        <div class="ah-row-value"><button class="ah-switch is-on" role="switch" aria-checked="true"><span class="ah-knob"></span></button></div></div>
    </div></section>
    <div class="ah-heading"><h3>Installed agents</h3><div class="ah-heading-actions"><button class="ah-icon-btn">&#8635;</button></div></div>
    <section class="ah-card"><div class="ah-rows">
      <button class="ah-agent" aria-expanded="true"><span class="ah-avatar" style="background:#d97757">C</span>
        <span class="ah-agent-main"><span class="ah-agent-name">Claude Code</span><span class="ah-agent-sub">v1.9.0</span></span>
        <span class="ah-agent-status is-on"><span class="ah-dot is-on"></span>Installed</span>
        <span class="ah-chevron is-open">${chevron}</span></button>
      <div class="ah-detail">
        <div class="ah-detail-line"><b>Version</b><span>v1.9.0</span></div>
        <div class="ah-detail-line"><b>Location</b><span class="ah-code">C:/bin/claude.cmd</span></div>
        <div class="ah-detail-line"><b>Models</b><span class="ah-detail-models"><span class="ah-chip">sonnet-4.5</span><span class="ah-chip">opus-4.6</span></span></div>
        <div class="ah-detail-line"><b>Adapter</b><span>claude-cli</span></div>
        <div class="ah-detail-actions"><button class="ah-btn" disabled>Default agent</button><button class="ah-btn ah-btn-ghost">复制安装命令</button></div>
      </div>
      <button class="ah-agent"><span class="ah-avatar" style="background:#7aa2f7">X</span>
        <span class="ah-agent-main"><span class="ah-agent-name">Codex</span><span class="ah-agent-sub">未检测到可执行文件</span></span>
        <span class="ah-agent-status"><span class="ah-dot is-off"></span>Not installed</span>
        <span class="ah-chevron">${chevron}</span></button>
    </div><p class="ah-note">状态只反映本机 PATH 与 npm 发布源；不会自动安装或修改全局环境。</p></section>
    <details class="ah-advanced"><summary class="ah-fold"><span class="ah-chevron">${chevron}</span>Advanced</summary>
      <div class="ah-fold-body"><div class="ah-provider-actions"><button class="ah-btn">发现全部模型</button></div>
      <p class="ah-note">GLM 与 MiMo 复用 Claude Code 的 harness。</p></div></details>

    <div class="ah-heading"><h3>Sign-ins and keys</h3></div>
    <div class="ah-provider-list">
      <section class="ah-provider"><button class="ah-provider-head" aria-expanded="true"><span class="ah-provider-icon" style="background:#4d6bfe">C</span>
        <span class="ah-provider-main"><strong>Claude Code</strong><small>claude · ANTHROPIC_API_KEY</small></span>
        <span class="ah-key-state ah-key-saved">Key saved</span>
        <span class="ah-chevron is-open">${chevron}</span></button>
        <div class="ah-provider-body"><p>Anthropic 兼容端点。Base URL 为空表示沿用 CLI 自己的登录与端点。</p>
          <div class="ah-provider-grid">
            <label><span>Base URL</span><input class="ah-input" placeholder="Anthropic API base URL"><button class="ah-btn">Save</button></label>
            <label><span>API key</span><input class="ah-input" type="password" placeholder="输入新密钥以替换"><div class="ah-provider-actions"><button class="ah-btn">Save key</button><button class="ah-btn ah-btn-ghost">Remove</button></div></label>
          </div>
          <p class="ah-provider-hint">密钥只写入本机 secrets.json（0600），不会回传浏览器。</p>
          <div class="ah-provider-models"><span class="ah-chip">sonnet-4.5</span><span class="ah-chip is-ok">CLI 已安装</span></div>
          <div class="ah-provider-discovered"><div class="ah-provider-actions"><button class="ah-btn ah-btn-ghost">发现模型</button><span class="ah-key-state">1 分钟前发现</span></div>
            <div class="ah-provider-models"><span class="ah-chip is-ok">gpt-5.4</span></div></div>
        </div></section>
      <section class="ah-provider"><button class="ah-provider-head" aria-expanded="false"><span class="ah-provider-icon" style="background:#2a2a2a">G</span>
        <span class="ah-provider-main"><strong>GLM Coding Plan</strong><small>claude · ZAI_API_KEY</small></span>
        <span class="ah-key-state ah-key-env">From environment</span>
        <span class="ah-chevron">${chevron}</span></button></section>
    </div>
    <p class="ah-note">密钥只写入 $DSH_HOME/agent-hub/secrets.json（0600）。</p>

    <section class="ah-card"><div class="ah-rows">
      <div class="ah-row"><div class="ah-row-label"><strong>Model routing</strong><small>本地启发式评分：按候选模型的成功率与成本排序。</small></div></div>
      <div class="ah-row"><div class="ah-row-label"><strong>Mode</strong><small>Cheap 取最低成本。</small></div>
        <div class="ah-row-value"><div class="ah-seg" role="radiogroup">
          <button class="is-active">Cheap</button><button>Balanced</button><button>Best</button></div></div></div>
      <div class="ah-row"><div class="ah-row-label"><strong>Minimum chance of success</strong><small>只有成功率 ≥ 50% 的候选才参与。</small></div>
        <div class="ah-row-value"><input class="ah-input ah-num" type="number" value="50"></div></div>
      <div class="ah-row"><div class="ah-row-label"><strong>Profiler</strong><small>本插件没有 ONNX profiler。</small></div>
        <div class="ah-row-value"><span class="ah-key-state ah-key-saved">Local heuristic</span></div></div>
    </div></section>
    <div class="ah-heading"><h3>Try routing</h3></div>
    <section class="ah-card"><div class="ah-routing-try">
      <textarea class="ah-textarea" rows="3" placeholder="描述一个任务…"></textarea>
      <button class="ah-btn ah-btn-primary">Route</button>
      <div class="ah-route-result">
        <div class="ah-route-pick"><span class="ah-avatar is-lg" style="background:#d97757">C</span><strong>sonnet-4.5</strong><small>Claude Code</small>
          <span class="ah-chip is-ok">86% 成功率</span><span class="ah-chip">成本指数 3</span><span class="ah-chip">难度 6/10</span></div>
        <div class="ah-route-rows">
          <div class="ah-route-row is-pick"><span>Pick</span><span class="ah-route-name"><span class="ah-avatar" style="background:#d97757">C</span> sonnet-4.5</span><span>86%</span><span>$3.00</span></div>
          <div class="ah-route-row"><span>Also</span><span class="ah-route-name"><span class="ah-avatar" style="background:#7aa2f7">X</span> gpt-5.4</span><span>80%</span><span>$5.00</span></div>
        </div>
        <p class="ah-note">balanced：成功率与成本加权</p></div>
    </div></section>
  </div>
</div>
</body></html>`;

fs.writeFileSync('.p6-preview.html', html);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
await page.goto('file://' + process.cwd().replace(/\\/g, '/') + '/.p6-preview.html');
await page.screenshot({ path: '.p6-preview.png', fullPage: true });
const box = await page.evaluate(() => {
  const q = (selector) => document.querySelector(selector);
  const card = q('.ah-settings');
  const outer = q('.ah-card');
  const row = q('.ah-row');
  const title = q('.ah-row-label strong');
  const sub = q('.ah-row-label small');
  const btn = q('.ah-btn');
  const sw = q('.ah-switch');
  const seg = q('.ah-seg');
  const heading = q('.ah-heading');
  const pick = q('.ah-pick');
  const tallRow = document.querySelectorAll('.ah-row')[1];
  return {
    contentWidth: Math.round(card.getBoundingClientRect().width),
    cardRadius: getComputedStyle(outer).borderTopLeftRadius,
    cardPadding: getComputedStyle(outer).padding,
    rowMinHeight: getComputedStyle(row).minHeight,
    rowHeight: Math.round(row.getBoundingClientRect().height),
    tallRowHeight: Math.round(tallRow.getBoundingClientRect().height),
    titleSize: getComputedStyle(title).fontSize,
    titleWeight: getComputedStyle(title).fontWeight,
    subSize: getComputedStyle(sub).fontSize,
    btnHeight: Math.round(btn.getBoundingClientRect().height),
    btnRadius: getComputedStyle(btn).borderTopLeftRadius,
    switchBox: [Math.round(sw.getBoundingClientRect().width), Math.round(sw.getBoundingClientRect().height)],
    segHeight: Math.round(seg.getBoundingClientRect().height),
    headingHeight: Math.round(heading.getBoundingClientRect().height),
    headingSize: getComputedStyle(heading).fontSize,
    pickHeight: Math.round(pick.getBoundingClientRect().height),
    innerCardInset: getComputedStyle(outer, '::before').inset,
    innerCardRadius: getComputedStyle(outer, '::before').borderTopLeftRadius,
    docHeight: document.documentElement.scrollHeight,
  };
});
console.log(JSON.stringify(box, null, 1));
await browser.close();
