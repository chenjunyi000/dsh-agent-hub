/**
 * dsh-agent-hub browser half.
 *
 * One zero-build ModuleLoader closure: settings.section (agent catalog and
 * defaults) plus the official conversation.session.header.corner (team card).
 * Only `react` is required; every surface is plain createElement and the
 * stylesheet is injected once with native DSH tokens.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-hub',
  factory: (require) => {
    const React = require('react');
    const { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React;
    const h = React.createElement;
    // The composer model seat reads the host's session stores. A React without
    // `useSyncExternalStore` still gets the current snapshot, only without live updates.
    const useExternalStore = typeof useSyncExternalStore === 'function'
      ? useSyncExternalStore
      : (subscribe, getSnapshot) => getSnapshot();

    const PLUGIN_ID = 'dsh-agent-hub';
    const API = `/plugin/${PLUGIN_ID}`;
    const STYLE_ID = PLUGIN_ID;
    const POLL_MS = 4000;

    /* ------------------------------------------------------------------ css */

    const CSS = `/* PandaCode design system (docs/p6-parity-spec.md §1). One token block; every surface,
   hairline and colour in this sheet derives from it. Literal greys do not appear below. */
/* The host's settings plate is 800px. PandaCode's settings page is a full page (nav + 720px
   panel); widen the plate only while our section is mounted, then let the host's own nav and
   scroll area keep working. No other DSH surface is touched. */
[class*="_panel"]:has(.ah-settings){width:min(1240px,calc(100vw - 48px))!important}
[class*="_panel"]:has(.ah-settings)>[class*="_content"]{width:auto!important;min-width:0}
[class*="_panel"]:has(.ah-settings) [class*="_options"]{width:auto!important;max-width:none!important}
.ah-root{--ah-text:var(--dsw-alias-label-primary,#f3f4f6);--ah-muted:color-mix(in srgb,var(--ah-text) 60%,transparent);--ah-faint:color-mix(in srgb,var(--ah-text) 66%,transparent);--ah-page:var(--dsw-alias-bg-layer-1,#151515);--ah-avatar-ink:#fff;--ah-glass:rgb(255 254 250 / .82);--ah-glass-solid:#fffefa;--ah-card:color-mix(in srgb,var(--ah-text) 2%,transparent);--ah-card-inner:color-mix(in srgb,var(--ah-text) 3.5%,transparent);--ah-card-2:var(--ah-card-inner);--ah-raised:color-mix(in srgb,var(--ah-text) 6%,transparent);--ah-line:color-mix(in srgb,var(--ah-text) 7%,transparent);--ah-line-2:color-mix(in srgb,var(--ah-text) 16%,transparent);--ah-accent:var(--dsw-alias-state-business-primary,#15a0ec);--ah-accent-soft:color-mix(in srgb,var(--ah-accent) 14%,transparent);--ah-success:var(--dsw-alias-state-success-primary,#3fba50);--ah-danger:var(--dsw-alias-state-error-primary,#d93025);--ah-warn:#a8700a;--ah-info:#2f6fc7;--ah-team:#b897fb;--ah-worktree:#f27fb2;--ah-plan:#85aeff;--ah-full:#a8700a;--ah-hover:color-mix(in srgb,var(--ah-text) 5%,transparent);--ah-press:color-mix(in srgb,var(--ah-text) 8%,transparent);--ah-radius-card:16px;--ah-radius-inner:10px;--ah-radius-control:8px;--ah-shadow-card:0 1px 2px rgb(0 0 0 / .04),0 2px 8px rgb(0 0 0 / .04);--ah-shadow-raised:0 1px 2px rgb(0 0 0 / .08),0 1px 1px rgb(0 0 0 / .04);--ah-shadow-pop:0 10px 40px rgb(0 0 0 / .14);--ah-shadow-track:inset 0 1px 1px rgb(0 0 0 / .04);--ah-shadow-thumb:inset 0 0 0 1px var(--ah-line-2),var(--ah-shadow-raised);color:var(--ah-text);font-family:var(--dsh-font-family-text-default,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif);font-size:14px;line-height:1.45}
/* Dark palette. The rule above is PandaCode's light one (design-system.css
   :root, tokens.css): warm white glass, ink hairlines, shadows that barely
   show. The host switches palettes with body[data-ds-dark-theme], the selector
   its own packages theme by; under it these are the dark values. */
body[data-ds-dark-theme] .ah-root{--ah-faint:color-mix(in srgb,var(--ah-text) 55%,transparent);--ah-glass:rgb(34 34 34 / .82);--ah-glass-solid:#222;--ah-success:#3fba50;--ah-danger:#fa524a;--ah-warn:#f5a524;--ah-info:#15a0ec;--ah-full:#f5a524;--ah-shadow-card:0 1px 2px rgb(0 0 0 / .3),0 2px 6px rgb(0 0 0 / .25);--ah-shadow-raised:0 1px 2px rgb(0 0 0 / .45),0 1px 1px rgb(0 0 0 / .25);--ah-shadow-pop:0 10px 40px rgb(0 0 0 / .45);--ah-shadow-track:inset 0 1px 1px rgb(0 0 0 / .12);--ah-shadow-thumb:inset 0 1px 0 var(--ah-line-2),0 1px 2px rgb(0 0 0 / .4)}
.ah-root *{box-sizing:border-box}
.ah-root button{font:inherit}
.ah-root input,.ah-root select,.ah-root textarea{font:inherit;color:inherit}
.ah-root :focus-visible{outline:2px solid var(--ah-accent);outline-offset:2px;border-radius:7px}
.ah-settings{width:min(720px,calc(100% - 48px));margin:0 auto;padding:36px 0 64px}
.ah-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;min-height:28px;margin:0 0 18px}
.ah-head h2{margin:0;font-size:19px;line-height:1.3;font-weight:600;letter-spacing:-.015em}
.ah-head p{margin:4px 0 0;color:var(--ah-muted);font-size:13px}
.ah-head-actions{display:flex;gap:8px;align-items:center;flex:0 0 auto}
/* Section heading: 13px muted, 28px row, 24/6 margins, 10px inset. */
.ah-heading{display:flex;align-items:center;gap:8px;min-height:28px;margin:24px 0 6px;padding:0 10px;color:var(--ah-muted);font-size:13px;font-weight:400}
.ah-heading h3{margin:0;font-size:13px;font-weight:400;color:inherit}
.ah-heading-actions{display:flex;align-items:center;gap:4px;margin-left:auto;color:var(--ah-muted)}
/* Outer card (16px radius, hairline, card fill, soft shadow, 6px padding) with an inner card
   (10px radius, inner fill, own hairline) behind the rows. */
.ah-card{position:relative;isolation:isolate;display:flex;flex-direction:column;gap:0;min-width:0;margin:0 0 12px;padding:13px;border:1px solid var(--ah-line);border-radius:16px;background:var(--ah-card);box-shadow:var(--ah-shadow-card)}
.ah-card::before{content:"";position:absolute;inset:6px;z-index:-1;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner);box-shadow:var(--ah-shadow-card);pointer-events:none}
.ah-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:32px;padding:0 2px 6px}
.ah-card-head h3{margin:0;font-size:13px;font-weight:400;color:var(--ah-muted)}
.ah-card-head span{color:var(--ah-faint);font-size:13px}
.ah-card-head-actions{display:flex;align-items:center;gap:4px;color:var(--ah-muted)}
.ah-card-head-actions .ah-icon-btn{width:26px;height:26px}
/* Rows: 40px single line, 48px with a subtitle, 4px 12px padding, 15px title, 13px subtitle. */
.ah-rows{display:flex;flex-direction:column;gap:0;min-width:0;padding:0}
/* The value column is as wide as its control and at most 64% of the row
   (fit-content on the track). A max-width in percent on the control itself
   resolves against that same track, so it limited itself and cut a long model
   id down to the control's minimum. */
.ah-row{display:grid;grid-template-columns:minmax(0,1fr) fit-content(64%);gap:12px;align-items:center;min-height:40px;padding:4px 12px;border-radius:8px}
.ah-row:has(.ah-row-label small){min-height:48px}
.ah-row.is-click{cursor:pointer}
.ah-row.is-click:hover{background:var(--ah-hover)}
.ah-row-label{display:flex;flex-direction:column;gap:1px;min-width:0}
.ah-row-label strong{font-size:15px;font-weight:450;letter-spacing:.01em;line-height:1.3;color:var(--ah-text)}
.ah-row-label small{font-size:13px;line-height:1.4;color:var(--ah-muted)}
.ah-row-value{display:flex;align-items:center;gap:8px;justify-self:end;min-width:0;max-width:100%;flex:0 0 auto}
.ah-row-value .ah-select,.ah-row-value .ah-input{min-width:0}
.ah-row:has(.ah-seg){grid-template-columns:minmax(0,1fr) auto}
.ah-row:has(.ah-seg) .ah-row-value{max-width:100%}
/* Controls. */
.ah-select,.ah-input,.ah-textarea{background:var(--ah-card-inner);border:1px solid var(--ah-line);color:var(--ah-text);border-radius:8px;padding:0 12px;min-height:34px;font-size:14px;min-width:150px;max-width:100%}
.ah-select:hover,.ah-input:hover,.ah-textarea:hover{border-color:var(--ah-line-2)}
.ah-select:disabled,.ah-input:disabled{opacity:.5;cursor:not-allowed}
.ah-textarea{width:100%;min-width:0;padding:9px 12px;min-height:76px;line-height:1.5;resize:vertical}
.ah-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 14px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-raised);color:var(--ah-text);font-size:14px;white-space:nowrap;cursor:pointer;box-shadow:var(--ah-shadow-raised)}
.ah-btn:hover{border-color:var(--ah-line-2);background:var(--ah-press)}
.ah-btn:disabled{opacity:.45;cursor:not-allowed}
.ah-btn-primary{background:var(--ah-text);border-color:transparent;color:var(--ah-page);font-weight:550}
.ah-btn-primary:hover{background:color-mix(in srgb,var(--ah-text) 86%,var(--ah-page));color:var(--ah-page)}
.ah-btn-ghost{background:transparent;border-color:transparent;box-shadow:none;color:var(--ah-muted)}
.ah-btn-ghost:hover{background:var(--ah-raised);color:var(--ah-text)}
.ah-icon-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--ah-muted);cursor:pointer;flex:0 0 auto}
.ah-icon-btn:hover{background:var(--ah-raised);color:var(--ah-text)}
.ah-icon-btn:disabled{opacity:.45;cursor:not-allowed}
/* Toggle 37x24: ON is the primary fill with a dark knob, OFF a recessed track. */
.ah-switch{appearance:none;position:relative;flex:0 0 auto;width:37px;height:24px;padding:0;border:0;border-radius:999px;background:color-mix(in srgb,var(--ah-text) 12%,transparent);box-shadow:inset 0 0 0 1px var(--ah-line);cursor:pointer;transition:background-color .18s ease-out,box-shadow .18s ease-out}
.ah-switch.is-on{background:var(--ah-text);box-shadow:none}
.ah-switch .ah-knob{position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:var(--ah-muted);transition:left .18s ease-out,background-color .18s ease-out}
.ah-switch.is-on .ah-knob{left:16px;background:var(--ah-page)}
/* Segmented control: a 32px recessed track with a raised thumb for the chosen segment. */
.ah-seg{display:inline-flex;align-items:stretch;gap:2px;height:32px;padding:3px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card);box-shadow:var(--ah-shadow-track);flex:0 0 auto;width:max-content;max-width:100%;overflow:auto}
.ah-seg>button{flex:0 0 auto;height:24px;padding:0 12px;border:0;border-radius:7px;background:transparent;color:var(--ah-muted);font-size:14px;white-space:nowrap;cursor:pointer}
.ah-seg>button:hover{color:var(--ah-text)}
.ah-seg>button.is-active{background:var(--ah-card-inner);color:var(--ah-text);font-weight:500;box-shadow:var(--ah-shadow-thumb)}
.ah-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none;color:var(--ah-muted);font-size:13px}
.ah-check input{accent-color:var(--ah-accent);width:14px;height:14px}
.ah-num{width:72px;min-width:72px;min-height:34px;padding:0 10px;text-align:center;font-variant-numeric:tabular-nums}
.ah-code{display:inline-block;max-width:100%;padding:2px 6px;border:1px solid var(--ah-line);border-radius:6px;background:var(--ah-card-inner);color:var(--ah-text);font-family:var(--dsh-font-family-code,ui-monospace,SFMono-Regular,Consolas,monospace);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:bottom}
.ah-chip{display:inline-flex;align-items:center;max-width:100%;padding:2px 8px;border:1px solid var(--ah-line);border-radius:999px;background:var(--ah-card-inner);color:var(--ah-muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-chip.is-ok{border-color:color-mix(in srgb,var(--ah-success) 38%,transparent);color:var(--ah-success)}
.ah-chip.is-warn{border-color:color-mix(in srgb,var(--ah-danger) 35%,transparent);color:var(--ah-danger)}
.ah-note{margin:0;padding:8px 12px;color:var(--ah-faint);font-size:12px;line-height:1.55}
.ah-empty{padding:24px 12px;text-align:center;color:var(--ah-muted);font-size:13px}
.ah-error{margin:0 0 12px;padding:9px 12px;border:1px solid color-mix(in srgb,var(--ah-danger) 30%,transparent);border-radius:10px;background:color-mix(in srgb,var(--ah-danger) 10%,transparent);color:var(--ah-danger);font-size:13px;white-space:pre-wrap}
.ah-loading{padding:14px 2px;color:var(--ah-muted);font-size:13px}
.ah-spinner{display:inline-block;width:12px;height:12px;margin-right:6px;border:2px solid var(--ah-line-2);border-top-color:var(--ah-accent);border-radius:50%;vertical-align:-2px;animation:ah-spin .7s linear infinite}
@keyframes ah-spin{to{transform:rotate(360deg)}}
.ah-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.ah-dot{display:inline-block;flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:var(--ah-faint)}
.ah-dot.is-on{background:var(--ah-success);box-shadow:0 0 0 2px color-mix(in srgb,var(--ah-success) 16%,transparent)}
.ah-dot.is-busy{background:var(--ah-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--ah-accent) 18%,transparent)}
.ah-dot.is-off{background:var(--ah-faint);opacity:.45}
.ah-dot.is-warn{background:var(--ah-warn)}
.ah-chevron{display:inline-flex;flex:0 0 auto;color:var(--ah-faint);transition:transform .16s ease-out}
.ah-chevron.is-open{transform:rotate(90deg)}
.ah-avatar{display:inline-grid;place-items:center;flex:0 0 auto;width:20px;height:20px;border-radius:6px;background:var(--ah-raised);color:var(--ah-avatar-ink);font-size:10px;font-weight:700;letter-spacing:-.02em}
.ah-avatar.is-lg{width:24px;height:24px;border-radius:7px;font-size:11.5px}
/* Real provider marks (generated by scripts/build-provider-logos.mjs). The mark fills the
   tile that used to hold the letter, so every avatar keeps its size and rounding. A
   monochrome mark draws in the theme's text colour and never bakes in white or black. */
.ah-logo{display:block;width:100%;height:100%;object-fit:contain}
svg.ah-logo{fill:currentColor}
.ah-logo-inline{display:grid;place-items:center;overflow:hidden;border-radius:inherit}
.ah-logo-tile{display:grid;place-items:center;width:100%;height:100%;border-radius:inherit;background:var(--ah-raised);color:var(--ah-avatar-ink);font-size:10px;font-weight:700;letter-spacing:-.02em}
.ah-avatar.has-logo,.ah-provider-icon.has-logo,.ah-picker-mark.has-logo{background:transparent;color:var(--ah-text)}
.ah-pick{display:inline-flex;align-items:center;gap:8px;min-width:10.5rem;max-width:100%;height:34px;padding:0 10px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner);color:var(--ah-text)}
.ah-pick:hover{border-color:var(--ah-line-2)}
.ah-pick-select,.ah-pick-input{flex:1;min-width:0;height:30px;padding:0;border:0;background:transparent;color:var(--ah-text);font-size:14px;appearance:none;-webkit-appearance:none;cursor:pointer;text-overflow:ellipsis}
.ah-pick-input{cursor:text}
.ah-pick-select option{background:var(--ah-card-inner);color:var(--ah-text)}
.ah-pick .ah-chevron{width:12px;height:12px}
.ah-pick-button{cursor:pointer;text-align:left}
.ah-pick-button .ah-pick-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px}
/* Fold: a quiet heading row over its body. */
.ah-fold{display:flex;align-items:center;gap:8px;width:100%;min-height:36px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:var(--ah-muted);font-size:13px;text-align:left;cursor:pointer}
.ah-fold:hover{background:var(--ah-hover);color:var(--ah-text)}
.ah-fold .ah-chevron{width:12px;height:12px}
.ah-fold>span+span{margin-left:auto;color:var(--ah-faint);font-size:12px}
summary.ah-fold{list-style:none}
summary.ah-fold::-webkit-details-marker{display:none}
summary.ah-fold:focus-visible{outline:2px solid var(--ah-accent);outline-offset:-2px}
.ah-fold-body{display:flex;flex-direction:column;gap:8px;padding:2px 10px 8px}
.ah-fold-body .ah-note{padding:0}
.ah-advanced{margin:8px 0 0}
/* Installed agents: 48px rows, 20px logo, name, availability word, chevron. */
.ah-agent{display:flex;align-items:center;gap:12px;width:100%;min-height:48px;padding:4px 12px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left;cursor:pointer}
.ah-agent:hover{background:var(--ah-hover)}
.ah-agent-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.ah-agent-name{font-size:15px;font-weight:450;letter-spacing:.01em;color:var(--ah-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-agent-sub{font-size:13px;color:var(--ah-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-agent-status{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;color:var(--ah-muted);font-size:13px;white-space:nowrap}
.ah-agent-status.is-on{color:var(--ah-success)}
.ah-agent-status.is-on .ah-dot{background:currentColor}
/* Capability matrix line: one nowrap strip, 支持 / 不支持 / 未知, never invented. */
.ah-caps{display:inline-flex;align-items:center;gap:7px;min-width:0;max-width:100%;overflow:hidden;white-space:nowrap;color:var(--ah-faint);font-size:11px;line-height:15px}
.ah-caps .ah-cap{display:inline-flex;align-items:baseline;gap:3px;flex:0 0 auto;white-space:nowrap}
.ah-caps .ah-cap b{font-weight:400;color:var(--ah-muted)}
.ah-caps .ah-cap.is-yes{color:var(--ah-success)}
.ah-caps .ah-cap.is-no{color:var(--ah-danger)}
.ah-caps .ah-cap.is-unknown{color:var(--ah-faint)}
.ah-caps.ah-agent-caps{display:flex;margin-top:1px}
.ah-caps.ah-provider-caps{margin-left:8px}
.ah-field-note{margin:0;padding:0 2px;color:var(--ah-faint);font-size:11px;line-height:1.5}
.ah-detail{display:flex;flex-direction:column;gap:4px;padding:0 12px 10px 44px;color:var(--ah-muted);font-size:13px;line-height:1.55}
.ah-detail-line{display:grid;grid-template-columns:72px minmax(0,1fr);gap:16px;align-items:baseline;min-width:0}
.ah-detail-line>b{color:var(--ah-faint);font-weight:400}
.ah-detail-models{display:flex;flex-wrap:wrap;gap:4px;min-width:0}
.ah-detail-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:6px}
.ah-detail-actions .ah-btn{min-height:30px;font-size:13px;padding:0 10px}
.ah-update-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.ah-update-row .ah-btn{min-height:30px}
.ah-update-row .ah-error{margin:0;padding:3px 8px;font-size:12px}
.ah-update-stamp{color:var(--ah-faint);font-size:12px;white-space:nowrap}
.ah-update-line{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;font-size:13px}
.ah-update-line .ah-btn{min-height:26px;padding:0 9px;font-size:12px}
.ah-update-current{color:var(--ah-muted)}
.ah-update-error{color:var(--ah-danger);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
/* Model routing preview. */
.ah-routing-try{display:flex;flex-direction:column;gap:8px;padding:2px 12px 10px}
.ah-routing-try .ah-btn{align-self:flex-end}
.ah-route-result{display:flex;flex-direction:column;gap:10px;margin:2px 12px 0;padding:12px 0 10px;border-top:1px solid var(--ah-line)}
.ah-route-pick{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ah-route-pick strong{font-size:15px;font-weight:500;color:var(--ah-text)}
.ah-route-pick small{font-size:13px;color:var(--ah-muted)}
.ah-route-rows{display:flex;flex-direction:column;gap:0}
.ah-route-row{display:grid;grid-template-columns:44px minmax(0,1fr) 56px 56px;gap:8px;align-items:center;min-height:28px;color:var(--ah-muted);font-size:13px;font-variant-numeric:tabular-nums}
.ah-route-row.is-pick{color:var(--ah-text);font-weight:500}
.ah-route-row>.ah-route-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Agent teams (Settings → Agents → Agent teams): list rows and the inline editor. */
.ah-guidance-row{padding:2px 12px 10px}
.ah-guidance-row .ah-textarea{min-height:72px}
.ah-team-status{margin:0;padding:0 12px 8px;color:var(--ah-muted);font-size:13px}
.ah-team-list{display:flex;flex-direction:column;gap:2px;padding:0 0 2px}
.ah-team-row{display:flex;align-items:center;gap:10px;min-height:48px;padding:6px 12px;border-radius:8px}
.ah-team-row:hover{background:var(--ah-hover)}
.ah-team-main{display:flex;flex-direction:column;flex:1;min-width:0}
.ah-team-main strong{font-size:15px;font-weight:450;letter-spacing:.01em;color:var(--ah-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-team-main small{font-size:13px;color:var(--ah-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-team-row .ah-btn{min-height:30px;padding:0 10px;font-size:13px}
.ah-team-editor{display:flex;flex-direction:column;gap:10px;margin-top:6px;padding:12px 12px 12px;border-top:1px solid var(--ah-line)}
.ah-team-field{display:flex;align-items:center;gap:10px;min-width:0;font-size:14px}
.ah-team-field>span{flex:0 0 auto;color:var(--ah-muted)}
.ah-team-field .ah-input{flex:1;min-width:0}
.ah-team-filter{flex:0 0 auto;min-height:32px;font-size:13px}
.ah-team-models{display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto;padding-right:4px}
.ah-team-group{display:flex;flex-direction:column;gap:2px;min-width:0}
.ah-team-group h4{display:flex;align-items:center;gap:6px;margin:6px 0 2px;padding:0 8px;font-size:13px;font-weight:500;color:var(--ah-muted)}
.ah-team-model{display:flex;align-items:center;gap:10px;min-height:36px;padding:0 8px;border-radius:8px;font-size:14px}
.ah-team-model:hover{background:var(--ah-hover)}
.ah-team-check{display:flex;align-items:center;gap:8px;flex:1;min-width:0;cursor:pointer}
.ah-team-check>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-team-model input{accent-color:var(--ah-accent);margin:0;width:15px;height:15px}
.ah-team-lead{display:flex;align-items:center;gap:5px;flex:0 0 auto;color:var(--ah-muted);font-size:13px;cursor:pointer}
.ah-team-lead:has(input:disabled){opacity:.35;cursor:default}
.ah-team-lead:has(input:checked){color:var(--ah-text)}
.ah-team-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}
/* The editor's model count is its own element: the composer badge below also
   counts, but it is not this row's leading text. */
.ah-team-model-count{margin-right:auto;color:var(--ah-muted);font-size:13px;font-variant-numeric:tabular-nums}
/* The roster row's own controls (agent-teams.css .agent-team-effort): the worker effort of a model that states levels, and the lead's. */
.ah-team-effort{flex:0 1 auto;width:auto;min-width:0;max-width:42%;min-height:30px;padding:0 8px;font-size:13px}
.ah-team-field .ah-select{flex:1;min-width:0;min-height:32px}
/* The profile line of the team dialog (architect.css .team-library-*): rename, the saved or modified state, the inline editor. */
.ah-profile-rename-btn{min-height:28px;padding:0 8px;font-size:12px}
.ah-profile-state{flex:0 0 auto;color:var(--ah-faint);font-size:12px;white-space:nowrap}
.ah-saveas .ah-btn{min-height:32px;padding:0 10px;font-size:13px}
/* A named agent team is drawn as its roster: its harnesses stacked, the lead's first (main.ts triggerLogo, model-picker.ts teamLogos). */
.ah-team-stack{display:inline-flex;align-items:center;flex:0 0 auto;height:20px;padding:0 1px}
.ah-team-stack-mark+.ah-team-stack-mark{margin-left:-6px}
.ah-team-stack-mark .ah-avatar{width:16px;height:16px;border-radius:5px;font-size:8px;box-shadow:0 0 0 1.5px var(--ah-glass)}
.ah-team-size{flex:0 0 auto;color:var(--ah-faint);font-size:11px;white-space:nowrap}
.ah-switch:disabled{opacity:.45;cursor:not-allowed}
/* Providers: one collapsible connection card per provider. */
.ah-activity-card{--ah-activity-size:17px;--ah-activity-gap:4px;min-width:0;margin:0 0 12px;padding:18px;border:1px solid var(--ah-line-2);border-radius:20px;background:linear-gradient(150deg,var(--ah-accent-soft),transparent 48%),var(--ah-glass);backdrop-filter:blur(24px) saturate(135%);box-shadow:inset 0 1px 0 rgb(255 255 255 / .22),var(--ah-shadow-card)}
@media(prefers-reduced-transparency:reduce){.ah-activity-card{background:var(--ah-glass-solid);backdrop-filter:none}}
.ah-activity-head,.ah-activity-tools,.ah-activity-footer,.ah-activity-legend{display:flex;align-items:center;gap:8px}
.ah-activity-head,.ah-activity-footer{justify-content:space-between;flex-wrap:wrap}
.ah-activity-head h4{display:flex;align-items:center;gap:7px;margin:0;font-size:16px;font-weight:600}
.ah-activity-head h4 svg{color:var(--ah-accent)}
.ah-activity-scope,.ah-activity-meta,.ah-activity-footer{color:var(--ah-muted);font-size:12px}
.ah-activity-scope{margin:3px 0 0}.ah-activity-meta{margin:12px 0 5px}
.ah-activity-tools{flex-wrap:wrap}.ah-activity-tools .ah-select{min-width:0;max-width:170px}
.ah-activity-board{display:grid;grid-template-columns:auto minmax(0,1fr);gap:7px;margin:0 -3px}
.ah-activity-week,.ah-activity-grid{display:grid;grid-template-rows:17px repeat(7,var(--ah-activity-size));gap:var(--ah-activity-gap)}
.ah-activity-week{padding:5px 0;color:var(--ah-muted);font-size:11px;text-align:end}
.ah-activity-scroll{min-width:0;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:thin}
.ah-activity-grid{position:relative;width:max-content;grid-template-columns:repeat(var(--ah-activity-weeks),var(--ah-activity-size));padding:5px}
.ah-activity-grid:focus-visible{outline-offset:-1px}
.ah-activity-month{color:var(--ah-muted);font-size:11px;line-height:1.2;white-space:nowrap;pointer-events:none}
.ah-activity-cell{display:block;width:var(--ah-activity-size);height:var(--ah-activity-size);border-radius:4px;background:var(--ah-raised);border:1px solid var(--ah-line)}
.ah-activity-grid .ah-activity-cell{cursor:pointer}
.ah-activity-cell[data-level="1"]{background:color-mix(in srgb,var(--ah-accent) 27%,var(--ah-glass-solid))}
.ah-activity-cell[data-level="2"]{background:color-mix(in srgb,var(--ah-accent) 48%,var(--ah-glass-solid))}
.ah-activity-cell[data-level="3"]{background:color-mix(in srgb,var(--ah-accent) 70%,var(--ah-glass-solid))}
.ah-activity-cell[data-level="4"]{background:var(--ah-accent)}
.ah-activity-cell[data-missing="true"]{border-style:dashed;border-color:var(--ah-muted)}
.ah-activity-cell[aria-selected=true]{outline:1px solid var(--ah-accent);outline-offset:2px}
.ah-activity-grid:focus-visible .ah-activity-cell[aria-selected=true]{outline:2px solid var(--ah-accent)}
.ah-activity-footer{border-top:1px solid var(--ah-line);padding-top:10px;margin-top:8px}
.ah-activity-readout{display:flex;align-items:baseline;gap:4px 8px;flex-wrap:wrap;margin:0}
.ah-activity-readout strong{color:var(--ah-text);font-weight:600}
.ah-activity-breakdown{margin-top:12px;border-top:1px solid var(--ah-line);padding-top:9px}
.ah-activity-breakdown summary{width:fit-content;padding:4px 2px;color:var(--ah-text);font-weight:600;cursor:pointer}
.ah-activity-breakdown-head{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin:8px 0}
.ah-activity-breakdown-head h5{margin:0;font-size:13px}
.ah-activity-trend{margin:8px 0 12px;padding:10px 12px;border:1px solid var(--ah-line);border-radius:11px;background:var(--ah-card)}
.ah-activity-trend figcaption{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin:0;font-size:12px}
.ah-activity-trend figcaption span,.ah-activity-trend-readout,.ah-activity-plot-legend{color:var(--ah-muted)}
.ah-activity-plot-legend{display:flex;gap:5px 12px;flex-wrap:wrap;margin:5px 0 0;font-size:11px}
.ah-activity-plot-legend span{display:inline-flex;align-items:center;gap:4px}
.ah-activity-plot-legend i{box-sizing:border-box;width:8px;height:8px;border-radius:2px;background:var(--ah-accent)}
.ah-activity-plot-legend i[data-provider=claude]{background:var(--ah-warning,#c17a44)}
.ah-activity-plot-legend i.ah-plot-legend-gap{border:1.5px solid currentColor;border-radius:50%;background:transparent}
.ah-activity-trend svg{display:block;width:100%;height:auto;margin:4px 0 0;border-radius:6px;touch-action:pan-y}
.ah-activity-trend svg:focus-visible{outline:2px solid var(--ah-accent);outline-offset:1px}
.ah-activity-plot-axis{fill:var(--ah-muted);font:11px system-ui,sans-serif}
.ah-activity-plot-grid{stroke:var(--ah-line-2);stroke-width:1}
.ah-activity-plot-bucket{cursor:pointer}
.ah-activity-plot-active{fill:var(--ah-accent-soft)}
.ah-activity-plot-bar{fill:var(--ah-accent)}
.ah-activity-plot-bar[data-provider=claude]{fill:var(--ah-warning,#c17a44)}
.ah-activity-plot-gap{stroke:var(--ah-muted);stroke-width:1.5;fill:none}
.ah-activity-plot-priced-zero{fill:var(--ah-accent)}
.ah-activity-trend-readout{display:flex;gap:4px 8px;flex-wrap:wrap;align-items:baseline;margin:1px 0 0;min-height:18px;font-size:12px}
.ah-activity-trend-readout strong{color:var(--ah-text)}
@media(forced-colors:active){.ah-activity-plot-bar,.ah-activity-plot-priced-zero{fill:Highlight}.ah-activity-plot-gap,.ah-activity-plot-grid{stroke:CanvasText}.ah-activity-plot-active{fill:none;stroke:Highlight}}
.ah-activity-breakdown-table{max-height:260px;overflow:auto;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card)}
.ah-activity-breakdown-table table{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
.ah-activity-breakdown-table :is(th,td){padding:7px 10px;text-align:end;white-space:nowrap}
.ah-activity-breakdown-table :is(th,td):first-child{text-align:start;white-space:normal;overflow-wrap:anywhere}
.ah-activity-breakdown-table thead th{position:sticky;top:0;background:var(--ah-glass-solid);color:var(--ah-muted)}
.ah-activity-breakdown-table tbody tr+tr,.ah-activity-breakdown-table tfoot{border-top:1px solid var(--ah-line)}
.ah-activity-breakdown-table small{display:block;color:var(--ah-muted);font-weight:400}
.ah-activity-legend{gap:4px}.ah-activity-legend .ah-activity-cell{width:10px;height:10px;border-radius:3px}
@media(forced-colors:active){.ah-activity-cell[aria-selected=true]{outline-color:Highlight}.ah-activity-cell:not([data-level="0"]){background:Highlight;border-color:Highlight}}
.ah-provider-list{display:flex;flex-direction:column;gap:8px;min-width:0;padding:0}
.ah-provider{position:relative;isolation:isolate;display:flex;flex-direction:column;min-width:0;border:1px solid var(--ah-line);border-radius:14px;background:var(--ah-card);box-shadow:var(--ah-shadow-card)}
.ah-provider-head{display:flex;align-items:center;gap:10px;width:100%;min-height:48px;padding:4px 12px;border:0;border-radius:14px;background:transparent;color:inherit;text-align:left;cursor:pointer}
.ah-provider-head:hover{background:var(--ah-hover)}
.ah-provider-icon{display:grid;place-items:center;flex:0 0 auto;width:20px;height:20px;border-radius:6px;color:var(--ah-avatar-ink);font-size:10px;font-weight:700}
.ah-provider-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.ah-provider-main strong{font-size:15px;font-weight:450;letter-spacing:.01em;color:var(--ah-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-provider-main small{font-size:13px;color:var(--ah-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-key-state{flex:0 0 auto;color:var(--ah-faint);font-size:13px;white-space:nowrap}
.ah-key-saved{color:var(--ah-success)}
.ah-key-env{color:var(--ah-info)}
.ah-key-none{color:var(--ah-faint)}
.ah-key-warn{color:var(--ah-warn)}
.ah-provider-body{display:flex;flex-direction:column;gap:10px;margin:0 6px 6px;padding:10px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner)}
.ah-provider-body>p{margin:0;color:var(--ah-muted);font-size:13px;line-height:1.55}
.ah-provider-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;min-width:0}
.ah-provider-grid label{display:flex;flex-direction:column;gap:5px;min-width:0;font-size:12px;color:var(--ah-muted)}
.ah-provider-grid .ah-input{width:100%;min-width:0}
.ah-provider-grid .ah-btn{align-self:flex-start}
.ah-provider-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ah-provider-models{display:flex;flex-wrap:wrap;gap:5px;margin:0}
.ah-provider-readiness{display:grid;gap:5px;padding:9px 10px;border:1px solid var(--ah-line);border-radius:11px;background:linear-gradient(145deg,var(--ah-accent-soft),transparent 55%),var(--ah-card)}
.ah-provider-readiness-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ah-provider-readiness-state{display:flex;align-items:center;gap:6px;font-size:13px;font-weight:600}
.ah-provider-readiness-state svg{width:15px;height:15px;color:var(--ah-muted)}
.ah-provider-readiness-state[data-state=ready] svg{color:var(--ah-success)}
.ah-provider-readiness p{margin:0;color:var(--ah-muted);font-size:12px}
@media(prefers-reduced-transparency:reduce){.ah-provider-readiness{background:var(--ah-glass-solid)}}
.ah-provider-discovered{display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:1px solid var(--ah-line)}
.ah-provider-discovered small{font-size:12px;color:var(--ah-faint);line-height:1.5}
.ah-provider-discovered .ah-error{margin:0;padding:6px 8px;font-size:12px}
.ah-provider-hint{font-size:12px;color:var(--ah-faint);line-height:1.5;margin:0}
/* Per-harness settings: the program a CLI is taken from, and the environment its processes carry. */
.ah-env-rows{display:flex;flex-direction:column;gap:6px;min-width:0}
.ah-env-row{display:grid;grid-template-columns:minmax(90px,1fr) minmax(0,2fr) auto;gap:6px;align-items:center;min-width:0}
.ah-env-row .ah-input{width:100%;min-width:0;font-size:12px}
.ah-env-row code{font-size:12px;color:var(--ah-text);word-break:break-all}
.ah-env-row .ah-key-state{overflow:hidden;text-overflow:ellipsis}
.ah-harness-path{display:flex;gap:6px;align-items:center;min-width:0}
.ah-harness-path .ah-input{flex:1;min-width:0}
/* Accounts (Codex / Claude): import the current sign-in, add a pool directory, switch, remove. */
.ah-account-panels{display:grid;grid-template-columns:1fr 1fr;gap:8px;min-width:0}
.ah-account-panel{display:flex;flex-direction:column;gap:8px;min-width:0;padding:9px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card)}
.ah-account-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.ah-account-head h4{margin:0;font-size:13px;font-weight:500;color:var(--ah-muted)}
.ah-account-head-actions{display:flex;align-items:center;gap:4px}
.ah-account-head-actions .ah-btn{min-height:28px;padding:0 9px;font-size:12px}
.ah-account-list{display:flex;flex-direction:column;gap:5px;min-width:0}
.ah-account-row{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-account-panel{--ah-account-base:#edf3f7;--ah-account-aura:rgb(152 208 239 / .45);--ah-account-glint:rgb(255 255 255 / .86);--ah-account-glint-soft:rgb(255 255 255 / .34);--ah-account-tint:rgb(255 255 255 / .28);--ah-account-tint-active:rgb(255 255 255 / .55);--ah-account-edge:rgb(85 122 146 / .23);--ah-account-ink:#29546d;container-type:inline-size;gap:14px;padding:15px;border-radius:15px;border-color:var(--ah-account-edge);background:radial-gradient(ellipse at 8% 0%,var(--ah-account-aura),transparent 56%),linear-gradient(142deg,var(--ah-account-glint-soft),transparent 54%),var(--ah-account-base);box-shadow:inset 0 1px 0 var(--ah-account-glint)}
body[data-ds-dark-theme] .ah-account-panel{--ah-account-base:#242b32;--ah-account-aura:rgb(99 161 198 / .32);--ah-account-glint:rgb(225 245 255 / .51);--ah-account-glint-soft:rgb(203 235 252 / .13);--ah-account-tint:rgb(222 241 255 / .035);--ah-account-tint-active:rgb(216 242 255 / .13);--ah-account-edge:rgb(190 220 239 / .20);--ah-account-ink:#d2edfb}
.ah-account-head{flex-wrap:wrap}.ah-account-head h4{display:inline-flex;align-items:center;gap:6px;color:var(--ah-text);font-weight:600}
.ah-account-list{gap:11px}
.ah-account-row{position:relative;isolation:isolate;flex-wrap:wrap;padding:13px 14px;gap:8px;border:1px solid var(--ah-account-edge);border-radius:12px;background:linear-gradient(112deg,var(--ah-account-tint),transparent 74%);backdrop-filter:blur(15px);box-shadow:inset 0 1px 0 var(--ah-account-glint-soft)}
.ah-account-row.is-active{border-color:var(--ah-account-edge);background:linear-gradient(122deg,var(--ah-account-tint-active),var(--ah-account-tint) 72%);box-shadow:inset 0 1px 0 var(--ah-account-glint-soft),0 4px 12px rgb(0 22 38 / .07)}
.ah-account-row.is-active::before{content:"";position:absolute;top:-1px;left:5%;right:7%;height:1px;background:linear-gradient(90deg,transparent 0%,var(--ah-account-glint) 24%,var(--ah-account-glint-soft) 57%,transparent 100%);pointer-events:none}
.ah-account-identity{display:grid;place-items:center;flex:none;width:30px;height:30px;border:1px solid var(--ah-account-edge);border-radius:9px;color:var(--ah-account-ink);background:linear-gradient(150deg,var(--ah-account-glint-soft),var(--ah-account-tint));box-shadow:inset 0 1px 0 var(--ah-account-glint),0 2px 4px rgb(0 18 36 / .07)}
.ah-account-state{padding:2px 7px;border-radius:20px;background:var(--ah-hover)}
.ah-account-quota{container:ah-quota / inline-size;min-width:0;width:100%;box-sizing:border-box;margin:0;display:grid;gap:10px;border-top:1px solid var(--ah-account-edge,var(--ah-line));padding-top:10px;color:var(--ah-text);font-size:12px}
.ah-quota-actions{display:flex;flex-wrap:wrap;align-items:center;gap:5px 8px}
.ah-quota-actions>.ah-btn{font-size:12px;min-height:27px}
.ah-quota-actions>.ah-quota-use{border-color:var(--ah-account-edge,var(--ah-line));color:var(--ah-account-ink,var(--ah-text));background:var(--ah-account-glint-soft,var(--ah-raised));box-shadow:inset 0 1px 0 var(--ah-account-glint-soft)}
.ah-quota-credits{display:inline-flex;align-items:center;gap:6px;margin-right:auto;font-variant-numeric:tabular-nums}
.ah-quota-credits svg,.ah-quota-reset svg{color:var(--ah-account-ink,var(--ah-muted))}
.ah-quota-windows{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 0;margin:2px 0}
.ah-quota-window{display:grid;align-content:start;min-width:0;gap:8px;padding:0 12px 0 0}
.ah-quota-window:nth-child(even){padding:0 0 0 12px;border-inline-start:1px solid var(--ah-account-edge,var(--ah-line))}
.ah-quota-window:only-child{grid-column:1/-1;padding:0}
@container ah-quota (max-width:390px){.ah-quota-windows{grid-template-columns:minmax(0,1fr);gap:10px}.ah-quota-window,.ah-quota-window:nth-child(even){padding:0;border:0}.ah-quota-window+.ah-quota-window{border-top:1px solid var(--ah-account-edge,var(--ah-line));padding-top:10px}}
.ah-quota-top{display:flex;align-items:baseline;justify-content:space-between;gap:6px 12px;flex-wrap:wrap}
.ah-quota-top>span{font-weight:550;overflow-wrap:anywhere}
.ah-quota-top>strong{font-size:18px;line-height:1.2;letter-spacing:-.015em;font-variant-numeric:tabular-nums;white-space:nowrap}
.ah-quota-meter{display:block;width:100%;height:6px;border-radius:4px;overflow:hidden}
.ah-quota-meter-track{fill:var(--ah-line-2)}.ah-quota-meter-fill{fill:color-mix(in srgb,#4586b3 78%,var(--ah-text))}
.ah-quota-window.is-low .ah-quota-meter-fill{fill:color-mix(in srgb,#b58135 78%,var(--ah-text))}
.ah-quota-unknown{height:6px;border-radius:4px;background:repeating-linear-gradient(120deg,var(--ah-line-2) 0 2px,transparent 2px 6px)}
.ah-quota-reset{display:flex;align-items:center;gap:5px;color:color-mix(in srgb,var(--ah-text) 76%,transparent);font-size:11px;line-height:1.45;font-variant-numeric:tabular-nums}
.ah-quota-reset svg{flex:none}.ah-account-quota>small{color:var(--ah-muted)}
@media(prefers-reduced-transparency:reduce){.ah-account-panel,.ah-account-row,.ah-account-row.is-active{backdrop-filter:none;background:var(--ah-glass-solid);box-shadow:none}.ah-account-row.is-active::before{display:none}}
@media(forced-colors:active){.ah-account-panel,.ah-account-row,.ah-quota-meter{border:1px solid CanvasText}.ah-quota-meter-track{fill:Canvas}.ah-quota-meter-fill,.ah-quota-window.is-low .ah-quota-meter-fill{fill:Highlight}.ah-quota-unknown{border:1px dashed CanvasText}}
.ah-account-main{display:flex;flex-direction:column;min-width:0;flex:1}
.ah-account-main strong{font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-account-main small{font-size:12px;color:var(--ah-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-account-state{flex:0 0 auto;color:var(--ah-muted);font-size:12px;white-space:nowrap}
.ah-account-row.is-active .ah-account-state{display:inline-flex;align-items:center;gap:3px;color:var(--ah-text);background:color-mix(in srgb,#56a88b 18%,transparent)}
.ah-account-actions{display:flex;align-items:center;gap:2px}
.ah-account-actions .ah-btn{min-height:26px;padding:0 8px;font-size:12px}
.ah-account-options{display:flex;align-items:center;gap:8px;color:var(--ah-faint);font-size:12px}
.ah-account-import{display:flex;gap:5px;min-width:0}
.ah-account-import .ah-input{flex:1;min-width:0;min-height:30px;font-size:12px}
.ah-account-import .ah-btn{min-height:30px;padding:0 9px;font-size:12px}
.ah-login{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--ah-line-2);border-radius:8px}
.ah-login-title{display:flex;align-items:center;gap:6px;color:var(--ah-muted);font-size:12px}
.ah-login-title .ah-spinner{width:10px;height:10px;margin:0}
.ah-login-link{font-size:12px;color:var(--ah-info);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-login-row{display:flex;align-items:center;gap:5px;min-width:0}
.ah-login-row .ah-input{flex:1;min-width:0;min-height:30px;font-size:12px}
.ah-login-row .ah-btn{min-height:30px;padding:0 9px;font-size:12px}
/* Settings tabs: the same 32px segmented track as the routing mode control. */
.ah-tabs{display:inline-flex;align-items:stretch;gap:2px;height:32px;max-width:100%;margin:0 0 20px;padding:3px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card);box-shadow:var(--ah-shadow-track);overflow:auto}
.ah-tab{appearance:none;flex:0 0 auto;height:24px;padding:0 12px;border:0;border-radius:7px;background:transparent;color:var(--ah-muted);font-size:14px;white-space:nowrap;cursor:pointer}
.ah-tab:hover{color:var(--ah-text)}
.ah-tab.is-active{background:var(--ah-card-inner);color:var(--ah-text);font-weight:500;box-shadow:var(--ah-shadow-thumb)}
/* Shared glass surface for session panels, team dialogs and model pickers. */
.ah-pop,.ah-modal,.ah-picker{background:var(--ah-glass);backdrop-filter:blur(26px) saturate(1.35);box-shadow:inset 0 1px 0 rgb(255 255 255 / .24),inset 1px 0 0 rgb(255 255 255 / .07),var(--ah-shadow-pop)}

.ah-pop{position:fixed;z-index:1100;width:min(460px,calc(100vw - 24px));max-height:calc(100vh - 32px);overflow:auto;padding:14px 16px 12px;border:1px solid var(--ah-line-2);border-radius:18px}
.ah-pop *{box-sizing:border-box}
.ah-pop-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.ah-btw{top:68px;right:18px;width:min(432px,calc(100vw - 36px));max-height:calc(100vh - 86px);display:flex;flex-direction:column;gap:12px}
.ah-btw-log{min-height:0;max-height:47vh;overflow:auto;display:grid;gap:10px;overscroll-behavior:contain}
.ah-btw-entry{padding:9px 11px;border:1px solid var(--ah-line);border-radius:9px;background:var(--ah-card-inner)}
.ah-btw-entry strong{font-size:12px;color:var(--ah-muted)}
.ah-btw-entry p{margin:4px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55}
.ah-btw-form{display:grid;gap:8px}
.ah-btw-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.ah-mood.ah-pop{width:min(830px,calc(100vw - 36px));padding:0;gap:0;overflow:hidden;border-radius:20px}
.ah-root.ah-tool-trigger{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:30px;padding-inline:6px}
.ah-tool-trigger svg{flex:none;width:15px;height:15px}
.ah-tool-trigger[aria-expanded=true]{color:var(--ah-accent);background:var(--ah-accent-soft)}
@media(max-width:1440px){.ah-tool-trigger .ah-tool-label{display:none}.ah-root.ah-tool-trigger{min-width:30px}}
.ah-mood.ah-pop{background:linear-gradient(145deg,color-mix(in srgb,var(--ah-accent) 6%,transparent),transparent 34%),var(--ah-glass);backdrop-filter:blur(28px) saturate(145%);box-shadow:inset 0 1px 0 rgb(255 255 255 / .24),var(--ah-shadow-pop)}
.ah-mood .ah-mood-card{background:var(--ah-card);box-shadow:0 2px 8px rgb(0 0 0 / .05)}
@media(prefers-reduced-transparency:reduce){.ah-mood.ah-pop{background:var(--ah-glass-solid);backdrop-filter:none}}
.ah-mood .ah-pop-head{padding:12px 16px;margin:0;border-bottom:1px solid var(--ah-line)}.ah-mood .ah-pop-head strong{margin-inline-end:auto}
.ah-mood-body{display:grid;grid-template-columns:minmax(110px,23%) minmax(0,1fr);height:min(420px,56vh);min-height:0}
.ah-mood-library,.ah-mood-content{overflow:auto;min-width:0;padding:12px}.ah-mood-library{background:var(--ah-card);border-inline-end:1px solid var(--ah-line)}
.ah-mood-library button,.ah-mood-card button{cursor:pointer;color:var(--ah-text);border:0;border-radius:8px;background:transparent}
.ah-mood-library button{width:100%;padding:7px 8px;text-align:start;overflow-wrap:anywhere}.ah-mood-library button small{color:var(--ah-muted);margin-inline-start:6px}.ah-mood-library button[aria-pressed=true]{background:var(--ah-accent-soft)}
.ah-mood-tools,.ah-mood-pending,.ah-mood-create{display:flex;align-items:center;flex-wrap:wrap;gap:6px}.ah-mood-create,.ah-mood-pending{padding:8px 14px;border-bottom:1px solid var(--ah-line)}
.ah-mood-tools .ah-input{flex:1 1 110px;min-width:0}.ah-mood-tools .ah-btn,.ah-mood .ah-pop-head .ah-btn{font-size:12px}
.ah-mood-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(145px,100%),1fr));gap:10px;margin-top:12px;align-items:start}
.ah-mood-card{min-width:0;padding:6px;border:1px solid var(--ah-line);border-radius:12px}.ah-mood-card .ah-mood-photo{display:block;width:100%;aspect-ratio:4/3;background:var(--ah-card-inner);padding:0;overflow:hidden}
.ah-mood-photo img,.ah-mood-light img{display:block;width:100%;height:100%;object-fit:contain}
.ah-mood-meta{display:flex;align-items:center;gap:4px;margin:5px 0}.ah-mood-meta span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;flex:1}
.ah-mood-card textarea{box-sizing:border-box;max-width:100%;width:100%;min-height:45px;resize:vertical}.ah-mood .ah-note{margin:8px 0}.ah-mood-foot{padding:9px 14px;border-top:1px solid var(--ah-line);color:var(--ah-muted);font-size:12px}
.ah-mood-light{position:absolute;inset:0;display:grid;grid-template-rows:auto minmax(0,1fr) auto;padding:12px;background:var(--ah-glass-solid);z-index:1}.ah-mood-light button{justify-self:end}.ah-mood-light p{margin:6px 0;overflow-wrap:anywhere;color:var(--ah-muted)}
.ah-changes.ah-pop{width:min(800px,calc(100vw - 36px));padding:0;gap:0;overflow:hidden;border-radius:20px;background:linear-gradient(148deg,color-mix(in srgb,var(--ah-accent) 9%,transparent),transparent 45%),var(--ah-glass);backdrop-filter:blur(28px) saturate(145%);box-shadow:inset 0 1px 0 rgb(255 255 255 / .24),var(--ah-shadow-pop)}
@media(prefers-reduced-transparency:reduce){.ah-changes.ah-pop{background:var(--ah-glass-solid);backdrop-filter:none}}
.ah-changes .ah-pop-head{padding:12px 16px;margin:0;gap:8px;border-bottom:1px solid var(--ah-line)}
.ah-changes .ah-pop-head strong{display:flex;align-items:center;gap:8px;margin-inline-end:auto}
.ah-changes .ah-pop-head strong svg{width:17px;height:17px;color:var(--ah-accent)}
.ah-change-toolbar{display:flex;align-items:center;padding:7px 14px;border-bottom:1px solid var(--ah-line)}
.ah-change-segments{display:flex;flex-wrap:wrap;gap:3px;padding:3px;border-radius:10px;background:var(--ah-card-inner)}
.ah-change-segments .ah-btn{min-height:26px;padding:3px 9px;border-color:transparent;background:transparent;box-shadow:none;font-size:12px}
.ah-change-segments .ah-btn:hover{background:var(--ah-hover)}
.ah-change-segments .ah-btn[aria-pressed=true]{background:var(--ah-accent-soft);color:var(--ah-text)}
.ah-change-history{display:grid;grid-template-columns:minmax(0,1fr);justify-items:start;gap:6px;margin-bottom:10px}
.ah-change-history .ah-change-segments{max-width:100%;box-sizing:border-box;flex-wrap:nowrap;overflow:auto}
.ah-change-history .ah-change-segments .ah-btn{flex:none}
.ah-change-source-path{color:var(--ah-muted);overflow-wrap:anywhere}
.ah-change-body{display:grid;grid-template-columns:minmax(130px,32%) minmax(0,1fr);height:min(420px,65vh);min-height:0}
.ah-change-files,.ah-change-view{min-width:0;overflow:auto;overscroll-behavior:contain}
.ah-change-files{padding:10px 8px;background:var(--ah-card);border-inline-end:1px solid var(--ah-line)}
.ah-change-files details>summary{cursor:pointer;padding:6px;overflow-wrap:anywhere}
.ah-change-files details details{margin-inline-start:8px;color:var(--ah-muted)}
.ah-change-file{display:flex;align-items:baseline;gap:6px;width:100%;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:var(--ah-text);text-align:start;cursor:pointer}
.ah-change-counts{white-space:nowrap}.ah-change-counts span:first-child{color:var(--ah-success)}.ah-change-counts span:last-child{color:var(--ah-danger)}
.ah-change-file:hover{background:var(--ah-hover)}
.ah-change-file[aria-pressed=true]{background:var(--ah-accent-soft)}
.ah-change-file span{overflow-wrap:anywhere}.ah-change-file small{color:var(--ah-muted);margin-inline-start:auto}
.ah-change-authors{margin:4px 0;color:var(--ah-muted);font-size:12px;overflow-wrap:anywhere}
.ah-change-view{padding:12px 14px}.ah-change-view strong{overflow-wrap:anywhere}
.ah-change-review-selection{margin-top:8px;font-size:12px}
.ah-change-review-selection summary{width:fit-content;padding:4px 2px;cursor:pointer}
.ah-change-review-files{display:grid;gap:2px;max-height:135px;overflow:auto;margin:3px 0 0;padding:4px 7px;border:1px solid var(--ah-line);border-radius:7px}
.ah-change-review-files label{display:flex;align-items:center;gap:6px;min-width:0;padding:3px 0}
.ah-change-review-files input{margin:0}
.ah-change-review-files label span,.ah-change-review-paths li{overflow-wrap:anywhere}
.ah-change-review-paths{margin:5px 0;padding-inline-start:18px;font-size:12px}
.ah-change-review-trigger{display:inline-flex;align-items:center;gap:5px;margin-top:8px}
.ah-change-review-preview{margin-top:8px;padding:10px;border:1px solid var(--ah-line);border-radius:12px;background:var(--ah-card-inner)}
.ah-change-review-title,.ah-change-review-actions{display:flex;align-items:center;gap:7px}
.ah-change-review-title span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-change-review-meta,.ah-change-review-actions span{color:var(--ah-muted);font-size:12px}
.ah-change-review-text{display:block;width:100%;min-width:0;box-sizing:border-box;margin:8px 0;padding:7px;border:1px solid var(--ah-line);border-radius:7px;resize:vertical;background:var(--ah-card);color:var(--ah-text);font:12px/1.5 var(--dsh-font-family-code-default,Consolas,monospace)}
.ah-change-review-actions{flex-wrap:wrap}.ah-change-review-actions span{margin-inline-end:auto}
.ah-change-review-error{margin:7px 0;color:var(--ah-danger)}
.ah-change-layout{width:fit-content;max-width:100%;margin-top:12px}
.ah-change-layout .ah-btn{display:inline-flex;align-items:center;gap:5px}
.ah-change-layout .ah-btn svg{width:14px;height:14px;flex:none}
.ah-change-diff-scroll{box-sizing:border-box;min-width:0;max-width:100%;margin-top:7px;overflow:auto;overscroll-behavior-x:contain;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner)}
.ah-change-diff-scroll:focus-visible{outline:2px solid var(--ah-accent);outline-offset:-2px}
.ah-change-split{width:100%;min-width:500px;border-collapse:collapse;font:12px/1.65 var(--dsh-font-family-code-default,Consolas,monospace);tab-size:4}
.ah-change-split :is(td,th){white-space:pre;text-align:start;padding:0 8px;border-inline-end:1px solid var(--ah-line)}
.ah-change-split th{width:50%;padding-block:5px;background:var(--ah-card-inner);color:var(--ah-muted);font-family:inherit}
.ah-change-split .ah-change-meta,.ah-change-split .ah-change-hunk{background:var(--ah-card)}
.ah-change-split .ah-change-meta{color:var(--ah-muted)}
.ah-change-cell{display:inline-flex;gap:9px}
.ah-change-line-number{min-width:3ch;text-align:end;color:var(--ah-muted);font-variant-numeric:tabular-nums;user-select:none}
.ah-change-cell code{font:inherit}
.ah-change-code{margin:0;min-width:max-content;font:12px/1.65 var(--dsh-font-family-code-default,Consolas,monospace);tab-size:4}
.ah-change-code span{display:block;white-space:pre;padding-inline:9px}
.ah-change-diff-wrap .ah-change-code{min-width:0}
.ah-change-diff-wrap .ah-change-split{min-width:0;table-layout:fixed}
.ah-change-diff-wrap :is(.ah-change-code span,.ah-change-split td){white-space:pre-wrap;overflow-wrap:anywhere}
.ah-change-diff-wrap .ah-change-cell{display:flex;align-items:baseline}
.ah-change-diff-wrap .ah-change-line-number{flex:none}
.ah-change-diff-wrap .ah-change-cell code{min-width:0}
.ah-change-add{background:color-mix(in srgb,var(--ah-success) 11%,transparent)}.ah-change-del{background:color-mix(in srgb,var(--ah-danger) 11%,transparent)}.ah-change-hunk{color:var(--ah-accent)}
.ah-change-status{padding:10px 16px;margin:0;color:var(--ah-muted)}
.ah-token-saver.ah-pop{width:min(424px,calc(100vw - 36px));gap:12px;padding:15px}
.ah-token-saver .ah-pop-head{margin:0;padding:0 1px 3px}
.ah-token-saver .ah-pop-title>svg{color:var(--ah-accent)}
.ah-token-measured{display:grid;gap:5px;padding:9px 10px;border:1px solid var(--ah-line);border-radius:11px;background:var(--ah-card)}
.ah-token-measured-head{display:flex;align-items:center;justify-content:space-between;gap:6px}
.ah-token-measured-head strong{display:flex;align-items:center;gap:5px}.ah-token-measured-head svg{color:var(--ah-accent)}
.ah-token-measured p{margin:0;color:var(--ah-muted);font-size:12px;line-height:1.45}
.ah-token-measured p strong{color:var(--ah-text)}
.ah-token-packs{display:grid;gap:4px;margin:0;padding:0;border:0}
.ah-token-pack{display:grid;grid-template-columns:18px minmax(0,1fr);align-items:start;gap:9px;padding:8px 10px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card);cursor:pointer}
.ah-token-pack:has(input:checked){background:var(--ah-accent-soft);border-color:var(--ah-line-2)}
.ah-token-pack input{margin:2px 0 0;accent-color:var(--ah-accent)}
.ah-token-pack strong,.ah-token-pack small{display:block}
.ah-token-pack small{color:var(--ah-muted);line-height:1.4;font-size:12px}
.ah-token-tool-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:1px 1px 2px 37px}
.ah-token-tool-actions .ah-btn{min-height:26px;padding:3px 7px;font-size:12px}
.ah-token-pack:has(input:disabled){cursor:default}
.ah-token-level{display:grid;align-items:center;grid-template-columns:minmax(0,1fr) minmax(155px,1fr);gap:8px;padding:2px 1px}
.ah-token-saver-actions,.ah-token-defaults{display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:7px}
.ah-token-tighten{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--ah-line);border-radius:10px;background:color-mix(in srgb,var(--ah-accent-soft) 58%,var(--ah-card));font-size:12px}
.ah-token-tighten strong{font-variant-numeric:tabular-nums}
.ah-token-tighten .ah-btn{min-height:26px}
.ah-token-saver-actions{padding-top:10px;border-top:1px solid var(--ah-line)}
.ah-token-defaults{color:var(--ah-muted);font-size:12px}
.ah-token-defaults span{min-width:0;overflow-wrap:anywhere}
.ah-token-defaults button{min-height:26px;padding:3px 7px;font-size:12px}
.ah-token-feedback{margin:0;color:var(--ah-muted);font-size:12px}
.ah-recipes.ah-pop{width:min(408px,calc(100vw - 32px));padding:18px;border-radius:20px;color:var(--ah-text)}
.ah-recipes .ah-pop-head{margin-bottom:6px;font-size:17px}
.ah-recipes.ah-pop .ah-btn{border-radius:999px;box-shadow:none}
.ah-recipes .ah-recipe-new{margin-inline-start:auto}
.ah-recipes.ah-pop .ah-btn-primary{justify-self:end;padding-inline:20px}
.ah-recipes.ah-pop .ah-recipe-row>.ah-btn{background:transparent;border-color:var(--ah-line-2)}
.ah-recipes .ah-btw-transcript{max-height:min(34vh,320px);margin-bottom:12px}
.ah-recipe-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid var(--ah-line)}
.ah-recipe-name{flex:1;min-width:0;display:grid;gap:3px;text-align:start;background:transparent;border:0;color:inherit;padding:4px 6px;cursor:pointer;border-radius:8px}
.ah-recipe-name:hover{background:var(--ah-hover)}
.ah-recipe-name strong{font-size:14px;overflow-wrap:anywhere}.ah-recipe-name small,.ah-recipe-report small{font-size:12px;color:var(--ah-muted)}
.ah-recipe-report{background:var(--ah-card-inner);border:1px solid var(--ah-line);border-radius:12px;padding:12px;margin:10px 0;overflow-wrap:anywhere}
.ah-recipe-report p{display:flex;align-items:baseline;justify-content:space-between;margin:0 0 8px}.ah-recipe-report ol{margin:0;padding-inline-start:22px}.ah-recipe-report li{padding:3px 0;font-size:13px;line-height:1.55}
.ah-recipes :focus-visible{outline:2px solid var(--ah-accent);outline-offset:2px}

.ah-thread-find.ah-pop{width:min(440px,calc(100vw - 36px));padding:14px;gap:10px;border-radius:20px;background:linear-gradient(150deg,color-mix(in srgb,var(--ah-accent) 8%,transparent),transparent 46%),var(--ah-glass);backdrop-filter:blur(28px) saturate(145%);box-shadow:inset 0 1px 0 rgb(255 255 255 / .24),var(--ah-shadow-pop)}
@media(prefers-reduced-transparency:reduce){.ah-thread-find.ah-pop{background:var(--ah-glass-solid);backdrop-filter:none}}
.ah-thread-find .ah-pop-head{margin:0}.ah-thread-find .ah-pop-title svg{width:16px;height:16px;color:var(--ah-accent)}
.ah-thread-find-form{display:flex;align-items:stretch;gap:6px}
.ah-thread-find-form .ah-input{flex:1;min-width:0}
.ah-thread-find-results{display:grid;gap:1px;min-height:0;max-height:min(380px,48vh);margin:0;padding:3px;list-style:none;overflow:auto;overscroll-behavior:contain;border:1px solid var(--ah-line);border-radius:12px;background:var(--ah-card)}
.ah-thread-find-result{padding:8px 9px;border-bottom:1px solid var(--ah-line)}
.ah-thread-find-result:last-child{border-bottom:0}
.ah-thread-find-byline{display:flex;gap:8px;align-items:baseline;color:var(--ah-muted);font-size:12px}
.ah-thread-find-byline strong{color:var(--ah-text);font-weight:600}
.ah-thread-find-result p{margin:4px 0 0;overflow-wrap:anywhere;white-space:pre-wrap;font-size:13px;line-height:1.5}
.ah-thread-find-result mark{color:var(--ah-text);background:color-mix(in srgb,var(--ah-accent) 26%,var(--ah-card-inner));border-radius:2px}
.ah-thread-find-status{margin:0;color:var(--ah-muted);font-size:12px}
.ah-thread-find-more{justify-self:end}
.ah-thread-find :focus-visible{outline:2px solid var(--ah-accent);outline-offset:2px}
.ah-export.ah-pop{width:min(560px,calc(100vw - 36px));border-radius:20px;padding:14px;gap:10px;background:linear-gradient(148deg,color-mix(in srgb,var(--ah-accent) 8%,transparent),transparent 46%),var(--ah-glass);backdrop-filter:blur(28px) saturate(145%);box-shadow:inset 0 1px 0 rgb(255 255 255 / .24),var(--ah-shadow-pop)}
@media(prefers-reduced-transparency:reduce){.ah-export.ah-pop{background:var(--ah-glass-solid);backdrop-filter:none}}
.ah-export .ah-pop-head{margin:0}.ah-export .ah-pop-title svg{color:var(--ah-accent)}
.ah-export-meta{margin:0;color:var(--ah-muted);font-size:12px;overflow-wrap:anywhere}
.ah-export-preview{box-sizing:border-box;width:100%;min-width:0;height:min(350px,45vh);padding:10px;resize:vertical;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner);color:var(--ah-text);font:12px/1.65 var(--dsh-font-family-code-default,Consolas,monospace)}
.ah-export :focus-visible{outline:2px solid var(--ah-accent);outline-offset:1px}
.ah-rewind-list{min-height:0;max-height:54vh;overflow:auto;display:grid;gap:7px}
.ah-rewind-item{width:100%;padding:9px 10px;text-align:left;white-space:normal;overflow-wrap:anywhere;justify-content:flex-start}
.ah-pop-title{display:flex;align-items:center;gap:8px;min-width:0}
.ah-pop-title strong{font-size:17px;font-weight:600;letter-spacing:-.015em}
.ah-pop-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto;color:var(--ah-muted);font-size:13px}
.ah-pop-actions .ah-icon-btn{width:24px;height:24px}
.ah-pop-copy{margin:7px 0 12px;color:var(--ah-muted);font-size:13px}
.ah-trigger{display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:2px 7px;border:0;border-radius:8px;background:transparent;color:var(--ah-muted);font-size:13px;cursor:pointer}
.ah-trigger:hover,.ah-trigger.is-open{background:var(--ah-raised);color:var(--ah-text)}
.ah-trigger-count{color:var(--ah-faint);font-size:12px;font-variant-numeric:tabular-nums}
.ah-msg-toggle{display:flex;align-items:center;gap:6px;width:100%;padding:5px 0;border:0;background:transparent;color:var(--ah-muted);font-size:13px;text-align:left;cursor:pointer}
.ah-msg-toggle:hover{color:var(--ah-text)}
.ah-msg-toggle .ah-chevron{width:12px;height:12px}
.ah-msg-toggle .ah-msg-count{margin-left:auto;color:var(--ah-faint);font-size:12px}
.ah-runs{display:flex;flex-direction:column;gap:6px;max-height:230px;overflow:auto;padding:2px 0 2px 16px}
.ah-runs::-webkit-scrollbar{width:6px}
.ah-runs::-webkit-scrollbar-thumb{background:var(--ah-line-2);border-radius:3px}
.ah-run{display:flex;align-items:flex-start;gap:8px;min-width:0;padding:6px 0;border-top:1px solid var(--ah-line)}
.ah-run:first-child{border-top:0}
.ah-run-main{flex:1;min-width:0}
.ah-run-title{display:flex;align-items:center;gap:6px;min-width:0;color:var(--ah-text);font-size:13px}
.ah-run-title b{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-run-title time{margin-left:auto;flex:0 0 auto;color:var(--ah-faint);font-size:12px}
.ah-run-prompt{margin-top:1px;color:var(--ah-faint);font-size:12px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-run-state{flex:0 0 auto;margin-top:1px;color:var(--ah-muted);font-size:12px}
.ah-run-state.is-running{color:var(--ah-info)}
.ah-run-state.is-done{color:var(--ah-success)}
.ah-run-state.is-failed{color:var(--ah-danger)}
.ah-pop-footer{display:flex;justify-content:space-between;gap:8px;margin-top:10px;padding-top:10px;border-top:1px solid var(--ah-line)}
.ah-pop-footer-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.ah-pop-footer .ah-btn{min-height:30px;font-size:13px}
/* Team popover (Architect & workers) modal shell. */
.ah-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:22px;background:color-mix(in srgb,var(--ah-page) 60%,transparent);backdrop-filter:blur(2px)}
.ah-modal{--ah-modal-px:18px;--ah-modal-pb:14px;position:relative;width:min(560px,100%);max-height:min(92vh,940px);overflow:auto;padding:16px var(--ah-modal-px) var(--ah-modal-pb);border:1px solid var(--ah-line-2);border-radius:18px}
.ah-modal::-webkit-scrollbar{width:8px}
.ah-modal::-webkit-scrollbar-thumb{background:var(--ah-line-2);border-radius:4px}
.ah-private-question.ah-modal{color:var(--ah-text);background:var(--ah-card);margin:auto;width:min(560px,calc(100% - 32px))}
.ah-private-question::backdrop{background:rgba(0,0,0,.45)}
.ah-private-question fieldset{border:1px solid var(--ah-line);border-radius:8px;margin:12px 0;padding:12px;display:grid;gap:8px;min-width:0}
.ah-private-question label{display:flex;align-items:center;gap:8px}
.ah-private-question .ah-field{display:grid}
.ah-overlay-embedded,.ah-overlay.ah-overlay-embedded{position:static;inset:auto;z-index:auto;display:block;padding:0;background:transparent;backdrop-filter:none}
.ah-overlay.ah-overlay-embedded .ah-modal{width:100%;max-height:none;border:1px solid var(--ah-line);border-radius:12px;background:var(--ah-card);box-shadow:none;backdrop-filter:none}
.ah-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:4px}
.ah-modal-head h2{margin:0;font-size:18px;font-weight:600;line-height:1.25;letter-spacing:-.015em}
.ah-modal-kicker{margin:3px 0 0;color:var(--ah-faint);font-size:12px}
.ah-profile-line{display:flex;align-items:center;gap:7px;margin:14px 0 10px}
.ah-profile-line .ah-select{flex:1;min-width:0}
.ah-saveas{display:flex;align-items:center;gap:7px;margin:0 0 14px}
.ah-saveas .ah-input{flex:1;min-width:0;min-height:32px;font-size:13px}
.ah-section{padding:13px 0 2px;border-top:1px solid var(--ah-line)}
.ah-section:first-of-type{padding-top:4px;border-top:0}
.ah-section-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:9px}
.ah-section-head h3{margin:0;font-size:13px;font-weight:500}
.ah-section-head span{color:var(--ah-faint);font-size:12px}
.ah-architect{display:flex;align-items:center;gap:10px;padding:8px 9px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-architect-icon{display:grid;place-items:center;flex:0 0 auto;width:24px;height:24px;border-radius:7px;color:var(--ah-avatar-ink);font-size:11px;font-weight:700}
.ah-architect-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.ah-architect-main strong{font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-architect-main small{font-size:12px;color:var(--ah-faint)}
.ah-field{display:flex;flex-direction:column;gap:6px;margin-top:10px}
.ah-field label{display:flex;align-items:center;gap:6px;color:var(--ah-muted);font-size:13px}
.ah-field .ah-input,.ah-field .ah-select{width:100%;min-width:0}
.ah-guidance-actions{display:flex;justify-content:flex-start;margin-top:7px}
.ah-workers{display:flex;flex-direction:column;gap:8px}
.ah-worker{display:flex;flex-direction:column;padding:8px 9px 9px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-worker-head{display:flex;align-items:center;gap:8px}
.ah-worker-number{flex:0 0 auto;width:18px;text-align:center;color:var(--ah-faint);font-size:12px}
.ah-worker-name{flex:1;min-width:0;padding:2px 0;border:0;background:transparent;color:var(--ah-text);font-size:13px;outline:0}
.ah-worker-name:focus{box-shadow:0 0 0 2px var(--ah-accent-soft);border-radius:4px}
.ah-worker-model{display:flex;gap:7px;margin:8px 0 0 26px}
.ah-worker-model .ah-select{flex:0 0 38%;min-width:0}
.ah-worker-model .ah-input{flex:1;min-width:0}
.ah-worker-model-btn{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:calc(100% - 26px);padding:5px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card);color:var(--ah-text);font-size:12px;text-align:left;cursor:pointer}
.ah-worker-model-btn:hover{border-color:var(--ah-line-2);background:var(--ah-raised)}
.ah-worker-model-btn .ah-worker-model-name{flex:0 0 auto;font-size:12px}
.ah-worker-model-btn .ah-worker-model-sep{color:var(--ah-faint)}
.ah-worker-model-btn .ah-worker-model-value{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ah-muted)}
.ah-worker-model-btn .ah-chevron{flex:0 0 auto;width:12px;height:12px;color:var(--ah-faint)}
/* Sub-worker roster (子智能体): digest chips, one row per sub-worker, deps and actions. */
.ah-subagents{display:flex;flex-direction:column;gap:8px;min-width:0}
.ah-subagent-digest{display:flex;flex-wrap:wrap;gap:5px;min-width:0}
.ah-subagent-digest span{display:inline-flex;align-items:baseline;gap:4px;padding:1px 7px;border:1px solid var(--ah-line);border-radius:999px;background:var(--ah-card-inner);color:var(--ah-faint);font-size:11px;line-height:16px;white-space:nowrap}
.ah-subagent-digest b{font-weight:500;color:var(--ah-muted)}
.ah-subagent{display:flex;flex-direction:column;gap:5px;padding:8px 9px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-subagent-head{display:flex;align-items:center;gap:8px;min-width:0}
.ah-subagent-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.ah-subagent-main strong{font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-subagent-main small{font-size:11px;color:var(--ah-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-subagent-state{flex:0 0 auto;font-size:11px;color:var(--ah-muted);white-space:nowrap}
.ah-subagent-state.is-running{color:var(--ah-info)}
.ah-subagent-state.is-done{color:var(--ah-success)}
.ah-subagent-state.is-failed{color:var(--ah-danger)}
.ah-subagent-state.is-blocked{color:var(--ah-warn)}
.ah-subagent-deps{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0;color:var(--ah-faint);font-size:11px}
.ah-subagent-deps .ah-chip{font-size:11px;padding:0 6px;line-height:16px}
.ah-subagent-checkpoint{margin:0;color:var(--ah-muted);font-size:11px;line-height:1.5;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.ah-subagent-note{margin:0;color:var(--ah-faint);font-size:11px}
.ah-subagent-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ah-subagent-actions .ah-btn{min-height:26px;padding:0 9px;font-size:12px}
.ah-subagent-form{display:flex;flex-direction:column;gap:7px;padding:8px 9px;border:1px dashed var(--ah-line-2);border-radius:8px}
.ah-subagent-form-row{display:flex;align-items:center;gap:7px;min-width:0}
.ah-subagent-form-row .ah-input{flex:1;min-width:0}
.ah-subagent-picks{display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.ah-subagent-picks label{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border:1px solid var(--ah-line);border-radius:999px;background:var(--ah-card);color:var(--ah-muted);font-size:11px;cursor:pointer}
.ah-subagent-picks label:has(input:checked){border-color:var(--ah-line-2);color:var(--ah-text)}
.ah-subagent-picks input{margin:0}
.ah-add{display:flex;align-items:center;gap:4px;padding:3px 2px;border:0;border-radius:6px;background:transparent;color:var(--ah-muted);font-size:13px;cursor:pointer}
.ah-add:hover{color:var(--ah-text)}
.ah-parallel{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:13px;padding-top:13px;border-top:1px solid var(--ah-line)}
.ah-parallel-label{display:flex;align-items:center;gap:6px;color:var(--ah-muted);font-size:13px}
.ah-parallel-value{display:flex;align-items:center;gap:8px;color:var(--ah-muted);font-size:13px}
.ah-modal-note{margin:10px 0 0;color:var(--ah-faint);font-size:12px;line-height:1.55}
/* The footer stays in reach: a modal taller than the viewport scrolls its body
   above it instead of leaving 保存设置 below the fold. It spans the modal's
   full width and bottom padding, on the same glass as the modal itself. */
.ah-modal-footer{position:sticky;bottom:0;z-index:1;display:flex;align-items:center;justify-content:space-between;gap:10px;margin:14px calc(-1 * var(--ah-modal-px)) calc(-1 * var(--ah-modal-pb));padding:12px var(--ah-modal-px) var(--ah-modal-pb);border-top:1px solid var(--ah-line);background:var(--ah-glass);backdrop-filter:blur(18px)}
.ah-modal-footer small{color:var(--ah-faint);font-size:12px}
.ah-modal-actions{display:flex;align-items:center;gap:7px}
.ah-profile-label{flex:0 0 auto;color:var(--ah-muted);font-size:13px}
.ah-avatar.is-sm{width:22px;height:22px;border-radius:7px;font-size:11px}
.ah-architect{width:100%;min-width:0;height:auto;min-height:48px;padding:7px 10px;text-align:left;color:var(--ah-text);cursor:pointer}
.ah-architect:hover{border-color:var(--ah-line-2);background:var(--ah-raised)}
.ah-architect.is-open{border-color:var(--ah-line-2)}
.ah-architect-chevron{display:grid;place-items:center;flex:0 0 auto;width:12px;height:12px;color:var(--ah-faint);transform:rotate(90deg)}
.ah-architect.is-open .ah-architect-chevron{transform:rotate(-90deg)}
.ah-architect-detail{padding:6px 0 0 10px}
.ah-architect-detail .ah-worker-model{margin-left:0}
.ah-mode-line{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:7px 0 0;padding:0 2px;color:var(--ah-faint);font-size:12px}
.ah-link{flex:0 0 auto;padding:2px 0;border:0;background:transparent;color:var(--ah-muted);font-size:12px;text-decoration:underline;text-decoration-color:var(--ah-line-2);text-underline-offset:2px;cursor:pointer}
.ah-link:hover{color:var(--ah-text)}
.ah-modal-footer .ah-btn:disabled{opacity:.4;cursor:default}
.ah-status-list{display:flex;flex-direction:column;gap:2px;margin:8px 0 2px}
.ah-status-row{display:flex;align-items:center;gap:9px;min-height:44px;padding:4px 6px;border-radius:8px}
.ah-status-row .ah-avatar{width:28px;height:28px;border-radius:8px;font-size:12px}
.ah-status-row:hover{background:var(--ah-hover)}
.ah-status-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.ah-status-main strong{font-size:13px;font-weight:500;color:var(--ah-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-status-main small{font-size:12px;color:var(--ah-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-status-state{flex:0 0 auto;color:var(--ah-muted);font-size:12px}
.ah-status-state.is-running{color:var(--ah-info)}
.ah-status-state.is-done{color:var(--ah-success)}
.ah-status-state.is-warn{color:var(--ah-warn)}
.ah-status-empty{display:flex;align-items:center;gap:8px;padding:10px 6px 12px;color:var(--ah-muted);font-size:13px}
.ah-status-empty .ah-btn{margin-left:auto;min-height:30px;font-size:13px}
.ah-team-btn{display:inline-flex;align-items:center;gap:5px;min-height:28px;padding:2px 7px;border:0;border-radius:8px;background:transparent;color:var(--ah-muted);font-size:12px;cursor:pointer}
.ah-team-btn:hover{background:var(--ah-raised);color:var(--ah-text)}
.ah-team-count{color:var(--ah-faint);font-size:12px;font-variant-numeric:tabular-nums}
.ah-limit-banner{display:flex;align-items:center;flex-wrap:wrap;gap:7px;padding:9px 12px;border:1px solid var(--ah-line-2);border-radius:var(--ah-radius-inner);background:var(--ah-card-inner)}
.ah-limit-status{flex:1 1 160px;font-size:13px;font-weight:600}
.ah-limit-schedule{display:inline-flex;align-items:center;gap:5px;font-size:13px}
.ah-limit-banner .ah-btn{min-height:28px;max-width:100%;padding:3px 8px;white-space:normal;overflow-wrap:anywhere;font-size:13px}
.ah-limit-banner .ah-error{flex-basis:100%}
/* Composer controls (input-right slot): the host model selector keeps its seat;
   the CLI control sits beside 团队 as one compact group. */
.ah-composer-controls{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%}
.ah-cli-btn{display:inline-flex;align-items:center;gap:6px;max-width:260px;min-height:28px;padding:2px 7px 2px 4px;border:0;border-radius:8px;background:transparent;color:var(--ah-muted);font-size:12px;cursor:pointer}
.ah-cli-btn:hover{background:var(--ah-raised);color:var(--ah-text)}
.ah-cli-btn .ah-avatar{width:18px;height:18px;border-radius:5px;font-size:10px}
.ah-cli-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-cli-effort{flex:0 0 auto;padding:0 5px;border-radius:999px;background:var(--ah-card-inner);color:var(--ah-muted);font-size:11px;line-height:16px}
.ah-cli-btn .ah-chevron{width:10px;height:10px}
.ah-cli-error{max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ah-danger);font-size:12px}
/* Composer model seat: the composer's one model control, in place of the host's
   own occupant of the conversation.input.model slot. It follows the host's compact
   contract for that seat (ui-conversation sets --dsh-composer-model-text-display:none
   and --dsh-composer-model-icon-display:block when expanded controls cannot share a line). */
.ah-seat{display:inline-flex;align-items:center;min-width:0;max-width:100%}
.ah-model-trigger{max-width:min(300px,44vw)}
.ah-model-trigger:disabled{opacity:.45;cursor:not-allowed}
.ah-model-trigger:disabled:hover{background:transparent;color:var(--ah-muted)}
.ah-model-trigger .ah-cli-avatar{display:var(--dsh-composer-model-icon-display,block)}
.ah-model-trigger .ah-model-label,.ah-model-trigger .ah-model-effort{display:var(--dsh-composer-model-text-display,inline)}
.ah-model-trigger .ah-spinner{width:10px;height:10px;margin-right:0;border-width:1.5px}
/* Worker sessions, transcripts, architect runs: dense but on the same scale. */
.ah-wsessions{display:flex;flex-direction:column;gap:6px;padding:2px 0 0}
.ah-wsession{overflow:hidden;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-wsession-head{display:flex;align-items:center;gap:7px;min-height:42px;padding:8px 10px}
.ah-wsession-title{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.ah-wsession-title strong{font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-wsession-title small{font-size:12px;color:var(--ah-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-wsession-state{padding:2px 6px;border-radius:999px;background:var(--ah-card);color:var(--ah-muted);font-size:12px}
.ah-wsession-state.is-running{color:var(--ah-info)}
.ah-wsession-state.is-failed{color:var(--ah-danger)}
.ah-wsession-actions{display:flex;align-items:center;gap:3px}
.ah-wsession-actions .ah-btn{min-height:26px;padding:0 8px;font-size:12px}
.ah-wsession-body{padding:8px 10px;border-top:1px solid var(--ah-line)}
.ah-transcript{display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto}
.ah-message{padding:6px 8px;border:1px solid var(--ah-line);border-radius:7px;background:var(--ah-card)}
.ah-message.is-user{border-color:var(--ah-line-2);background:var(--ah-accent-soft)}
.ah-message b{display:block;margin-bottom:3px;color:var(--ah-muted);font-size:12px}
.ah-message p{margin:0;color:var(--ah-text);font-size:13px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.ah-live{max-height:150px;margin:7px 0 0;padding:6px 8px;overflow:auto;border:1px solid var(--ah-line);border-radius:6px;background:var(--ah-page);color:var(--ah-muted);font:12px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap}
.ah-wsession-follow{display:flex;gap:4px;margin-top:7px}
.ah-wsession-follow .ah-input{flex:1;min-width:0;min-height:30px;font-size:12px}
.ah-wsession-follow .ah-btn{min-height:30px;padding:0 9px;font-size:12px}
.ah-architect-form{padding:0 0 8px}
.ah-architect-form .ah-textarea{width:100%;min-height:62px;font-size:13px}
.ah-architect-photos{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:7px}
.ah-architect-photos .ah-btn{display:inline-flex;align-items:center;gap:5px;font-size:12px;min-height:28px}
.ah-architect-photo{max-width:210px;background:var(--ah-card)}
.ah-architect-photo span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-architect-drafts{display:grid;gap:6px;margin:6px 0 10px}
.ah-architect-draft{display:flex;align-items:center;gap:6px;padding:7px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card);font-size:12px}
.ah-architect-draft-title{flex:1;min-width:0}
.ah-architect-draft-title span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ah-muted)}
.ah-architect-actions{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px;color:var(--ah-faint);font-size:12px}
.ah-architect-actions .ah-btn{min-height:30px;font-size:13px}
.ah-architect-runs{display:flex;flex-direction:column;gap:5px;padding:0 0 8px}
.ah-architect-run{overflow:hidden;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-architect-summary{display:flex;align-items:center;gap:7px;width:100%;padding:8px 10px;border:0;background:transparent;color:var(--ah-text);font-size:12px;text-align:left}
.ah-architect-goal{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-architect-meta{flex:0 0 auto;color:var(--ah-muted);font-size:12px;white-space:nowrap}
.ah-architect-detail{display:flex;flex-direction:column;gap:7px;padding:8px 10px;border-top:1px solid var(--ah-line)}
.ah-timeline{display:flex;flex-direction:column;gap:5px;max-height:260px;overflow:auto}
.ah-timeline-item{display:flex;align-items:flex-start;gap:7px;padding-left:2px}
.ah-timeline-dot{flex:none;width:5px;height:5px;margin-top:5px;border-radius:50%;background:var(--ah-info)}
.ah-timeline-item.is-error .ah-timeline-dot{background:var(--ah-danger)}
.ah-timeline-item strong{display:block;font-size:12px;font-weight:500}
.ah-timeline-item small{display:block;max-width:100%;color:var(--ah-faint);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-architect-output{margin:0;padding:7px 8px;max-height:220px;overflow:auto;border:1px solid var(--ah-line);border-radius:6px;background:var(--ah-page);color:var(--ah-muted);font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap}
/* Task board, approvals, worktrees, coordination (P5; restyled in a later stage). */
.ah-board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;padding:2px 0 0}
.ah-board-col{display:flex;flex-direction:column;gap:6px;min-width:0;padding:8px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card)}
.ah-board-head{display:flex;align-items:center;justify-content:space-between;gap:6px;color:var(--ah-muted);font-size:12px}
.ah-board-head strong{color:var(--ah-text);font-size:13px;font-weight:500}
.ah-board-empty{padding:8px 0;text-align:center;color:var(--ah-faint);font-size:12px}
.ah-task{display:flex;flex-direction:column;gap:4px;min-width:0;padding:7px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-task-title{font-size:14px;font-weight:500;line-height:1.45;overflow-wrap:anywhere}
.ah-task-meta{display:flex;flex-wrap:wrap;gap:5px;color:var(--ah-faint);font-size:12px}
.ah-task-error{color:var(--ah-danger);font-size:12px;line-height:1.45;overflow-wrap:anywhere}
.ah-task-actions{display:flex;flex-wrap:wrap;gap:3px}
.ah-task-actions .ah-btn{min-height:26px;padding:0 8px;font-size:12px}
.ah-task-form{display:grid;grid-template-columns:1.1fr 1.5fr .8fr .9fr .95fr auto;gap:6px;align-items:center;padding:0 0 8px}
.ah-task-form .ah-input,.ah-task-form .ah-select{min-width:0;min-height:30px;font-size:12px}
.ah-task-form .ah-btn{min-height:30px;padding:0 10px;font-size:12px}
.ah-notice{display:flex;align-items:flex-start;justify-content:space-between;gap:7px;margin:0 0 8px;padding:6px 8px;border:1px solid var(--ah-line-2);border-radius:8px;background:var(--ah-accent-soft);font-size:12px;line-height:1.5}
.ah-notice b{font-size:13px;font-weight:500}
.ah-notice small{display:block;color:var(--ah-muted);font-size:12px}
.ah-approvals{display:flex;flex-direction:column;gap:6px;padding:0 0 8px}
.ah-approval{display:flex;flex-direction:column;gap:4px;min-width:0;padding:8px 9px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner)}
.ah-approval.is-pending{border-color:var(--ah-line-2)}
.ah-approval-head{display:flex;align-items:center;gap:6px;min-width:0}
.ah-approval-head strong{flex:1;min-width:0;font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-approval-meta{display:flex;flex-wrap:wrap;gap:6px;color:var(--ah-faint);font-size:12px}
.ah-approval-detail{color:var(--ah-muted);font-size:12px;overflow-wrap:anywhere}
.ah-approval-actions{display:flex;gap:4px}
.ah-approval-actions .ah-btn{min-height:26px;padding:0 9px;font-size:12px}
.ah-worktrees{display:flex;flex-direction:column;gap:6px;padding:0 0 8px}
.ah-worktree{display:flex;flex-direction:column;gap:4px;min-width:0;padding:8px 9px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner)}
.ah-worktree-head{display:flex;align-items:center;gap:6px;min-width:0}
.ah-worktree-head strong{flex:1;min-width:0;font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-worktree-path{color:var(--ah-faint);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-worktree-meta{display:flex;flex-wrap:wrap;gap:5px}
.ah-worktree-actions{display:flex;flex-wrap:wrap;gap:4px}
.ah-worktree-actions .ah-btn{min-height:26px;padding:0 8px;font-size:12px}
.ah-wtree-form{display:grid;grid-template-columns:1.6fr 1fr .9fr auto;gap:6px;align-items:center;padding:0 0 8px}
.ah-wtree-form .ah-input{min-width:0;min-height:30px;font-size:12px}
.ah-wtree-form .ah-btn{min-height:30px;padding:0 10px;font-size:12px}
.ah-notes{display:flex;flex-direction:column;gap:5px;padding:0 0 8px}
.ah-note-row{display:flex;align-items:flex-start;gap:6px;min-width:0;padding:6px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-note-main{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}
.ah-note-main strong{color:var(--ah-text);font-size:12px;font-weight:500}
.ah-note-main small{color:var(--ah-faint);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
.ah-note-input{display:flex;gap:5px;padding:0 0 8px}
.ah-note-input .ah-input{flex:1;min-width:0;min-height:30px;font-size:12px}
.ah-note-input .ah-btn{min-height:30px;padding:0 9px;font-size:12px}
.ah-msg-list{display:flex;flex-direction:column;gap:5px;padding:0 0 8px}
.ah-msg-line{min-width:0;padding:6px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-msg-line.is-unread{border-color:var(--ah-line-2)}
.ah-msg-line-head{display:flex;align-items:center;gap:6px;margin-bottom:2px;color:var(--ah-faint);font-size:12px}
.ah-msg-line-head b{color:var(--ah-muted);font-size:12px;font-weight:500}
.ah-msg-line p{margin:0;color:var(--ah-text);font-size:13px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
/* Project board (P6 §5): a full-page overlay above the team popover and modal.
   Header row, four stage columns as outer+inner cards, task cards one step
   further off the column, and a 400px detail panel when a card is selected. */
.ah-board-overlay{position:fixed;inset:0;z-index:1300;display:flex;flex-direction:column;align-items:center;overflow:hidden;padding:28px 24px 12px;background:var(--ah-page);color:var(--ah-text)}
.ah-board-top{display:flex;align-items:center;justify-content:space-between;gap:16px;width:100%;max-width:1400px;margin:0 0 20px;flex:0 0 auto}
.ah-board-title{display:flex;flex:1 1 auto;flex-direction:column;gap:2px;min-width:0}
.ah-board-eyebrow{display:inline-flex;align-items:center;gap:6px;color:var(--ah-muted);font-size:12px;font-weight:500}
.ah-board-eyebrow svg{width:13px;height:13px;color:var(--ah-team)}
.ah-board-title h1{margin:2px 0 0;font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.018em}
.ah-board-project{position:relative;min-width:0}
.ah-board-project-trigger{display:flex;align-items:center;gap:7px;width:fit-content;max-width:100%;padding:2px 5px;border:0;border-radius:7px;background:transparent;color:inherit;cursor:pointer}
.ah-board-project-trigger>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-board-project-trigger:hover,.ah-board-project-trigger[aria-expanded=true]{background:var(--ah-hover)}
.ah-board-project-trigger>svg{width:15px;height:15px;flex:none;color:var(--ah-muted)}
.ah-board-project-menu{position:absolute;inset:calc(100% + 8px) auto auto 0;z-index:2;display:grid;gap:5px;width:min(340px,calc(100vw - 48px));max-height:min(360px,65vh);padding:8px;border:1px solid var(--ah-line-2);border-radius:14px;background:var(--ah-glass);box-shadow:var(--ah-shadow-pop);backdrop-filter:blur(22px) saturate(1.35)}
.ah-board-project-query{display:flex;align-items:center;gap:7px;padding:0 8px;border:1px solid var(--ah-line-2);border-radius:8px;background:var(--ah-card)}
.ah-board-project-query:focus-within{border-color:var(--ah-accent)}
.ah-board-project-query svg,.ah-board-project-option svg{width:15px;height:15px;flex:none;color:var(--ah-muted)}
.ah-board-project-query input{width:100%;min-width:0;padding:7px 0;border:0;background:transparent;outline:none}
.ah-board-project-query input:focus-visible{outline:none}
.ah-board-project-options{min-height:0;overflow:auto}
.ah-board-project-option{display:grid;grid-template-columns:15px minmax(0,1fr) 15px;align-items:center;gap:8px;width:100%;min-height:34px;padding:5px 8px;border:0;border-radius:7px;text-align:start;background:transparent;color:var(--ah-text);cursor:pointer}
.ah-board-project-option:hover,.ah-board-project-option[aria-pressed=true]{background:var(--ah-hover)}
.ah-board-project-option[aria-pressed=true]>svg:last-child{color:var(--ah-accent)}
.ah-board-project-option span,.ah-board-project-target{min-width:0;overflow-wrap:anywhere}
.ah-board-project-option small,.ah-board-project-target small{display:block;color:var(--ah-muted);font-size:11px}
@media(prefers-reduced-transparency:reduce){.ah-board-project-menu{background:var(--ah-glass-solid);backdrop-filter:none}}
.ah-board-actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.ah-board-actions .ah-btn{min-height:34px;font-size:14px;gap:6px}
.ah-board-actions .ah-btn-primary{margin-left:4px}
.ah-board-body{display:flex;align-items:stretch;gap:12px;width:100%;max-width:1400px;flex:1;min-height:0}
.ah-board-grid{display:grid;grid-template-columns:repeat(4,minmax(190px,1fr));gap:12px;flex:1;min-width:0;min-height:0;overflow:auto;align-items:start;padding:0 0 8px}
.ah-board-col{position:relative;isolation:isolate;display:flex;flex-direction:column;min-width:0;max-height:100%;padding:13px;border:1px solid var(--ah-line);border-radius:16px;background:var(--ah-card);box-shadow:var(--ah-shadow-card)}
.ah-board-col::before{content:"";position:absolute;inset:6px;z-index:-1;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner);pointer-events:none}
.ah-board-col-head{display:flex;align-items:center;gap:8px;height:40px;padding:0 4px;flex:0 0 auto;color:var(--ah-muted)}
.ah-board-col-head h2{margin:0;font-size:13px;font-weight:400;color:var(--ah-muted);white-space:nowrap}
.ah-board-count{font-size:13px;font-variant-numeric:tabular-nums;color:var(--ah-faint)}
.ah-board-col-head .ah-icon-btn{margin-left:auto;width:28px;height:28px}
.ah-board-stage-dot{display:inline-block;width:8px;height:8px;border-radius:50%;flex:0 0 auto;background:var(--ah-faint)}
[data-stage=in_progress] .ah-board-stage-dot{background:var(--ah-info)}
[data-stage=review] .ah-board-stage-dot{background:var(--ah-warn)}
[data-stage=completed] .ah-board-stage-dot{background:var(--ah-success)}
.ah-board-cards{display:flex;flex-direction:column;gap:6px;min-height:0;overflow-y:auto;border-radius:10px}
.ah-board-card{position:relative;display:flex;flex-direction:column;gap:4px;min-width:0;padding:12px 12px 10px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-raised);box-shadow:var(--ah-shadow-card);flex:0 0 auto}
.ah-board-card:hover{background:color-mix(in srgb,var(--ah-text) 8%,transparent)}
.ah-board-card.is-selected{border-color:var(--ah-line-2);background:var(--ah-accent-soft)}
.ah-board-card-open{appearance:none;display:flex;flex-direction:column;align-items:stretch;gap:4px;width:100%;padding:0;border:0;background:transparent;color:inherit;text-align:left;cursor:pointer}
.ah-board-card-open strong{font-size:15px;font-weight:450;line-height:1.4;color:var(--ah-text);overflow-wrap:anywhere}
.ah-board-card-desc{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:1.5;color:var(--ah-muted);overflow-wrap:anywhere}
.ah-board-card-meta{display:flex;align-items:center;gap:8px;min-width:0;min-height:28px;margin-top:2px;color:var(--ah-muted);font-size:13px}
.ah-board-card-meta .ah-avatar{width:20px;height:20px;font-size:11px}
.ah-board-card-agent{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-board-card-ws{max-width:48%;color:var(--ah-faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-board-chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;min-height:22px;padding:0 8px;border:1px solid var(--ah-line);border-radius:999px;background:var(--ah-raised);color:var(--ah-muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-board-chip-worktree{color:var(--ah-worktree)}
.ah-board-running{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ah-info);flex:0 0 auto}
.ah-board-card-error{color:var(--ah-danger);font-size:12px;line-height:1.45;overflow-wrap:anywhere}
.ah-board-card-start{position:absolute;right:8px;bottom:8px;display:inline-flex;align-items:center;gap:5px;min-height:28px;padding:0 10px;border:1px solid var(--ah-line-2);border-radius:8px;background:var(--ah-card);color:var(--ah-text);font-size:12px;font-weight:500;box-shadow:var(--ah-shadow-raised);cursor:pointer}
.ah-board-card-start:hover{border-color:var(--ah-line-2)}
.ah-board-card-start:disabled{opacity:.45;cursor:not-allowed}
.ah-board-card-start svg{width:11px;height:11px}
.ah-board-card:has(.ah-board-card-start) .ah-board-card-meta{padding-right:78px}
.ah-board-card:has(>.ah-board-links) .ah-board-card-meta{padding-right:0}
.ah-board-card:has(>.ah-board-links)>.ah-board-card-start{position:static;align-self:flex-end}
.ah-board-empty{display:grid;place-items:center;min-height:40px;padding:12px;border-radius:10px;background:var(--ah-card);color:var(--ah-muted);font-size:13px;text-align:center;cursor:default;user-select:none}
.ah-board-detail{display:flex;flex-direction:column;flex:0 0 400px;width:400px;min-height:0;overflow:auto;padding:13px 16px 16px;border:1px solid var(--ah-line);border-radius:16px;background:var(--ah-card);box-shadow:var(--ah-shadow-card)}
.ah-board-detail-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:36px}
.ah-board-detail-tools{display:flex;align-items:center;gap:4px}
.ah-board-detail-stage{display:inline-flex;align-items:center;gap:8px;color:var(--ah-muted);font-size:12px;font-weight:500}
.ah-board-detail-title{margin:8px 0 6px;font-size:18px;line-height:1.3;font-weight:600;letter-spacing:-.015em;overflow-wrap:anywhere}
.ah-board-detail-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;color:var(--ah-muted);font-size:12px}
.ah-board-detail-meta .ah-avatar{width:20px;height:20px;font-size:11px}
.ah-board-detail-desc{margin:14px 0;color:var(--ah-muted);font-size:13px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.ah-board-detail-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:0 0 14px}
.ah-board-detail-actions .ah-btn{min-height:34px;font-size:14px}
.ah-board-detail-working{display:inline-flex;align-items:center;gap:7px;color:var(--ah-muted);font-size:13px}
.ah-board-detail-notice{display:flex;flex-direction:column;gap:2px;margin:0 0 12px;padding:8px 10px;border:1px solid var(--ah-line-2);border-radius:10px;background:var(--ah-accent-soft);font-size:13px}
.ah-board-detail-notice b{font-size:13px;font-weight:500}
.ah-board-detail-notice small{color:var(--ah-muted);font-size:12px;line-height:1.45}
.ah-board-detail-section{display:flex;flex-direction:column;gap:6px;margin:4px 0 0;padding:10px 0 0;border-top:1px solid var(--ah-line)}
.ah-board-detail-label{color:var(--ah-muted);font-size:12px;font-weight:500}
.ah-board-detail-empty{padding:10px;border-radius:10px;background:var(--ah-card-inner);color:var(--ah-faint);font-size:12px;text-align:center}
.ah-board-detail-turns{display:flex;flex-direction:column;gap:6px;min-width:0}
.ah-board-turn{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner);font-size:12px;line-height:1.5}
.ah-board-turn b{color:var(--ah-faint);font-size:12px;font-weight:500}
.ah-board-turn p{margin:0;color:var(--ah-muted);white-space:pre-wrap;overflow-wrap:anywhere}
.ah-board-turn.is-assistant p{color:var(--ah-text)}
.ah-board-run{display:flex;flex-direction:column;gap:4px;padding:7px 9px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card-inner)}
.ah-board-run-head{display:flex;align-items:center;gap:8px;color:var(--ah-faint);font-size:12px}
.ah-board-run-state{display:inline-flex;align-items:center;gap:5px;color:var(--ah-muted)}
.ah-board-run-state::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
.ah-board-run-state.is-running{color:var(--ah-info)}
.ah-board-run-state.is-done{color:var(--ah-success)}
.ah-board-run-state.is-failed{color:var(--ah-danger)}
.ah-board-run-out,.ah-board-live{margin:0;max-height:160px;overflow:auto;color:var(--ah-muted);font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.ah-board-live{padding:7px 8px;border:1px solid var(--ah-line-2);border-radius:8px;background:var(--ah-card)}
.ah-board-reply{display:grid;gap:7px;margin-top:8px;padding:9px;border:1px solid var(--ah-line-2);border-radius:10px;background:var(--ah-card-inner)}
.ah-board-reply .ah-textarea{min-height:66px}
.ah-board-reply-actions,.ah-board-queue-edit-actions{display:flex;justify-content:flex-end;gap:6px}
.ah-board-queue{display:grid;gap:6px;margin-top:8px;padding:8px;border:1px solid var(--ah-line-2);border-radius:10px;background:var(--ah-card)}
.ah-board-queue-head{display:flex;align-items:center;justify-content:space-between;gap:6px;color:var(--ah-muted);font-size:12px}
.ah-board-queue-list{display:grid;gap:3px;max-height:180px;overflow:auto;padding:0;margin:0;list-style:none}
.ah-board-queue-entry{display:flex;align-items:flex-start;gap:6px;padding:4px 5px;border-radius:6px;background:var(--ah-hover)}
.ah-board-queue-entry>span{flex:1;overflow-wrap:anywhere;white-space:pre-wrap;font-size:12px}
.ah-board-queue-entry>span[draggable=true]{cursor:grab}
.ah-board-queue-entry.is-drop-target{box-shadow:inset 0 0 0 1px var(--ah-accent)}
.ah-board-queue-actions{display:flex;flex:none;gap:1px}
.ah-board-queue-actions .ah-icon-btn{height:24px;width:23px}
.ah-board-queue-entry.is-editing{display:grid}
.ah-board-queue-entry .ah-textarea{min-height:74px}
.ah-board-queue-note{margin:0;color:var(--ah-muted);font-size:12px}
.ah-board-queue>.ah-btn{justify-self:end}
.ah-board-dialog-wrap{position:fixed;inset:0;z-index:1320;display:flex;align-items:center;justify-content:center;padding:22px;background:color-mix(in srgb,var(--ah-page) 60%,transparent);backdrop-filter:blur(2px)}
.ah-board-dialog{display:flex;flex-direction:column;gap:10px;width:min(520px,100%);max-height:min(88vh,760px);overflow:auto;padding:16px 18px 14px;border:1px solid var(--ah-line-2);border-radius:14px;background:var(--ah-glass);box-shadow:var(--ah-shadow-pop);backdrop-filter:blur(18px)}
.ah-board-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.ah-board-dialog-head h2{margin:0;font-size:17px;font-weight:600;letter-spacing:-.015em}
.ah-board-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.ah-board-field>span,.ah-board-field>label{color:var(--ah-muted);font-size:13px}
.ah-board-field .ah-input,.ah-board-field .ah-select,.ah-board-field .ah-textarea,.ah-board-field .ah-pick{width:100%;min-width:0}
.ah-board-field .ah-textarea{min-height:96px}
.ah-board-mentions{display:grid;gap:2px;max-height:210px;overflow:auto;padding:4px;border:1px solid var(--ah-line-2);border-radius:10px;background:var(--ah-card-inner)}
.ah-board-mention-row{display:flex;align-items:center;gap:8px;width:100%;padding:5px 7px;border:0;border-radius:6px;background:transparent;color:var(--ah-text);text-align:start;cursor:pointer}
.ah-board-mention-row[aria-selected=true]{background:var(--ah-accent-soft)}
.ah-board-mention-row svg{flex:none;color:var(--ah-muted)}
.ah-board-mention-row span{display:grid;min-width:0;overflow-wrap:anywhere}
.ah-board-mention-row small,.ah-board-mention-status{color:var(--ah-muted);font-size:11px}
.ah-board-mention-status{margin:0;padding:5px 7px}
.ah-board-dialog-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:2px}
.ah-board-dialog-foot .ah-btn{min-height:34px;font-size:14px}
.ah-board-github{width:min(650px,100%)}
.ah-board-github-meta,.ah-board-github-count{margin:0;color:var(--ah-muted);font-size:12px}
.ah-board-github-filters{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:7px}
.ah-board-github-filters .ah-input{width:100%;min-width:0}
.ah-board-github-filters label{grid-column:1/-1;display:flex;align-items:center;gap:5px;color:var(--ah-muted);font-size:12px}
.ah-board-github-issues{max-height:40vh;overflow:auto;display:grid;gap:4px;padding:4px;border:1px solid var(--ah-line-2);border-radius:10px}
.ah-board-github-row{display:flex;align-items:center;gap:9px;padding:7px;border-radius:7px;background:var(--ah-card-inner)}
.ah-board-github-row>label{display:flex;align-items:center;gap:9px;min-width:0;flex:1;cursor:pointer}
.ah-board-github-row label>span{min-width:0;overflow-wrap:anywhere}
.ah-board-github-row small{display:block;color:var(--ah-muted);font-size:11px}
.ah-board-github-row>small,.ah-board-github-row>.ah-btn{flex:none}
.ah-board-github-count{margin-inline-end:auto;align-self:center}
.ah-board-issue-link{display:inline-flex;align-items:center;gap:4px;width:fit-content;margin-top:4px;padding:2px 5px;border-radius:6px;background:var(--ah-card-inner);color:var(--ah-info);font-size:11px;text-decoration:none}
.ah-board-issue-link:hover{text-decoration:underline}
.ah-board-issue-link svg{width:12px;height:12px}
.ah-board-links{display:flex;align-items:center;flex-wrap:wrap;gap:5px}
.ah-board-pull-state{color:var(--ah-muted)}
.ah-board-pull-option{border:0;text-align:start;color:var(--ah-text);cursor:pointer}
.ah-board-pull-option:hover{background:var(--ah-hover)}
.ah-board-pull-detail{width:min(860px,100%);gap:12px;border-radius:18px;box-shadow:inset 0 1px 0 var(--ah-line-2),var(--ah-shadow-pop);backdrop-filter:blur(24px) saturate(1.22)}
@media(prefers-reduced-transparency:reduce){.ah-board-pull-detail{background:var(--ah-glass-solid);backdrop-filter:none}}
.ah-board-pull-toolbar,.ah-board-pull-meta,.ah-board-pull-tabs{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
.ah-board-pull-merge{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner)}
.ah-board-pull-merge select{min-height:32px}
.ah-board-pull-merge p{margin:0}
.ah-board-pull-meta{color:var(--ah-muted);font-size:13px;overflow-wrap:anywhere}
.ah-board-pull-meta code{padding:2px 5px;border:1px solid var(--ah-line);border-radius:6px;background:var(--ah-card-inner)}
.ah-board-pull-tabs{gap:3px;padding:3px;width:fit-content;border:1px solid var(--ah-line-2);border-radius:9px;background:var(--ah-card-inner)}
.ah-board-pull-tabs .ah-btn{min-height:28px;border:0;box-shadow:none;background:transparent}
.ah-board-pull-tabs .ah-btn[aria-selected=true]{background:var(--ah-accent-soft);color:var(--ah-text)}
.ah-board-pull-content{display:grid;gap:11px;min-width:0}
.ah-board-pull-content h3{margin:0;font-size:14px}
.ah-board-pull-section{display:grid;gap:6px}
.ah-board-pull-list{display:grid;gap:4px;min-width:0;margin:0;padding:0;list-style:none}
.ah-board-pull-row{display:flex;align-items:center;gap:8px;min-width:0;padding:7px;border-radius:8px;background:var(--ah-card-inner);overflow-wrap:anywhere}
.ah-board-pull-row>span:first-of-type{min-width:0}
.ah-board-pull-row>svg{flex:none;color:var(--ah-muted)}
.ah-board-pull-row .ah-board-pull-amount{margin-inline-start:auto;white-space:nowrap}
.ah-board-pull-row.ah-btn{width:100%;text-align:start;box-shadow:none}
.ah-board-pull-copy{margin:0;padding:10px;overflow-wrap:anywhere;color:var(--ah-text);background:var(--ah-card-inner);border-radius:8px}
.ah-board-pull-timeline{display:grid;gap:4px;padding:7px;border-radius:8px;background:var(--ah-card-inner)}
.ah-board-pull-markdown{min-width:0;overflow-wrap:anywhere;line-height:1.55}
.ah-board-pull-markdown :where(p,ul,ol,blockquote,pre,.ah-board-pull-table,h4,h5,h6){margin:0 0 8px}
.ah-board-pull-markdown :where(ul,ol){padding-inline-start:22px}
.ah-board-pull-markdown li>p:last-child,.ah-board-pull-markdown>:last-child{margin-bottom:0}
.ah-board-pull-markdown li[data-task]{list-style:none}
.ah-board-pull-markdown li[data-task]>input{margin-inline-start:-19px;margin-inline-end:5px;accent-color:var(--ah-accent)}
.ah-board-pull-markdown li[data-task]>p:first-of-type{display:inline}
.ah-board-pull-markdown blockquote{padding-inline-start:10px;border-inline-start:2px solid var(--ah-line-2);color:var(--ah-muted)}
.ah-board-pull-markdown pre{max-height:280px;overflow:auto;padding:8px;border:1px solid var(--ah-line);border-radius:6px;background:var(--ah-raised)}
.ah-board-pull-markdown :not(pre)>code{padding:1px 4px;border-radius:4px;background:var(--ah-raised)}
.ah-board-pull-markdown a{color:var(--ah-info);text-underline-offset:2px}
.ah-board-pull-markdown h4{font-size:15px}.ah-board-pull-markdown h5,.ah-board-pull-markdown h6{font-size:14px}
.ah-board-pull-table{overflow:auto}.ah-board-pull-table table{border-collapse:collapse}
.ah-board-pull-table :where(th,td){padding:4px 8px;border:1px solid var(--ah-line-2)}
.ah-board-pull-table th{background:var(--ah-raised)}
.ah-board-pull-plain,.ah-board-pull-truncated{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.ah-board-pull-truncated{color:var(--ah-muted)}
.ah-board-pull-count{font-variant-numeric:tabular-nums;white-space:nowrap}
.ah-board-pull-row [data-state=success]{color:var(--ah-success)}
.ah-board-pull-row [data-state=failure]{color:var(--ah-danger)}
.ah-board-pull-patch{min-width:0;max-height:320px;overflow:auto;margin:0;padding:8px;border-radius:8px;background:var(--ah-card-inner)}
.ah-board-pull-patch span{display:inline-block;min-width:100%}
.ah-board-panel-btn{display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:0 12px;border:1px solid var(--ah-line);border-radius:8px;background:transparent;color:var(--ah-muted);font-size:14px;cursor:pointer}
.ah-board-panel-btn:hover{border-color:var(--ah-line-2);color:var(--ah-text)}
.ah-board-panel-btn.is-active{border-color:var(--ah-line-2);background:var(--ah-raised);color:var(--ah-text)}
.ah-board-panel-btn .ah-board-count{color:inherit;opacity:.6}
.ah-board-drawer{display:flex;flex-direction:column;flex:0 0 420px;width:420px;min-height:0;overflow:hidden;border:1px solid var(--ah-line);border-radius:16px;background:var(--ah-card);box-shadow:var(--ah-shadow-card)}
.ah-board-drawer-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:48px;padding:4px 10px 4px 16px;border-bottom:1px solid var(--ah-line);flex:0 0 auto}
.ah-board-drawer-head h2{margin:0;font-size:15px;font-weight:450;letter-spacing:-.01em}
.ah-board-drawer-body{flex:1;min-height:0;overflow:auto;padding:12px 16px 16px}
.ah-board-drawer-body>.ah-card{border:0;border-radius:0;background:transparent;box-shadow:none;padding:0}
.ah-board-drawer-body>.ah-card::before{display:none}
.ah-board-drawer-body>.ah-card>.ah-card-head{padding:0 0 6px}
.ah-board-drawer-body .ah-wtree-form{grid-template-columns:1fr}
.ah-board-drawer-body .ah-hero-form,.ah-board-drawer-body .ah-task-form{grid-template-columns:1fr}
.ah-workers-panel{display:flex;flex-direction:column;gap:8px}
.ah-workers-list{display:flex;flex-direction:column;gap:6px}
.ah-workers-row{display:flex;flex-direction:column;min-width:0;border:1px solid var(--ah-line);border-radius:10px;background:var(--ah-card-inner)}
.ah-workers-head{display:flex;align-items:center;gap:8px;width:100%;min-height:64px;padding:8px 10px;border:0;border-radius:10px;background:transparent;color:var(--ah-text);text-align:left;cursor:pointer}
.ah-workers-head:hover{background:var(--ah-hover)}
.ah-workers-main{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}
.ah-workers-main strong{font-size:15px;font-weight:450;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-workers-main small{color:var(--ah-muted);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-workers-state{flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;color:var(--ah-muted);font-size:12px;white-space:nowrap}
.ah-workers-state::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
.ah-workers-state.is-running{color:var(--ah-info)}
.ah-workers-state.is-done{color:var(--ah-success)}
.ah-workers-state.is-warn{color:var(--ah-warn)}
.ah-workers-meta{flex:0 0 auto;color:var(--ah-faint);font-size:12px;white-space:nowrap}
.ah-workers-body{display:flex;flex-direction:column;gap:7px;padding:8px 10px 10px;border-top:1px solid var(--ah-line)}
.ah-workers-checkpoint{display:flex;flex-direction:column;gap:2px;padding:7px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card);color:var(--ah-muted);font-size:12px;line-height:1.5}
.ah-workers-checkpoint small{color:var(--ah-faint);font-size:12px;overflow-wrap:anywhere}
.ah-workers-blocker{color:var(--ah-danger)}
.ah-workers-transcript{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow:auto}
.ah-workers-turn{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border:1px solid var(--ah-line);border-radius:8px;background:var(--ah-card);font-size:12px;line-height:1.5}
.ah-workers-turn b{color:var(--ah-faint);font-size:12px;font-weight:500}
.ah-workers-turn p{margin:0;color:var(--ah-muted);white-space:pre-wrap;overflow-wrap:anywhere}
.ah-workers-turn.is-assistant p{color:var(--ah-text)}
.ah-workers-live{margin:0;max-height:160px;overflow:auto;padding:7px 8px;border:1px solid var(--ah-line-2);border-radius:8px;background:var(--ah-card);color:var(--ah-muted);font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.ah-workers-followup{display:flex;align-items:center;gap:6px}
.ah-workers-followup .ah-input{flex:1;min-width:0}
.ah-workers-followup .ah-btn{min-height:30px;font-size:13px}
.ah-workers-actions{display:flex;align-items:center;gap:8px;color:var(--ah-faint);font-size:12px}
.ah-workers-actions .ah-btn{min-height:28px;padding:0 9px;font-size:12px}
.ah-workers-actions span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Searchable model picker (p7 spec §1). Above the board (1300) and the team
   modal (1200); same glass, hairline and token system as every other surface. */
.ah-picker-overlay{position:fixed;inset:0;z-index:1500;display:flex;align-items:center;justify-content:center;padding:22px;background:color-mix(in srgb,var(--ah-page) 62%,transparent);backdrop-filter:blur(3px)}
.ah-picker{position:relative;display:flex;flex-direction:column;width:min(760px,94vw);height:min(720px,90vh);overflow:hidden;border:1px solid var(--ah-line-2);border-radius:18px}
.ah-picker-search{display:flex;align-items:center;gap:10px;flex:0 0 auto;padding:14px 16px;border-bottom:1px solid var(--ah-line)}
.ah-picker-search-icon{display:inline-flex;color:var(--ah-faint)}
.ah-picker-search-input{flex:1;min-width:0;height:30px;padding:0;border:0;background:transparent;color:var(--ah-text);font-size:15px}
.ah-picker-search-input::placeholder{color:var(--ah-faint)}
.ah-picker-body{display:grid;grid-template-columns:minmax(200px,240px) minmax(0,1fr);flex:1;min-height:0}
.ah-codex-activity{padding:0 12px;max-height:36vh;overflow:auto}
.ah-codex-activity summary{cursor:pointer}
.ah-codex-activity pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:14em;overflow:auto}
.ah-codex-child-list{list-style:none;margin:8px 0;padding:0;display:grid;gap:4px}
.ah-picker-side{display:flex;flex-direction:column;gap:6px;min-height:0;overflow:hidden;padding:10px 8px 4px;border-right:1px solid var(--ah-line)}
.ah-picker-scopes,.ah-picker-rail{display:flex;flex-direction:column;gap:2px;min-width:0}
.ah-picker-scopes{flex:none;padding-bottom:6px;border-bottom:1px solid var(--ah-line)}
.ah-picker-scopes .ah-picker-side-item span:not(.ah-picker-side-count){min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-picker-rail{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--ah-line-2) transparent;padding-bottom:8px}
.ah-picker-rail.has-more{-webkit-mask-image:linear-gradient(to bottom,#000 calc(100% - 34px),transparent);mask-image:linear-gradient(to bottom,#000 calc(100% - 34px),transparent)}
.ah-picker-harness.is-connection{padding-inline-start:14px}
.ah-picker-harness.is-connection svg{flex:none;width:15px;height:15px;color:var(--ah-muted)}
.ah-picker-side-head{display:flex;align-items:center;gap:6px;min-height:26px;padding:8px 8px 2px;color:var(--ah-faint);font-size:12px}
.ah-picker-side-item{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--ah-text);font-size:13px;text-align:left;cursor:pointer}
.ah-picker-side-item:hover{background:var(--ah-hover)}
.ah-picker-side-item.is-active{background:var(--ah-accent-soft)}
.ah-picker-side-count{margin-left:auto;color:var(--ah-faint);font-size:12px}
/* Rail rows and model rows are one line each, as in model-picker.css: the name
   gives way first, the meta after it stays whole (at most 45% of the row). */
.ah-picker-harness{display:flex;align-items:center;gap:9px;width:100%;min-height:32px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--ah-text);font-size:13px;text-align:left;cursor:pointer}
.ah-picker-harness:hover{background:var(--ah-hover)}
.ah-picker-harness.is-active{background:var(--ah-accent-soft)}
/* The name and the state are laid out in the row itself, so the in-use dot
   (has-current) can sit right after the name and the state at the right. */
.ah-picker-harness-main{display:contents}
.ah-picker-harness-name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-picker-harness-state{order:2;flex:none;margin-left:auto;padding-left:8px;color:var(--ah-faint);font-size:11px;white-space:nowrap}
.ah-picker-harness .ah-dot{order:1;flex:0 0 auto;margin-left:6px}
/* is-dim: a harness that cannot be picked from right now. The mark fades, the label stays at muted. */
.ah-picker-harness.is-dim:not(:hover,.is-active){color:var(--ah-muted)}
.ah-picker-harness.is-dim>.ah-picker-mark{opacity:.45}
.ah-picker-mark{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:22px;height:22px;border-radius:6px;color:var(--ah-avatar-ink);font-size:12px;font-weight:600;line-height:1}
.ah-picker-main{display:flex;flex-direction:column;gap:1px;min-width:0;min-height:0;overflow:auto;padding:10px 12px 14px}
/* A picker with no rail (the conversation-only one): the list takes both columns. */
.ah-picker-main:only-child{grid-column:1 / -1}
.ah-picker-main-head{display:flex;align-items:center;gap:9px;min-height:34px;padding:0 8px 6px;color:var(--ah-muted);font-size:12px}
.ah-picker-main-head strong{color:var(--ah-text);font-size:13px;font-weight:600}
.ah-picker-main-state{color:var(--ah-faint);font-size:12px}
.ah-picker-model{display:flex;align-items:center;gap:9px;width:100%;min-height:32px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--ah-text);font-size:13px;text-align:left;cursor:pointer}
.ah-picker-model:hover{background:var(--ah-hover)}
.ah-picker-model.is-active{background:var(--ah-card-inner)}
.ah-picker-harness:disabled,.ah-picker-model:disabled{opacity:.4;cursor:default}
.ah-picker-harness:disabled:hover,.ah-picker-model:disabled:hover{background:transparent}
.ah-picker-model-main{display:flex;align-items:center;gap:8px;min-width:0;flex:1}
.ah-picker-model-name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-picker-model-id{flex:none;max-width:45%;min-width:0;margin-left:auto;padding-left:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;color:var(--ah-faint);font-size:11px}
/* A custom id row reads as a suggestion, not as a catalog model. */
.ah-picker-custom .ah-picker-model-name{color:var(--ah-muted)}
.ah-picker-model-check{display:inline-flex;margin-left:auto;color:var(--ah-accent)}
.ah-picker-group{margin:8px 0 2px;padding:0 8px;color:var(--ah-faint);font-size:12px}
.ah-picker-empty{padding:10px 8px;color:var(--ah-faint);font-size:13px}
.ah-picker-effort{display:flex;align-items:center;gap:10px;flex:0 0 auto;padding:10px 16px;border-top:1px solid var(--ah-line);overflow-x:auto}
.ah-picker-effort-label{flex:0 0 auto;color:var(--ah-muted);font-size:12px}
/* The levels are one segmented track (model-picker.css .model-menu-effort, motion.ts trackSegment): a recessed rail,
   a thumb that slides to the chosen level, a dot under the level the model reports as its own default. Until the
   thumb is measured, the chosen level carries the raised fill itself. */
.ah-picker-effort-options{position:relative;display:flex;gap:2px;flex:0 0 auto;min-width:0;height:30px;padding:2px;border:1px solid var(--ah-line-2);border-radius:8px;background:var(--ah-card);box-shadow:var(--ah-shadow-track)}
.ah-seg-thumb{position:absolute;z-index:0;top:2px;left:0;width:var(--seg-w,0px);height:calc(100% - 4px);translate:var(--seg-x,0px) 0;border-radius:6px;background:var(--ah-card-inner);box-shadow:var(--ah-shadow-thumb);pointer-events:none;transition:translate .16s ease-out,width .16s ease-out}
.ah-picker-effort-option{position:relative;z-index:1;flex:1 1 0;min-width:0;min-height:24px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--ah-muted);font-size:12px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ah-picker-effort-option:hover:not(:disabled){background:var(--ah-hover);color:var(--ah-text)}
.ah-picker-effort-option.is-active{background:var(--ah-card-inner);color:var(--ah-text);box-shadow:var(--ah-shadow-thumb)}
.ah-picker-effort-options[data-segment-ready]>.ah-picker-effort-option.is-active{background:transparent;box-shadow:none}
.ah-picker-effort-option[data-model-default]::after{content:"";position:absolute;left:50%;bottom:2px;width:3px;height:3px;margin-left:-1.5px;border-radius:50%;background:var(--ah-faint)}
.ah-picker-effort-note{padding-left:8px;grid-column:2}
.ah-picker-effort-option:disabled{opacity:.4;cursor:default}
.ah-picker-effort-hint{color:var(--ah-faint);font-size:12px}
/* Live-discovery state line: '正在读取…' / error / timestamp + refresh link. */
.ah-picker-live{display:flex;align-items:center;gap:8px;min-height:26px;padding:2px 8px 6px;color:var(--ah-faint);font-size:12px}
.ah-picker-live-error{color:var(--ah-danger)}
/* “提供方” rows: a provider runs through the harness adapter, so the ring marks it
   as an alias of the selected harness instead of a separate framework row. */
.ah-picker-provider{box-shadow:inset 0 0 0 1px var(--ah-line);margin-top:2px}
.ah-picker-provider.is-active{box-shadow:inset 0 0 0 1px var(--ah-line-2)}
.ah-picker-provider:disabled{box-shadow:none}
/* One 提供方 row plus its own discovery state: the error line never hides the
   models the row already has. */
.ah-picker-provider-slot{display:flex;flex-direction:column}
.ah-picker-live-provider{padding:0 8px 4px;min-height:20px}
/* A named agent team's row: its roster stacked in front, the name whole and the lead before the count (model-picker.css .model-menu-team). */
.ah-picker-stack{display:inline-flex;flex:0 0 auto;align-items:center}
.ah-picker-stack-mark+.ah-picker-stack-mark{margin-left:-6px}
.ah-picker-stack-mark .ah-picker-mark{width:16px;height:16px;border-radius:5px;font-size:9px;box-shadow:0 0 0 1.5px var(--ah-glass)}
.ah-picker-team .ah-picker-model-name{flex:none;max-width:45%}
/* The keyboard cursor (model-picker.css .model-menu-active): the row Enter picks; a row in use keeps its own fill. */
.ah-picker-model.is-cursor:not(.is-active),.ah-picker-harness.is-cursor{background:var(--ah-hover)}
.ah-picker-provider-model .ah-picker-model-id{color:var(--ah-accent)}
.ah-link-btn{appearance:none;padding:0;border:0;background:transparent;color:var(--ah-accent);font-size:12px;cursor:pointer}
.ah-link-btn:hover{text-decoration:underline}
/* Anchored above the composer trigger like PandaCode's .model-menu (model-picker.ts):
   no scrim, a 160px rail, and the model list as the one inset panel beside it. */
.ah-picker-overlay.is-anchor{display:block;padding:0;background:transparent;backdrop-filter:none}
.ah-picker.is-anchored{
  --ah-picker-surface:rgb(237 243 250 / .68);--ah-picker-edge:rgb(66 94 129 / .23);
  --ah-picker-glint:rgb(255 255 255 / .90);--ah-picker-well:rgb(255 255 255 / .52);
  --ah-picker-shadow:rgb(22 44 76 / .32);
  position:fixed;isolation:isolate;border-radius:20px;border-color:var(--ah-picker-edge);
  background:var(--ah-picker-surface);backdrop-filter:blur(34px) saturate(1.55);
  box-shadow:inset 0 1px 0 var(--ah-picker-glint),inset 1px 0 0 var(--ah-picker-well),0 20px 48px -12px var(--ah-picker-shadow),0 3px 12px -4px var(--ah-picker-shadow)
}
body[data-ds-dark-theme] .ah-picker.is-anchored{
  --ah-picker-surface:rgb(23 35 50 / .76);--ah-picker-edge:rgb(192 215 244 / .24);
  --ah-picker-glint:rgb(229 241 255 / .26);--ah-picker-well:rgb(145 174 211 / .09);
  --ah-picker-shadow:rgb(0 0 0 / .60)
}
.ah-picker-query{flex:1;min-width:0;display:flex;align-items:center;gap:9px}
.ah-picker.is-anchored .ah-picker-search{padding:10px 12px 9px;border:0;gap:8px}
.ah-picker.is-anchored .ah-picker-query{gap:8px;padding:0 10px;border:1px solid var(--ah-picker-edge);border-radius:10px;background:var(--ah-picker-well);transition:border-color .15s}
.ah-picker.is-anchored .ah-picker-query:focus-within{border-color:var(--ah-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--ah-accent) 17%,transparent)}
.ah-picker.is-anchored .ah-picker-search-input{height:34px;border:0;border-radius:0;background:transparent;font-size:14px;outline:none;box-shadow:none}
.ah-picker.is-anchored .ah-picker-search-input:focus,.ah-picker.is-anchored .ah-picker-search-input:focus-visible{outline:none;box-shadow:none}
.ah-picker.is-anchored .ah-icon-btn{flex:none;border-radius:50%}
.ah-picker.is-anchored .ah-picker-tools{display:flex;align-items:center;gap:4px 14px;flex-wrap:wrap;padding:0 14px}
.ah-picker.is-anchored .ah-picker-tools:has(>*){padding-bottom:7px}
.ah-picker.is-anchored .ah-picker-tools .ah-picker-search{padding:0;font-size:12px;gap:9px}
.ah-picker.is-anchored .ah-picker-tools .ah-picker-search label{display:inline-flex;align-items:center;gap:5px;color:var(--ah-muted)}
.ah-picker.is-anchored .ah-picker-tools .ah-select{min-height:26px;height:26px;width:auto;padding:0 6px}
.ah-picker.is-anchored .ah-picker-tools input[type=checkbox]{accent-color:var(--ah-accent);margin:0}
.ah-picker.is-anchored .ah-codex-activity{flex:1 0 100%;min-width:0;max-height:25vh;padding:0;font-size:12px}
.ah-picker.is-anchored .ah-codex-activity>summary{color:var(--ah-muted);width:fit-content}
.ah-picker.is-anchored .ah-picker-body{grid-template-columns:clamp(112px,32%,184px) minmax(0,1fr);gap:0;border-top:1px solid var(--ah-line)}
.ah-picker.is-anchored .ah-picker-side{position:relative;gap:6px;padding:8px 8px 12px;background:var(--ah-picker-well);border-inline-end:1px solid var(--ah-line)}
.ah-picker.is-anchored .ah-picker-rail.has-more{mask-image:none}
.ah-picker-rail-cue{display:none}
.ah-picker.is-anchored .ah-picker-rail.has-more+.ah-picker-rail-cue{display:flex;position:absolute;inset:auto 0 0;justify-content:center;height:12px;pointer-events:none;color:var(--ah-muted)}
.ah-picker-rail-cue svg{width:13px;height:12px}
.ah-picker.is-anchored .ah-picker-main{padding:10px 11px 12px;border:0;border-radius:0;background:transparent;box-shadow:none;scrollbar-width:thin;scrollbar-color:var(--ah-line-2) transparent}
.ah-picker.is-anchored .ah-picker-side-item,.ah-picker.is-anchored .ah-picker-harness{min-height:32px;padding:0 8px;gap:7px}
.ah-picker.is-anchored .ah-picker-side-head,.ah-picker.is-anchored .ah-picker-group{font-size:11px;font-weight:550;color:var(--ah-muted)}
.ah-picker.is-anchored .ah-picker-harness-state{display:none}
.ah-picker.is-anchored .ah-picker-harness.is-connection{padding-inline-start:12px;gap:6px}
.ah-picker.is-anchored .ah-picker-harness.is-connection .ah-dot{margin-inline-start:2px}
.ah-picker.is-anchored .ah-picker-side-count{font-variant-numeric:tabular-nums}
.ah-picker.is-anchored .ah-picker-model-check{height:19px;width:19px;flex:0 0 auto;align-items:center;justify-content:center;border-radius:50%;color:var(--ah-accent);background:color-mix(in srgb,var(--ah-accent) 11%,transparent)}
.ah-picker.is-anchored .ah-picker-model-check svg{width:13px;height:13px}
.ah-picker.is-anchored .ah-picker-group{margin-top:7px}
.ah-picker.is-anchored .ah-picker-effort{flex-wrap:wrap;gap:6px 8px;min-height:40px;padding:8px 12px;background:var(--ah-picker-well);overflow:visible}
.ah-picker.is-anchored .ah-picker-effort-options{height:auto;min-height:29px;flex:1 1 auto;max-width:100%;border-radius:10px;background:var(--ah-hover);box-shadow:none}
.ah-picker.is-anchored .ah-picker-effort-option{flex:1 1 auto;padding:2px 6px;line-height:1.25;white-space:normal;overflow:visible;overflow-wrap:anywhere;border-radius:7px}
.ah-picker.is-anchored .ah-seg-thumb{border-radius:7px;background:var(--ah-glass-solid)}
.ah-picker.is-anchored .ah-picker-effort-hint{font-size:11px}
.ah-picker:not(.is-anchored) :is(.ah-picker-glyph,.ah-picker-effort-label>svg){display:none}
.ah-picker.is-anchored .ah-picker-search-icon svg{width:16px;height:16px}
.ah-picker.is-anchored .ah-picker-side-item,.ah-picker.is-anchored .ah-picker-harness{border-radius:9px}
.ah-picker.is-anchored .ah-picker-harness .ah-picker-mark,.ah-picker.is-anchored .ah-picker-side-item .ah-picker-mark{width:19px;height:19px}
.ah-picker.is-anchored .ah-picker-harness.is-active,.ah-picker.is-anchored .ah-picker-side-item.is-active{background:color-mix(in srgb,var(--ah-accent) 13%,var(--ah-card));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ah-accent) 17%,transparent)}
.ah-picker.is-anchored .ah-picker-main-head{min-height:32px;padding:0 5px}
.ah-picker.is-anchored .ah-picker-main-head strong{font-size:15px}.ah-picker.is-anchored .ah-picker-main-head .ah-picker-mark{width:24px;height:24px}
.ah-picker.is-anchored .ah-picker-live{padding:2px 5px 7px;min-height:28px;color:var(--ah-muted)}
.ah-picker.is-anchored .ah-picker-model{padding:5px 9px;min-height:37px;gap:7px;border-radius:9px}
.ah-picker.is-anchored .ah-picker-glyph{display:inline-flex;align-items:center;justify-content:center;flex:0 0 21px;height:21px;color:var(--ah-muted)}
.ah-picker.is-anchored .ah-picker-glyph svg{width:15px;height:15px}
.ah-picker.is-anchored .ah-picker-model.is-active{background:color-mix(in srgb,var(--ah-accent) 15%,var(--ah-picker-well));font-weight:550;box-shadow:inset 2px 0 var(--ah-accent)}
.ah-picker.is-anchored .ah-picker-model.is-current-summary{background:var(--ah-picker-well);box-shadow:none}
.ah-picker.is-anchored .ah-picker-model.is-cursor{outline:1px solid var(--ah-accent);outline-offset:-2px}
.ah-picker.is-anchored .ah-picker-context{padding:1px 5px;line-height:1.35;border-radius:5px;background:var(--ah-hover);font-variant-numeric:tabular-nums}
.ah-picker.is-anchored .ah-picker-live>.ah-link-btn{display:inline-flex;align-items:center;gap:3px;margin-inline-start:auto}
.ah-picker.is-anchored .ah-picker-live>.ah-link-btn svg{width:12px;height:12px}
.ah-picker.is-anchored .ah-picker-effort-options[data-segment-ready]>.ah-picker-effort-option.is-active{background:color-mix(in srgb,var(--ah-glass-solid) 90%,var(--ah-accent));box-shadow:inset 0 0 0 1px var(--ah-line-2),0 1px 2px rgb(0 0 0 / .08)}
.ah-picker.is-anchored .ah-picker-model.is-active .ah-picker-glyph,.ah-picker.is-anchored .ah-picker-model-check{color:var(--ah-accent)}
.ah-picker.is-anchored .ah-picker-model:focus-visible,.ah-picker.is-anchored .ah-picker-side button:focus-visible,.ah-picker.is-anchored .ah-picker-effort-option:focus-visible{outline:2px solid var(--ah-accent);outline-offset:-2px}
.ah-picker.is-anchored .ah-picker-effort-label{display:inline-flex;align-items:center;gap:5px}
.ah-picker.is-anchored .ah-picker-effort-label>svg{display:block;width:14px;height:14px}
@media(prefers-reduced-transparency:reduce){.ah-pop,.ah-modal,.ah-picker,.ah-picker.is-anchored{background:var(--ah-glass-solid);backdrop-filter:none}.ah-picker-overlay,.ah-overlay{backdrop-filter:none}}
.ah-picker-error{flex:0 0 auto;margin:0;padding:6px 12px 0;color:var(--ah-danger);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.ah-picker-note{margin:0;padding:0 8px 6px;color:var(--ah-faint);font-size:12px;line-height:1.5}
@media (max-width:1100px){
  .ah-board-detail{flex:0 0 340px;width:340px}
  .ah-board-drawer{flex:0 0 380px;width:380px}
}
@media (max-width:900px){
  .ah-board-body{flex-direction:column;overflow:auto}
  .ah-board-grid{flex:0 0 auto;overflow-x:auto}
  .ah-board-detail{flex:0 0 auto;width:100%}
  .ah-board-drawer{flex:0 0 auto;width:100%}
}
@media (max-width:700px){
  .ah-picker-overlay{padding:12px}
  .ah-picker{width:94vw;height:90vh}
  .ah-picker-body{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,.8fr) minmax(0,1.2fr)}
  .ah-picker-side{border-right:0;border-bottom:1px solid var(--ah-line);max-height:100%}
  .ah-picker-effort{flex-wrap:wrap;gap:6px;padding:10px 12px}
  .ah-picker-effort-hint{flex:1 1 100%}
}
@media (max-height:590px){
  .ah-picker-side{overflow:auto}
  .ah-picker-scopes .ah-picker-side-item{min-height:26px}
  .ah-picker-rail{min-height:56px}
}
@media (max-width:640px){
  .ah-settings{width:calc(100% - 28px);padding:20px 0 40px}
  .ah-board{grid-template-columns:repeat(2,minmax(0,1fr))}
  .ah-task-form,.ah-wtree-form{grid-template-columns:1fr}
  .ah-head{flex-direction:column;gap:10px}
  .ah-row{grid-template-columns:minmax(0,1fr);row-gap:6px}
  .ah-row-value{justify-self:start;max-width:100%;width:100%}
  .ah-row-value .ah-select,.ah-row-value .ah-input,.ah-row-value .ah-pick{width:100%;min-width:0}
  .ah-modal{--ah-modal-px:14px;--ah-modal-pb:14px;padding:14px}
  .ah-parallel{flex-direction:column;align-items:flex-start}
  .ah-modal-footer{flex-direction:column;align-items:stretch}
  .ah-modal-actions{justify-content:flex-end}
  .ah-provider-grid{grid-template-columns:1fr}
  .ah-account-panels{grid-template-columns:1fr}
  .ah-head-actions{flex-wrap:wrap}
}
/* Model routing (src/model-routing.css): the profiler line rides the 评分方式 row; the answer of a preview is a
   summary line and rows of label, name, chance of success, estimated cost in dollars (the port's first page showed
   a 成本指数 there instead, a relative number the route answer no longer carries). */
.ah-routing-off{padding:0 12px}
.ah-route-rows{margin:0;padding:0;list-style:none}
.ah-route-summary{margin:0;color:var(--ah-text);font-size:13px;font-variant-numeric:tabular-nums}
.ah-route-none{margin:0;color:var(--ah-muted);font-size:13px}
.ah-route-label{color:var(--ah-faint);font-size:12px}
.ah-route-row>.ah-route-name{display:flex;align-items:center;gap:6px}
.ah-routing-logo{display:grid;place-items:center;flex:0 0 auto;width:18px;height:18px;border-radius:5px;color:var(--ah-avatar-ink);font-size:9px;font-weight:700}
.ah-route-row .ah-routing-logo{width:16px;height:16px}
.ah-routing-health .ah-btn,.ah-routing-pool .ah-btn,.ah-tiers .ah-btn{min-height:28px;padding:0 10px;font-size:12px}
.ah-routing-health-main{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.ah-routing-health-main strong{font-size:14px;font-weight:500}
.ah-routing-health-reason{flex:1 1 100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ah-faint);font-size:12px}
.ah-routing-health-left{color:var(--ah-warn);font-size:12px;white-space:nowrap}
/* Models for teams: one switch per installed harness, its models behind a disclosure, names lined up under the harness. */
.ah-routing-pool-note{color:var(--ah-muted);font-size:13px;font-variant-numeric:tabular-nums}
.ah-routing-pool-warning{margin:0;padding:0 12px 10px;color:var(--ah-warn);font-size:13px}
.ah-routing-pool-expand{display:flex;align-items:center;gap:6px;min-width:0;min-height:34px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--ah-text);font-size:15px;font-weight:450;text-align:left;cursor:pointer}
.ah-routing-pool-expand:hover{background:var(--ah-hover)}
.ah-routing-pool-expand .ah-chevron{width:12px;height:12px;color:var(--ah-faint)}
.ah-routing-pool-expand strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-routing-pool-models{display:flex;flex-direction:column;gap:2px;padding:2px 12px 10px 44px}
.ah-routing-pool-model-row{display:flex;align-items:center;gap:8px;min-height:36px;padding:0 4px;border-radius:8px;font-size:14px}
.ah-routing-pool-model-row:hover{background:var(--ah-hover)}
.ah-routing-pool-model-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Rank models (src/model-tiers.css): muted tier hues, chips on the surface, a tray for the unranked. */
.ah-tiers{--ah-tier-s:color-mix(in srgb,#e5484d 34%,transparent);--ah-tier-a:color-mix(in srgb,#f76b15 32%,transparent);--ah-tier-b:color-mix(in srgb,#e2b203 34%,transparent);--ah-tier-c:color-mix(in srgb,#30a46c 32%,transparent);--ah-tier-d:color-mix(in srgb,#3e7bfa 32%,transparent)}
.ah-tiers[aria-busy=true] .ah-tier-list{opacity:.6}
.ah-tier-help{padding:0 12px 8px}
.ah-tier-list{display:flex;flex-direction:column;gap:4px;padding:2px 12px 12px}
.ah-tier-row{display:flex;gap:4px;min-height:44px}
.ah-tier-label{display:grid;place-items:center;flex:0 0 40px;border-radius:6px 0 0 6px;color:var(--ah-text);font-size:16px;font-weight:700}
.ah-tier-row[data-tier=S] .ah-tier-label{background:var(--ah-tier-s)}
.ah-tier-row[data-tier=A] .ah-tier-label{background:var(--ah-tier-a)}
.ah-tier-row[data-tier=B] .ah-tier-label{background:var(--ah-tier-b)}
.ah-tier-row[data-tier=C] .ah-tier-label{background:var(--ah-tier-c)}
.ah-tier-row[data-tier=D] .ah-tier-label{background:var(--ah-tier-d)}
.ah-tier-body{display:flex;flex:1;min-width:0;flex-wrap:wrap;align-content:flex-start;gap:4px;padding:6px;border-radius:0 6px 6px 0;background:color-mix(in srgb,var(--ah-text) 4%,transparent);transition:background-color .12s}
.ah-tier-row[data-drop] .ah-tier-body{background:var(--ah-accent-soft)}
.ah-tier-row.ah-tier-unranked{margin-top:8px}
.ah-tier-row.ah-tier-unranked .ah-tier-label{border-radius:6px 0 0 6px;background:color-mix(in srgb,var(--ah-text) 4%,transparent);color:var(--ah-muted);font-size:12px;font-weight:600}
.ah-tier-empty{align-self:center;margin:0;padding:0 4px;color:var(--ah-muted);font-size:12px}
.ah-tier-error{display:flex;align-items:center;gap:8px;flex-wrap:wrap;align-self:center;margin:0;color:var(--ah-danger);font-size:12px}
.ah-tier-chip-wrap{display:inline-flex;align-items:stretch;max-width:100%;border-radius:6px;background:var(--ah-card);transition:box-shadow .12s}
.ah-tier-chip-wrap[data-held]{box-shadow:0 0 0 2px var(--ah-accent)}
.ah-tier-chip-wrap[data-dragging]{position:relative;z-index:5;box-shadow:0 6px 18px rgb(0 0 0 / .18);scale:1.03}
.ah-tier-chip{display:inline-flex;align-items:center;gap:6px;min-width:0;min-height:30px;padding:3px 4px 3px 8px;border:0;border-radius:6px 0 0 6px;background:transparent;color:var(--ah-text);font-size:13px;cursor:grab;touch-action:none}
.ah-tier-chip-menu{display:grid;place-items:center;width:24px;padding:0;border:0;border-radius:0 6px 6px 0;background:transparent;color:var(--ah-muted);cursor:pointer}
.ah-tier-chip:hover:not(:disabled),.ah-tier-chip-menu:hover:not(:disabled){background:var(--ah-hover)}
.ah-tier-chip:disabled,.ah-tier-chip-menu:disabled{cursor:default}
.ah-tier-chip-menu svg{width:14px;height:14px}
.ah-tier-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-tier-providers{flex:none;max-width:9rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ah-muted);font-size:11px}
.ah-tier-logos{display:inline-flex;flex:0 0 auto}
.ah-tier-logo{display:grid;place-items:center;width:14px;height:14px;border-radius:3px;color:var(--ah-avatar-ink);font-size:8px;font-weight:700}
.ah-tier-logo+.ah-tier-logo{margin-left:-4px}
.ah-tier-unrated{flex:none;width:6px;height:6px;border-radius:50%;background:var(--ah-warn)}
.ah-tier-confirm{display:flex;align-items:center;gap:6px;color:var(--ah-muted);font-size:13px}
.ah-tiers:focus{outline:none}
/* A transient menu (choice-menu.ts): a small glass list by its trigger, the current choice checked. */
.ah-menu{position:fixed;z-index:1600;display:flex;flex-direction:column;max-height:min(400px,calc(100vh - 24px));overflow:auto;padding:5px;border:1px solid var(--ah-line-2);border-radius:12px;background:var(--ah-glass);box-shadow:var(--ah-shadow-pop);backdrop-filter:blur(18px);color:var(--ah-text)}
.ah-menu-list{display:flex;flex-direction:column;gap:1px}
.ah-menu-item{display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:0 10px;border:0;border-radius:7px;background:transparent;color:var(--ah-text);font-size:13px;text-align:left;cursor:pointer}
.ah-menu-item:hover,.ah-menu-item.is-active{background:var(--ah-hover)}
.ah-menu-item.is-selected{background:var(--ah-card-inner)}
.ah-menu-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ah-menu-check{display:inline-flex;flex:0 0 auto;color:var(--ah-text)}
.ah-menu-check svg{width:12px;height:12px}
/* The chip tier menu (choice-menu.ts): a row under the chips of its tier, the current choice marked. */
.ah-tier-menu{display:flex;flex:1 1 100%;flex-wrap:wrap;gap:2px;margin:2px 0 2px;padding:4px;border-radius:8px;background:var(--ah-card-inner)}
.ah-tier-menu>button{height:26px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--ah-muted);font-size:13px;cursor:pointer}
.ah-tier-menu>button:hover,.ah-tier-menu>button.is-active{background:var(--ah-card);color:var(--ah-text)}
.ah-tier-reset-area{display:flex;align-items:center;gap:6px}
.ah-tier-reset-confirm{display:flex;align-items:center;gap:6px;color:var(--ah-muted);font-size:13px}
.ah-routing-pool-empty{margin:0;padding:6px 0;color:var(--ah-muted);font-size:13px}
.ah-routing-health-rows{display:flex;flex-direction:column}
.ah-routing-pool-rows{display:flex;flex-direction:column}
@media (prefers-reduced-motion:reduce){.ah-root *{transition:none!important;animation:none!important}}
`;

    /* ---------------------------------------------------------- provider marks */

    /* The embedded marks below are generated: `node scripts/build-provider-logos.mjs`
       reads Pandacode's own `src/assets/providers` and rewrites everything between the
       two markers. Hand edits inside the block are overwritten. */
    /* >>> provider logos (generated) */
    const PROVIDER_LOGOS = {
      'antigravity': { kind: 'png-data', value: "data:image/png;base64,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" },
      'claude': { kind: 'svg-data', value: "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20125%20125%22%20width%3D%22125%22%20height%3D%22125%22%3E%3Cpath%20d%3D%22M54.375%20118.75L56.125%20111L58.125%20101L59.75%2093L61.25%2083.125L62.125%2079.875L62%2079.625L61.375%2079.75L53.875%2090L42.5%20105.375L33.5%20114.875L31.375%20115.75L27.625%20113.875L28%20110.375L30.125%20107.375L42.5%2091.5L50%2081.625L54.875%2076L54.75%2075.25H54.5L21.5%2096.75L15.625%2097.5L13%2095.125L13.375%2091.25L14.625%2090L24.5%2083.125L49.125%2069.375L49.5%2068.125L49.125%2067.5H47.875L43.75%2067.25L29.75%2066.875L17.625%2066.375L5.75%2065.75L2.75%2065.125L0%2061.375L0.25%2059.5L2.75%2057.875L6.375%2058.125L14.25%2058.75L26.125%2059.5L34.75%2060L47.5%2061.375H49.5L49.75%2060.5L49.125%2060L48.625%2059.5L36.25%2051.25L23%2042.5L16%2037.375L12.25%2034.75L10.375%2032.375L9.625%2027.125L13%2023.375L17.625%2023.75L18.75%2024L23.375%2027.625L33.25%2035.25L46.25%2044.875L48.125%2046.375L49%2045.875V45.5L48.125%2044.125L41.125%2031.375L33.625%2018.375L30.25%2013L29.375%209.75C29.0417%208.625%2028.875%207.375%2028.875%206L32.75%200.750006L34.875%200L40.125%200.750006L42.25%202.625L45.5%2010L50.625%2021.625L58.75%2037.375L61.125%2042.125L62.375%2046.375L62.875%2047.75H63.75V47L64.375%2038L65.625%2027.125L66.875%2013.125L67.25%209.125L69.25%204.375L73.125%201.87501L76.125%203.25L78.625%206.875L78.25%209.125L76.875%2018.75L73.875%2033.875L72%2044.125H73.125L74.375%2042.75L79.5%2036L88.125%2025.25L91.875%2021L96.375%2016.25L99.25%2014H104.625L108.5%2019.875L106.75%2026L101.25%2033L96.625%2038.875L90%2047.75L86%2054.875L86.375%2055.375H87.25L102.125%2052.125L110.25%2050.75L119.75%2049.125L124.125%2051.125L124.625%2053.125L122.875%2057.375L112.625%2059.875L100.625%2062.25L82.75%2066.5L82.5%2066.625L82.75%2067L90.75%2067.75L94.25%2068H102.75L118.5%2069.125L122.625%2071.875L125%2075.125L124.625%2077.75L118.25%2080.875L109.75%2078.875L89.75%2074.125L83%2072.5H82V73L87.75%2078.625L98.125%2088L111.25%20100.125L111.875%20103.125L110.25%20105.625L108.5%20105.375L97%2096.625L92.5%2092.75L82.5%2084.375H81.875V85.25L84.125%2088.625L96.375%20107L97%20112.625L96.125%20114.375L92.875%20115.5L89.5%20114.875L82.25%20104.875L74.875%2093.5L68.875%2083.375L68.25%2083.875L64.625%20121.625L63%20123.5L59.25%20125L56.125%20122.625L54.375%20118.75Z%22%20fill%3D%22%23D97757%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E" },
      'cline': { kind: 'svg-inline', value: "<svg class=\"ah-logo\" aria-hidden=\"true\" focusable=\"false\" width=\"113\" height=\"113\" viewBox=\"0 0 113 113\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n<path d=\"M56.4998 8.99805L56.4999 5.29805H56.4998V8.99805ZM68.4998 20.708L72.1998 20.7081V20.708H68.4998ZM67.9929 25L64.3662 24.2671L63.4704 28.7H67.9929V25ZM84.4998 25L84.4998 21.3H84.4998V25ZM95.7 49.7998H92V51.2066L92.9346 52.258L95.7 49.7998ZM108.027 63.667L110.793 61.2088L110.792 61.2088L108.027 63.667ZM108.027 64.7305L110.792 67.1887L110.793 67.1883L108.027 64.7305ZM95.7 78.5977L92.9346 76.1394L92 77.1909V78.5977H95.7ZM95.7 92.2002L99.3999 92.2002V92.2002H95.7ZM84.4998 103.4V107.1H84.4998L84.4998 103.4ZM17.2996 92.2002H13.5996V92.2002L17.2996 92.2002ZM17.2996 78.5986H20.9996V77.1918L20.0649 76.1404L17.2996 78.5986ZM4.97144 64.7305L2.20602 67.1886L2.20611 67.1887L4.97144 64.7305ZM4.97144 63.667L7.73685 66.1251L7.73685 66.1251L4.97144 63.667ZM17.2996 49.7979L20.065 52.256L20.9996 51.2046V49.7979H17.2996ZM45.0066 25V28.7H49.5292L48.6333 24.267L45.0066 25ZM44.4998 20.708H40.7998V20.7081L44.4998 20.708ZM56.4998 8.99805L56.4996 12.698C61.1812 12.6982 64.7998 16.3247 64.7998 20.708H68.4998H72.1998C72.1998 12.0452 65.0728 5.29829 56.4999 5.29805L56.4998 8.99805ZM68.4998 20.708L64.7998 20.7079C64.7997 21.6154 64.6614 22.8066 64.3662 24.2671L67.9929 25L71.6196 25.7329C71.969 24.004 72.1997 22.2864 72.1998 20.7081L68.4998 20.708ZM67.9929 25V28.7H84.4998V25V21.3H67.9929V25ZM84.4998 25L84.4997 28.7C88.6419 28.7001 92 32.0582 92 36.2002H95.7H99.3999C99.3999 27.9712 92.7287 21.3001 84.4998 21.3L84.4998 25ZM95.7 36.2002H92V49.7998H95.7H99.3999V36.2002H95.7ZM95.7 49.7998L92.9346 52.258L105.262 66.1252L108.027 63.667L110.792 61.2088L98.4653 47.3416L95.7 49.7998ZM108.027 63.667L105.262 66.1251C104.285 65.026 104.285 63.371 105.261 62.2727L108.027 64.7305L110.793 67.1883C112.308 65.4837 112.308 62.9141 110.793 61.2088L108.027 63.667ZM108.027 64.7305L105.262 62.2722L92.9346 76.1394L95.7 78.5977L98.4653 81.0559L110.792 67.1887L108.027 64.7305ZM95.7 78.5977H92V92.2002H95.7H99.3999V78.5977H95.7ZM95.7 92.2002L92 92.2002C91.9999 96.3422 88.6418 99.7003 84.4997 99.7004L84.4998 103.4L84.4998 107.1C92.7287 107.1 99.3999 100.429 99.3999 92.2002L95.7 92.2002ZM84.4998 103.4V99.7004H28.4998V103.4V107.1H84.4998V103.4ZM28.4998 103.4V99.7004C24.3577 99.7004 20.9996 96.3423 20.9996 92.2002L17.2996 92.2002L13.5996 92.2002C13.5996 100.429 20.2707 107.1 28.4998 107.1V103.4ZM17.2996 92.2002H20.9996V78.5986H17.2996H13.5996V92.2002H17.2996ZM17.2996 78.5986L20.0649 76.1404L7.73676 62.2722L4.97144 64.7305L2.20611 67.1887L14.5342 81.0569L17.2996 78.5986ZM4.97144 64.7305L7.73685 62.2723C8.71353 63.3711 8.71353 65.0264 7.73685 66.1251L4.97144 63.667L2.20602 61.2088C0.690476 62.9138 0.690476 65.4836 2.20602 67.1886L4.97144 64.7305ZM4.97144 63.667L7.73685 66.1251L20.065 52.256L17.2996 49.7979L14.5341 47.3397L2.20602 61.2088L4.97144 63.667ZM17.2996 49.7979H20.9996V36.2002H17.2996H13.5996V49.7979H17.2996ZM17.2996 36.2002H20.9996C20.9996 32.0581 24.3576 28.7 28.4998 28.7V25V21.3C20.2707 21.3 13.5996 27.9712 13.5996 36.2002H17.2996ZM28.4998 25V28.7H45.0066V25V21.3H28.4998V25ZM45.0066 25L48.6333 24.267C48.3381 22.8066 48.1998 21.6154 48.1998 20.7079L44.4998 20.708L40.7998 20.7081C40.7998 22.2864 41.0305 24.0039 41.3799 25.733L45.0066 25ZM44.4998 20.708H48.1998C48.1998 16.3244 51.8182 12.698 56.4998 12.698V8.99805V5.29805C47.9264 5.29805 40.7998 12.0451 40.7998 20.708H44.4998Z\" fill=\"currentColor\"/>\n<rect x=\"66.1001\" y=\"49.8008\" width=\"9.6\" height=\"28.8\" rx=\"4.8\" fill=\"currentColor\"/>\n<rect x=\"37.3\" y=\"49.8008\" width=\"9.6\" height=\"28.8\" rx=\"4.8\" fill=\"currentColor\"/>\n</svg>" },
      'codex': { kind: 'svg-inline', value: "<svg class=\"ah-logo\" aria-hidden=\"true\" focusable=\"false\" width=\"721\" height=\"721\" viewBox=\"0 0 721 721\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n<g clip-path=\"url(#clip0_1637_2934)\">\n<g clip-path=\"url(#clip1_1637_2934)\">\n<path d=\"M304.246 294.611V249.028C304.246 245.189 305.687 242.309 309.044 240.392L400.692 187.612C413.167 180.415 428.042 177.058 443.394 177.058C500.971 177.058 537.44 221.682 537.44 269.182C537.44 272.54 537.44 276.379 536.959 280.218L441.954 224.558C436.197 221.201 430.437 221.201 424.68 224.558L304.246 294.611ZM518.245 472.145V363.224C518.245 356.505 515.364 351.707 509.608 348.349L389.174 278.296L428.519 255.743C431.877 253.826 434.757 253.826 438.115 255.743L529.762 308.523C556.154 323.879 573.905 356.505 573.905 388.171C573.905 424.636 552.315 458.225 518.245 472.141V472.145ZM275.937 376.182L236.592 353.152C233.235 351.235 231.794 348.354 231.794 344.515V238.956C231.794 187.617 271.139 148.749 324.4 148.749C344.555 148.749 363.264 155.468 379.102 167.463L284.578 222.164C278.822 225.521 275.942 230.319 275.942 237.039V376.186L275.937 376.182ZM360.626 425.122L304.246 393.455V326.283L360.626 294.616L417.002 326.283V393.455L360.626 425.122ZM396.852 570.989C376.698 570.989 357.989 564.27 342.151 552.276L436.674 497.574C442.431 494.217 445.311 489.419 445.311 482.699V343.552L485.138 366.582C488.495 368.499 489.936 371.379 489.936 375.219V480.778C489.936 532.117 450.109 570.985 396.852 570.985V570.989ZM283.134 463.99L191.486 411.211C165.094 395.854 147.343 363.229 147.343 331.562C147.343 294.616 169.415 261.509 203.48 247.593V356.991C203.48 363.71 206.361 368.508 212.117 371.866L332.074 441.437L292.729 463.99C289.372 465.907 286.491 465.907 283.134 463.99ZM277.859 542.68C223.639 542.68 183.813 501.895 183.813 451.514C183.813 447.675 184.294 443.836 184.771 439.997L279.295 494.698C285.051 498.056 290.812 498.056 296.568 494.698L417.002 425.127V470.71C417.002 474.549 415.562 477.429 412.204 479.346L320.557 532.126C308.081 539.323 293.206 542.68 277.854 542.68H277.859ZM396.852 599.776C454.911 599.776 503.37 558.513 514.41 503.812C568.149 489.896 602.696 439.515 602.696 388.176C602.696 354.587 588.303 321.962 562.392 298.45C564.791 288.373 566.231 278.296 566.231 268.224C566.231 199.611 510.571 148.267 446.274 148.267C433.322 148.267 420.846 150.184 408.37 154.505C386.775 133.392 357.026 119.958 324.4 119.958C266.342 119.958 217.883 161.22 206.843 215.921C153.104 229.837 118.557 280.218 118.557 331.557C118.557 365.146 132.95 397.771 158.861 421.283C156.462 431.36 155.022 441.437 155.022 451.51C155.022 520.123 210.682 571.466 274.978 571.466C287.931 571.466 300.407 569.549 312.883 565.228C334.473 586.341 364.222 599.776 396.852 599.776Z\" fill=\"currentColor\"/>\n</g>\n</g>\n<defs>\n<clipPath id=\"clip0_1637_2934\">\n<rect width=\"720\" height=\"720\" fill=\"white\" transform=\"translate(0.606934 0.0999756)\"/>\n</clipPath>\n<clipPath id=\"clip1_1637_2934\">\n<rect width=\"484.139\" height=\"479.818\" fill=\"white\" transform=\"translate(118.557 119.958)\"/>\n</clipPath>\n</defs>\n</svg>" },
      'commandcode': { kind: 'png-data', value: "data:image/png;base64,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" },
      'deepseek': { kind: 'png-data', value: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAwklEQVR42u2ZUQqAIBAFvWAn6Spdo2tmEAR9CFno7tOdAb/bmaTCUgIAAAAAAACYimU9cmkRILI8AQhAAAKElncPYDGAa4C3i9es4QK0kG45rFmAnuJ/h7bYYabiX4efWr5GolsABfEamS4BFOVLQi53/8mUAWrlFSKYb32VALcgATye/AryoV59U3zfE2EEeQIQgAAX256z+up+jhdangDCEVyOtcOKq0SQ+gMTVtwyxHD/5UJKfw2UAAAAAAAAwJcTz2p8qCYv6OgAAAAASUVORK5CYII=" },
      'devin': { kind: 'svg-inline', value: "<svg class=\"ah-logo\" aria-hidden=\"true\" focusable=\"false\" width=\"425\" height=\"425\" viewBox=\"0 0 425 425\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n<path d=\"M70 159.333V91.3471C70 88.3592 71.594 85.5983 74.1816 84.1044L133.043 50.1205C135.631 48.6265 138.819 48.6265 141.407 50.1205L200.269 84.1044C202.856 85.5983 204.45 88.3592 204.45 91.3471V126.068C204.708 137.606 210.806 148.734 221.531 154.926C232.256 161.117 244.942 160.834 255.063 155.289L285.132 137.929C287.719 136.435 290.907 136.435 293.495 137.929L352.357 171.913C354.944 173.406 356.538 176.167 356.538 179.155V247.123C356.538 250.111 354.944 252.872 352.357 254.366L293.495 288.35C290.907 289.844 287.719 289.844 285.132 288.35L255.306 271.13C245.146 265.456 232.344 265.117 221.534 271.358C210.809 277.55 204.711 288.678 204.453 300.215V334.926C204.453 337.914 202.859 340.675 200.271 342.169L141.41 376.153C138.822 377.647 135.634 377.647 133.046 376.153L74.1845 342.169C71.5969 340.675 70.0028 337.914 70.0028 334.926V266.959C70.0029 263.971 71.5969 261.21 74.1845 259.716L133.046 225.732C135.634 224.238 138.822 224.238 141.41 225.732L171.547 243.132C181.656 248.638 194.306 248.906 205.005 242.729C215.815 236.488 221.922 225.231 222.088 213.595C221.83 202.057 215.732 189.737 205.008 183.545C194.283 177.353 181.597 177.636 171.476 183.181L141.269 200.72C138.67 202.229 135.461 202.228 132.864 200.716L74.1576 166.562C71.5835 165.065 70 162.311 70 159.333Z\" fill=\"currentColor\"/>\n</svg>" },
      'github-copilot': { kind: 'svg-inline', value: "<svg class=\"ah-logo\" aria-hidden=\"true\" focusable=\"false\" xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\" viewBox=\"0 0 16 16\" fill=\"currentColor\"><path d=\"M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433ZM6.762 2.83c-.193-.206-.637-.413-1.682-.297-1.019.113-1.479.404-1.713.7-.247.312-.369.789-.369 1.554 0 .793.129 1.171.308 1.371.162.181.519.379 1.442.379.853 0 1.339-.235 1.638-.54.315-.322.527-.827.617-1.553.117-.935-.037-1.395-.241-1.614Zm4.155-.297c-1.044-.116-1.488.091-1.681.297-.204.219-.359.679-.242 1.614.091.726.303 1.231.618 1.553.299.305.784.54 1.638.54.922 0 1.28-.198 1.442-.379.179-.2.308-.578.308-1.371 0-.765-.123-1.242-.37-1.554-.233-.296-.693-.587-1.713-.7Z\"/><path d=\"M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z\"/></svg>" },
      'glm': { kind: 'svg-data', value: "data:image/svg+xml;utf8,%3C%3Fxml%20version%3D%221.0%22%20encoding%3D%22utf-8%22%3F%3E%0A%3C!--%20Generator%3A%20Adobe%20Illustrator%2025.3.1%2C%20SVG%20Export%20Plug-In%20.%20SVG%20Version%3A%206.00%20Build%200)%20%20--%3E%0A%3Csvg%20version%3D%221.1%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20xmlns%3Axlink%3D%22http%3A%2F%2Fwww.w3.org%2F1999%2Fxlink%22%20x%3D%220px%22%20y%3D%220px%22%0A%09%20viewBox%3D%220%200%2030%2030%22%20style%3D%22enable-background%3Anew%200%200%2030%2030%3B%22%20xml%3Aspace%3D%22preserve%22%3E%0A%3Cstyle%20type%3D%22text%2Fcss%22%3E%0A%09.st0%7Bopacity%3A0.3%3Bfill%3A%23E2E4E7%3B%7D%0A%09.st1%7Bopacity%3A0.8%3Bfill%3A%23E2E4E7%3Bstroke%3A%23FFFFFF%3Bstroke-width%3A5%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st2%7Bfill%3Aurl(%23SVGID_1_)%3B%7D%0A%09.st3%7Bfill%3Anone%3Bstroke%3A%23E0E4E9%3Bstroke-width%3A0.25%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st4%7Bfill%3Anone%3B%7D%0A%09.st5%7Bfill%3A%239DA1A5%3B%7D%0A%09.st6%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Anone%3B%7D%0A%09.st7%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%23DFE2E7%3B%7D%0A%09.st8%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%23CDD4DA%3B%7D%0A%09.st9%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%23B3BCC7%3B%7D%0A%09.st10%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%239DAAB7%3B%7D%0A%09.st11%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%238698A8%3B%7D%0A%09.st12%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_2_)%3B%7D%0A%09.st13%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_3_)%3B%7D%0A%09.st14%7Bfill%3A%231F63EC%3B%7D%0A%09.st15%7Bfill%3A%232D2D2D%3B%7D%0A%09.st16%7Bfill%3Anone%3Bstroke%3A%23E0E4E9%3Bstroke-width%3A0.5%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st17%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_4_)%3B%7D%0A%09.st18%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_5_)%3B%7D%0A%09.st19%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.5%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st20%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_6_)%3Bstroke-width%3A2%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st21%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_7_)%3B%7D%0A%09.st22%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_8_)%3B%7D%0A%09.st23%7Bfill%3A%23FFFFFF%3B%7D%0A%09.st24%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%232D2D2D%3B%7D%0A%09.st25%7Bclip-path%3Aurl(%23SVGID_10_)%3B%7D%0A%09.st26%7Bclip-path%3Aurl(%23SVGID_12_)%3B%7D%0A%09.st27%7Bfill%3Aurl(%23SVGID_13_)%3B%7D%0A%09.st28%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_14_)%3B%7D%0A%09.st29%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_15_)%3B%7D%0A%09.st30%7Bclip-path%3Aurl(%23SVGID_17_)%3B%7D%0A%09.st31%7Bclip-path%3Aurl(%23SVGID_19_)%3B%7D%0A%09.st32%7Bfill%3Aurl(%23SVGID_20_)%3B%7D%0A%09.st33%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_21_)%3Bstroke-width%3A2%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st34%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_22_)%3B%7D%0A%09.st35%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_23_)%3B%7D%0A%09.st36%7Bclip-path%3Aurl(%23SVGID_25_)%3B%7D%0A%09.st37%7Bclip-path%3Aurl(%23SVGID_27_)%3B%7D%0A%09.st38%7Bfill%3Aurl(%23SVGID_28_)%3B%7D%0A%09.st39%7Bclip-path%3Aurl(%23SVGID_30_)%3B%7D%0A%09.st40%7Bclip-path%3Aurl(%23SVGID_32_)%3B%7D%0A%09.st41%7Bfill%3Aurl(%23SVGID_33_)%3B%7D%0A%09.st42%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%23126EF6%3B%7D%0A%09.st43%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%23FFFFFF%3B%7D%0A%09.st44%7Bclip-path%3Aurl(%23SVGID_35_)%3B%7D%0A%09.st45%7Bclip-path%3Aurl(%23SVGID_37_)%3B%7D%0A%09.st46%7Bfill%3Aurl(%23SVGID_38_)%3B%7D%0A%09.st47%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%239DA1A5%3B%7D%0A%09.st48%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_39_)%3B%7D%0A%09.st49%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_40_)%3B%7D%0A%09.st50%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_41_)%3B%7D%0A%09.st51%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_42_)%3B%7D%0A%09.st52%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_43_)%3Bstroke-width%3A2%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st53%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Anone%3Bstroke%3A%23E0E4E9%3Bstroke-width%3A0.5%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st54%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_44_)%3B%7D%0A%09.st55%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_45_)%3B%7D%0A%09.st56%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_46_)%3B%7D%0A%09.st57%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_47_)%3B%7D%0A%09.st58%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_48_)%3B%7D%0A%09.st59%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_49_)%3B%7D%0A%09.st60%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_50_)%3B%7D%0A%09.st61%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_51_)%3B%7D%0A%09.st62%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_52_)%3B%7D%0A%09.st63%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_53_)%3B%7D%0A%09.st64%7Bclip-path%3Aurl(%23SVGID_55_)%3B%7D%0A%09.st65%7Bclip-path%3Aurl(%23SVGID_57_)%3B%7D%0A%09.st66%7Bfill%3Aurl(%23SVGID_58_)%3B%7D%0A%09.st67%7Bclip-path%3Aurl(%23SVGID_60_)%3B%7D%0A%09.st68%7Bclip-path%3Aurl(%23SVGID_62_)%3B%7D%0A%09.st69%7Bfill%3Aurl(%23SVGID_63_)%3B%7D%0A%09.st70%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_64_)%3Bstroke-width%3A2%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st71%7Bclip-path%3Aurl(%23SVGID_66_)%3B%7D%0A%09.st72%7Bclip-path%3Aurl(%23SVGID_68_)%3B%7D%0A%09.st73%7Bfill%3Aurl(%23SVGID_69_)%3B%7D%0A%09.st74%7Bclip-path%3Aurl(%23SVGID_71_)%3B%7D%0A%09.st75%7Bclip-path%3Aurl(%23SVGID_73_)%3B%7D%0A%09.st76%7Bfill%3Aurl(%23SVGID_74_)%3B%7D%0A%09.st77%7Bclip-path%3Aurl(%23SVGID_76_)%3B%7D%0A%09.st78%7Bclip-path%3Aurl(%23SVGID_78_)%3B%7D%0A%09.st79%7Bfill%3Aurl(%23SVGID_79_)%3B%7D%0A%09.st80%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_80_)%3B%7D%0A%09.st81%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_81_)%3B%7D%0A%09.st82%7Bclip-path%3Aurl(%23SVGID_83_)%3B%7D%0A%09.st83%7Bclip-path%3Aurl(%23SVGID_85_)%3B%7D%0A%09.st84%7Bfill%3Aurl(%23SVGID_86_)%3B%7D%0A%09.st85%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_87_)%3B%7D%0A%09.st86%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_88_)%3B%7D%0A%09.st87%7Bclip-path%3Aurl(%23SVGID_90_)%3B%7D%0A%09.st88%7Bclip-path%3Aurl(%23SVGID_92_)%3B%7D%0A%09.st89%7Bfill%3Aurl(%23SVGID_93_)%3B%7D%0A%09.st90%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_94_)%3Bstroke-width%3A2%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st91%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_95_)%3B%7D%0A%09.st92%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3Aurl(%23SVGID_96_)%3B%7D%0A%09.st93%7Bclip-path%3Aurl(%23SVGID_98_)%3B%7D%0A%09.st94%7Bclip-path%3Aurl(%23SVGID_100_)%3B%7D%0A%09.st95%7Bfill%3Aurl(%23SVGID_101_)%3B%7D%0A%09.st96%7Bclip-path%3Aurl(%23SVGID_103_)%3B%7D%0A%09.st97%7Bclip-path%3Aurl(%23SVGID_105_)%3B%7D%0A%09.st98%7Bfill%3Aurl(%23SVGID_106_)%3B%7D%0A%09.st99%7Bclip-path%3Aurl(%23SVGID_108_)%3B%7D%0A%09.st100%7Bclip-path%3Aurl(%23SVGID_110_)%3B%7D%0A%09.st101%7Bfill%3Aurl(%23SVGID_111_)%3B%7D%0A%09.st102%7Bfill%3A%23FFFFFF%3Bstroke%3A%23B3BCC7%3Bstroke-width%3A0.275%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st103%7Bclip-path%3Aurl(%23SVGID_113_)%3B%7D%0A%09.st104%7Bfill%3A%23FDD138%3B%7D%0A%09.st105%7Bfill%3A%23FCA62F%3B%7D%0A%09.st106%7Bfill%3A%23FB7927%3B%7D%0A%09.st107%7Bfill%3A%23F44B22%3B%7D%0A%09.st108%7Bfill%3A%23D81915%3B%7D%0A%09.st109%7Bfill%3A%232D2D2D%3Bstroke%3A%23FFFFFF%3Bstroke-width%3A0.3354%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st110%7Bfill%3Anone%3Bstroke%3A%2365727F%3Bstroke-width%3A2%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st111%7Bfill%3Anone%3Bstroke%3A%2365727F%3Bstroke-width%3A0.75%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st112%7Bfill%3Aurl(%23SVGID_114_)%3B%7D%0A%09.st113%7Bfill%3A%23D06C50%3B%7D%0A%09.st114%7Bfill%3A%232D2D2D%3Bstroke%3A%23B3BCC7%3Bstroke-width%3A0.275%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st115%7Bopacity%3A0.2%3B%7D%0A%09.st116%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3564%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st117%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3564%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1.0212%2C1.0212%3B%7D%0A%09.st118%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3564%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1.0205%2C1.0205%3B%7D%0A%09.st119%7Bopacity%3A0.2%3Bfill%3Anone%3B%7D%0A%09.st120%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3689%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st121%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3689%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1.0509%2C1.0509%3B%7D%0A%09.st122%7Bopacity%3A0.3%3Bfill%3A%231F63EC%3B%7D%0A%09.st123%7Bfill%3A%232D2D2D%3Bstroke%3A%23FFFFFF%3Bstroke-width%3A0.3162%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st124%7Bfill%3A%23FFFFFF%3Bstroke%3A%23B3BCC7%3Bstroke-width%3A0.3162%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st125%7Bclip-path%3Aurl(%23SVGID_118_)%3B%7D%0A%09.st126%7Bfill%3Aurl(%23SVGID_119_)%3B%7D%0A%09.st127%7Bfill%3Anone%3Bstroke%3A%23DFE2E7%3Bstroke-width%3A0.75%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st128%7Bfill%3A%239DA1A5%3Bstroke%3A%23FFFFFF%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st129%7Bfill%3Aurl(%23SVGID_120_)%3B%7D%0A%09.st130%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.75%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st131%7Bopacity%3A0.4%3B%7D%0A%09.st132%7Bclip-path%3Aurl(%23SVGID_122_)%3B%7D%0A%09.st133%7Bclip-path%3Aurl(%23SVGID_124_)%3B%7D%0A%09.st134%7Bfill%3Aurl(%23SVGID_125_)%3B%7D%0A%09.st135%7Bfill%3Anone%3Bstroke%3A%238392A3%3Bstroke-width%3A0.35%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st136%7Bfill%3Anone%3Bstroke%3A%238392A3%3Bstroke-width%3A0.35%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A0.9951%2C0.9951%3B%7D%0A%09.st137%7Bfill%3Anone%3Bstroke%3A%238392A3%3Bstroke-width%3A0.35%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1.004%2C1.004%3B%7D%0A%09.st138%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_126_)%3Bstroke-width%3A1.5%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st139%7Bfill%3Aurl(%23SVGID_127_)%3B%7D%0A%09.st140%7Bfill%3Anone%3Bstroke%3A%23DDE0E4%3Bstroke-width%3A0.35%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st141%7Bfill%3A%232D2D2D%3Bstroke%3A%23A9B3BE%3Bstroke-width%3A0.275%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st142%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%23126EF4%3B%7D%0A%09.st143%7Bfill%3A%23FFFFFF%3Bstroke%3A%23B1BAC4%3Bstroke-width%3A0.275%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st144%7Bfill%3A%23CE6C50%3B%7D%0A%09.st145%7Bfill%3A%235B5B5B%3B%7D%0A%09.st146%7Bfill%3A%238392A3%3B%7D%0A%09.st147%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_128_)%3Bstroke-width%3A1.5%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st148%7Bfill%3Aurl(%23SVGID_129_)%3B%7D%0A%09.st149%7Bfill%3Anone%3Bstroke%3A%23B5BDC4%3Bstroke-width%3A0.7%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st150%7Bopacity%3A0.6%3Bfill%3Anone%3Bstroke%3A%2378838E%3Bstroke-width%3A0.35%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st151%7Bopacity%3A0.2%3Bfill%3Anone%3Bstroke%3A%238392A3%3Bstroke-width%3A0.35%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1%2C1%3B%7D%0A%09.st152%7Bfill%3Anone%3Bstroke%3A%23DDE0E4%3Bstroke-width%3A0.75%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st153%7Bfill%3Anone%3Bstroke%3A%238392A3%3Bstroke-width%3A0.5%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st154%7Bopacity%3A0.2%3Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3564%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1.0182%2C1.0182%3B%7D%0A%09.st155%7Bfill%3Anone%3Bstroke%3A%23DDE0E4%3Bstroke-width%3A0.765%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st156%7Bfill%3Aurl(%23SVGID_130_)%3B%7D%0A%09.st157%7Bfill%3Aurl(%23SVGID_131_)%3B%7D%0A%09.st158%7Bfill%3A%23B1BAC4%3B%7D%0A%09.st159%7Bfill%3A%23CBD1D8%3B%7D%0A%09.st160%7Bfill%3A%230B1B2B%3B%7D%0A%09.st161%7Bfill%3A%2391D119%3B%7D%0A%09.st162%7Bopacity%3A0.7%3B%7D%0A%09.st163%7Bfill%3A%23FFFFFF%3Bstroke%3A%23000000%3Bstroke-width%3A0.4418%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st164%7Bfill%3Anone%3Bstroke%3A%23939CAA%3Bstroke-width%3A0.2209%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st165%7Bfill%3Anone%3Bstroke%3A%23FFFFFF%3Bstroke-width%3A3.0924%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st166%7Bfill%3Aurl(%23SVGID_132_)%3B%7D%0A%09.st167%7Bfill%3Anone%3Bstroke%3Aurl(%23SVGID_133_)%3Bstroke-width%3A1.714%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st168%7Bfill%3Aurl(%23SVGID_134_)%3B%7D%0A%09.st169%7Bfill%3Aurl(%23SVGID_135_)%3B%7D%0A%09.st170%7Bfill%3Aurl(%23SVGID_136_)%3B%7D%0A%09.st171%7Bfill%3Aurl(%23SVGID_137_)%3B%7D%0A%09.st172%7Bfill%3Aurl(%23SVGID_138_)%3B%7D%0A%09.st173%7Bfill%3Aurl(%23SVGID_139_)%3B%7D%0A%09.st174%7Bfill%3Aurl(%23SVGID_140_)%3B%7D%0A%09.st175%7Bfill%3Aurl(%23SVGID_141_)%3B%7D%0A%09.st176%7Bfill%3Aurl(%23SVGID_142_)%3B%7D%0A%09.st177%7Bfill%3Aurl(%23SVGID_143_)%3B%7D%0A%09.st178%7Bfill%3Aurl(%23SVGID_144_)%3B%7D%0A%09.st179%7Bfill%3Anone%3Bstroke%3A%231F63EC%3Bstroke-width%3A4%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st180%7Bfill%3Anone%3Bstroke%3A%230B1B2B%3Bstroke-width%3A4%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st181%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3989%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st182%7Bfill%3Anone%3Bstroke%3A%23677380%3Bstroke-width%3A0.3989%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1.14%2C1.14%3B%7D%0A%09.st183%7Bfill%3A%23257AF1%3B%7D%0A%09.st184%7Bopacity%3A0.3%3Bfill%3A%23FFFFFF%3B%7D%0A%09.st185%7Bfill%3Anone%3Bstroke%3A%2398A5B2%3Bstroke-width%3A4%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st186%7Bfill%3Anone%3Bstroke%3A%2365727F%3Bstroke-width%3A0.3989%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st187%7Bfill%3Anone%3Bstroke%3A%2365727F%3Bstroke-width%3A0.3989%3Bstroke-miterlimit%3A10%3Bstroke-dasharray%3A1.14%2C1.14%3B%7D%0A%09.st188%7Bfill%3Anone%3Bstroke%3A%23DDDFE4%3Bstroke-width%3A0.75%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st189%7Bfill%3A%239A9EA2%3B%7D%0A%09.st190%7Bfill-rule%3Aevenodd%3Bclip-rule%3Aevenodd%3Bfill%3A%233267AC%3B%7D%0A%09.st191%7Bfill%3A%23FFFFFF%3Bstroke%3A%23AFB8C3%3Bstroke-width%3A0.275%3Bstroke-miterlimit%3A10%3B%7D%0A%09.st192%7Bfill%3A%23C5694E%3B%7D%0A%09.st193%7Bfill%3A%238192A2%3B%7D%0A%09.st194%7Bfill%3A%232D2D2D%3Bstroke%3A%23FFFFFF%3Bstroke-width%3A0.6317%3Bstroke-miterlimit%3A10%3B%7D%0A%3C%2Fstyle%3E%0A%3Cg%20id%3D%22%E5%9B%BE%E5%B1%82_2%22%3E%0A%3C%2Fg%3E%0A%3Cg%20id%3D%22%E5%9B%BE%E5%B1%82_1%22%3E%0A%09%3Cpath%20class%3D%22st194%22%20d%3D%22M24.51%2C28.51H5.49c-2.21%2C0-4-1.79-4-4V5.49c0-2.21%2C1.79-4%2C4-4h19.03c2.21%2C0%2C4%2C1.79%2C4%2C4v19.03%0A%09%09C28.51%2C26.72%2C26.72%2C28.51%2C24.51%2C28.51z%22%2F%3E%0A%09%3Cg%3E%0A%09%09%3Cg%3E%0A%09%09%09%3Cg%3E%0A%09%09%09%09%3Cg%3E%0A%09%09%09%09%09%3Cpath%20class%3D%22st23%22%20d%3D%22M15.47%2C7.1l-1.3%2C1.85c-0.2%2C0.29-0.54%2C0.47-0.9%2C0.47h-7.1V7.09C6.16%2C7.1%2C15.47%2C7.1%2C15.47%2C7.1z%22%2F%3E%0A%09%09%09%09%09%3Cpolygon%20class%3D%22st23%22%20points%3D%2224.3%2C7.1%2013.14%2C22.91%205.7%2C22.91%2016.86%2C7.1%20%09%09%09%09%09%22%2F%3E%0A%09%09%09%09%09%3Cpath%20class%3D%22st23%22%20d%3D%22M14.53%2C22.91l1.31-1.86c0.2-0.29%2C0.54-0.47%2C0.9-0.47h7.09v2.33H14.53z%22%2F%3E%0A%09%09%09%09%3C%2Fg%3E%0A%09%09%09%3C%2Fg%3E%0A%09%09%3C%2Fg%3E%0A%09%3C%2Fg%3E%0A%3C%2Fg%3E%0A%3C%2Fsvg%3E" },
      'grok': { kind: 'png-data', value: "data:image/png;base64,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" },
      'hermes': { kind: 'svg-data', value: "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%201024%201024%22%3E%0A%20%20%3Cdefs%3E%3CclipPath%20id%3D%22icon-silhouette%22%3E%3Crect%20x%3D%220.0%22%20y%3D%220.0%22%20width%3D%221024.0%22%20height%3D%221024.0%22%20rx%3D%22245.0%22%20%2F%3E%3C%2FclipPath%3E%3C%2Fdefs%3E%0A%20%20%3Crect%20x%3D%220%22%20y%3D%220%22%20width%3D%221024%22%20height%3D%221024%22%20rx%3D%22245%22%20fill%3D%22%23ffffff%22%20%2F%3E%0A%20%20%3Cg%20clip-path%3D%22url(%23icon-silhouette)%22%3E%3Csvg%20x%3D%2272.149433%22%20y%3D%22104.703674%22%20width%3D%22872.767801%22%20height%3D%22872.767801%22%20viewBox%3D%22182.1875888671875%20150.036837890625%204951.215650390624%205337.024662109375%22%20preserveAspectRatio%3D%22xMidYMax%20meet%22%20overflow%3D%22visible%22%3E%0A%20%20%20%20%3Cpath%20id%3D%22path14%22%20style%3D%22opacity%3A1%3Bfill%3A%23000000%22%20d%3D%22M%202780.0999%202572.1925%20C%202731.3999%202572.7925%202683.4019%202574.5933%202673.3019%202576.2933%20C%202641.3019%202580.3933%202609.7995%202583.9939%202590.1995%202585.7939%20C%202558.6995%202588.6939%202461.4006%202604.1934%202436.0006%202609.4934%20C%202430.6006%202610.6934%202417.6007%202613.5942%202407.5007%202615.3942%20C%202396.9007%202617.7942%202381.4%202620.6937%202373.1%202622.4937%20C%202364.3%202624.2937%202350.0005%202627.1938%202341.1005%202628.9938%20C%202297.8005%202637.7938%202215.4009%202657.4932%202195.8009%202662.7932%20C%202189.3009%202664.5932%202181.499%202666.2947%202179.199%202666.2947%20C%202176.899%202666.2947%202169.8014%202668.0943%202163.8014%202669.7943%20C%202158.5014%202671.5943%202146.5999%202674.4938%202138.1999%202676.8938%20C%202110.2999%202683.9938%202106.2018%202685.2929%202084.8018%202691.1929%20C%202072.9018%202694.6929%202059.8019%202698.2929%202056.3019%202699.4929%20C%202034.9019%202705.3929%202015.3015%202711.9934%201989.8015%202720.8934%20C%201973.8015%202726.1934%201957.1997%202731.5932%201952.9997%202732.7932%20C%201948.2997%202734.5932%201942.3011%202736.2934%201939.9011%202737.4934%20C%201937.0011%202738.6934%201925.1005%202742.8921%201913.8005%202746.9921%20C%201901.9005%202751.0921%201888.8006%202755.7914%201885.3006%202757.6914%20C%201881.1006%202759.4914%201869.9003%202763.5918%201860.3003%202767.0918%20C%201850.3003%202770.5918%201839.0002%202774.8924%201835.4002%202776.5924%20C%201827.7002%202780.0924%201796.302%202793.7927%201777.302%202801.5927%20C%201661.602%202848.9927%201452.2004%202956.3923%201391.6004%202998.4923%20C%201387.4004%203001.3923%201370.9005%203011.4918%201354.8005%203022.1918%20C%201312.0005%203048.8918%201272.9013%203074.3922%201253.9013%203088.6922%20C%201249.2013%203092.1922%201237.2994%203100.5915%201227.1994%203107.6915%20C%201207.5994%203121.3915%201120.4013%203186.4936%201103.8013%203200.7936%20C%201042.1013%203251.1936%201002.2989%203287.3931%20950.69897%203339.5931%20C%20911.59897%203379.3931%20864.10036%203432.7915%20851.00036%203451.1915%20C%20849.20036%203453.5915%20841.50097%203464.2936%20833.80097%203474.2936%20C%20813.60097%203501.5936%20773.80044%203562.0926%20752.50044%203599.9926%20C%20713.90044%203666.9926%20647.50056%203803.4919%20635.60056%203839.0919%20C%20632.70056%203847.8919%20629.00156%203855.6932%20627.80156%203856.2932%20C%20626.60156%203857.4932%20625.99975%203859.7927%20625.99975%203861.5927%20C%20625.99975%203863.3927%20621.90105%203876.992%20616.50105%203890.692%20C%20609.40105%203910.892%20594.60095%203954.7915%20583.30095%203992.6915%20C%20580.90095%203998.5915%20572.69995%204030.0928%20568.99995%204044.8928%20C%20561.79995%204073.3928%20552.3999%204117.2925%20552.3999%204122.0925%20C%20552.3999%204126.8925%20551.20065%204130.4923%20550.00065%204133.9923%20C%20548.80065%204136.8923%20546.50045%204147.6925%20545.30045%204157.0925%20C%20544.10045%204166.4925%20540.59977%204190.2931%20537.59977%204209.8931%20C%20532.89977%204242.4931%20532.30212%204253.6937%20532.30212%204342.7937%20C%20532.30212%204431.8937%20532.89873%204451.2934%20541.69873%204502.8934%20C%20549.49873%204546.1934%20559.50006%204582.3942%20575.50006%204623.8942%20C%20578.40006%204630.9942%20580.80149%204638.1924%20580.80149%204638.6924%20C%20580.80149%204639.8924%20589.70013%204658.2925%20600.40013%204680.1925%20C%20617.00013%204713.9925%20625.99914%204728.8923%20643.19914%204755.5923%20C%20655.09914%204773.9923%20687.60031%204810.7922%20715.60031%204837.4922%20C%20733.40031%204855.2922%20750.00089%204870.6928%20751.80089%204871.8928%20C%20753.60089%204873.0928%20762.50077%204880.2942%20772.00077%204887.2942%20C%20815.80077%204922.2942%20897.69957%204966.7939%20938.09957%204977.3939%20C%20941.59957%204978.5939%20952.89964%204982.0941%20962.99964%204985.7941%20C%201000.3996%204998.2941%201026.501%205005.3935%201031.801%205002.9935%20C%201034.201%205002.3935%201033.6004%205001.1932%201030.6004%205000.0932%20C%201017.5004%204994.6932%20987.80012%204972.1933%20970.60012%204954.9933%20C%20960.60012%204943.6933%20945.70125%204925.8918%20938.00125%204914.6918%20C%20923.20125%204892.7918%20892.90185%204838.7923%20885.80185%204820.9923%20C%20883.40185%204815.0923%20879.3008%204805.5921%20877.0008%204799.6921%20C%20874.6008%204793.7921%20871.70069%204786.5945%20870.50069%204784.2945%20C%20867.60069%204778.3945%20857.9995%204751.0939%20851.4995%204731.4939%20C%20846.1995%204716.6939%20845.59958%204707.0929%20849.69958%204707.0929%20C%20851.49958%204706.4929%20857.39972%204717.0931%20864.49972%204730.1931%20C%20892.39972%204784.7931%20936.9016%204841.7937%20987.9016%204887.9937%20C%201020.5016%204917.6937%201072.1013%204958.5931%201078.0013%204958.5931%20C%201083.9013%204958.5931%201082.0991%204960.9939%201085.1991%204964.4939%20L%201091.6992%204969.7934%20L%201089.9011%204999.4939%20C%201088.7011%205028.5939%201085.1995%205067.6918%201076.1995%205153.1918%20C%201073.7995%205178.7918%201070.3%205212.5939%201069.1%205227.8939%20C%201067.9%205243.2939%201066.2009%205266.9933%201064.9009%205280.0933%20C%201063.7009%205293.0933%201060.8001%205323.3922%201059.0001%205347.6922%20C%201056.6001%205371.9922%201053.7013%205403.9928%201051.3013%205418.8928%20C%201049.5013%205433.6928%201048.401%205450.8931%201048.401%205456.7931%20C%201048.401%205462.6931%201046.6021%205481.7921%201044.3021%205499.5921%20C%201038.4021%205553.5921%201034.1997%205592.0928%201031.1997%205620.5928%20C%201027.6997%205658.4928%201022.3018%205708.9931%201019.3018%205728.4931%20C%201016.9018%205748.6931%201010.5013%205801.9917%201008.0013%205828.1917%20C%201004.5013%205861.9917%20998.50199%205911.893%20997.30199%205915.393%20C%20996.10199%205917.193%20994.90048%205927.8919%20993.80048%205939.6919%20C%20989.70048%205974.6919%20986.70083%205997.1924%20982.00083%206031.0924%20C%20979.10083%206048.8924%20976.10138%206070.7934%20974.90138%206080.3934%20C%20973.70138%206090.4934%20972.00176%206099.993%20971.40176%206102.293%20C%20970.80176%206104.093%20969.00025%206113.5928%20967.90025%206122.4928%20C%20965.50025%206138.4928%20963.20171%206150.994%20954.80171%206194.894%20C%20952.40171%206206.194%20949.5016%206220.9922%20948.3016%206228.0922%20C%20947.1016%206235.1922%20944.20026%206249.9942%20941.20026%206261.2942%20C%20938.80026%206272.5942%20935.90015%206285.6928%20934.70015%206290.9928%20C%20921.00015%206352.0928%20887.2005%206433.994%20861.2005%206468.394%20C%20830.9005%206508.094%20795.30105%206533.693%20757.40105%206542.493%20C%20733.00105%206548.393%20660.10059%206546.5927%20639.30059%206539.5927%20C%20599.50059%206526.4927%20577.60041%206512.2942%20546.20041%206481.3942%20C%20504.60041%206439.2942%20482.70073%206391.2936%20469.00073%206313.4936%20C%20464.30073%206286.1936%20464.89941%206192.4916%20470.19941%206165.1916%20C%20479.69941%206118.2916%20486.19971%206098.1946%20508.09971%206054.2946%20C%20517.59971%206034.6946%20524.70107%206018.6921%20523.50107%206018.0921%20C%20521.10107%206016.2921%20472.50039%206071.4924%20454.10039%206096.4924%20C%20445.70039%206108.3924%20436.8992%206120.193%20435.0992%206122.593%20C%20428.4992%206131.393%20412.50007%206156.9936%20412.50007%206158.7936%20C%20412.50007%206160.5936%20409.5993%206164.0921%20406.5993%206168.1921%20C%20395.9993%206182.9921%20376.40126%206238.1935%20369.80126%206271.9935%20C%20359.80126%206323.5935%20359.2003%206331.2916%20359.2003%206403.6916%20C%20359.2003%206476.0916%20360.40069%206490.8929%20368.60069%206525.8929%20C%20379.30069%206569.1929%20384.0007%206581.593%20403.6007%206620.793%20C%20427.9007%206670.593%20460.50034%206712.6936%20499.20034%206745.3936%20C%20527.00034%206768.4936%20537.70159%206775.6929%20569.80159%206791.0929%20C%20604.20159%206808.2929%20614.19931%206811.2927%20661.69931%206821.3927%20C%20705.59931%206830.8927%20753.00167%206828.4926%20814.80167%206814.8926%20C%20837.90167%206808.9926%20900.20086%206782.2934%20928.60086%206765.5934%20C%20950.50086%206752.4934%20954.69964%206749.593%20962.99964%206744.193%20C%201040.1996%206690.793%201103.6008%206620.7947%201150.5008%206537.7947%20C%201164.2008%206514.6947%201174.2004%206493.893%201180.7004%206478.993%20C%201183.6004%206472.493%201187.3006%206467.6925%201189.1006%206467.6925%20C%201193.8006%206467.6925%201193.8%206466.4939%201189.7%206491.3939%20C%201183.1%206529.3939%201169.0003%206588.0931%201164.1003%206592.2931%20C%201162.9003%206593.4931%201162.3004%206596.3932%201162.3004%206598.7932%20C%201162.3004%206601.1932%201160.4996%206607.1936%201158.1996%206611.8936%20C%201155.7996%206616.5936%201152.8995%206623.6943%201151.6995%206627.8943%20C%201143.8995%206646.2943%201113.8012%206703.792%201101.9012%206721.592%20C%201078.8012%206757.192%201066.9012%206771.9934%201031.9012%206806.9934%20C%20969.0012%206869.2934%20918.10062%206899.5938%20845.60062%206916.7938%20C%20822.50062%206922.6938%20745.89873%206922.6931%20722.19873%206917.3931%20C%20696.09873%206911.4931%20639.70064%206894.2934%20633.80064%206890.7934%20C%20630.90064%206889.5934%20627.30041%206887.8931%20625.40041%206887.8931%20C%20621.90041%206887.8931%20570.20028%206862.9938%20548.90028%206850.4938%20C%20518.00028%206833.2938%20500.80003%206819.5935%20470.50003%206790.4935%20C%20429.60003%206750.7935%20406.40062%206719.893%20383.30062%206674.193%20C%20373.80062%206655.193%20370.80091%206647.4929%20359.50091%206614.2929%20C%20349.50091%206582.7929%20342.89878%206555.4938%20338.19878%206519.8938%20C%20336.99878%206510.3938%20335.30047%206498.4932%20333.50047%206493.7932%20C%20332.30047%206489.0932%20331.69933%206481.2926%20331.09933%206475.9926%20C%20331.09933%206470.6926%20330.5013%206464.6916%20329.3013%206461.6916%20C%20328.1013%206458.9583%20326.93501%206459.3607%20325.80168%206462.894%20C%20323.40168%206472.394%20324.00036%206595.1928%20327.00036%206612.3928%20C%20328.20036%206620.7928%20329.89999%206633.0921%20330.49999%206639.6921%20C%20333.39999%206668.1921%20345.89989%206722.1934%20358.99989%206761.8934%20C%20368.39989%206790.3934%20402.80137%206861.5939%20415.90137%206879.9939%20C%20430.20137%206900.1939%20459.20023%206934.5932%20475.20023%206950.5932%20C%20516.80023%206993.3932%20585.50045%207041.2921%20646.60045%207071.5921%20C%20658.50045%207077.4921%20668.49938%207082.193%20669.09938%207082.193%20C%20669.69938%207082.193%20676.80008%207085.0944%20685.10008%207089.2944%20C%20693.50008%207092.7944%20715.40175%207101.1931%20733.80175%207107.0931%20C%20751.60175%207113.5931%20767.60176%207119.5929%20768.80176%207120.7929%20C%20770.00176%207121.9929%20774.2001%207122.5928%20777.2001%207122.5928%20C%20780.2001%207122.5928%20786.70053%207123.7939%20790.30053%207124.9939%20C%20794.40053%207126.1939%20803.99954%207129.0928%20810.99954%207130.8928%20C%20831.19954%207136.1928%20831.19904%207136.7927%20834.69904%207167.6927%20C%20837.09904%207193.2927%20842.4004%207218.0924%20850.1004%207241.1924%20C%20873.2004%207306.4924%20924.30176%207363.9919%20988.90176%207396.5919%20C%201007.9017%207406.0919%201013.3013%207408.4936%201020.9013%207410.2936%20C%201023.3013%207411.4936%201029.6995%207413.1914%201035.6995%207415.6914%20C%201040.9995%207417.4914%201055.9015%207422.1932%201068.9015%207425.7932%20C%201090.8015%207431.6932%201093.7994%207432.2934%201152.5994%207432.2934%20C%201211.3994%207432.2934%201215.4999%207431.6938%201235.6999%207426.9938%20C%201267.1999%207419.2938%201280.7999%207414.4919%201305.6999%207402.0919%20C%201381.6999%207364.1919%201453.4998%207291.0933%201492.5998%207213.9933%20C%201507.9998%207183.0933%201516.3998%207177.7922%201510.9998%207201.4922%20C%201506.2998%207226.4922%201497.3018%207264.9931%201490.8018%207292.1931%20C%201483.7018%207321.8931%201462.9021%207387.192%201452.3021%207413.192%20C%201404.2021%207532.992%201359.6993%207710.91458644%201291.5993%208232.58097364%20C%201270.2993%208256.35524537%201247.0999%208278.85664537%201239.3999%208285.35664537%20L%201233.1172%208290.55404537%20L%201826.8431%208290.55404537%20C%201847.415%208282.92334537%201923.4639%208243.72504537%201948.4999%208207.13429899%20C%201961.5999%208163.27985169%201971.1009%208148.76245111%201979.4009%208171.04677291%20C%201981.8009%208174.51673455%201983.4999%208184.47599988%201983.4999%208193.25064539%20C%201983.4999%208201.37573545%201974.0009%208235.88132739%201962.8009%208249.05584537%20C%201951.5009%208261.55584537%201937.8004%208277.55584537%201933.1004%208284.05584537%20L%201928.1469%208290.55404537%20L%201950.7441%208290.55404537%20L%201953.2001%208286.05424537%20C%201959.7001%208275.35424537%201974.5001%208252.85484537%201988.2001%208229.99585026%20C%201995.3001%208191.75356641%201995.8995%208191.75558254%202013.6995%208182.32782112%20C%202023.1995%208179.0308511%202034.4002%208172.21148414%202038.0002%208165.70736917%20C%202045.1002%208157.71816219%202046.8004%208178.46733441%202042.7004%208217.40025828%20C%202038.0004%208239.75404537%202033.201%208252.25404537%202025.501%208273.05404537%20L%202019.1597%208290.55404537%20L%202103.5421%208290.55404537%20L%202108.6998%208280.65454537%20C%202113.3998%208271.75454537%202120.5005%208259.85524537%202124.7005%208253.35524537%20C%202129.4005%208247.45524537%202136.5006%208236.0452876%202141.3006%208217.03630646%20C%202176.3006%207840.5785315%202247.5004%207534.1934%202276.6004%207506.8934%20C%202306.9004%207478.3934%202325.3021%207468.9933%202325.3021%207481.9933%20C%202325.3021%207494.9933%202319.401%207498.5931%202312.801%207512.2931%20C%202295.601%207546.0931%202253.4001%207657.5207328%202165.0001%208250.95594537%20L%202128.064%208290.55404537%20L%202270.3669%208290.55404537%20L%202279.6009%208279.35564537%20C%202293.9009%208262.15564537%202328.8996%208187.6488814%202369.1996%207828.09077778%20C%202380.4996%207719.27617346%202400.1005%207595.2105517%202412.0005%207570.7941%20C%202457.1005%207518.5941%202474.3011%207500.7938%202499.8011%207479.4938%20C%202525.3011%207458.1938%202544.8005%207445.0932%202552.0005%207445.0932%20C%202559.2005%207445.0932%202555.5001%207447.9937%202555.5001%207456.3937%20C%202555.5001%207464.7937%202553.1004%207471.1942%202545.5004%207484.2942%20C%202540.2004%207493.6942%202533.5994%207503.2926%202531.1994%207505.5926%20C%202525.2994%207512.6926%202516.9002%207528.6935%202518.7002%207529.9935%20C%202519.3002%207531.1935%202520.999%207530.5925%202522.699%207529.4925%20C%202641.199%207452.1925%202763.4005%207380.8937%202886.3005%207310.8937%20C%202947.7005%207275.8937%203009.4012%207241.1924%203070.8012%207206.1924%20C%203109.3012%207184.1924%203187.8005%207120.494%203235.3005%207133.294%20C%203228.8005%207143.894%203218.9996%207151.8931%203209.0996%207160.4931%20C%203174.0996%207190.7931%203030.0021%207334.2931%203006.8021%207362.1931%20C%202984.9021%207388.8931%202961.6997%207418.4944%202952.1997%207432.7944%20C%202910.9997%207493.1944%202863.6003%207548.1942%202811.6003%207672.44286738%20C%202763.7003%208075.65706674%202714.3996%208256.85394537%202702.5996%208271.15394537%20L%202685.8426%208290.55404537%20L%202814.3777%208290.55404537%20L%202815.4005%208288.25504537%20C%202833.0005%208247.55504537%202851.6012%208081.21157597%202871.0012%207733.30722022%20C%202910.2012%207526.9923%202953.5013%207447.493%203011.0013%207378.693%20C%203085.4013%207289.693%203182.0001%207220.8938%203286.7001%207170.9938%20C%203391.2922%207121.2451%203503.9683%207089.8585%203617.8484%207068.9584%20C%203505.3638%207089.6457%203391.9103%207162.3651%203304.8013%207231.9924%20L%203194.3014%207332.192%20C%203141.3014%207393.092%203096.1012%207439.2917%203057.0012%207510.6917%20C%203020.5012%207577.98473322%202986.8995%208050.31876103%202968.6995%208277.95464537%20C%202967.6995%208282.05464537%202966.5017%208286.45494537%202963.3017%208289.15494537%20C%202962.591%208289.72744537%202961.8237%208290.18604537%202961.0177%208290.55404537%20L%203081.37%208290.55404537%20C%203100.3201%207840.76575672%203175.0642%207518.7099%203250.6999%207438.9939%20C%203337.9999%207346.8939%203442.6014%207263.592%203555.3014%207205.092%20C%203723.7014%207117.692%203918.1003%207131.5934%204106.4003%207185.4934%20C%204315.5003%207245.2934%204500.9016%207447.9937%204540.8016%208201.84102028%20L%204553.5069%208290.55404537%20L%204613.0137%208290.55404537%20C%204610.2698%208275.23854537%204604.4129%208242.41284537%204602.0006%208219.18091242%20C%204544.7006%207379.2931%204329.8999%207161.0925%204043.5999%207093.8925%20C%204002.9999%207084.3925%203951.8004%207077.4939%203910.3004%207073.3939%20C%203901.9004%207072.7939%203893.0999%207070.9943%203890.6999%207069.8943%20C%203882.2999%207065.1943%203888.9003%207062.7935%203903.8003%207063.9935%20C%203911.5003%207064.5935%203942.8991%207066.3931%203973.1991%207067.4931%20C%204024.1991%207069.8931%204041.9994%207070.9928%204081.0994%207077.4928%20C%204089.4994%207078.6928%204103.6008%207080.3918%204113.1008%207081.5918%20C%204207.4008%207093.2918%204296.0013%207135.2934%204370.3013%207193.7934%20C%204407.1013%207222.7934%204444.5004%207255.0936%204473.9004%207291.4936%20C%204518.8004%207346.9936%204560.0017%207403.993%204587.8017%207469.893%20C%204623.39%207554.0921%204639.4111%208029.72142193%204652.6648%208290.55404537%20L%204701.4232%208290.55404537%20C%204696.1283%208239.97594537%204693.0081%207909.78606206%204720.5%207599.91837966%20C%204756.4%207530.8946%204816.7006%207499.8924%204865.4006%207457.5924%20C%204917.4006%207412.3924%204966.6988%207359.9935%204996.1988%207296.9935%20C%205030.8988%207239.3935%205076.5999%207098.1929%205092.4999%206992.7929%20C%205101.4999%206933.1929%205104.3013%206872.9939%205107.0013%206812.7939%20C%205110.6013%206734.3939%205108.6008%206674.6916%205099.4008%206584.1916%20C%205088.0008%206471.6916%205071.1999%206360.5922%205047.3999%206250.1922%20C%205024.9999%206145.7922%205003.501%206037.1942%204971.501%205935.2942%20C%204969.701%205929.3942%204968.6007%205922.7922%204968.6007%205920.4922%20C%204968.6007%205918.1922%204966.7992%205911.692%204965.0992%205905.692%20C%204963.2992%205899.192%204959.8004%205887.2939%204957.4004%205878.9939%20C%204955.0004%205870.5939%204952.101%205858.2927%204950.301%205851.6927%20C%204948.501%205845.1927%204945.6002%205836.2928%204944.4002%205831.4928%20C%204943.2002%205826.7928%204939.6992%205812.4933%204935.5992%205799.4933%20C%204932.0992%205786.4933%204927.1999%205768.6925%204924.8999%205760.3925%20C%204922.4999%205751.9925%204919.601%205742.5926%204919.001%205740.1926%20C%204917.801%205737.2926%204914.9007%205727.6942%204912.4007%205718.8942%20C%204910.6007%205709.3942%204905.9003%205693.2924%204903.0003%205682.0924%20C%204899.5003%205670.7924%204895.7994%205658.3925%204895.1994%205653.5925%20C%204893.9994%205648.8925%204892.3004%205642.8934%204891.1004%205639.2934%20C%204889.3004%205636.3934%204886.4003%205626.2932%204884.6003%205617.9932%20C%204882.2003%205609.5932%204878.7013%205597.7925%204876.8013%205591.8925%20C%204875.6013%205585.9925%204872.7006%205576.4923%204870.9006%205570.5923%20C%204869.7006%205564.6923%204866.7991%205555.1939%204865.5991%205549.2939%20C%204863.7991%205543.3939%204860.8997%205531.4931%204858.4997%205523.0931%20C%204856.0997%205514.7931%204852.6009%205502.3939%204850.8009%205495.8939%20C%204847.3009%205482.8939%204834.2004%205434.1918%204831.2004%205421.1918%20C%204830.0004%205416.4918%204827.1003%205405.794%204824.7003%205397.394%20C%204817.0003%205366.494%204814.6997%205357.6934%204805.0997%205317.8934%20C%204799.7997%205295.9934%204795.5991%205275.793%204795.5991%205273.493%20C%204795.5991%205271.193%204793.7995%205265.192%204792.0995%205259.192%20C%204790.2995%205253.792%204787.4%205240.7928%204785%205230.0928%20C%204782.6%205219.3928%204779.6999%205208.1921%204778.4999%205203.9921%20C%204777.2999%205199.8921%204775.0016%205192.0915%204773.8016%205186.1915%20C%204773.2016%205180.2915%204770.3009%205168.3927%204767.9009%205160.0927%20C%204760.2009%205129.1927%204757.3004%205116.1926%204754.8004%205101.9926%20C%204753.6004%205094.1926%204751.8996%205086.592%204750.6996%205084.192%20C%204749.4996%205082.392%204747.2007%205072.8936%204744.8007%205062.8936%20C%204740.1007%205040.3936%204734.1009%205014.1929%204731.1009%205003.5929%20C%204726.4009%204982.8929%204719.2018%204951.3923%204716.8018%204940.6923%20C%204715.6018%204934.1923%204712.7004%204922.8941%204711.5004%204915.7941%20C%204709.7004%204908.6941%204706.101%204895.0931%204704.401%204884.8931%20C%204702.001%204875.3931%204698.9994%204860.4935%204697.1994%204852.8935%20C%204694.7994%204845.1935%204691.9%204830.9925%204690.1%204821.9925%20C%204687.7%204813.1925%204685.3992%204801.7924%204684.1992%204797.0924%20C%204682.9992%204792.3924%204680.1003%204780.4931%204678.3003%204769.7931%20C%204675.9003%204759.0931%204671.1991%204737.1929%204667.5991%204719.9929%20C%204663.4991%204702.7929%204659.8989%204686.1926%204659.1989%204682.0926%20C%204658.5989%204677.9926%204656.8006%204667.2926%204654.5006%204657.1926%20C%204646.2006%204616.1926%204643.1995%204598.4928%204641.9995%204591.8928%20C%204640.7995%204584.7928%204637.299%204562.7928%204630.699%204530.1928%20C%204628.899%204521.3928%204625.4012%204504.0944%204623.5012%204492.2944%20C%204621.1012%204480.3944%204618.2011%204467.292%204617.0011%204462.592%20C%204615.8011%204457.892%204615.1993%204451.2929%204615.1993%204448.2929%20C%204615.1993%204445.2929%204612.801%204433.4922%204610.501%204422.1922%20C%204601.601%204385.2922%204601.0004%204381.8929%204601.0004%204376.4929%20C%204601.0004%204371.0929%204599.2013%204363.3928%204596.8013%204353.3928%20C%204595.0013%204343.8928%204591.4999%204327.7913%204589.6999%204317.6913%20C%204587.8999%204308.2913%204584.3005%204292.7933%204582.6005%204284.5933%20C%204580.8005%204276.1933%204577.9003%204260.7927%204576.1003%204250.1927%20C%204570.7003%204225.8927%204565.4006%204202.0931%204562.4006%204193.2931%20C%204561.2006%204189.1931%204560.6007%204183.7932%204560.6007%204181.3932%20C%204560.6007%204178.9932%204558.7992%204171.9932%204557.0992%204164.7932%20C%204555.2992%204158.2932%204551.7997%204145.7938%204549.9997%204137.4938%20C%204547.5997%204129.0938%204544.6996%204118.4922%204543.4996%204113.6922%20C%204541.6996%204108.9922%204540.0013%204101.1935%204538.8013%204095.8935%20C%204536.4013%204081.0935%204510.9006%203994.3934%204504.4006%203976.0934%20C%204503.2006%203974.2934%204501.5004%203968.3931%204499.7004%203963.0931%20C%204498.5004%203957.6931%204492.0007%203939.9936%204486.0007%203922.7936%20C%204479.5007%203905.5936%204473.5004%203889.5937%204473.0004%203885.9937%20C%204470.6004%203880.0937%204461.1013%203854.4923%204450.4013%203825.4923%20C%204440.9013%203800.5923%204431.9992%203777.9937%204429.0992%203770.8937%20C%204427.2992%203766.7937%204421.4006%203752.4942%204416.0006%203738.8942%20C%204404.2006%203706.2942%204392.901%203678.8927%204385.801%203663.5927%20C%204382.901%203657.0927%204380.4013%203650.493%204380.4013%203649.893%20C%204380.4013%203648.693%204377.9992%203643.9924%204375.6992%203638.5924%20C%204373.2992%203632.6924%204367.399%203618.9929%204362.699%203606.5929%20C%204350.799%203577.4929%204346.101%203565.5925%204315.801%203505.0925%20C%204285.501%203442.7925%204274.8014%203423.193%204242.3014%203368.093%20C%204228.6014%203344.993%204216.1008%203322.9932%204214.4008%203319.3932%20C%204210.3008%203312.2932%204191.2988%203284.994%204181.1988%203271.894%20C%204177.6988%203267.194%204172.7995%203260.0933%204170.4995%203255.8933%20C%204161.6995%203242.1933%204115.3013%203182.992%204094.0013%203158.592%20C%204082.1013%203144.892%204064.2999%203124.1934%204053.6999%203112.2934%20C%204025.7999%203079.6934%203945.2015%203003.7935%203892.4015%202960.3935%20C%203855.6015%202929.4935%203801.6996%202888.5936%203785.5996%202878.4936%20C%203781.4996%202876.0936%203767.8005%202866.6937%203754.7005%202858.2937%20C%203684.7005%202811.3937%203611.2005%202771.093%203534.6005%202737.293%20C%203501.4005%202722.993%203488.9%202717.693%203469.9%202710.593%20C%203448.6%202702.293%203439.0007%202698.7929%203432.5007%202695.7929%20C%203428.3007%202693.9929%203415.3015%202689.2932%203403.4015%202685.7932%20C%203391.5015%202681.6932%203379.1005%202677.4928%203376.2005%202676.3928%20C%203370.8005%202673.9928%203342.4005%202665.0922%203287.8005%202648.4922%20C%203228.5005%202631.2922%203220.7996%202628.893%203178.6996%202619.393%20C%203129.3996%202607.593%203114.6017%202604.5947%203068.3017%202596.2947%20C%203057.0017%202594.4947%203039.2989%202590.9915%203029.1989%202589.1915%20C%203019.1989%202587.3915%203006.6992%202585.6918%203002.5992%202585.6918%20C%202998.4992%202585.6918%202985.4005%202584.4922%202974.7005%202582.1922%20C%202924.9005%202573.7922%202870.8999%202570.8925%202780.0999%202572.1925%20z%20M%202352.5995%202672.1917%20C%202434.4995%202672.1917%202444.5017%202672.1917%202513.9017%202682.8929%20C%202535.8017%202686.3929%202560.8013%202691.6931%202574.5013%202695.8931%20C%202580.4013%202697.6931%202587.0004%202699.3927%202588.8004%202699.3927%20C%202592.9004%202699.3927%202638.1003%202713.0928%202644.0003%202715.9928%20C%202645.8003%202717.1928%202649.2998%202718.3939%202651.0998%202718.3939%20C%202652.8998%202718.3939%202658.3003%202720.1935%202662.4003%202721.8935%20C%202667.1003%202723.6935%202678.9996%202728.3928%202689.6996%202732.5928%20C%202699.6996%202736.6928%202713.5001%202741.9925%202719.4001%202744.3925%20C%202724.8001%202746.7925%202737.8006%202752.7929%202747.3006%202757.4929%20C%202756.8006%202762.1929%202765.0994%202765.7929%202765.0994%202765.7929%20C%202767.4994%202765.7929%202825%202797.7913%202834.5%202803.6913%20C%202839.2%202807.1913%202854.7014%202817.3942%202868.3014%202826.2942%20C%202882.0014%202835.6942%202896.7996%202845.8932%202901.4996%202848.7932%20C%202906.7996%202852.2932%202926.4002%202867.7919%202946.0002%202883.1919%20C%202983.4002%202912.8919%203082.9988%203010.0945%203115.6988%203049.2945%20C%203144.7988%203083.6945%203166.1015%203110.3928%203183.3015%203134.0928%20C%203220.1015%203183.3928%203226.1007%203191.5933%203230.8007%203198.7933%20C%203233.2007%203202.8933%203240.2014%203214.1929%203246.8014%203224.3929%20C%203282.4014%203277.1929%203313.3013%203331.1931%203345.3013%203395.7931%20C%203377.3013%203461.0931%203400.5012%203509.6936%203400.5012%203513.8936%20C%203400.5012%203518.0936%203401.7015%203519.2938%203403.4015%203522.2938%20C%203408.1015%203530.6938%203420.6005%203561.9938%203424.1005%203573.8938%20C%203425.7005%203579.0938%203428.1017%203584.3926%203429.3017%203586.1926%20C%203429.9017%203587.3926%203433.5007%203596.8925%203437.1007%203606.3925%20C%203440.0007%203615.7925%203446.5017%203634.1933%203451.4017%203647.2933%20C%203456.1017%203660.3933%203461.4016%203676.3926%203463.3016%203682.8926%20C%203465.7016%203689.3926%203468.601%203698.2925%203470.401%203703.0925%20C%203472.201%203707.7925%203475.1011%203717.3928%203476.9011%203724.3928%20C%203479.3011%203731.4928%203482.2006%203742.1923%203484.0006%203748.0923%20C%203485.8006%203753.9923%203489.3%203764.6936%203491.1%203771.7936%20C%203493.5%203778.8936%203496.5009%203790.1927%203498.9009%203796.1927%20C%203500.7009%203802.6927%203502.4005%203809.8915%203502.4005%203812.1915%20C%203502.4005%203814.4915%203503.0004%203819.2931%203504.2004%203822.1931%20C%203506.6004%203828.0931%203514.9013%203866.0935%203524.9013%203915.3935%20C%203526.7013%203926.0935%203530.2008%203941.4935%203532.0008%203950.3935%20C%203536.7008%203972.2935%203536.1021%203989.4921%203530.8021%203998.4921%20C%203526.7021%204004.9921%203513.6001%204013.8934%203507.7001%204013.8934%20C%203501.8001%204013.8934%203501.2021%204016.2917%203495.8021%204018.5917%20C%203484.0021%204024.4917%203472.1008%204036.9935%203470.3008%204047.0935%20C%203467.9008%204057.1935%203474.4012%204075.5935%203483.4012%204083.8935%20C%203489.3012%204089.7935%203523.2012%204106.4926%203528.5012%204106.4926%20C%203537.3012%204106.4926%203614.5012%204149.1932%203641.8012%204169.3932%20C%203663.1012%204184.7932%203689.9017%204211.4936%203689.9017%204217.4936%20C%203689.9017%204223.4936%203682.7998%204220.9934%203671.4998%204212.7934%20C%203664.9998%204208.0934%203645.3998%204197.3925%203628.1998%204188.3925%20C%203610.3998%204178.8925%203595.5997%204171.1925%203594.9997%204169.9925%20C%203594.9997%204168.7925%203593.2001%204168.1926%203591.5001%204168.1926%20C%203589.8001%204168.1926%203580.1998%204163.992%203570.1998%204158.692%20C%203559.4998%204153.392%203534.6008%204142.0924%203514.5008%204133.0924%20C%203471.8008%204115.2924%203461.7003%204106.9933%203453.5003%204083.7933%20C%203437.5003%204039.3933%203436.3006%204019.693%203448.1006%204009.093%20C%203452.2006%204005.593%203461.2015%203999.5926%203468.8015%203995.9926%20C%203475.9015%203992.4926%203486.6004%203987.1934%203491.3004%203983.4934%20L%203500.801%203976.8931%20L%203499.6005%203948.3932%20C%203498.4005%203924.0932%203497.801%203918.0937%203492.501%203906.2937%20C%203484.801%203890.2937%203477.1002%203885.5928%203459.9002%203885.5928%20C%203442.7002%203885.5928%203414.2%203890.294%203381.5%203896.294%20C%203371.5%203898.094%203354.2997%203900.3929%203343.5997%203902.1929%20C%203277.0997%203911.0929%203260.4992%203917.5935%203247.5992%203938.3935%20C%203241.6992%203948.3935%203240.4998%203952.0945%203240.4998%203969.2945%20C%203240.4998%203986.4945%203241.1%203991.1918%203245.2%204000.1918%20C%203252.9%204015.5918%203258.3004%204018.5917%203276.7004%204018.5917%20C%203311.7004%204018.5917%203316.4017%204022.0929%203318.8017%204047.6929%20C%203320.6017%204062.4929%203314.7015%204112.993%203310.4015%204124.193%20C%203304.5015%204139.593%203302.0001%204144.3922%203295.0001%204155.0922%20C%203284.9001%204170.4922%203269.4013%204187.6924%203227.4013%204233.4924%20C%203182.3013%204282.1924%203177.5994%204282.7927%203200.6994%204236.3927%20C%203216.0994%204206.0927%203224.3996%204195.4931%203256.9996%204161.0931%20C%203285.9996%204130.1931%203290.8009%204122.5917%203292.6009%204104.1917%20C%203294.4009%204085.7917%203290.2002%204076.292%203276.6002%204065.692%20C%203268.8002%204059.192%203239.8002%204047.2939%203231.5002%204047.2939%20C%203223.2002%204047.2939%203205.9006%204013.4937%203205.9006%203990.9937%20C%203205.9006%203968.4937%203204.6995%203980.8939%203203.4995%203977.2939%20C%203202.2995%203973.1939%203199.4006%203959.4929%203197.6006%203946.3929%20C%203192.9006%203920.2929%203190.4987%203906.6934%203179.1987%203860.9934%20C%203167.8987%203812.2934%203160.1996%203781.4929%203156.5996%203769.5929%20C%203154.7996%203763.6929%203151.8995%203753.5921%203150.0995%203747.0921%20C%203148.2995%203740.5921%203143.5995%203726.3926%203139.9995%203715.0926%20C%203136.4995%203703.7926%203132.8993%203691.9932%203131.5993%203687.7932%20C%203130.9993%203683.6932%203125.1001%203667.093%203119.1001%203649.893%20C%203113.1001%203632.693%203105.4001%203611.3937%203102.5001%203602.3937%20C%203093.1001%203575.0937%203076.9%203535.3931%203059.2%203497.9931%20C%203040.2%203457.0931%202994.5001%203365.0927%202987.4001%203355.0927%20C%202985.0001%203351.5927%202977.3019%203339.0922%202970.8019%203327.1922%20C%202908.5019%203221.5922%202794.6006%203094.0939%202681.9006%203003.8939%20C%202634.4006%202965.9939%202603.5007%202943.8919%202565.0007%202919.0919%20C%202556.6007%202913.7919%202546.6016%202907.1947%202542.4016%202904.7947%20C%202518.7016%202889.3947%202422.0001%202839.493%202415.5001%202839.493%20C%202409.0001%202839.493%202410.8%202838.2918%202409%202837.0918%20C%202397.7%202831.1918%202353.2001%202815.7943%202308.7001%202803.2943%20C%202254.7001%202787.2943%202149.1%202774.1931%202082.1%202774.1931%20C%202029.3%202774.7931%201939.0993%202782.592%201907.6993%202790.192%20C%201901.7993%202791.392%201891.7004%202793.0947%201885.2004%202794.2947%20C%201863.8004%202797.7947%201847.3%202801.993%201827%202807.293%20C%201794.4%202816.793%201782.601%202814.3928%201806.301%202802.5928%20C%201813.401%202799.6928%201819.9992%202796.6921%201821.0992%202796.6921%20C%201822.1992%202796.6921%201827.0016%202794.8931%201832.4016%202792.5931%20C%201856.1016%202781.8931%201860.2012%202780.092%201864.4012%202780.092%20C%201868.6012%202780.092%201870.9003%202778.2924%201873.2003%202776.5924%20C%201875.5003%202774.8924%201879.101%202773.0928%201880.901%202773.0928%20C%201882.701%202773.0928%201892.7999%202770.1933%201903.3999%202765.9933%20C%201942.4999%202751.6933%201997.201%202733.9932%202031.001%202724.4932%20C%202096.901%202705.4932%202109.8004%202701.8933%202136.6004%202695.9933%20C%202145.4004%202693.5933%202157.3%202691.2925%202162.2%202690.0925%20C%202172.2%202687.1925%202181.8001%202685.3933%202230.4001%202677.5933%20C%202258.9001%202672.8933%202270.6995%202672.1917%202352.5995%202672.1917%20z%20M%201785.7306%202813.6892%20C%201788.0743%202813.6002%201789.1237%202815.269%201787.6987%202817.894%20C%201785.2987%202820.794%201782.3993%202820.794%201780.5993%202817.894%20C%201779.3993%202816.694%201780.6004%202814.9925%201783.0004%202814.3925%20C%201784.0254%202813.9425%201784.9493%202813.7189%201785.7306%202813.6892%20z%20M%204020.2502%203115.7836%20C%204020.861%203115.7936%204021.5516%203116.0082%204022.3016%203116.4926%20C%204024.1016%203117.6926%204033.6006%203127.094%204043.0006%203138.394%20C%204066.1006%203165.694%204105.3008%203210.1934%204121.4008%203227.3934%20C%204144.5008%203252.2934%204206.8006%203337.6933%204231.8006%203379.2933%20C%204245.5006%203401.7933%204273.2996%203452.1924%204287.4996%203480.1924%20C%204304.6996%203514.5924%204344.4011%203599.9931%204344.4011%203602.9931%20C%204344.4011%203605.9931%204347.2995%203611.2925%204350.9995%203620.1925%20C%204362.2995%203644.5925%204395.9989%203726.993%204403.1989%203744.793%20C%204404.9989%203750.093%204407.3004%203756.6932%204408.5004%203759.5932%20C%204411.4004%203764.8932%204428.1003%203813.5932%204445.3003%203864.5932%20C%204451.2003%203882.3932%204462.5009%203919.7918%204471.4009%203947.6918%20C%204479.7009%203975.5918%204488.6008%204005.8913%204491.6008%204014.6913%20C%204497.5008%204034.8913%204505.2995%204063.9928%204519.4995%204123.1928%20C%204536.6995%204193.1928%204539.1%204203.8919%204539.1%204217.5919%20C%204539.1%204231.2919%204534.9992%204234.7914%204533.1992%204224.6914%20C%204518.3992%204157.0914%204502.8996%204094.6945%204490.9996%204056.7945%20C%204476.6996%204007.4945%204450.1004%203923.3933%204443.5004%203906.0933%20C%204442.3004%203901.9933%204440.0014%203896.0942%204439.4014%203891.7942%20C%204438.2014%203887.6942%204434.702%203878.6925%204432.302%203871.5925%20C%204429.402%203864.4925%204426.3998%203856.1937%204425.6998%203853.7937%20C%204425.0998%203851.3937%204423.3014%203846.6931%204422.8014%203844.2931%20C%204418.1014%203832.9931%204406.1994%203798.5941%204406.1994%203796.8941%20C%204406.1994%203795.1941%204404.3998%203792.1929%204402.6998%203787.9929%20C%204400.8998%203783.8929%204398.6009%203777.3927%204396.8009%203773.1927%20C%204392.7009%203761.3927%204344.6003%203639.6932%204335.7003%203617.7932%20C%204317.9003%203574.9932%204275.1997%203487.1925%204264.4997%203470.0925%20C%204260.9997%203464.6925%204255.0018%203454.0923%204250.8018%203446.9923%20C%204247.3018%203439.8923%204242.4021%203432.1942%204240.8021%203430.3942%20C%204239.0021%203427.9942%204237.8999%203425.6928%204237.8999%203425.0928%20C%204237.8999%203423.8928%204233.8007%203417.3945%204229.1007%203410.2945%20C%204223.8007%203402.4945%204217.2006%203392.4916%204214.3006%203387.6916%20C%204206.6006%203376.3916%204184.0012%203343.8925%204170.4012%203325.4925%20C%204165.1012%203317.6925%204157.4012%203307.093%204153.8012%203301.793%20C%204141.9012%203285.193%204128.1993%203269.1945%204127.0993%203270.2945%20C%204125.8993%203270.8945%204128.3014%203274.9932%204131.8014%203279.7932%20C%204135.3014%203283.8932%204138.3015%203288.5917%204138.3015%203289.1917%20C%204138.3015%203290.3917%204140.6993%203293.8929%204143.6993%203298.0929%20C%204160.8993%203322.3929%204163.8995%203343.0928%204158.4995%203398.3928%20C%204151.8995%203461.8928%204151.3992%203482.5927%204155.5992%203496.8927%20C%204157.9992%203503.9927%204161.0018%203511.6927%204163.3018%203513.4927%20C%204166.2018%203516.9927%204166.2011%203518.1935%204163.9011%203519.3935%20C%204160.4011%203521.7935%204147.9016%203508.0928%204131.9016%203484.9928%20C%204116.5016%203462.3928%204114.7004%203459.9927%204112.9004%203461.8927%20C%204110.5004%203464.2927%204118.3005%203484.9935%204127.7005%203502.7935%20C%204152.6005%203551.4935%204180.5008%203608.3928%204200.6008%203653.4928%20C%204207.1008%203667.1928%204213.701%203681.2923%204215.401%203685.4923%20C%204223.801%203703.8923%204245.7004%203755.4923%204249.2004%203765.5923%20C%204251.6004%203773.9923%204252.101%203778.0933%204250.401%203779.8933%20C%204248.601%203781.6933%204244.5%203775.1928%204236.1%203758.4928%20C%204198.7%203680.0928%204175.6012%203635.6928%204158.4012%203608.3928%20C%204153.0012%203599.9928%204144.7005%203586.4924%204140.6005%203578.6924%20C%204135.9005%203570.9924%204128.6998%203559.6927%204124.5998%203553.0927%20C%204120.4998%203547.1927%204116.901%203540.593%204116.901%203539.393%20C%204116.901%203538.193%204115.6992%203536.9937%204115.0992%203536.9937%20C%204113.8992%203536.9937%204108.6%203528.5931%204102.6%203519.1931%20C%204092.6%203501.3931%204088.8993%203497.2926%204086.5993%203499.5926%20C%204084.7993%203501.3926%204092.0011%203530.4939%204098.5011%203549.9939%20C%204112.2011%203589.0939%204112.8009%203592.0943%204110.4009%203594.3943%20C%204106.9009%203597.2943%204099.7003%203587.893%204084.3003%203560.593%20C%204077.8003%203549.293%204070.6015%203540.394%204068.3015%203539.894%20C%204064.8015%203539.294%204064.8018%203541.6931%204064.8018%203562.4931%20C%204064.8018%203583.2931%204071.4007%203620.5923%204080.8007%203644.9923%20C%204082.0007%203647.3923%204086.2013%203658.0918%204090.3013%203668.6918%20C%204094.4013%203679.3918%204099.7999%203690.5934%204101.5999%203694.2934%20C%204103.3999%203698.3934%204105.0995%203701.994%204105.0995%203703.794%20C%204105.0995%203705.594%204109.8007%203717.4933%204115.8007%203731.0933%20C%204130.1007%203764.8933%204129.5009%203763.6914%204137.1009%203782.6914%20C%204140.6009%203791.4914%204147.7991%203810.5916%204153.6991%203824.1916%20C%204180.8991%203891.7916%204193.4009%203928.5927%204190.5009%203931.5927%20C%204188.1009%203933.9927%204183.3991%203926.8934%204178.5991%203914.3934%20C%204171.4991%203896.5934%204106.8009%203751.1935%204102.1009%203744.0935%20C%204099.7009%203739.9935%204098.0001%203735.1936%204098.0001%203733.9936%20C%204098.0001%203732.7936%204089.6994%203717.3935%204080.1994%203698.9935%20C%204052.8994%203647.3935%204021.3999%203601.0921%203986.4999%203561.9921%20C%203976.9999%203551.9921%203969.8999%203542.3931%203969.8999%203541.2931%20C%203969.8999%203540.1931%203968.7006%203539.4932%203967.5006%203539.4932%20C%203964.6006%203539.4932%203964.0013%203550.7917%203966.9013%203552.5917%20C%203968.1013%203553.1917%203969.8009%203556.6943%203970.4009%203560.2943%20C%203972.2009%203566.1943%203973.9008%203570.2929%203990.6008%203606.5929%20C%203994.7008%203615.3929%203998.3014%203623.7929%203998.3014%203624.9929%20C%203998.3014%203626.1929%204000.7003%203632.0933%204004.2003%203638.0933%20C%204007.1003%203644.6933%204010.0992%203650.5931%204010.0992%203651.7931%20C%204010.0992%203652.9931%204013.0008%203660.1931%204017.3008%203668.3931%20C%204020.8008%203676.7931%204024.4002%203684.3925%204024.4002%203685.5925%20C%204024.4002%203686.7925%204027.2997%203693.8926%204031.4997%203702.1926%20C%204034.9997%203710.5926%204038.6993%203718.1945%204038.6993%203718.7945%20C%204038.6993%203719.3945%204041.1007%203725.8924%204044.0007%203732.4924%20C%204051.8007%203749.6924%204059.4003%203768.6936%204065.9003%203786.4936%20C%204068.8003%203794.8936%204072.4993%203802.4942%204073.6993%203804.2942%20C%204074.8993%203805.4942%204077.2001%203812.0933%204079.6001%203818.5933%20C%204082.0001%203825.0933%204092.0992%203850.5929%204102.1992%203875.4929%20C%204120.5992%203921.7929%204135.3992%203961.4925%204137.1992%203971.0925%20C%204138.3992%203975.1925%204137.8019%203976.394%204134.8019%203976.394%20C%204131.8019%203976.394%204131.3004%203974.5931%204131.3004%203972.2931%20C%204131.3004%203969.9931%204129.5007%203965.7921%204127.8007%203963.4921%20C%204125.4007%203961.0921%204124.3011%203956.3934%204124.3011%203953.9934%20C%204124.3011%203951.5934%204122.5015%203946.8928%204120.8015%203944.4928%20C%204119.0015%203942.0928%204115.4013%203933.8921%204112.4013%203926.6921%20C%204109.5013%203919.4921%204102.3999%203903.5928%204096.9999%203891.0928%20C%204091.0999%203878.5928%204082.7006%203859.5938%204078.0006%203848.2938%20C%204072.7006%203836.9938%204066.1005%203822.1918%204063.2005%203815.0918%20C%204057.3005%203802.5918%203949.3007%203583.0936%203938.1007%203561.7936%20C%203932.8007%203551.7936%203926.8003%203546.9939%203925.0003%203551.7939%20C%203923.8003%203556.4939%203897.7002%203585.5918%203883.5002%203598.6918%20C%203868.7002%203612.3918%203862.8015%203614.0929%203847.3015%203607.4929%20C%203842.0015%203605.0929%203831.8995%203600.9931%203824.1995%203597.4931%20C%203815.8995%203594.5931%203802.9004%203588.6921%203795.2004%203584.9921%20C%203786.8004%203580.8921%203775.6001%203576.1947%203770.2001%203574.2947%20C%203764.3001%203571.8947%203757.7%203569.5939%203755.4%203568.3939%20C%203752.5%203567.1939%203744.7994%203564.2944%203737.5994%203561.2944%20C%203729.8994%203558.3944%203722.2007%203555.3931%203719.8007%203554.1931%20C%203716.9007%203552.9931%203709.2%203550.6942%203702%203548.2942%20C%203675.9%203539.8942%203667.0006%203536.9929%203659.9006%203532.8929%20C%203650.4006%203527.5929%203649.2003%203531.0935%203657.0003%203540.5935%20C%203659.4003%203544.0935%203661.7005%203547.6925%203661.7005%203548.3925%20C%203661.7005%203549.5925%203669.4011%203566.7941%203679.5011%203586.8941%20C%203698.5011%203625.9941%203706.7021%203643.1916%203728.8021%203690.6916%20C%203736.5021%203706.0916%203744.8014%203724.4931%203747.8014%203730.9931%20C%203754.9014%203744.6931%203769.701%203778.3921%203773.401%203786.6921%20C%203775.201%203790.1921%203776.8994%203794.3918%203778.0994%203796.6918%20C%203779.8994%203800.1918%203797.0993%203839.4929%203806.5993%203862.5929%20C%203808.3993%203866.0929%203810.7%203871.3931%203812.5%203875.5931%20C%203813.7%203879.6931%203817.1995%203887.4937%203819.5995%203893.3937%20C%203821.9995%203899.2937%203826.7006%203910.5938%203830.3006%203918.2938%20C%203833.2006%203925.9938%203838.6999%203937.8926%203840.9999%203944.3926%20C%203843.3999%203950.9926%203845.7007%203957.4917%203846.9007%203958.6917%20C%203848.1007%203959.8917%203849.3018%203962.1931%203849.3018%203963.9931%20C%203849.3018%203965.7931%203850.5002%203971.0924%203852.2002%203974.6924%20C%203854.0002%203978.7924%203858.1005%203988.3926%203860.6005%203995.9926%20C%203863.5005%204003.7926%203866.4999%204011.3932%203867.6999%204013.7932%20C%203868.8999%204016.1932%203874.7991%204030.3936%203880.1991%204045.2936%20C%203885.4991%204060.0936%203890.8002%204075.5924%203892.7002%204079.6924%20C%203894.5002%204083.7924%203897.4015%204090.9931%203899.8015%204095.6931%20C%203902.2015%204101.0931%203903.9005%204106.3923%203903.9005%204108.1923%20C%203903.9005%204109.9923%203905.1008%204115.2928%203906.8008%204119.4928%20C%203909.2008%204123.5928%203913.8994%204136.6937%203918.0994%204148.4937%20C%203922.1994%204160.3937%203926.3998%204172.2925%203927.4998%204174.5925%20C%203928.0998%204176.9925%203929.9001%204181.6929%203930.4001%204183.9929%20C%203931.0001%204186.3929%203937.5002%204205.8938%203945.2002%204226.7938%20C%203952.3002%204247.4938%203959.4997%204268.2924%203960.5997%204273.0924%20C%203962.9997%204280.1924%203974.9006%204316.893%203981.3006%204335.993%20C%203982.5006%204340.093%203987.2003%204354.3925%203991.3003%204367.9925%20C%203995.4003%204381.6925%204000.8002%204398.8928%204003.2002%204405.8928%20C%204008.5002%204421.2928%204014.4999%204439.6928%204016.8999%204450.9928%20C%204018.0999%204455.6928%204020.4001%204462.2941%204021.6001%204466.3941%20C%204027.5001%204484.1941%204038.8014%204521.5917%204038.8014%204525.0917%20C%204038.8014%204528.5917%204039.3988%204529.7932%204041.1988%204530.3932%20C%204042.3988%204530.9932%204043.5999%204533.8939%204043.5999%204536.2939%20C%204043.5999%204538.6939%204046.0007%204549.993%204049.5007%204560.693%20C%204052.4007%204571.393%204057.8998%204587.9936%204060.0998%204596.8936%20C%204062.9998%204605.7936%204067.9003%204623.0939%204071.4003%204634.7939%20C%204075.5003%204646.6939%204079.1007%204660.393%204080.8007%204665.693%20C%204082.0007%204671.093%204086.7006%204686.3918%204090.9006%204700.0918%20C%204095.0006%204713.7918%204099.6992%204730.9921%204102.1992%204737.9921%20C%204103.9992%204745.0921%204106.8993%204755.1931%204108.6993%204760.5931%20C%204111.0993%204769.3931%204118.7005%204794.3924%204127.7005%204824.6924%20C%204131.2005%204838.3924%204136.4989%204855.5927%204140.6989%204870.8927%20C%204141.8989%204876.7927%204144.7996%204885.6926%204146.5996%204891.0926%20C%204148.3996%204896.3926%204151.2991%204907.0939%204153.6991%204914.7939%20C%204155.4991%204922.5939%204159.0004%204933.1918%204160.8004%204938.5918%20C%204162.6004%204943.8918%204167.3014%204959.2924%204171.4014%204972.9924%20C%204175.6014%204986.6924%204179.8007%205000.1929%204180.3007%205002.6929%20C%204181.5007%205005.0929%204185.6005%205018.6934%204190.3005%205032.3934%20C%204194.4005%205046.0934%204202.0992%205070.8924%204208.0992%205088.0924%20C%204228.2992%205149.7924%204244.2987%205203.7924%204250.1987%205228.0924%20C%204251.9987%205235.7924%204257.3011%205255.3933%204261.5011%205270.8933%20C%204271.5011%205309.3933%204275.7992%205325.4928%204278.0992%205339.6928%20C%204279.2992%205346.1928%204282.8018%205362.194%204285.8018%205375.294%20C%204289.3018%205388.294%204292.4002%205401.3933%204292.4002%205404.3933%20C%204292.4002%205407.3933%204293.0001%205412.093%204294.2001%205414.393%20C%204296.0001%205416.793%204297.7003%205424.3917%204298.9003%205432.1917%20C%204300.7003%205439.8917%204303.0005%205454.6913%204305.4005%205464.1913%20C%204307.2005%205474.2913%204309.5012%205488.5939%204311.3012%205496.7939%20C%204312.5012%205504.4939%204314.1995%205513.9929%204315.9995%205517.4929%20C%204317.1995%205520.9929%204318.4007%205526.8927%204318.4007%205531.1927%20C%204318.4007%205535.4927%204319.601%205543.692%204321.301%205550.192%20C%204325.401%205566.192%204330.1996%205589.2936%204332.5996%205608.9936%20C%204333.7996%205617.3936%204336.101%205632.6943%204337.901%205643.3943%20C%204339.701%205654.0943%204342.6018%205670.6946%204343.8018%205681.2946%20C%204345.6018%205691.9946%204347.2994%205707.3914%204349.0994%205715.6914%20C%204354.3994%205755.3914%204358.6012%205782.6921%204361.0012%205803.4921%20C%204362.2012%205815.9921%204365.1%205836.6945%204366.9%205849.7945%20C%204368.7%205862.8945%204370.4002%205881.2922%204371.6002%205890.0922%20C%204372.2002%205898.8922%204374.5004%205919.7921%204376.3004%205935.1921%20C%204378.1004%205950.5921%204379.8019%205969.5935%204379.8019%205977.2935%20C%204379.8019%205989.7935%204376.9012%205996.2926%204373.9012%205991.5926%20C%204373.3012%205990.3926%204372.1%205982.6932%204371.5%205974.3932%20C%204369.7%205961.2932%204365.6001%205928.0926%204353.1001%205841.4926%20C%204351.9001%205832.0926%204349.5999%205818.9927%204348.3999%205812.9927%20C%204347.1999%205806.9927%204345.4988%205794.5936%204344.1988%205785.7936%20C%204342.9988%205776.9936%204340.1018%205760.1936%204338.3018%205748.9936%20C%204335.9018%205737.6936%204333.6011%205722.2936%204332.4011%205713.9936%20C%204331.2011%205706.1936%204329.499%205694.393%204327.699%205687.893%20C%204326.499%205681.993%204323.6005%205667.6926%204321.1005%205656.3926%20C%204319.3005%205645.0926%204315.8011%205628.4923%204314.0011%205618.4923%20C%204312.2011%205608.9923%204309.3003%205595.3937%204308.1003%205588.7937%20C%204305.2003%205571.5937%204298.5999%205541.2938%204294.9999%205525.2938%20C%204293.1999%205517.5938%204292.0996%205509.2945%204292.0996%205506.2945%20C%204292.0996%205503.2945%204290.3%205496.1932%204288.6%205489.0932%20C%204286.8%205482.4932%204283.3005%205468.8922%204281.5005%205458.1922%20C%204276.8005%205435.6922%204270.8008%205408.8927%204267.8008%205397.6927%20C%204266.6008%205392.9927%204262.5021%205375.1932%204258.3021%205357.3932%20C%204254.8021%205339.5932%204249.4992%205320.5925%204247.6992%205314.6925%20C%204245.8992%205308.7925%204243.6014%205298.6934%204242.3014%205292.0934%20C%204240.5014%205285.5934%204237.6007%205272.4935%204234.6007%205263.5935%20C%204232.2007%205254.7935%204229.3006%205243.3915%204228.1006%205238.6915%20C%204221.0006%205212.5915%204207.4006%205168.0922%204201.4006%205149.6922%20C%204197.3006%205137.8922%204192.5994%205123.5927%204190.6994%205117.6927%20C%204189.4994%205111.7927%204184.2008%205096.3939%204179.4008%205083.2939%20C%204175.3008%205070.2939%204168.1013%205048.2922%204164.0013%205034.5922%20C%204159.9013%205020.8922%204155.2009%205007.2936%204154.6009%205004.8936%20C%204148.7009%204988.8936%204145.7015%204980.4923%204137.4015%204952.6923%20C%204132.7015%204935.4923%204124.3003%204908.7935%204120.2003%204893.3935%20C%204115.5003%204877.9935%204108.2995%204854.2922%204104.1995%204841.1922%20C%204100.6995%204828.1922%204094.6991%204809.1934%204091.0991%204798.4934%20C%204088.1991%204787.7934%204082.7005%204769.992%204079.8005%204758.192%20C%204076.9005%204746.292%204070.2995%204723.1926%204065.4995%204705.9926%20C%204060.7995%204688.7926%204054.9003%204669.1915%204053.0003%204662.1915%20C%204050.6003%204655.0915%204047.7002%204644.9924%204046.5002%204639.5924%20C%204044.7002%204634.2924%204042.3994%204625.8931%204040.5994%204620.5931%20C%204037.0994%204606.8931%204024.6014%204563.0925%204020.4014%204549.3925%20C%204018.0014%204542.7925%204011.4994%204520.2923%204005.5994%204499.5923%20C%203999.6994%204478.8923%203992.5006%204453.8937%203989.6006%204444.9937%20C%203986.7006%204436.1937%203978.9006%204411.1931%203973.0006%204390.3931%20C%203966.5006%204369.6931%203961.1001%204350.0924%203959.9001%204347.6924%20C%203958.7001%204345.2924%203954.5997%204331.6938%203950.4997%204317.9938%20C%203930.8997%204257.4938%203927.9007%204247.9936%203926.1007%204243.2936%20C%203924.9007%204240.8936%203914.8005%204209.4923%203903.0005%204174.4923%20C%203882.8005%204113.3923%203872.7005%204085.493%203859.7005%204048.693%20C%203856.2005%204039.893%203851.9999%204028.493%203850.1999%204023.793%20C%203846.6999%204013.093%203843.7002%204005.3936%203840.2002%203996.4936%20C%203837.3002%203989.3936%203833.1011%203978.6931%203825.9011%203960.2931%20C%203789.7011%203864.1931%203733.3997%203738.9921%203705.4997%203694.5921%20C%203688.8997%203667.8921%203681.8005%203657.794%203661.7005%203632.894%20L%203656.3008%203626.2937%20L%203656.3008%203632.894%20C%203656.3008%203641.294%203663.3995%203667.8926%203674.0995%203697.5926%20C%203678.1995%203710.0926%203681.7989%203721.3935%203681.1989%203721.9935%20C%203678.7989%203724.3935%203669.9013%203714.8939%203657.5013%203696.3939%20C%203651.0013%203686.9939%203642.1014%203673.894%203637.3014%203667.894%20C%203626.0014%203651.294%203573.1999%203600.8943%203560.0999%203594.3943%20C%203554.1999%203590.8943%203544.7015%203585.9919%203538.8015%203583.0919%20C%203533.4015%203580.6919%203526.9005%203577.7943%203524.5005%203577.7943%20C%203522.1005%203577.7943%203517.4012%203576.594%203513.8012%203574.894%20C%203510.3012%203573.094%203500.0992%203570.7924%203490.6992%203569.4924%20C%203474.6992%203568.2924%203473.5004%203568.2926%203466.4004%203574.1926%20C%203458.6004%203580.6926%203452.1003%203581.2931%203449.8003%203575.3931%20C%203448.6003%203573.5931%203446.9001%203569.4921%203445.1001%203566.5921%20C%203443.3001%203563.0921%203440.4007%203554.6934%203438.0007%203546.9934%20C%203435.1007%203539.2934%203431.4004%203529.7944%203429.6004%203526.2944%20C%203422.5004%203511.9944%203422.9987%203511.4924%203452.6987%203511.4924%20C%203482.3987%203511.4924%203523.2995%203518.5918%203563.5995%203528.6918%20C%203566.8995%203528.6918%203567.5006%203524.4928%203566.9006%203502.4928%20C%203566.9006%203472.7928%203562.8002%203433.0931%203557.5002%203412.3931%20C%203555.1002%203404.5931%203549.0992%203386.7942%203543.1992%203373.2942%20C%203536.0992%203356.0942%203533.7004%203347.6932%203535.5004%203346.0932%20C%203537.3004%203344.2932%203538.3994%203344.8937%203539.5994%203347.2937%20C%203540.7994%203349.0937%203545.5%203355.5928%203549.1%203361.5928%20C%203558.6%203375.2928%203590.0012%203425.0928%203594.8012%203433.3928%20C%203600.7012%203444.6928%203620.4004%203476.6926%203623.9004%203482.0926%20C%203626.8004%203486.1926%203629.2001%203487.3915%203633.9001%203486.1915%20C%203636.8001%203484.9915%203645.1989%203485.594%203651.6989%203487.394%20C%203658.7989%203489.194%203671.2988%203492.0924%203680.1988%203493.9924%20C%203688.5988%203495.7924%203705.7991%203500.4921%203718.0991%203503.9921%20C%203729.9991%203507.4921%203746.6009%203512.3914%203754.9009%203514.6914%20C%203762.7009%203517.0914%203771.5008%203519.3922%203775.1008%203520.5922%20C%203778.0008%203521.7922%203785.702%203522.9918%203792.302%203524.0918%20C%203802.302%203525.2918%203804.101%203524.6924%203814.801%203515.1924%20C%203827.901%203503.3924%203861.101%203467.7926%203866.401%203459.9926%20C%203869.301%203455.2926%203869.3003%203453.4918%203858.7003%203435.6918%20C%203848.7003%203419.0918%203840.2998%203404.794%203822.4998%203376.894%20C%203820.0998%203373.994%203808.8003%203356.6937%203797.0003%203338.9937%20C%203784.5003%203321.1937%203775.1008%203305.793%203775.1008%203304.593%20C%203775.1008%203296.193%203786.3996%203307.4938%203815.9996%203345.4938%20C%203853.3996%203392.3938%203869.4018%203411.393%203872.3018%203411.393%20C%203875.2018%203411.393%203878.8015%203401.293%203882.3015%203384.693%20L%203884.6989%203370.9932%20L%203896.6006%203370.9932%20C%203907.2006%203370.9932%203921.0006%203372.7935%203958.3006%203379.3935%20C%203964.8006%203381.1935%203967.1004%203380.5917%203968.3004%203377.5917%20C%203970.1004%203372.8917%203958.8009%203344.394%203952.9009%203337.294%20C%203951.1009%203334.894%203947.0007%203328.9929%203944.5007%203324.7929%20C%203938.6007%203315.3929%203904.7004%203268.4916%203888.2004%203247.6916%20C%203847.9004%203196.0916%203839.5014%203183.5923%203845.4014%203183.5923%20C%203851.3014%203183.5923%203868.5005%203205.4933%203894.7005%203232.8933%20C%203960.6005%203301.6933%204037.1003%203378.1929%204040.1003%203378.1929%20C%204044.8003%203378.1929%204043%203373.4942%204033.5%203360.3942%20C%204028.2%203353.2942%204024.0996%203346.6932%204024.0996%203346.0932%20C%204024.0996%203344.8932%204020.6001%203340.1939%204017.0001%203335.3939%20C%204012.9001%203330.6939%204009.8005%203325.8941%204009.8005%203325.3941%20C%204009.8005%203324.1941%204002.7003%203314.6927%203995.0003%203303.4927%20C%203986.6003%203292.1927%203979.001%203281.5917%203977.801%203279.0917%20C%203976.001%203276.6917%203970.7018%203269.0936%203965.3018%203262.4936%20C%203959.4018%203255.3936%203955.302%203248.7916%203955.302%203247.6916%20C%203955.302%203246.5916%203946.4001%203233.9933%203938.7001%203224.5933%20C%203935.2001%203220.4933%203935.8007%203214.4933%203939.9007%203214.4933%20C%203944.0007%203214.4933%203943.4003%203216.293%203943.4003%203217.993%20C%203943.4003%203219.693%203944.6006%203221.4919%203946.3006%203222.0919%20C%203951.7006%203224.4919%204024.7003%203316.9924%204040.1003%203340.1924%20C%204061.4003%203373.9924%204064.401%203378.0938%204064.401%203380.4938%20C%204064.401%203382.8938%204066.1993%203383.9921%204069.0993%203385.1921%20C%204072.5993%203386.9921%204073.801%203386.9928%204074.501%203384.5928%20C%204075.101%203382.7928%204076.3002%203354.2929%204076.9002%203321.0929%20C%204078.7002%203255.1929%204076.9002%203233.8917%204068.6002%203213.6917%20C%204062.0002%203198.8917%204024.7004%203131.793%204019.9004%203125.893%20C%204015.9348%203121.9274%204016.9521%203115.7536%204020.2502%203115.7836%20z%20M%202745.3003%203202.5935%20C%202750.1003%203202.5935%202820.0004%203271.3923%202848.5004%203306.9923%20C%202862.8004%203325.3923%202878.199%203346.0924%202878.199%203348.4924%20C%202878.199%203350.8924%202882.8987%203356.1931%202888.1987%203364.4931%20C%202902.9987%203385.7931%202907.8011%203394.7939%202936.3011%203450.4939%20L%202961.9007%203500.8933%20L%202974.3999%203493.0924%20C%202983.8999%203487.1924%202991.601%203484.7921%203003.501%203483.6921%20C%203023.101%203481.2921%203027.8005%203484.2927%203037.3005%203501.4927%20C%203049.2005%203524.5927%203058.6007%203544.7925%203058.6007%203548.3925%20C%203058.6007%203551.9925%203059.801%203553.7947%203061.501%203556.7947%20C%203063.301%203559.6947%203067.402%203569.2937%203070.302%203577.4937%20C%203072.702%203585.8937%203077.4007%203597.0933%203079.8007%203603.0933%20C%203086.3007%203616.7933%203083.2994%203621.4924%203072.6994%203613.6924%20C%203061.9994%203605.9924%203025.8013%203587.592%203011.0013%203582.192%20C%202992.0013%203575.092%202989.1014%203576.8918%202990.8014%203594.0918%20C%202992.0014%203602.8918%202991.4002%203608.3928%202990.2002%203608.3928%20C%202987.8002%203608.3928%202961.0988%203559.6946%202958.1988%203550.2946%20C%202951.0988%203525.8946%202867.4995%203398.9924%202840.6995%203370.5924%20C%202835.9995%203365.8924%202831.3009%203359.8933%202829.4009%203356.2933%20C%202824.1009%203346.2933%202819.4007%203348.5922%202816.4007%203362.1922%20C%202814.6007%203369.2922%202811.0012%203379.9931%202809.3012%203386.5931%20C%202797.4012%203420.3931%202796.8007%203423.9941%202798.0007%203435.8941%20C%202798.6007%203448.8941%202800.9005%203456.0914%202811.7005%203479.6914%20C%202815.2005%203488.0914%202818.8018%203495.0933%202818.8018%203496.2933%20C%202818.8018%203497.4933%202821.1988%203503.3925%202824.6988%203510.5925%20C%202836.5988%203536.7925%202837.8011%203539.6931%202837.8011%203544.9931%20C%202837.8011%203550.2931%202837.2003%203549.093%202833.7003%203546.793%20C%202831.9003%203544.993%202824.2002%203535.4921%202817.1002%203526.0921%20C%202805.2002%203510.6921%202786.2002%203492.2946%202782.1002%203492.2946%20C%202778.0002%203492.2946%202787.3999%203532.5933%202793.8999%203545.0933%20C%202795.6999%203548.5933%202797.4014%203552.8914%202797.4014%203555.1914%20C%202797.4014%203557.4914%202798.6017%203562.2938%202800.3017%203566.4938%20C%202802.1017%203570.5938%202808.1002%203584.8933%202813.4002%203598.4933%20C%202819.9002%203614.4933%202823.4008%203625.0928%202822.9008%203630.4928%20L%202822.3015%203638.1916%20L%202817%203629.7933%20C%202814.1%203625.0933%202807.4999%203612.5929%202802.1999%203601.9929%20C%202786.1999%203568.7929%202763.6988%203539.6917%202754.6988%203539.6917%20C%202745.6988%203539.6917%202752.3014%203544.9934%202752.3014%203551.5934%20C%202752.3014%203572.8934%202747.5999%203576.4926%202740.4999%203560.3926%20C%202738.0999%203555.0926%202733.9005%203548.4935%202731.6005%203546.0935%20C%202727.5005%203542.5935%202726.2998%203542.5941%202715.5998%203547.2941%20C%202709.0998%203550.1941%202701.9016%203553.8935%202700.8016%203554.3935%20C%202696.7016%203557.0935%202696.7009%203590.3931%202701.4009%203607.5931%20C%202705.5009%203624.1931%202705.5009%203631.8938%202701.4009%203631.8938%20C%202697.3009%203631.8938%202695.5%203627.1918%202680.7%203598.6918%20C%202677.2%203592.7918%202671.2003%203582.6941%202667.0003%203576.7941%20L%202659.3015%203565.4936%20L%202605.3003%203565.4936%20C%202556.0003%203565.4936%202550.6999%203564.8928%202547.0999%203561.3928%20C%202545.2999%203558.9928%202543.6003%203555.9927%202543.6003%203554.8927%20C%202543.6003%203553.7927%202540.1021%203547.7929%202535.3021%203541.1929%20C%202531.2021%203534.0929%202523.4009%203521.5925%202518.1009%203513.3925%20C%202513.4009%203504.9925%202506.1995%203493.1938%202502.6995%203487.2938%20C%202499.1995%203481.3938%202496.1994%203474.2943%202496.1994%203471.8943%20C%202496.1994%203469.4943%202502.0996%203461.1924%202509.1996%203453.4924%20C%202522.2996%203439.1924%202540.1019%203416.6922%202557.3019%203393.4922%20L%202565.0007%203382.8931%20L%202559.1%203369.7946%20C%202555.6%203362.0946%202545.3991%203343.6938%202536.5991%203328.8938%20C%202513.4991%203288.5938%202509.2995%203280.7928%202510.9995%203279.5928%20C%202512.7995%203277.1928%202529.4003%203296.1917%202543.6003%203318.6917%20C%202557.9003%203340.5917%202561.999%203344.2922%202569.699%203340.0922%20C%202575.599%203337.1922%202592.8002%203333.4935%202615.4002%203330.5935%20C%202633.8002%203328.7935%202637.3021%203326.4917%202633.8021%203318.6917%20C%202632.6021%203315.1917%202629.0995%203304.9922%202626.0995%203294.9922%20C%202615.3995%203257.5922%202613.0011%203249.2925%202604.8011%203231.5925%20C%202599.5011%203219.0925%202599.5011%203216.7943%202604.8011%203216.7943%20C%202610.1011%203216.7943%202631.5012%203242.9928%202656.4012%203274.9928%20C%202673.6012%203298.0928%202687.2987%203313.4942%202690.1987%203315.2942%20C%202692.5987%203316.4942%202702.0006%203310.5932%202751.9006%203274.2932%20C%202763.2006%203265.8932%202773.2021%203259.4931%202773.8021%203259.4931%20C%202775.0021%203259.4931%202776.2005%203257.6935%202776.7005%203255.9935%20C%202778.5005%203251.8935%202771.4003%203240.5929%202753.6003%203219.7929%20C%202743.0003%203207.2929%202740.5003%203202.5935%202745.3003%203202.5935%20z%20M%202316.588%203282.9184%20C%202319.5505%203282.9184%202326.9514%203289.4425%202338.8014%203302.4925%20C%202380.9014%203347.5925%202443.2011%203429.4933%202469.4011%203475.0933%20C%202475.3011%203485.0933%202482.4999%203496.3921%202485.3999%203501.1921%20C%202496.6999%203518.3921%202548.3021%203623.9921%202558.3021%203649.4921%20C%202560.1021%203654.7921%202564.8995%203667.2933%202568.9995%203676.7933%20C%202572.4995%203686.7933%202577.4001%203698.094%202578.5001%203702.894%20C%202580.3001%203707.594%202584.4007%203719.4914%202588.0007%203730.1914%20C%202601.0007%203766.9914%202602.8009%203774.5932%202601.0009%203777.0932%20C%202599.8009%203778.2932%202585.0003%203765.1918%202564.8003%203745.0918%20L%202531.0009%203711.2942%20L%202532.3017%203730.3937%20C%202533.5017%203740.9937%202535.2006%203764.1931%202536.4006%203782.5931%20C%202538.2006%203814.0931%202542.2992%203849.5936%202547.6992%203882.2936%20C%202549.4992%203889.9936%202550.5995%203897.0943%202550.5995%203898.2943%20C%202550.5995%203901.7943%202545.9001%203900.0932%202543.5001%203895.8932%20C%202542.3001%203893.4932%202538.8%203881.5934%202535.2%203869.2934%20C%202531.7%203856.7934%202525.6996%203837.7925%202522.0996%203826.4925%20C%202517.9996%203815.1925%202512.1017%203796.7924%202508.4017%203784.9924%20C%202504.9017%203773.0924%202500.7011%203760.5925%202498.9011%203756.4925%20C%202497.1011%203752.3925%202492.4021%203740.4913%202488.3021%203729.1913%20C%202480.5021%203708.4913%202477.6011%203702.9923%202474.0011%203702.9923%20C%202470.4011%203702.9923%202471.5999%203737.3926%202471.5999%203779.5926%20C%202470.9999%203828.8926%202469.7996%203856.0928%202468.6996%203856.0928%20C%202466.8996%203855.4928%202460.3021%203844.7927%202453.3021%203831.1927%20C%202442.0021%203808.5927%202427.7018%203783.6932%202393.3018%203727.3932%20C%202381.5018%203707.7932%202374.9004%203702.493%202377.9004%203714.393%20C%202379.1004%203717.893%202380.8013%203727.3914%202382.0013%203735.6914%20C%202383.2013%203744.0914%202384.4015%203751.6927%202384.9015%203752.8927%20C%202385.5015%203753.4927%202388.4004%203771.8934%202390.8004%203793.7934%20C%202393.7004%203815.1934%202396.7001%203838.1935%202398.0001%203845.3935%20C%202401.5001%203860.7935%202401.4994%203883.2938%202398.5994%203883.2938%20C%202395.6994%203883.2938%202395.7002%203879.7931%202394.4002%203875.5931%20C%202391.5002%203861.2931%202368.3011%203787.7932%202363.5011%203777.0932%20C%202361.7011%203773.5932%202360.6008%203768.6926%202360.6008%203767.5926%20C%202360.6008%203762.1926%202351.6997%203750.3932%202348.0997%203750.3932%20C%202344.4997%203750.3932%202336.8004%203753.2926%202329.1004%203757.4926%20C%202307.2004%203767.4926%202297.0998%203771.7936%202294.6998%203771.7936%20C%202292.2998%203771.7936%202290.5996%203774.1938%202288.1996%203776.4938%20C%202284.0996%203780.5938%202284.1002%203782.3927%202289.4002%203809.0927%20C%202294.1002%203835.1927%202294.1002%203849.3927%202289.4002%203844.0927%20C%202288.2002%203842.8927%202285.1987%203834.0934%202282.1987%203825.0934%20C%202279.2987%203816.2934%202274.5013%203804.8915%202271.5013%203800.1915%20C%202261.5013%203784.7915%202206.2%203757.3933%202165.9%203748.5933%20C%202160%203747.3933%202148.1013%203744.4925%202139.8013%203742.6925%20C%202131.0013%203740.2925%202121.401%203738.5923%202118.501%203737.9923%20C%202115.601%203737.9923%202110.7013%203735.0922%202108.5013%203731.4922%20C%202103.1013%203723.6922%202087.7998%203662.0916%202086.5998%203643.6916%20C%202086.5998%203635.9916%202087.2004%203635.2934%202104.4004%203627.0934%20C%202113.9004%203622.3934%202126.9003%203616.4932%202132.9003%203614.0932%20C%202138.8003%203611.6932%202146.5991%203608.7937%202150.6991%203606.9937%20C%202159.0991%203603.4937%202165.5014%203601.092%202180.4014%203595.092%20C%202213.0014%203582.592%202216.0006%203579.6938%202211.3006%203561.8938%20C%202207.8006%203545.8938%202206.0003%203530.9931%202208.4003%203527.4931%20C%202211.9003%203522.7931%202213.1001%203524.5927%202222.1001%203549.3927%20C%202226.2001%203561.2927%202230.8998%203574.3926%202232.0998%203577.8926%20C%202233.8998%203581.9926%202235.0001%203585.5918%202235.0001%203586.6918%20C%202235.0001%203590.1918%202242.8007%203605.693%202244.5007%203605.693%20C%202246.2007%203605.693%202260.502%203591.9931%202278.302%203575.3931%20L%202310.9009%203545.0933%20L%202309.0991%203529.692%20C%202307.8991%203514.292%202302.5011%203493.4925%202288.9011%203452.5925%20C%202282.4011%203431.1925%202280.099%203418.1918%202284.199%203418.1918%20C%202288.299%203418.1918%202292%203432.4922%202298.5%203449.6922%20C%202316.9%203495.9922%202318.0996%203498.3915%202324.0996%203503.6915%20L%202329.401%203509.0932%20L%202337.0998%203503.1924%20C%202341.1998%203499.6924%202345.5011%203496.5921%202346.0011%203496.5921%20C%202350.1011%203496.5921%202353.1021%203503.1933%202354.8021%203515.5933%20C%202357.2021%203535.7933%202363.1995%203560.593%202365.4995%203560.593%20C%202369.5995%203560.593%202370.801%203542.7942%202369.001%203501.2942%20C%202368.401%203477.5942%202366.1008%203451.4947%202364.3008%203440.7947%20C%202358.9008%203416.3947%202353.6004%203392.6935%202351.2004%203386.7935%20C%202350.0004%203383.8935%202347.1015%203374.893%202345.3015%203367.193%20C%202340.0015%203349.393%202328.7008%203319.0925%202321.0008%203302.4925%20C%202315.1008%203289.4425%202313.6255%203282.9184%202316.588%203282.9184%20z%20M%203772.8017%203294.8939%20C%203774.6017%203294.8939%203775.1991%203296.0932%203775.1991%203297.2932%20C%203775.1991%203298.4932%203774.0017%203299.6924%203772.8017%203299.6924%20C%203771.0017%203299.6924%203770.4006%203298.3932%203770.4006%203297.2932%20C%203770.4006%203296.0932%203771.0017%203294.8939%203772.8017%203294.8939%20z%20M%201099.2467%203310.0022%20C%201099.8264%203309.9742%201100.3508%203310.094%201100.8008%203310.3936%20C%201102.6008%203311.5936%201102.0006%203313.2937%201097.9006%203316.8937%20C%201088.3006%203323.9937%201085.4002%203322.1939%201093.1002%203313.2939%20C%201095.2752%203311.4939%201097.5076%203310.0865%201099.2467%203310.0022%20z%20M%201509.4929%203323.3503%20C%201509.6614%203323.3503%201509.7974%203323.3935%201509.9013%203323.4921%20C%201512.3013%203325.8921%201513.4012%203323.4943%201493.3012%203361.3943%20C%201474.3012%203398.7943%201424.5002%203502.5918%201414.5002%203528.6918%20C%201413.3002%203531.0918%201409.1996%203541.1923%201404.9996%203550.0923%20C%201400.8996%203559.4923%201397.9001%203567.8922%201397.9001%203568.4922%20C%201397.9001%203569.6922%201394.4007%203576.8923%201390.8007%203585.0923%20C%201387.3007%203593.4923%201382.3988%203604.0932%201380.6988%203609.4932%20C%201378.2988%203614.7932%201374.1008%203626.0933%201370.6008%203634.3933%20C%201367.1008%203642.7933%201364.7%203651.5926%201364.7%203653.3926%20C%201364.7%203655.1926%201362.9004%203659.2947%201361.2004%203661.7947%20C%201358.8004%203664.6947%201357.6989%203668.8913%201357.6989%203671.1913%20C%201357.6989%203673.4913%201356.5015%203677.0945%201355.3015%203678.2945%20C%201354.1015%203679.4945%201351.1%203687.7933%201348.1%203696.0933%20C%201345.2%203704.4933%201341.6005%203713.8931%201341.0005%203716.2931%20C%201336.9005%203725.7931%201319.101%203775.5935%201317.301%203782.7935%20C%201316.101%203786.8935%201312.5997%203795.8934%201310.1997%203802.9934%20C%201307.2997%203810.0934%201304.3002%203819.5937%201303.1002%203824.2937%20C%201301.9002%203828.9937%201298.9994%203838.592%201297.1994%203845.592%20C%201294.7994%203852.692%201290.5989%203868.1927%201287.6989%203879.9927%20C%201278.8989%203916.7927%201276.9996%203910.2934%201276.9996%203842.5934%20C%201276.9996%203774.8934%201275.8003%203781.4941%201274.6003%203780.2941%20C%201273.4003%203779.6941%201269.9009%203783.1924%201267.5009%203788.6924%20C%201264.6009%203793.9924%201261.6014%203798.193%201260.4014%203798.193%20C%201256.2014%203798.193%201256.8997%203790.3924%201265.0997%203753.6924%20C%201266.2997%203747.7924%201266.9003%203742.3928%201266.3003%203741.8928%20C%201265.7003%203741.2928%201259.2012%203744.2929%201252.0012%203748.3929%20C%201244.9012%203752.4929%201231.8001%203758.3933%201222.9001%203761.4933%20C%201214.1001%203764.3933%201201.6007%203769.193%201195.6007%203771.493%20C%201184.3007%203776.193%201170.0011%203791.693%201170.0011%203798.193%20C%201170.0011%203804.693%201168.1996%203804.093%201166.4996%203806.493%20C%201164.6996%203809.393%201161.8001%203817.193%201159.4001%203824.893%20L%201154.6999%203838.5928%20L%201116.2003%203838.5928%20C%201090.1003%203838.5928%201077.6988%203837.9916%201077.6988%203836.1916%20C%201076.9988%203834.1916%201080.7014%203825.292%201085.4014%203815.192%20C%201090.1014%203805.092%201095.9999%203792.0928%201098.4999%203786.0928%20C%201101.3999%203780.1928%201107.4009%203767.0942%201112.8009%203756.3942%20C%201118.2009%203745.6942%201122.3015%203736.7914%201122.3015%203735.6914%20C%201122.3015%203734.5914%201128.2%203723.1918%201135.4%203710.0918%20C%201142.5%203696.9918%201148.5005%203685.193%201148.5005%203683.993%20C%201148.5005%203682.793%201150.9019%203678.0937%201153.8019%203673.2937%20C%201165.1019%203656.0937%201171.6015%203644.2928%201179.4015%203630.4928%20C%201183.5015%203622.7928%201188.9014%203613.893%201191.3014%203610.293%20C%201193.1014%203607.393%201195.4009%203602.5942%201196.6009%203600.7942%20C%201197.2009%203598.3942%201201.9006%203590.7936%201206.6006%203582.9936%20C%201212.0006%203575.2936%201217.9016%203565.1926%201220.9016%203560.3926%20C%201223.3016%203555.6926%201233.9992%203538.4923%201244.5992%203522.4923%20C%201284.2992%203461.8923%201304.5996%203443.5917%201276.0996%203494.5917%20C%201236.2996%203563.9917%201187.7007%203660.6917%201173.5007%203698.0917%20C%201171.1007%203703.9917%201167.6019%203712.3919%201165.8019%203716.5919%20C%201162.9019%203724.2919%201161.7008%203736.1924%201163.4008%203736.1924%20C%201165.1008%203736.1924%201171.8002%203732.0939%201180.6002%203726.7939%20C%201189.4002%203721.3939%201198.4019%203716.0941%201200.8019%203714.8941%20C%201202.6019%203713.6941%201210.3001%203709.5943%201217.4001%203704.8943%20C%201234.6001%203694.7943%201258.2991%203675.7939%201273.0991%203660.4939%20C%201285.5991%203646.1939%201306.3001%203615.9914%201332.5001%203572.6914%20C%201377.5001%203496.6914%201395.4008%203470.0925%201461.8008%203381.6925%20C%201493.7523%203339.0589%201506.5803%203323.4136%201509.4929%203323.3503%20z%20M%201083.1666%203324.3184%20C%201083.476%203324.3044%201083.851%203324.3675%201084.301%203324.4923%20C%201085.501%203325.0923%201086.7002%203326.8938%201086.7002%203327.9938%20C%201086.7002%203329.0938%201085.501%203330.3931%201084.301%203330.3931%20C%201082.401%203330.4931%201081.9017%203328.6934%201081.9017%203326.8934%20C%201081.9017%203325.0934%201082.2385%203324.3606%201083.1666%203324.3184%20z%20M%201075.7174%203330.6407%20C%201078.7263%203330.7227%201069.319%203343.1132%201048.401%203365.2929%20C%201002.701%203413.9929%20951.69874%203479.7918%20920.19874%203529.5918%20C%20915.49874%203536.6918%20911.40213%203543.2928%20910.80213%203543.8928%20C%20909.00213%203545.6928%20891.20053%203572.3933%20887.00053%203580.0933%20C%20884.60053%203583.5933%20877.60049%203595.4933%20870.40049%203606.7933%20C%20863.30049%203618.0933%20854.40118%203631.6925%20851.40118%203637.6925%20C%20844.30118%203650.7925%20802.70121%203732.5924%20798.00121%203744.4924%20C%20795.60121%203749.7924%20790.89881%203760.4919%20786.69881%203768.1919%20C%20776.69881%203791.2919%20761.09919%203826.3929%20761.09919%203827.5929%20C%20761.09919%203828.7929%20758.70154%203834.0921%20755.80154%203840.0921%20C%20752.90154%203846.5921%20748.00037%203857.293%20745.10037%203864.493%20C%20734.40037%203888.193%20698.8004%203965.3936%20691.7004%203978.9936%20C%20688.2004%203986.6936%20685.10008%203994.3943%20685.10008%203996.7943%20C%20685.10008%203999.1943%20683.89894%204002.1927%20682.69894%204003.3927%20C%20680.89894%204005.7927%20673.90095%204022.9934%20662.50095%204054.3934%20C%20656.60095%204070.9934%20651.80167%204075.6931%20651.80167%204064.3931%20C%20651.80167%204053.0931%20666.09883%203999.6927%20676.19883%203971.1927%20C%20677.99883%203966.4927%20682.7%203952.1913%20686.9%203939.1913%20C%20691%203926.0913%20695.70162%203913.0914%20696.90162%203910.6914%20C%20701.60162%203898.8914%20712.30038%203870.9914%20723.00038%203840.6914%20C%20725.90038%203832.2914%20728.89983%203824.0927%20730.09983%203822.8927%20C%20731.29983%203821.6927%20732.50097%203819.3929%20732.50097%203817.4929%20C%20732.50097%203815.5929%20734.3006%203810.3924%20736.0006%203806.1924%20C%20743.1006%203792.5924%20737.80017%203793.7929%20722.90017%203809.1929%20C%20709.20017%203823.4929%20704.50021%203826.9931%20704.50021%203822.1931%20C%20704.50021%203817.3931%20708.59966%203805.593%20711.59966%203799.093%20C%20719.99966%203778.893%20722.89928%203755.1919%20715.09928%203768.1919%20C%20709.19928%203777.6919%20703.80104%203783.5933%20700.30104%203783.5933%20C%20696.80104%203783.5933%20697.4%203774.7926%20704.4%203757.4926%20C%20706.8%203751.5926%20713.19911%203735.5933%20718.69911%203721.8933%20C%20724.19911%203708.1933%20730.60048%203692.1939%20734.10048%203686.2939%20C%20737.00048%203680.3939%20743.59995%203666.6929%20749.49995%203655.3929%20C%20754.89995%203644.0929%20761.40095%203632.2929%20763.80095%203628.6929%20C%20766.20095%203625.7929%20768.50115%203621.5946%20768.50115%203620.2946%20C%20768.50115%203618.9946%20788.10052%203598.9929%20812.40052%203575.2929%20C%20836.70052%203552.1929%20885.90075%203504.6917%20922.10075%203469.6917%20C%20986.80075%203406.1917%201036.5996%203360.5945%201061.4996%203340.2945%20C%201069.4949%203333.7101%201074.1952%203330.5993%201075.7174%203330.6407%20z%20M%201761.1992%203416.3938%20C%201763.5992%203413.9938%201764.0994%203443.0934%201764.0994%203546.9934%20C%201764.0994%203650.8934%201765.9012%203714.2926%201776.0012%203779.5926%20C%201781.9012%203819.8926%201779.5009%203833.5937%201769.4009%203810.4937%20C%201767.0009%203804.5937%201763.5002%203796.1918%201761.7002%203792.0918%20C%201746.9002%203760.5918%201739.1994%203741.0938%201739.1994%203736.8938%20C%201739.1994%203732.6938%201736.8011%203730.3928%201734.5011%203728.0928%20C%201731.3678%203725.3595%201729.201%203725.3595%201728.001%203728.0928%20C%201727.401%203730.4928%201727.401%203739.3937%201728.001%203748.7937%20C%201731.501%203787.8937%201732.1002%203805.0921%201730.4002%203805.0921%20C%201728.7002%203805.0921%201724.5003%203797.3927%201720.3003%203787.8927%20C%201716.2003%203778.4927%201709.7001%203764.1942%201705.5001%203756.3942%20C%201702.0001%203747.9942%201699%203739.7923%201699%203737.9923%20C%201699%203736.1923%201696.6005%203732.5922%201693.7005%203731.4922%20C%201689.0005%203728.5922%201678.2993%203731.4926%201639.6993%203744.5926%20C%201630.7993%203747.4926%201614.6999%203752.2938%201604.0999%203755.2938%20C%201592.7999%203758.1938%201579.8007%203762.393%201575.0007%203764.093%20C%201565.5007%203767.593%201564.9%203769.9932%201559%203803.7932%20C%201553.7%203831.6932%201549.5013%203825.193%201549.5013%203790.793%20C%201549.5013%203756.393%201548.9012%203766.9946%201543.0012%203765.7946%20C%201535.3012%203763.3946%201485.5012%203771.1921%201444.5012%203781.1921%20C%201415.4012%203788.2921%201412.5003%203787.6926%201401.7003%203775.8926%20C%201361.4003%203730.1926%201363.8004%203733.0944%201364.9004%203724.2944%20C%201365.5004%203719.5944%201366.7%203712.9931%201368.4%203708.8931%20C%201369.6%203704.7931%201372.5008%203696.3938%201374.3008%203689.8938%20C%201376.1008%203683.2938%201381.4005%203667.2944%201386.1005%203654.2944%20C%201390.8005%203641.1944%201397.4021%203623.9941%201399.8021%203616.3941%20C%201402.7021%203608.6941%201406.3003%203600.3929%201408.1003%203597.3929%20C%201409.9003%203594.9929%201411.5999%203590.8929%201411.5999%203589.0929%20C%201411.5999%203587.2929%201412.7995%203583.6935%201415.0995%203581.9935%20C%201419.7995%203577.8935%201442.4015%203587.8925%201483.3015%203610.9925%20C%201514.2015%203628.7925%201558.0003%203647.8926%201561.0003%203644.1926%20C%201561.6003%203643.5926%201565.7014%203628.7918%201569.8014%203611.5918%20C%201574.0014%203594.3918%201578.6006%203575.9917%201580.5006%203570.0917%20C%201582.9006%203564.1917%201585.8001%203552.8916%201587.6001%203545.1916%20C%201592.3001%203527.3916%201611.3%203462.6934%201616.1%203450.2934%20C%201619.6%203440.2934%201623.2002%203438.3938%201624.5002%203446.7938%20C%201624.5002%203449.1938%201621.0009%203466.9921%201615.6009%203486.4921%20C%201610.9009%203505.4921%201603.8017%203532.1916%201601.3017%203545.1916%20C%201598.4017%203558.1916%201594.7009%203572.4927%201593.5009%203576.0927%20C%201592.3009%203580.1927%201591.6991%203586.0931%201591.6991%203589.1931%20C%201591.6991%203592.2931%201589.8994%203600.9937%201588.1994%203608.7937%20C%201582.4994%203633.6937%201579.6013%203655.5932%201580.8013%203657.3932%20C%201581.4013%203657.9932%201587.901%203656.7921%201594.501%203654.9921%20C%201601.701%203653.1921%201614.1009%203649.6933%201623.0009%203647.2933%20C%201653.3009%203639.5933%201657.4011%203638.4935%201672.8011%203633.5935%20C%201691.2011%203626.9935%201696.502%203622.2925%201701.802%203602.6925%20C%201709.602%203576.5925%201724.9012%203529.1919%201730.9012%203513.0919%20C%201734.4012%203504.6919%201738.0015%203494.6928%201739.3015%203490.4928%20C%201740.5015%203486.3928%201743.4016%203475.6933%201745.8016%203466.7933%20C%201748.7016%203457.9933%201752.3007%203443.0925%201754.6007%203434.1925%20C%201756.4007%203425.7925%201759.2992%203417.5938%201761.1992%203416.3938%20z%20M%201626.9997%203422.9922%20C%201628.1997%203422.9922%201629.9005%203424.1934%201631.1005%203425.3934%20C%201632.9005%203428.2934%201628.7003%203435.4936%201626.4003%203433.7936%20C%201624.0003%203430.7936%201624.5997%203422.9922%201626.9997%203422.9922%20z%20M%201087.897%203437.7621%20C%201087.9413%203437.7609%201087.985%203437.7609%201088.0275%203437.7659%20C%201088.9178%203437.8229%201089.4001%203438.441%201089.4001%203439.6925%20C%201089.4001%203448.5925%201070.9996%203469.9943%201059.6996%203484.7943%20C%201057.2996%203488.2943%201046.7001%203504.3924%201036.0001%203521.5924%20C%201024.7001%203538.7924%201013.5001%203555.3926%201011.1001%203559.4926%20C%20999.80014%203575.4926%20990.40049%203590.3927%20989.20049%203594.4927%20C%20986.80049%203599.7927%20991.60166%203603.2937%20999.90166%203603.2937%20C%201008.2016%203603.2937%201011.7016%203605.6916%201018.3016%203608.6916%20C%201032.0016%203614.5916%201033.0991%203613.9937%201045.5991%203594.9937%20C%201050.2991%203588.4937%201059.3008%203575.3938%201065.8008%203566.4938%20C%201083.0008%203541.5938%201090.1007%203532.0923%201094.3007%203526.1923%20C%201101.4007%203516.1923%201146.5004%203457.3929%201153.1004%203449.0929%20C%201160.2004%203441.2929%201166.8007%203440.6935%201161.5007%203448.4935%20C%201148.4007%203468.0935%201097.401%203551.0925%201088.001%203567.6925%20C%201084.501%203573.5925%201080.9008%203579.5929%201079.6008%203580.7929%20C%201077.2008%203584.2929%201049.301%203634.1934%201049.301%203635.3934%20C%201049.301%203635.3934%201044.6004%203643.7928%201039.8004%203652.5928%20C%201030.3004%203667.9928%201027.899%203676.9938%201032.699%203676.9938%20C%201037.499%203676.9938%201040.4%203674.593%201047%203671.093%20C%201057.6%203666.393%201064.2009%203665.1942%201089.8009%203663.3942%20L%201120.7001%203662.1917%20L%201136.6989%203636.5921%20C%201144.9989%203622.2921%201153.3008%203610.992%201155.1008%203611.692%20C%201158.0008%203612.292%201156.3016%203621.6938%201150.9016%203631.8938%20C%201146.8016%203640.2938%201123.7013%203688.1931%201113.0013%203712.5931%20C%201109.5013%203719.6931%201103.6011%203732.793%201100.0011%203741.093%20C%201095.8011%203749.493%201088.7004%203765.9929%201084.0004%203777.8929%20C%201079.3004%203789.7929%201073.8999%203801.6936%201072.6999%203803.9936%20C%201069.7999%203809.3936%201059.5998%203836.5938%201056.0998%203847.3938%20C%201054.8998%203851.4938%201053.2015%203855.793%201051.4015%203856.193%20C%201050.2015%203856.793%201049.5997%203859.6931%201049.5997%203862.6931%20C%201049.5997%203865.6931%201046.1007%203876.3921%201041.8007%203887.0921%20C%201035.934%203902.4921%201029.4002%203919.4929%201022.2002%203938.0929%20C%201009.7002%203971.8929%201005.6002%203969.5921%201012.1002%203932.1921%20C%201018.3002%203894.0921%201022.5015%203860.8924%201021.9015%203854.9924%20C%201021.3015%203852.0924%201019.5006%203849.0923%201017.8006%203848.4923%20C%201013.6006%203847.2923%20994.70059%203868.0938%20982.80059%203886.9938%20C%20968.00059%203911.3938%20966.20128%203908.8939%20963.80128%203866.7939%20C%20962.60128%203848.9939%20960.8992%203836.4913%20959.0992%203834.1913%20C%20956.1992%203830.6913%20955.60049%203830.6928%20949.60049%203837.6928%20C%20946.70049%203841.7928%20942.50026%203845.3935%20941.20026%203845.3935%20C%20937.70026%203845.3935%20938.79951%203828.7941%20943.59951%203809.7941%20C%20952.49951%203776.5941%20952.50198%203755.1935%20944.80198%203765.2935%20C%20935.40198%203776.5935%20892.60196%203867.2926%20874.80196%203913.0926%20C%20871.30196%203923.7926%20865.9991%203935.6945%20864.1991%203939.7945%20C%20862.3991%203943.8945%20861.30071%203949.7924%20861.30071%203951.6924%20C%20861.30071%203953.5924%20859.50109%203958.1935%20857.80109%203960.4935%20C%20855.40109%203963.3935%20854.30146%203966.9945%20854.30146%203969.2945%20C%20854.30146%203971.5945%20852.50184%203976.9925%20850.80184%203981.1925%20C%20849.00184%203985.2925%20846.1005%203992.9938%20843.7005%203998.3938%20C%20839.0005%204011.3938%20814.00003%204097.4926%20814.00003%204100.9926%20C%20814.00003%204104.4926%20809.3016%204106.8945%20807.4016%204102.7945%20C%20805.6016%204097.3945%20817.40044%204043.3917%20831.70044%203993.6917%20C%20833.50044%203987.1917%20835.79998%203978.2937%20836.99998%203973.4937%20C%20839.89998%203963.3937%20853.60051%203918.292%20856.60051%203908.192%20C%20857.80051%203904.092%20861.29997%203893.893%20863.69997%203885.693%20C%20874.99997%203851.893%20880.90136%203836.3937%20887.40136%203823.3937%20C%20895.20136%203809.0937%20893.30021%203802.6927%20885.00021%203814.5927%20C%20882.10021%203818.0927%20880.3019%203822.2937%20880.3019%203823.3937%20C%20880.3019%203828.0937%20869.60047%203828.794%20840.00047%203826.294%20C%20823.40047%203825.094%20803.7992%203823.8937%20796.0992%203823.3937%20C%20782.9992%203822.7937%20781.80198%203822.1923%20781.80198%203818.0923%20C%20782.40198%203810.9923%20791.29997%203786.5943%20801.99997%203762.8943%20C%20805.49997%203754.4943%20809.09942%203746.893%20809.09942%203745.693%20C%20809.09942%203744.493%20809.70122%203741.5929%20810.90122%203739.1929%20C%20812.10122%203736.7929%20815.60002%203730.3928%20818.60002%203724.3928%20C%20821.50002%203718.4928%20824.49947%203711.8918%20825.69947%203710.0918%20C%20838.19947%203683.3918%20854.80051%203648.9925%20856.60051%203645.9925%20C%20857.80051%203644.1925%20861.3014%203637.5915%20864.4014%203631.6915%20C%20867.3014%203625.7915%20870.30085%203619.8913%20871.50085%203618.6913%20C%20872.10085%203617.4913%20878.09939%203609.1926%20884.59939%203600.8926%20L%20895.8999%203585.4931%20L%20916.09978%203585.4931%20C%20926.69978%203586.0931%20942.69913%203586.693%20951.69913%203587.293%20L%20967.10049%203589.0929%20L%20980.80215%203568.3939%20C%201001.0021%203538.0939%201015.201%203518.5932%201031.801%203498.9932%20C%201033.001%203497.1932%201038.2996%203490.1919%201043.0996%203483.5919%20C%201061.6258%203458.4673%201081.9432%203438.0676%201087.7628%203437.7659%20C%201087.8088%203437.7659%201087.8528%203437.7634%201087.897%203437.7621%20z%20M%202016.199%203491.7936%20C%202017.999%203491.7936%202019.1017%203494.1914%202020.3017%203497.1914%20C%202022.1017%203504.2914%202032.8005%203540.4936%202036.3005%203553.4936%20C%202038.1005%203559.3936%202041.6012%203570.6936%202044.0012%203578.3936%20C%202045.8012%203586.0936%202048.7001%203594.9935%202049.9001%203598.5935%20C%202051.1001%203601.4935%202053.4009%203608.693%202054.0009%203613.993%20C%202055.2009%203619.293%202058.7004%203632.3916%202061.1004%203643.6916%20C%202071.1004%203683.3916%202074.2%203695.8925%202086.7%203756.4925%20C%202089.1%203767.0925%202090.7996%203783.1931%202091.9996%203792.6931%20C%202092.5996%203802.1931%202092.0009%203809.8925%202090.8009%203809.8925%20C%202089.6009%203809.8925%202083.1007%203799.2917%202076.0007%203785.5917%20C%202060.0007%203753.5917%202051.1003%203739.8922%202044.5003%203735.1922%20C%202036.8003%203730.4922%201962.0005%203726.3935%201909.2005%203727.4935%20C%201863.0005%203728.6935%201864.7004%203729.2932%201857.6004%203714.4932%20C%201855.8004%203710.2932%201852.3016%203706.693%201849.9016%203706.093%20C%201846.4016%203705.493%201845.7996%203708.4934%201845.1996%203733.8934%20C%201844.5996%203750.4934%201843.4012%203762.3933%201842.3012%203762.3933%20C%201840.5012%203762.9933%201837.6003%203754.6933%201834.5003%203743.9933%20C%201831.6003%203733.8933%201826.2011%203716.6937%201822.0011%203705.4937%20C%201817.9011%203694.1937%201812.6%203678.1943%201809.5%203669.8943%20C%201807.1%203661.5943%201803.6006%203652.6938%201802.4006%203650.2938%20C%201794.1006%203634.2938%201786.4003%203570.893%201789.4003%203547.693%20L%201791.2002%203536.3925%20L%201818.0004%203538.0922%20C%201844.1004%203539.2922%201855.4004%203540.4921%201914.7004%203548.1921%20C%201950.9004%203552.2921%201964.4993%203554.7944%201990.5993%203561.2944%20C%202009.9993%203565.6277%202019.1006%203558.8927%202017.9006%203541.0927%20C%202017.3006%203529.2927%202015.5003%203513.2933%202015.0003%203505.4933%20C%202013.8003%203496.5933%202014.399%203491.7936%202016.199%203491.7936%20z%20M%201166.0005%203591.5924%20C%201167.8005%203591.5924%201168.9016%203592.7935%201168.4016%203593.9935%20C%201167.2016%203595.1935%201165.5007%203596.3928%201164.3007%203596.3928%20C%201163.1007%203596.3928%201162.5008%203595.1935%201162.5008%203593.9935%20C%201162.5008%203592.7935%201163.6005%203591.5924%201166.0005%203591.5924%20z%20M%201160.0997%203601.093%20C%201161.2997%203601.093%201162.5008%203602.7926%201162.5008%203604.5926%20C%201162.5008%203608.0926%201159.6001%203609.2937%201156.6001%203606.9937%20C%201154.8001%203604.5937%201157.1997%203601.093%201160.0997%203601.093%20z%20M%202996.912%203612.989%20C%202998.0734%203613.005%202999.1998%203614.7487%202999.1998%203616.4924%20C%202999.1998%203619.9924%202996.3009%203621.1936%202993.3009%203618.8936%20C%202991.5009%203616.4936%202993.9005%203612.9928%202996.8005%203612.9928%20L%202996.912%203612.9928%20L%202996.912%203612.989%20z%20M%202827.6294%203639.534%20C%202828.6828%203639.499%202829.7559%203640.0425%202830.5996%203641.3925%20C%202831.7996%203643.1925%202832.5021%203646.1933%202831.8021%203647.2933%20C%202830.6021%203651.3933%202825.8995%203651.3933%202824.0995%203647.2933%20C%202822.3745%203643.4839%202824.9375%203639.6222%202827.6294%203639.534%20z%20M%204254.4999%203783.7937%20C%204255.5999%203783.7937%204256.8009%203786.6926%204256.8009%203789.6926%20C%204256.8009%203796.1926%204256.2013%203796.8934%204253.3013%203793.7934%20C%204250.9013%203791.3934%204251.4999%203783.7937%204254.4999%203783.7937%20z%20M%204261.1797%203800.6641%20C%204262.1159%203800.6641%204262.9318%203801.443%204264.0005%203802.793%20C%204265.2005%203804.493%204266.3015%203806.8925%204266.3015%203808.0925%20C%204266.3015%203810.9925%204259.2002%203810.4932%204257.4002%203807.4932%20C%204256.8002%203805.6932%204257.4008%203803.3918%204258.6008%203802.1918%20C%204259.6508%203801.1418%204260.4515%203800.6661%204261.1797%203800.6641%20z%20M%201816.4009%203848.6057%20C%201817.2103%203848.5777%201817.8873%203849.2253%201818.5998%203850.2941%20C%201819.1998%203852.0941%201819.2004%203854.392%201818.0004%203855.692%20C%201816.2004%203856.692%201815.0015%203856.6924%201813.9015%203854.9924%20C%201812.7015%203853.1924%201812.7008%203851.4929%201814.5008%203849.6929%20C%201815.2321%203848.9617%201815.8471%203848.6252%201816.4009%203848.6057%20z%20M%201819.8873%203866.9395%20L%201819.8873%203866.9433%20C%201819.9343%203866.9433%201819.9796%203866.9441%201820.0272%203866.9433%20C%201821.21%203867.0203%201822.6432%203868.3643%201823.9995%203870.9893%20C%201826.3995%203875.6893%201838.8015%203917.8882%201838.8015%203921.9882%20C%201838.8015%203926.0882%201839.9999%203927.8904%201841.6999%203931.3904%20C%201843.4999%203935.4904%201845.8001%203942.0883%201846.4001%203945.0883%20C%201847.6001%203950.9883%201853.501%203968.8891%201868.901%204012.6891%20C%201873.001%204025.7891%201877.3015%204039.3896%201878.4015%204042.3896%20C%201879.0015%204045.8896%201880.8007%204050.7888%201882.6007%204053.0888%20C%201884.4007%204055.4888%201886.1003%204059.6899%201886.1003%204061.8899%20C%201886.1003%204064.0899%201887.9%204070.2884%201889.6%204074.9884%20C%201896.2%204089.7884%201899.1017%204096.8889%201909.8017%204123.0889%20C%201915.1017%204136.7889%201925.2007%204160.4902%201932.3007%204175.2902%20C%201939.4007%204190.6902%201945.4011%204203.7892%201945.4011%204204.2892%20C%201945.4011%204207.7892%201981.0004%204277.1886%201999.4004%204309.8886%20C%202010.0004%204328.8886%202019.0009%204344.8891%202019.0009%204346.0891%20C%202019.0009%204347.2891%202020.2012%204349.5887%202021.9012%204351.3887%20C%202023.7012%204353.1887%202029.0011%204361.3905%202033.8011%204369.7905%20C%202048.1011%204394.6905%202061.102%204416.0884%202062.802%204418.4884%20C%202070.602%204427.2884%202080.5995%204446.2888%202079.9995%204449.9888%20C%202079.3995%204452.8888%202075.8994%204454.6896%202065.1994%204455.8896%20C%202056.8994%204456.4896%202043.9008%204458.2885%202035.5008%204459.9885%20C%202011.2008%204463.4885%202005.3001%204462.8883%202001.1001%204457.0883%20C%201990.4001%204440.4883%201956.7007%204372.8888%201940.6007%204336.6888%20C%201936.5007%204327.1888%201931.1014%204315.9906%201929.9014%204311.7906%20C%201928.1014%204307.6906%201923.4004%204295.1907%201919.3004%204283.2907%20C%201915.2004%204271.3907%201910.4017%204259.4881%201909.8017%204257.1881%20C%201903.9017%204243.4881%201885.5004%204184.7888%201876.0004%204151.5888%20C%201874.8004%204146.8888%201870.6994%204131.9887%201867.1994%204118.3887%20C%201863.0994%204104.0887%201860.0999%204091.0888%201860.0999%204088.0888%20C%201860.0999%204085.0888%201858.3003%204079.1906%201856.6003%204073.2906%20C%201853.1003%204061.3906%201840.0004%204006.29%201836.4004%203985.49%20C%201835.2004%203978.29%201831.701%203960.5891%201829.301%203946.3891%20C%201821.601%203904.2891%201817.4011%203878.7895%201817.4011%203872.8895%20C%201817.4011%203868.9661%201818.4399%203866.9704%201819.8873%203866.9395%20z%20M%204194.4807%203939.0779%20C%204194.6693%203939.0779%204194.8759%203939.1161%204195.1009%203939.1913%20C%204196.3009%203939.7913%204197.5001%203942.1934%204197.5001%203943.8934%20C%204197.5001%203945.6934%204196.3009%203947.393%204195.1009%203947.393%20C%204193.3009%203947.393%204192.6997%203944.9928%204192.6997%203942.6928%20C%204192.6997%203940.6803%204193.16%203939.0519%204194.4807%203939.0779%20z%20M%204140.6005%203983.0926%20C%204141.8005%203983.0926%204142.9998%203985.3947%204142.9998%203987.7947%20C%204142.9998%203990.1947%204141.8005%203992.493%204140.6005%203992.493%20C%204138.8005%203992.493%204138.1994%203990.0947%204138.1994%203987.7947%20C%204138.1994%203985.4947%204138.8005%203983.0926%204140.6005%203983.0926%20z%20M%204541.59%204237.3305%20C%204543.1613%204237.2445%204545.0441%204241.0283%204545.7003%204248.1923%20C%204546.3003%204257.6923%204544.6008%204260.6924%204540.4008%204256.4924%20C%204539.8008%204255.8924%204539.2002%204251.0931%204539.2002%204245.7931%20C%204539.2002%204240.129%204540.2882%204237.4014%204541.59%204237.3305%20z%20M%204548.7802%204273.5008%20C%204551.4405%204273.6108%204553.8598%204283.4655%204552.2004%204286.692%20C%204551.0004%204287.892%204549.2996%204289.0931%204548.0996%204289.0931%20C%204545.0996%204289.1931%204545.0996%204275.4918%204548.0996%204273.6918%20C%204548.3262%204273.5512%204548.5548%204273.4915%204548.7802%204273.5008%20z%20M%201332.6324%204292.0407%20C%201332.8495%204292.0307%201333.0767%204292.0796%201333.3017%204292.1919%20C%201334.5017%204292.6919%201335.6991%204293.8922%201335.6991%204295.0922%20C%201335.6991%204296.2922%201334.5017%204297.9925%201333.3017%204297.9925%20C%201332.1017%204298.5925%201330.9006%204297.3922%201330.9006%204295.0922%20C%201330.9006%204293.2235%201331.6917%204292.0816%201332.6324%204292.0407%20z%20M%201336.8883%204301.0724%20C%201337.0711%204301.0717%201337.2759%204301.0913%201337.5009%204301.0913%20C%201339.9009%204301.0913%201347.5006%204309.4925%201347.5006%204311.7925%20C%201347.5006%204314.0925%201351.0008%204320.0919%201355.9008%204327.1919%20C%201360.0008%204333.7919%201364.3011%204339.6924%201364.3011%204340.2924%20C%201364.3011%204341.4924%201392.1%204383.0937%201405.2%204400.7937%20C%201443.7%204455.3937%201529.2015%204538.3927%201570.8015%204561.4927%20C%201585.6015%204570.2927%201596.9004%204570.9917%201611.7004%204565.5917%20C%201620.5004%204562.6917%201637.8016%204557.8915%201657.4016%204552.5915%20C%201663.3016%204550.7915%201680.5005%204546.6935%201741.6005%204532.3935%20C%201785.4005%204521.7935%201789.0007%204521.0924%201791.4007%204523.5924%20C%201793.2007%204525.3924%201790.2004%204529.491%201783.0004%204536.691%20C%201770.0004%204548.491%201743.3009%204578.7925%201732.6009%204593.5925%20C%201715.4009%204617.2925%201699.999%204657.0924%201707.699%204657.0924%20C%201715.399%204657.0924%201716.5003%204654.1929%201724.9003%204649.9929%20C%201733.3003%204645.8929%201742.1015%204642.8935%201743.9015%204642.8935%20C%201748.6015%204642.8935%201775.4004%204628.092%201783.0004%204620.992%20C%201785.9004%204618.592%201792.5006%204613.8927%201797.8006%204610.2927%20C%201803.1006%204606.7927%201814.4019%204598.9914%201823.3019%204593.0914%20C%201848.9019%204575.8914%201852.4002%204573.493%201866.7002%204565.293%20C%201902.3002%204545.093%201951.4992%204521.9929%201959.1992%204521.9929%20C%201966.8992%204521.9929%201965.0994%204520.1933%201967.5994%204518.4933%20C%201970.4994%204516.6933%201975.2999%204514.9918%201978.8999%204514.9918%20C%201982.4999%204514.9918%201986.0006%204513.7919%201986.6006%204513.1919%20C%201987.8006%204511.9919%201991.2993%204510.2923%201996.0993%204509.6923%20C%202005.5993%204507.8923%202034.6001%204497.8932%202053.6001%204488.9932%20C%202061.3001%204485.4932%202074.3%204481.1927%202082.1%204479.4927%20C%202101.7%204475.9927%202098.0989%204472.3924%202149.6989%204542.8924%20C%202155.5989%204550.6924%202161.4996%204555.9915%202165.6996%204557.1915%20C%202169.1996%204557.7915%202196.599%204557.1922%202226.199%204555.3934%20C%202256.499%204553.5934%202308.0997%204551.8914%202340.6997%204550.6914%20C%202401.2997%204549.4914%202529.4016%204551.291%202542.4016%204554.191%20C%202547.8016%204555.391%202550.8008%204554.7926%202554.9008%204551.2926%20C%202560.8008%204547.1926%202560.8009%204545.994%202561.4009%204490.294%20C%202562.0009%204458.794%202563.202%204431.4925%202563.802%204429.6925%20C%202565.602%204424.3925%202570.9013%204435.593%202574.5013%204451.093%20C%202575.7013%204458.193%202578.6002%204469.493%202580.4002%204475.993%20C%202589.9002%204507.493%202594.7002%204527.5923%202597.0002%204540.0923%20C%202598.8002%204554.3923%202605.8001%204559.6927%202625.5001%204561.4927%20C%202654.0001%204564.3927%202711.5009%204572.7927%202746.5009%204579.8927%20C%202770.8009%204584.5927%202796.2995%204592.3927%202801.0995%204596.4927%20C%202802.8995%204597.6927%202805.2003%204605.2928%202807.0003%204613.0928%20C%202811.1003%204633.7928%202812.9021%204912.1928%202808.8021%204956.5928%20C%202807.6021%204974.3928%202805.2994%204999.3937%202804.6994%205012.2937%20C%202802.2994%205041.3937%202795.2001%205101.2923%202794.0001%205103.6923%20C%202792.8001%205106.0923%202791.6005%205116.1924%202790.5005%205128.5924%20C%202787.6005%205153.4924%202784%205180.193%202777.4%205216.393%20C%202775%205228.293%202772.7012%205244.891%202771.5012%205253.191%20C%202770.3012%205261.591%202768.001%205273.8922%202766.801%205280.4922%20C%202765.601%205286.9922%202762.7002%205302.3929%202760.9002%205314.8929%20C%202758.5002%205327.3929%202754.9995%205343.8941%202753.1995%205352.2941%20C%202751.3995%205360.6941%202750.3011%205369.4931%202750.3011%205372.9931%20C%202750.3011%205376.4931%202749.1%205383.6919%202747.9%205388.9919%20C%202746.7%205394.2919%202744.3998%205404.9921%202743.1998%205412.0921%20C%202741.3998%205425.0921%202733.7003%205462.4936%202727.8003%205493.8936%20C%202725.4003%205502.7936%202722.499%205518.8924%202720.699%205528.2924%20C%202718.899%205538.3924%202715.3995%205554.3923%202713.5995%205565.0923%20C%202711.7995%205575.7923%202709.5012%205586.9911%202708.9012%205591.1911%20C%202706.5012%205609.5911%202702.301%205632.092%202700.501%205638.592%20C%202699.301%205642.692%202696.4002%205656.393%202694.6002%205669.493%20C%202690.5002%205694.493%202685.1004%205722.8927%202680.9004%205742.9927%20C%202679.7004%205749.5927%202677.4002%205761.3914%202676.2002%205769.0914%20C%202673.3002%205789.2914%202667.7992%205824.793%202663.6992%205850.893%20C%202661.2992%205863.393%202658.3991%205881.1925%202657.1991%205891.1925%20C%202655.9991%205900.6925%202654.2994%205909.5931%202653.6994%205910.7931%20C%202653.0994%205911.9931%202651.2998%205920.7929%202650.1998%205930.9929%20C%202647.7998%205955.9929%202641.4005%205997.9922%202639.5005%206003.3922%20C%202638.3005%206007.4922%202637.7017%206014.0933%202631.8017%206069.2933%20C%202630.6017%206081.0933%202628.2996%206097.0926%202627.0996%206104.8926%20C%202625.8996%206111.9926%202622.9989%206132.6929%202621.1989%206151.0929%20C%202618.7989%206169.4929%202615.9001%206197.9916%202613.5001%206213.9916%20C%202611.1001%206235.8916%202609.9998%206268.5928%202610.5998%206337.9928%20C%202610.5998%206439.4928%202610.6008%206445.3925%202624.9008%206516.4925%20C%202628.4008%206536.0925%202630.8003%206554.3933%202630.2003%206557.3933%20C%202629.6003%206559.7933%202611.2015%206578.0918%202589.3015%206597.1918%20C%202568.0015%206616.7918%202539.9989%206642.1921%202528.1989%206653.4921%20C%202516.3989%206664.7921%202505.0995%206674.1911%202502.6995%206674.1911%20C%202500.2995%206674.1911%202494.3008%206665.3924%202484.9008%206646.2924%20C%202457.0008%206591.6924%202428.002%206545.4926%202388.802%206492.5926%20C%202343.102%206431.5926%202295.1007%206376.3919%202266.6007%206353.1919%20C%202217.9007%206313.4919%202191.9007%206305.6923%202134.9007%206314.6923%20C%202123.1007%206316.4923%202101.099%206319.3936%202086.199%206321.7936%20C%202070.499%206323.7936%202048.0001%206327.2916%202036.1001%206329.0916%20C%202023.6001%206331.4916%202006.3998%206333.7924%201998.1998%206334.9924%20C%201989.3998%206336.1924%201971.6003%206338.4931%201957.9003%206340.8931%20C%201910.4003%206347.9931%201894.5%206349.6924%201866.6%206351.5924%20C%201850.6%206352.7924%201826.2995%206355.0926%201811.9995%206356.2926%20C%201765.0995%206360.4926%201704.1009%206358.6917%201658.9009%206352.1917%20C%201642.9009%206349.7917%201606.7003%206337.394%201596.0003%206330.294%20C%201591.9003%206327.894%201584.7008%206323.793%201580.6008%206321.493%20C%201565.2008%206312.693%201533.7004%206281.193%201519.6004%206259.793%20C%201505.3004%206238.493%201490.5012%206214.0931%201490.5012%206212.8931%20C%201490.5012%206211.6931%201487.0017%206206.2927%201483.4017%206199.7927%20C%201479.3017%206193.2927%201469.1002%206176.0931%201461.5002%206161.2931%20C%201453.2002%206146.4931%201441.3004%206125.0926%201434.9004%206113.1926%20C%201348.3004%205956.8926%201322.1011%205906.4932%201275.9011%205806.7932%20C%201259.9011%205771.7932%201240.9007%205723.6936%201236.1007%205704.7936%20C%201234.9007%205700.6936%201232.6005%205694.7926%201231.4005%205690.4926%20C%201227.3005%205680.9926%201219.5995%205654.8934%201217.0995%205642.9934%20C%201215.8995%205637.6934%201212.3993%205623.9924%201208.6993%205612.0924%20C%201205.7993%205600.1924%201201.6001%205581.1934%201199.9001%205569.2934%20C%201197.5001%205557.4934%201194.6006%205540.2931%201192.8006%205531.3931%20C%201188.7006%205509.4931%201188.7006%205375.3924%201192.8006%205348.6924%20C%201197.5006%205315.4924%201201.1998%205287.5931%201201.5998%205267.9931%20C%201202.7998%205247.7931%201206.2993%205240.093%201208.6993%205251.393%20C%201217.0993%205292.893%201225.3017%205311.9926%201244.9017%205338.6926%20C%201258.6017%205357.6926%201288.2%205387.8932%201313.1%205409.8932%20C%201338%205431.1932%201352.1999%205450.192%201358.1999%205470.992%20C%201365.8999%205496.592%201361.7002%205525.5916%201348.2002%205544.4916%20C%201317.9002%205586.5916%201314.4015%205595.4931%201320.3015%205619.7931%20C%201322.1015%205628.6931%201325.0004%205638.1921%201326.2004%205640.4921%20C%201327.4004%205642.8921%201330.3017%205651.1927%201333.3017%205658.2927%20C%201342.2017%205679.5927%201350.4994%205693.2919%201373.5994%205724.1919%20C%201390.7994%205747.2919%201394.9012%205754.4923%201392.0012%205755.6923%20C%201387.9012%205758.5923%201380.7%205756.2934%201373%205749.7934%20C%201370.1%205746.2934%201366.5012%205743.8926%201365.3012%205743.8926%20C%201362.4012%205743.8926%201364.1009%205757.5928%201368.8009%205766.9928%20C%201373.5009%205777.6928%201383.1%205815.6931%201383.1%205826.9931%20C%201383.1%205838.2931%201402.7%205868.4937%201434.7%205896.3937%20C%201447.8%205907.6937%201459.1015%205917.0928%201460.3015%205917.0928%20C%201461.5015%205917.0928%201465.6021%205919.9922%201469.8021%205924.1922%20C%201478.6021%205931.8922%201485.2001%205932.9918%201490.0001%205927.6918%20C%201493.5001%205922.9918%201488.2%205913.9935%201475.2%205906.3935%20C%201470.5%205902.8935%201466.4008%205899.7926%201466.4008%205898.5926%20C%201466.4008%205896.7926%201478.2015%205893.2922%201500.8015%205889.1922%20C%201510.8015%205886.7922%201515.0992%205885.0915%201541.0992%205873.1915%20C%201566.0992%205861.8915%201572.0004%205851.8924%201550.0004%205858.8924%20C%201522.1004%205867.6924%201501.9002%205870.1921%201471.6002%205868.8921%20C%201439.0002%205868.2921%201433.0994%205865.992%201420.5994%205854.092%20C%201410.5994%205844.592%201404.6006%205830.9939%201404.6006%205817.2939%20C%201404.6006%205803.5939%201405.2005%205804.1914%201416.5005%205791.1914%20C%201430.2005%205774.5914%201438.3997%205770.4919%201463.9997%205767.4919%20C%201473.3997%205766.2919%201490.1015%205763.3925%201500.8015%205760.3925%20C%201516.8015%205756.2925%201524.4998%205755.6935%201550.5998%205756.2935%20C%201578.4998%205757.4935%201590.4015%205758.6927%201640.8015%205768.7927%20C%201659.8015%205772.2927%201681.7003%205778.1913%201683.5003%205780.0913%20C%201686.4003%205782.9913%201682.3002%205788.8924%201677.0002%205788.8924%20C%201664.5002%205788.8924%201625.4002%205809.093%201625.4002%205814.993%20C%201625.4002%205820.893%201627.7992%205817.8919%201646.0992%205812.5919%20C%201688.1992%205799.4919%201707.8012%205792.3918%201714.3012%205787.6918%20C%201717.8012%205784.7918%201724.9988%205781.7923%201729.6988%205780.5923%20C%201733.7988%205779.9923%201742.2006%205778.1934%201748.1006%205776.4934%20L%201758.1987%205774.0922%20L%201758.1987%205761.593%20C%201758.1987%205750.893%201756.9992%205747.8932%201751.0992%205741.3932%20C%201742.7992%205732.9932%201738.5999%205732.5914%201732.0999%205739.5914%20C%201727.9999%205743.6914%201725.6005%205744.2929%201714.9005%205743.0929%20C%201694.7005%205740.6929%201675.1993%205732.9921%201634.1993%205710.4921%20C%201631.7993%205709.2921%201627.7012%205706.9938%201625.9012%205705.7938%20C%201623.5012%205704.5938%201608.0999%205695.7914%201592.0999%205686.1914%20C%201544.5999%205657.6914%201527.4002%205650.5928%201483.6002%205638.0928%20C%201462.2002%205632.1928%201428.4007%205636.8915%201416.6007%205647.5915%20C%201410.1007%205653.4915%201404.1017%205650.4918%201395.9017%205637.5918%20C%201391.8017%205631.6918%201380.5021%205616.8929%201370.3021%205604.9929%20C%201357.8021%205590.6929%201352.5001%205583.0929%201353.7001%205580.0929%20C%201354.3001%205578.2929%201356.1004%205574.1926%201356.6004%205571.6926%20C%201357.2004%205569.2926%201361.2991%205559.8928%201366.0991%205551.4928%20C%201379.7991%205527.0928%201381.4992%205521.1916%201382.6992%205497.4916%20C%201383.2992%205476.1916%201383.3002%205474.3926%201374.9002%205458.3926%20C%201364.8002%205437.6926%201354.6994%205425.1919%201315.5994%205388.9919%20C%201282.3994%205358.0919%201272.302%205345.693%201253.302%205313.093%20C%201235.502%205283.393%201227.8006%205257.8917%201229.6006%205234.1917%20C%201230.8006%205220.4917%201232%205214.5919%201236.7%205207.5919%20C%201242.6%205198.0919%201271.1003%205174.3927%201293.0003%205160.0927%20C%201309.0003%205148.7927%201339.2011%205122.192%201350.5011%205109.092%20C%201359.4011%205098.392%201370.0991%205082.9928%201389.0991%205053.2928%20C%201402.0991%205033.0928%201420.6002%204992.2931%201426.5002%204971.4931%20C%201428.9002%204963.6931%201431.9005%204954.2927%201433.1005%204950.0927%20C%201434.9005%204945.9927%201436.5995%204928.1919%201437.1995%204909.1919%20C%201437.7995%204879.4919%201437.8005%204873.5912%201433.1005%204858.1912%20C%201427.2005%204839.1912%201418.3%204820.7929%201405.2%204800.0929%20C%201393.9%204782.2929%201357.1008%204746.0918%201339.3008%204734.1918%20C%201331.0008%204729.4918%201319.7002%204721.6918%201313.2002%204717.5918%20C%201285.3002%204700.3918%201245.5994%204689.0925%201245.5994%204698.5925%20C%201245.5994%204708.0925%201246.2012%204702.0921%201247.4012%204702.0921%20C%201248.6012%204702.0921%201256.9012%204707.4913%201265.8012%204714.5913%20C%201274.7012%204721.0913%201288.4003%204729.3925%201296.7003%204733.5925%20C%201304.4003%204737.0925%201312.1009%204741.2936%201314.5009%204742.3936%20C%201316.3009%204743.5936%201328.1997%204750.793%201340.5997%204757.793%20C%201357.7997%204767.293%201367.3008%204774.994%201378.0008%204786.794%20C%201386.3008%204795.694%201392.801%204803.9933%201392.801%204805.7933%20C%201392.801%204810.4933%201386.2003%204809.2921%201376.8003%204803.3921%20C%201360.8003%204793.3921%201312.0993%204779.6934%201286.0993%204777.2934%20C%201268.8993%204775.4934%201228.5988%204782.5931%201223.1988%204787.2931%20C%201221.9988%204788.4931%201219.1018%204789.6923%201217.3018%204789.6923%20C%201215.5018%204789.6923%201210.2006%204792.5912%201206.6006%204795.5912%20L%201199.5012%204801.4939%20L%201214.3013%204795.5931%20C%201235.6013%204787.1931%201275.402%204785.4929%201300.302%204790.8929%20C%201309.802%204793.2929%201322.1995%204795.5937%201327.5995%204796.7937%20C%201343.5995%204800.2937%201357.9005%204804.4941%201371.4005%204809.8941%20C%201378.5005%204812.2941%201386.8005%204814.5924%201389.8005%204814.5924%20C%201392.8005%204814.5924%201398.2003%204817.4936%201403.5003%204825.2936%20C%201407.7003%204831.1936%201411.3011%204837.7927%201411.3011%204839.5927%20C%201411.3011%204841.3927%201412.5004%204844.2935%201413.7004%204845.4935%20C%201416.1004%204848.3935%201422.5009%204872.7918%201425.0009%204885.1918%20C%201425.6009%204890.5918%201424.9991%204894.6936%201423.1991%204895.2936%20C%201421.9991%204896.4936%201412.6014%204888.6923%201401.3014%204878.0923%20C%201380.0014%204856.6923%201371.0016%204848.9931%201344.3016%204830.5931%20C%201335.9016%204825.2931%201319.4005%204818.0926%201296.8005%204810.9926%20C%201285.5005%204807.4926%201241.5994%204808.0913%201232.6994%204812.1913%20C%201218.3994%204818.0913%201192.4008%204827.5926%201184.6008%204829.3926%20C%201175.2008%204831.7926%201165.0002%204816.293%201140.1002%204762.393%20C%201133.0002%204747.593%201125.7991%204723.8915%201127.5991%204720.1915%20C%201129.3991%204715.4915%201162.6005%204695.8924%201178.0005%204691.1924%20C%201184.5005%204689.3924%201191.7006%204686.4935%201194.6006%204685.2935%20C%201199.9006%204682.8935%201210.6001%204681.1928%201234.9001%204679.3928%20C%201250.9001%204677.5928%201272.3007%204679.9924%201297.8007%204686.5924%20C%201315.6007%204690.6924%201319.1009%204688.3918%201310.8009%204677.0918%20C%201303.1009%204667.5918%201291.8%204659.2926%201268%204647.9926%20C%201254.3%204641.4926%201252.5998%204639.6921%201254.9998%204636.6921%20C%201256.1998%204634.8921%201259.7005%204632.5938%201262.7005%204631.9938%20C%201265.6005%204630.7938%201271.0997%204629.0936%201275.1997%204627.2936%20C%201284.6997%204623.1936%201300.8006%204617.7926%201318.0006%204612.9926%20C%201325.7006%204610.5926%201335.7995%204607.5931%201340.4995%204605.8931%20C%201362.3995%204597.4931%201402.1995%204588.0931%201445.4995%204580.9931%20C%201453.7995%204579.7931%201460.9002%204578.0941%201461.5002%204576.8941%20C%201462.7002%204575.6941%201458.0009%204566.7913%201450.8009%204556.1913%20C%201423.5009%204515.1913%201389.2007%204447.0934%201359.5007%204375.7934%20C%201349.4007%204350.8934%201335.6991%204311.0934%201335.6991%204305.7934%20C%201335.6991%204301.4871%201336.0961%204301.0752%201336.8883%204301.0724%20z%20M%202041.8005%204591.7925%20C%201996.7005%204590.5925%201978.9013%204592.3928%201940.9013%204600.1928%20C%201890.5013%204610.1928%201879.7996%204614.9931%201857.1996%204638.0931%20C%201817.3996%204680.1931%201796.1011%204708.6933%201799.0011%204716.4933%20C%201801.7011%204721.3933%201815.9005%204717.8938%201833.7005%204706.5938%20C%201845.0005%204699.4938%201850.3001%204697.7936%201855.6001%204698.1936%20C%201860.3001%204699.3936%201862.201%204698.7924%201863.401%204695.7924%20C%201864.601%204689.2924%201900.2006%204667.8934%201903.7006%204671.3934%20C%201904.9006%204672.5934%201905.5011%204674.2937%201904.9011%204674.2937%20C%201904.3011%204674.8937%201900.8011%204677.1932%201896.6011%204679.5932%20C%201892.5011%204682.4932%201882.9002%204689.5926%201875.9002%204696.7926%20C%201868.8002%204703.2926%201860.4996%204709.8923%201858.0996%204710.4923%20C%201855.1996%204711.0923%201853.4013%204713.3925%201853.4013%204715.1925%20C%201853.4013%204716.9925%201848.7003%204722.8935%201842.8003%204729.4935%20C%201837.4003%204735.3935%201833.3009%204740.7932%201833.9009%204741.2932%20C%201836.3009%204743.6932%201843.4001%204742.4939%201846.4001%204738.8939%20C%201849.3001%204734.7939%201858.2004%204734.7939%201859.4004%204738.8939%20C%201860.6004%204741.7939%201854.1012%204746.5936%201828.5012%204762.6936%20C%201806.0012%204776.9936%201816.0012%204776.3924%201845.1012%204762.0924%20C%201852.2012%204758.5924%201858.1004%204756.7922%201859.4004%204757.3922%20C%201861.2004%204759.1922%201859.4004%204762.0934%201841.0004%204784.6934%20C%201826.2004%204802.4934%201820.8003%204813.1929%201824.4003%204816.6929%20C%201825.6003%204817.8929%201829.1006%204816.6927%201832.8006%204813.7927%20C%201835.7006%204811.3927%201839.3013%204809.0925%201840.5013%204809.0925%20C%201841.7013%204809.0925%201846.4012%204805.593%201850.6012%204801.993%20C%201855.3012%204797.893%201860.1005%204796.0935%201861.3005%204796.6935%20C%201861.9005%204797.8935%201860.7002%204805.4929%201858.4002%204813.8929%20C%201854.3002%204827.5929%201854.3009%204828.6931%201857.8009%204835.1931%20C%201862.5009%204843.9931%201864.3011%204843.9925%201866.2011%204835.7925%20C%201870.9011%204817.9925%201888.1003%204788.8931%201903.6003%204773.4931%20C%201922.0003%204754.4931%201948.6999%204733.1928%201960.4999%204727.2928%20C%201964.6999%204724.8928%201970.5998%204721.8938%201972.3998%204719.4938%20C%201977.0998%204715.3938%201980.1%204719.4927%201977.1%204725.3927%20C%201968.7%204741.9927%201962.3006%204759.1929%201959.9006%204768.7929%20C%201948.6006%204819.7929%201951.5%204830.4922%201977.1%204841.1922%20C%201982.4%204843.5922%201988.4011%204846.5925%201989.6011%204847.7925%20C%201990.8011%204848.9925%201987.8004%204853.693%201981.9004%204859.093%20L%201971.8005%204867.8922%20L%201975.3001%204876.2924%20C%201985.4001%204899.9924%202024%204940.9939%202047.1%204951.5939%20C%202061.4%204958.0939%202064.2995%204958.6933%202089.1995%204958.6933%20C%202114.0995%204958.6933%202118.2997%204958.0938%202128.8997%204953.3938%20C%202144.8997%204946.2938%202173.4003%204923.0921%202190.0003%204904.6921%20C%202201.3003%204891.5921%202213.7013%204869.0927%202214.4013%204862.5927%20C%202214.4013%204860.7927%202209.0995%204855.3922%202202.4995%204849.4922%20C%202185.2995%204835.1922%202187.1004%204829.8922%202210.3004%204824.5922%20C%202216.8004%204822.7922%202226.3011%204813.2921%202226.3011%204807.9921%20C%202226.3011%204802.6921%202223.4008%204800.293%202219.7008%204793.693%20C%202210.9008%204776.493%202215.0013%204771.7932%202231.0013%204779.9932%20C%202235.1013%204782.8932%202249.4005%204789.9933%202261.9005%204796.5933%20C%202273.7005%204803.0933%202292.8006%204814.3934%202303.4006%204821.4934%20L%202322.3999%204834.5938%20L%202321.8006%204846.4936%20C%202321.2006%204864.8936%202306.9998%204892.1933%202289.1998%204909.8933%20C%202254.7998%204942.4933%202219.8003%204960.2927%202150.4003%204980.4927%20C%202127.8003%204986.9927%202104.0998%204989.2937%202060.7998%204989.2937%20C%201996.0998%204989.2937%201959.3%204982.7938%201907.1%204960.7938%20C%201878.6%204949.4938%201863.1997%204948.2923%201847.0997%204957.2923%20C%201837.0997%204963.7923%201832.3008%204972.6922%201841.2008%204969.1922%20C%201850.1008%204965.6922%201871.5011%204963.2939%201879.1011%204964.4939%20C%201883.8011%204965.6939%201894.4999%204969.7926%201903.3999%204973.9926%20C%201921.7999%204983.3926%201923.0004%204986.4932%201914.7004%205000.0932%20C%201907.6004%205012.5932%201911.7997%205014.8921%201925.3997%205005.9921%20C%201933.0997%205001.2921%201939.7006%204998.8927%201946.1006%204998.8927%20L%201954.8998%204998.8927%20L%201955.501%205011.3937%20L%201956.6997%205023.1934%20L%201966.7996%205014.8934%20C%201972.6996%205010.1934%201978.1012%205006.0923%201978.6012%205006.0923%20C%201982.1012%205006.0923%201986.4002%205011.9939%201986.4002%205017.8939%20C%201986.4002%205023.7939%201987.0001%205025.5926%201988.2001%205027.3926%20C%201990.0001%205029.7926%201991.1009%205029.7939%201994.1009%205026.1939%20C%202006.0009%205011.8939%202008.4002%205010.7937%202013.1002%205011.3937%20C%202016.6002%205011.9937%202018.5005%205014.2921%202019.7005%205019.7921%20C%202022.6005%205033.4921%202025.5999%205034.5936%202036.8999%205023.2936%20C%202052.8999%205007.2936%202060.0009%205009.5923%202067.8009%205032.7923%20C%202068.4009%205035.1923%202071.2998%205036.8932%202073.6998%205036.8932%20C%202078.3998%205036.8932%202078.9998%205035.693%202081.9998%205022.093%20C%202083.1998%205017.993%202085.5007%205014.9921%202089.8007%205014.2921%20C%202096.9007%205012.4921%202101.1001%205014.2939%202115.3001%205026.1939%20C%202123.7001%205032.6939%202124.2005%205032.6931%202128.4005%205028.5931%20C%202131.3005%205026.1931%202133.7001%205022.0921%202133.7001%205019.7921%20C%202134.3001%205015.0921%202136.5996%205014.3932%202149.0996%205013.8932%20C%202162.1996%205012.8932%202163.9001%205013.4936%202177.0001%205022.3936%20C%202193.0001%205033.0936%202197.7011%205031.8928%202191.3011%205018.2928%20L%202187.2003%205009.3934%20L%202193.8006%205004.0939%20C%202200.9006%204997.5939%202212.2007%204997.5939%202235.3007%205004.0939%20C%202242.4007%205006.4939%202250.7007%205008.7934%202253.7007%205009.3934%20C%202261.5007%205011.7934%202260.3005%205006.4933%202249.0005%204994.5933%20C%202243.7005%204989.2933%202240.2004%204983.2931%202240.7004%204981.5931%20C%202241.9004%204976.8931%202292.2996%204976.2937%202302.8996%204980.9937%20C%202307.5996%204982.7937%202312.3995%204983.893%202312.9995%204983.393%20C%202315.3995%204980.993%202304.1009%204971.5936%202293.4009%204966.1936%20C%202279.7009%204959.0936%202277.9996%204956.1935%202284.4996%204951.3935%20C%202287.9996%204948.4935%202296.4013%204947.2939%202314.8013%204946.0939%20C%202340.9013%204944.2939%202350.9996%204941.3932%202337.8996%204938.3932%20C%202334.3996%204937.7932%202328.4004%204935.9936%202325.4004%204934.8936%20C%202322.4004%204933.7936%202317.5999%204932.4925%202314.0999%204932.4925%20C%202310.5999%204932.4925%202308.7001%204931.2923%202308.7001%204927.7923%20C%202308.7001%204920.6923%202317.1001%204918.2936%202343.7001%204918.2936%20C%202368.0001%204917.6936%202377.4995%204916.4935%202379.2995%204911.7935%20C%202379.8995%204908.8935%202369.2005%204905.2924%202353.1005%204902.9924%20C%202346.6005%204902.3924%202341.8%204900.5928%202341.8%204899.4928%20C%202341.8%204895.3928%202351.3001%204894.7932%202375.0001%204895.9932%20C%202395.7001%204897.7932%202398.8004%204897.1939%202400.0004%204893.5939%20C%202402.4004%204887.6939%202397.0995%204885.1937%202379.2995%204885.1937%20C%202346.0995%204885.1937%202342.5012%204875.6932%202374.6012%204873.8932%20C%202388.3012%204873.2932%202394.1998%204871.4923%202394.1998%204869.7923%20C%202394.1998%204866.2923%202398.8995%204863.8934%202405.9995%204863.8934%20C%202413.0995%204863.8934%202420.3004%204859.1924%202426.7004%204855.0924%20C%202430.8004%204852.6924%202418.3996%204849.6926%202404.1996%204849.6926%20C%202389.9996%204849.6926%202387.0002%204848.4934%202387.0002%204847.2934%20C%202387.0002%204846.0934%202390.5012%204843.1939%202395.8012%204840.1939%20C%202400.5012%204837.7939%202408.3006%204832.9921%202413.0006%204830.0921%20C%202420.7006%204825.3921%202444.501%204816.3932%202471.201%204807.5932%20C%202481.801%204804.0932%202491.4009%204798.7921%202491.4009%204795.0921%20C%202491.4009%204791.3921%202476.6001%204793.8934%202458.8001%204793.8934%20C%202425.6001%204793.8934%202413.1008%204792.0926%202413.1008%204787.9926%20C%202413.1008%204783.8926%202416.0011%204784.4924%202419.7011%204783.2924%20C%202431.0011%204778.5924%202448.7005%204768.9938%202455.3005%204763.6938%20C%202462.4005%204757.7938%202462.3998%204758.3935%202430.9998%204769.0935%20C%202410.2998%204776.1935%202384.0996%204779.0931%202381.1996%204774.3931%20C%202380.5996%204773.1931%202376.5009%204771.4922%202371.7009%204770.2922%20C%202360.4009%204768.4922%202348.6013%204761.8936%202349.8013%204758.9936%20C%202351.0013%204754.8936%202360.4004%204753.6937%202364.1004%204757.1937%20C%202367.0004%204760.0937%202377.8002%204760.693%202377.8002%204757.793%20C%202377.8002%204754.893%202367.2001%204745.9937%202352.9001%204738.7937%20C%202344.5001%204735.2937%202327.9998%204726.8938%202314.9998%204720.3938%20C%202301.8998%204713.8938%202273.5012%204699.6923%202252.1012%204688.3923%20C%202230.2012%204677.0923%202205.8006%204664.593%202197.5006%204661.093%20C%202188.7006%204657.593%202179.7001%204653.9928%202177.9001%204652.6928%20C%202175.5001%204651.4928%202172.0011%204650.2935%202170.1011%204650.2935%20C%202166.6011%204650.2935%202154.7012%204645.5924%202141.6012%204639.5924%20C%202138.1012%204637.7924%202132.1001%204636.0927%202129.1001%204636.0927%20C%202126.1001%204636.0927%202121.4002%204634.8935%202119.0002%204633.6935%20C%202116.6002%204632.4935%202107.7011%204630.7933%202098.3011%204628.9933%20C%202044.9011%204620.5933%202030.7012%204618.8928%202018.2012%204617.6928%20C%202003.9012%204615.8928%201998.6013%204611.7936%202006.3013%204608.8936%20C%202008.7013%204608.2936%202024.1001%204606.4921%202040.7001%204605.3921%20C%202070.4001%204602.9921%202078.6007%204604.1928%202120.2007%204613.0928%20C%202133.9007%204615.9928%202171.2007%204627.8935%202181.9007%204632.7935%20C%202185.4007%204634.5935%202193.8013%204637.493%202199.7013%204639.893%20C%202210.4013%204643.993%202224.0998%204649.8927%202231.1998%204653.5927%20C%202232.9998%204654.7927%202235.9006%204655.3927%202237.1006%204655.3927%20C%202238.3006%204655.3927%202248.9008%204660.0924%202260.2008%204665.3924%20C%202272.0008%204670.6924%202282.1009%204676.0936%202283.3009%204676.0936%20C%202283.9009%204676.6936%202285.1008%204676.093%202285.1008%204674.893%20C%202285.1008%204673.693%202280.4011%204670.7927%202275.1011%204668.2927%20C%202269.2011%204665.8927%202260.3012%204660.5922%202254.9012%204656.9922%20C%202249.6012%204653.4922%202243.6001%204650.4921%202242.4001%204650.4921%20C%202240.6001%204650.4921%202232.9001%204647.5926%202225.8001%204643.3926%20C%202213.3001%204637.4926%202207.9997%204634.5926%202185.9997%204624.9926%20C%202180.6997%204623.1926%202174.7012%204620.2938%202172.9012%204619.0938%20C%202170.5012%204618.4938%202166.3009%204617.2939%202164.5009%204617.2939%20C%202162.7009%204617.2939%202158.0003%204616.0936%202155.0003%204614.3936%20C%202152.6003%204612.5936%202144.3004%204609.6922%202136.6004%204607.2922%20C%202128.2004%204604.8922%202118.8001%204601.8928%202115.3001%204600.1928%20C%202098.7001%204594.7928%202084.4005%204593.0925%202041.8005%204591.7925%20z%20M%201874.4009%204635.5936%20C%201877.3009%204635.5936%201879.0999%204636.7939%201878.4999%204638.4939%20C%201876.6999%204643.1939%201869.7007%204643.7932%201869.7007%204639.0932%20C%201869.7007%204637.3932%201871.4009%204635.5936%201874.4009%204635.5936%20z%20M%201911.9741%204641.4736%20C%201913.3569%204641.4798%201914.5748%204641.8683%201915.2998%204642.7933%20C%201917.0998%204644.5933%201917.1004%204645.6935%201914.7004%204647.4935%20C%201910.0004%204650.3935%201905.8012%204650.3935%201904.0012%204647.4935%20C%201902.2012%204644.8685%201907.8257%204641.4548%201911.9741%204641.4736%20z%20M%201864.8871%204643.1147%20C%201866.4004%204643.0505%201867.2996%204644.0898%201867.2996%204646.2929%20C%201867.2996%204650.9929%201865.4999%204649.7925%201863.7999%204649.7925%20C%201862.0999%204649.7925%201860.3003%204650.9937%201860.3003%204652.1937%20C%201860.3003%204653.3937%201858.5007%204654.5929%201856.8007%204654.5929%20C%201851.8007%204654.5929%201851.8009%204653.3935%201857.8009%204647.4935%20C%201860.6696%204644.6778%201863.1719%204643.1874%201864.8871%204643.1147%20z%20M%201897.9057%204648.5976%20C%201901.5572%204648.5367%201902.5505%204650.3173%201900.0005%204653.3923%20C%201897.1005%204656.8923%201892.9006%204658.0923%201889.9006%204655.1923%20C%201886.9006%204652.7923%201888.1002%204650.4934%201893.4002%204649.2934%20C%201895.1752%204648.8434%201896.6885%204648.6179%201897.9057%204648.5976%20z%20M%201881.1506%204655.0675%20C%201882.2756%204655.0675%201883.3504%204655.9436%201885.2004%204657.6936%20C%201888.7004%204660.5936%201888.101%204661.7936%201880.901%204665.9936%20C%201876.801%204668.8936%201864.301%204677.2936%201854.201%204684.3936%20C%201844.101%204691.4936%201832.2997%204699.1936%201828.6997%204700.9936%20C%201820.2997%204705.0936%201819.8004%204705.093%201819.8004%204701.593%20C%201819.8004%204698.093%201825.7998%204691.9921%201835.1998%204685.4921%20C%201838.0998%204683.6921%201847.1004%204677.0923%201854.8004%204671.7923%20C%201863.2004%204666.3923%201870.2004%204661.7926%201871.4004%204661.7926%20C%201872.6004%204661.7926%201874.3002%204659.9936%201876.8002%204657.6936%20C%201878.8502%204655.9436%201880.0256%204655.0675%201881.1506%204655.0675%20z%20M%202295.7623%204678.5023%20C%202295.1365%204678.5269%202294.4748%204678.6686%202293.7998%204678.8936%20C%202291.9998%204680.1936%202292.6004%204680.6936%202295.0004%204680.6936%20C%202297.4004%204680.6936%202299.2%204680.093%202298.5%204679.493%20C%202297.75%204678.743%202296.8053%204678.4613%202295.7623%204678.5023%20z%20M%203524.8011%204748.1922%20C%203574.6011%204750.5922%203611.3995%204763.5926%203651.0995%204792.5926%20C%203668.8995%204805.8926%203694.5004%204834.3929%203693.9004%204839.6929%20C%203693.3004%204842.0929%203688.5005%204843.7924%203675.5005%204844.9924%20C%203618.0005%204850.2924%203619.1997%204850.2929%203599.5997%204839.6929%20C%203563.9997%204821.1929%203549.8005%204818.2943%203498.7005%204818.2943%20C%203462.5005%204817.6943%203455.3987%204818.892%203435.1987%204823.592%20C%203422.6987%204827.092%203405.5003%204833.0936%203397.3003%204837.2936%20C%203380.1003%204845.5936%203367.6014%204846.092%203356.4014%204840.192%20C%203352.3014%204838.392%203343.2996%204834.8932%203336.1996%204832.4932%20C%203318.3996%204827.0932%203316.0006%204822.9939%203325.6006%204813.4939%20C%203336.2006%204802.1939%203361.2015%204784.4937%203381.3015%204773.7937%20C%203421.1015%204753.0937%203461.4011%204745.8922%203524.8011%204748.1922%20z%20M%201864.2272%204873.5169%20C%201864.05%204873.5126%201863.8732%204873.5363%201863.6997%204873.5925%20C%201860.1997%204874.7925%201859.001%204890.7927%201862.501%204896.6927%20C%201866.101%204903.7927%201872.1%204902.5928%201872.1%204894.8928%20C%201872.1%204885.8381%201867.8312%204873.6049%201864.2272%204873.5169%20z%20M%201257.2005%204883.6925%20L%201267.8015%204883.6925%20L%201268.4008%204915.1929%20L%201269.0002%204946.092%20L%201276.8011%204953.1915%20C%201281.5011%204956.6915%201288.0993%204961.9939%201291.5993%204964.4939%20L%201298.0994%204968.5928%20L%201290.4006%204975.1913%20C%201282.3006%204982.0913%201281.7005%204985.5913%201287.6005%205004.6913%20C%201297.1005%205035.5913%201316.6993%205067.5925%201332.0993%205077.0925%20C%201340.8993%205082.3925%201339.1994%205085.3918%201320.1994%205096.0918%20C%201308.8994%205102.5918%201303.6012%205103.7929%201287.0012%205104.8929%20L%201266.8013%205106.0934%20L%201258.5013%205097.2943%20C%201254.3013%205092.5943%201248.3996%205084.1943%201246.5996%205078.8943%20C%201244.1996%205073.5943%201240.7001%205065.793%201239.5001%205061.693%20C%201231.1001%205043.293%201225.7991%204997.5919%201225.1991%204944.1919%20C%201225.1991%204916.3919%201225.8012%204910.9918%201229.9012%204902.6918%20C%201235.8012%204890.1918%201244.7005%204884.2925%201257.2005%204883.6925%20z%20M%201226.7608%205129.1028%20C%201231.3246%205129.2723%201239.0465%205135.7127%201241.9996%205142.294%20L%201245.5011%205151.0932%20L%201255.5008%205144.5931%20C%201267.4008%205137.9931%201276.1998%205136.7919%201276.1998%205142.1919%20C%201276.1998%205147.5919%201273.2997%205146.8933%201269.6997%205149.2933%20C%201255.3997%205158.1933%201231.2003%205179.5917%201225.8003%205187.1917%20C%201216.3003%205201.4917%201213.2992%205198.4939%201215.0992%205175.3939%20C%201216.8992%205156.3939%201221.6998%205132.5927%201224.5998%205129.6927%20C%201225.1779%205129.2552%201225.9156%205129.0714%201226.7608%205129.1028%20z%20M%201393.7369%205328.9689%20C%201391.865%205328.9015%201390.2884%205328.9689%201389.1009%205329.1939%20C%201384.9009%205329.7939%201386.7004%205330.9921%201396.2004%205335.6921%20C%201423.4004%205349.3921%201451.3998%205372.4939%201475.0998%205400.9939%20C%201479.1998%205406.3939%201481.0005%205406.8935%201482.8005%205404.4935%20C%201485.2005%205400.3935%201483.3996%205384.893%201478.6996%205374.793%20C%201475.1996%205365.893%201458.5008%205349.8922%201444.3008%205342.1922%20C%201434.4133%205336.5047%201406.84%205329.4406%201393.7369%205328.9689%20z%20M%204044.7135%205577.9867%20C%204044.9983%205577.9687%204045.3254%205578.0426%204045.7004%205578.1927%20C%204053.4004%205580.5927%204063.5017%205718.1939%204062.9017%205817.2939%20C%204062.9017%205891.3939%204059.4004%205935.3927%204045.7004%206020.1927%20C%204043.3004%206035.5927%204041.0003%206046.2927%204039.2003%206046.8927%20C%204034.4003%206048.5927%204035.0006%206033.6937%204042.1006%205977.3937%20C%204048.0006%205931.6937%204048.6013%205918.0927%204049.8013%205816.6927%20C%204050.4013%205715.2927%204049.8005%205677.9926%204043.9005%205598.3926%20C%204042.8505%205582.8176%204042.7201%205578.1153%204044.7135%205577.9867%20z%20M%201350.6618%205601.8733%20C%201350.9846%205601.8733%201351.3311%205601.9174%201351.6998%205601.9925%20C%201353.4998%205602.5925%201356.3995%205605.4926%201357.0995%205608.4926%20C%201359.4995%205619.1926%201365.9017%205631.5934%201378.4017%205647.5934%20C%201384.9017%205656.3934%201390.3015%205664.1941%201390.3015%205665.3941%20C%201390.3015%205677.8941%201357.0988%205643.4926%201351.1988%205625.0926%20C%201346.1363%205609.6239%201345.8201%205601.8018%201350.6618%205601.8733%20z%20M%201455.1722%205643.6325%20C%201457.4743%205643.6655%201459.5864%205644.3679%201462.6989%205645.4929%20C%201467.9989%205647.2929%201477.0007%205649.5937%201482.9007%205651.3937%20C%201488.8007%205653.1937%201496.6001%205655.4944%201500.1001%205657.2944%20C%201503.6001%205659.6944%201507.8007%205660.7941%201509.6007%205660.7941%20C%201514.3007%205660.7941%201542.1995%205675.5928%201542.1995%205678.5928%20C%201542.1995%205681.5928%201534.5018%205682.093%201520.3018%205683.293%20C%201464.5018%205686.793%201455.4996%205686.7924%201443.6996%205682.0924%20C%201429.9996%205677.3924%201414.7008%205664.8941%201417.6008%205660.7941%20C%201418.2008%205658.9941%201427.1002%205654.2931%201436.6002%205650.1931%20C%201446.9752%205645.3806%201451.3353%205643.5768%201455.1722%205643.6325%20z%20M%201441.9715%205694.4233%20C%201447.1324%205694.5874%201454.501%205697.268%201454.501%205699.893%20C%201454.301%205702.293%201451.4002%205703.3927%201444.9002%205703.3927%20C%201437.8002%205703.3927%201435.4998%205702.193%201435.4998%205699.893%20C%201435.4998%205697.593%201436.1009%205695.7928%201437.9009%205695.1928%20C%201438.7759%205694.5928%201440.2512%205694.3686%201441.9715%205694.4233%20z%20M%201479.3576%205709.4522%20C%201484.8778%205709.5242%201483.9192%205716.6733%201474.5004%205726.092%20C%201468.6004%205731.992%201464.3991%205734.3939%201459.0991%205734.3939%20C%201453.7991%205734.3939%201451.9996%205733.7945%201451.9996%205727.2945%20C%201451.9996%205720.7945%201453.2011%205720.0929%201455.5011%205720.0929%20C%201457.3011%205720.0929%201463.2003%205717.1921%201468.0003%205714.1921%20C%201473.0003%205710.8484%201476.8485%205709.4195%201479.3576%205709.4522%20z%20M%203190.2251%205727.7728%20C%203191.9516%205727.8108%203193.0273%205740.9413%203194.1993%205768.0931%20C%203196.5993%205828.0931%203200.0995%205895.6945%203202.5995%205925.2945%20C%203204.3995%205939.5945%203206.6996%205970.392%203209.0996%205994.092%20C%203213.1996%206042.792%203218.6%206094.9941%203222.2%206113.8941%20C%203224%206125.6941%203224.0016%206127.5928%203219.3016%206131.6928%20C%203216.4016%206134.5928%203203.9%206142.3929%203192.7%206148.2929%20C%203164.2%206163.0929%203165.3994%206163.092%203138.0994%206179.192%20C%203107.1994%206196.992%203042.5007%206239.6935%203023.6007%206254.4935%20C%203015.2007%206260.3935%203008.2%206265.794%203007.6%206265.794%20C%203004.1%206265.794%203005.2003%206258.0937%203010.5003%206244.4937%20C%203013.4003%206236.0937%203017.1012%206226.0927%203018.3012%206221.8927%20C%203020.1012%206215.9927%203024.2012%206202.8926%203034.9012%206172.0926%20C%203036.1012%206167.9926%203040.8005%206153.0925%203045.6005%206138.8925%20C%203050.3005%206124.5925%203055.1004%206110.3933%203055.7004%206107.9933%20C%203056.9004%206105.5933%203059.8018%206096.0934%203062.8018%206087.7934%20C%203068.7018%206068.7934%203072.901%206057.4935%203075.301%206050.9935%20C%203077.501%206045.6935%203093.9993%205996.4924%203101.1993%205973.9924%20C%203104.0993%205965.5924%203107.8002%205955.5932%203109.0002%205951.3932%20C%203110.8002%205947.2932%203114.9012%205937.0943%203117.8012%205928.8943%20C%203120.7012%205920.4943%203126.6015%205903.2921%203130.8015%205890.9921%20C%203135.5015%205878.4921%203140.9%205862.4928%203143.9%205855.3928%20C%203146.3%205848.2928%203153.4014%205828.6934%203159.3014%205811.4934%20C%203165.2014%205794.2934%203170.5991%205778.2947%203171.0991%205775.2947%20C%203173.9991%205762.7947%203187.7003%205728.9936%203190.1003%205727.7936%20C%203190.1283%205727.7836%203190.1555%205727.7777%203190.1835%205727.7747%20L%203190.2251%205727.7747%20L%203190.2251%205727.7728%20z%20M%204584.6008%205732.7944%20C%204598.1008%205851.0944%204638.7017%206014.393%204657.8017%206122.593%20C%204680.0017%206246.593%204690.9006%206330.8926%204689.5006%206479.6926%20C%204688.9006%206544.2926%204679.7012%206618.6914%204672.3012%206676.1914%20C%204666.1012%206724.2914%204660.1004%206771.4935%204646.1004%206830.0935%20C%204644.9004%206835.2935%204636.3019%206856.5937%204635.8019%206852.2937%20C%204634.8019%206843.1937%204649.3014%206755.1927%204650.3014%206742.1927%20C%204655.1014%206684.1927%204654.4003%206687.092%204659.9003%206627.692%20C%204694.9003%206247.692%204601.5008%206017.8944%204584.6008%205732.7944%20z%20M%201475.701%205781.7929%20C%201469.801%205781.7929%201460.3011%205794.2929%201455.5011%205808.4929%20C%201451.4011%205819.1929%201451.4011%205820.9928%201455.5011%205828.6928%20C%201457.3011%205833.3928%201460.7999%205838.7926%201463.1999%205840.5926%20C%201467.8999%205844.6926%201469.8004%205842.9928%201474.5004%205828.6928%20C%201476.9004%205822.1928%201481.101%205813.2935%201484.001%205809.6935%20C%201492.901%205798.9935%201493.6003%205793.6924%201486.4003%205787.0924%20C%201482.9003%205784.1924%201478.101%205781.7929%201475.701%205781.7929%20z%20M%204035.1033%206058.8851%20C%204035.1377%206058.8851%204035.1726%206058.8877%204035.2073%206058.8927%20L%204035.2073%206058.8889%20C%204036.2477%206058.9449%204037.3389%206060.1055%204037.9014%206061.793%20C%204038.6014%206062.993%204036.8012%206064.1922%204035.0012%206064.1922%20C%204033.2012%206064.1922%204031.4997%206062.993%204031.4997%206061.793%20C%204032.0997%206059.993%204033.9012%206058.8927%204035.0012%206058.8927%20C%204035.0357%206058.8877%204035.0688%206058.8851%204035.1033%206058.8851%20z%20M%203892.9384%206082.4013%20C%203894.0203%206082.3523%203895.0472%206084.6215%203895.5003%206087.7934%20C%203896.7003%206094.3934%203891.9995%206099.6937%203889.5995%206094.3937%20C%203887.8995%206089.6937%203889%206083.0939%203892.6%206082.4939%20C%203892.7125%206082.4379%203892.8265%206082.4063%203892.9384%206082.4013%20z%20M%203887.4025%206107.4091%20C%203888.3943%206107.3651%203888.8999%206110.3466%203888.8999%206116.3935%20C%203888.8999%206133.5935%203853.2999%206265.8923%203845.5999%206274.1923%20C%203844.3999%206275.3923%203843.8019%206278.8937%203843.8019%206281.2937%20C%203843.8019%206283.6937%203842.0004%206287.7918%203840.3004%206289.5918%20C%203834.5004%206294.3918%203833.9%206285.9931%203839.2%206271.7931%20C%203846.3%206252.1931%203868.3003%206173.8931%203877.1003%206138.2931%20C%203882.0933%206117.8673%203885.5733%206107.491%203887.4025%206107.4091%20z%20M%203240.8609%206277.5596%20C%203244.7733%206277.6116%203246.0999%206281.1681%203246.0999%206288.3931%20C%203246.0999%206301.9931%203247.2996%206302.0921%203249.5996%206309.0921%20C%203251.3996%206316.8921%203253.0992%206325.6927%203253.0992%206328.6927%20C%203253.0992%206331.6927%203254.9%206342.3924%203257.2%206352.4924%20C%203259.6%206363.0924%203263.7988%206380.9938%203266.6988%206392.7938%20C%203269.5988%206404.6938%203274.3999%206425.3918%203277.3999%206439.6918%20C%203280.8999%206453.9918%203283.9%206467.5922%203283.9%206471.1922%20C%203283.9%206483.4922%203232.9005%206535.6943%203198.5005%206558.7943%20C%203182.5005%206569.3943%203154.0005%206583.0929%203138.6005%206588.4929%20C%203120.3005%206594.4929%203078.1002%206593.2932%203055.6002%206586.7932%20C%203043.1002%206583.2932%203020.5998%206564.8932%203011.1998%206549.9932%20C%202989.8998%206516.7932%202974.4009%206471.6931%202978.6009%206455.0931%20C%202981.0009%206445.5931%203002.9001%206423.5927%203026.1001%206406.9927%20C%203043.9001%206395.0927%203074.2001%206376.0934%203114.5001%206352.9934%20C%203116.9001%206351.1934%203124.5002%206346.4941%203131.1002%206342.2941%20C%203138.2002%206338.1941%203145.9008%206333.4944%203148.9008%206332.2944%20C%203151.8008%206331.0944%203157.7012%206327.5918%203162.0012%206324.5918%20C%203166.1012%206321.6918%203177.9991%206313.8943%203188.5991%206307.3943%20C%203199.2991%206300.7943%203215.2991%206290.7928%203223.5991%206285.4928%20C%203231.9429%206280.1959%203237.4088%206277.5137%203240.8609%206277.5596%20z%20M%203833.3011%206294.2939%20C%203835.6011%206294.2939%203836.8008%206296.6933%203836.8008%206301.3933%20C%203836.8008%206306.0933%203835.6011%206308.4928%203833.3011%206308.4928%20C%203831.0011%206308.4928%203829.8015%206306.0933%203829.8015%206301.3933%20C%203829.8015%206296.6933%203831.0011%206294.2939%203833.3011%206294.2939%20z%20M%203825.9559%206314.0665%20C%203826.3929%206314.0665%203826.8489%206314.1969%203827.302%206314.4938%20C%203828.502%206315.6938%203829.6994%206317.4921%203829.6994%206319.1921%20C%203829.6994%206323.2921%203825.6005%206323.8926%203823.8005%206320.3926%20C%203821.7755%206317.9457%203823.5959%206314.0751%203825.9559%206314.0665%20z%20M%201409.9285%206664.9174%20C%201411.6713%206665.0246%201411.5167%206668.698%201410.4995%206678.1917%20C%201401.6995%206760.6917%201392.0994%206818.7924%201385.5994%206835.9924%20C%201384.3994%206840.0924%201383.2002%206845.4928%201383.2002%206849.0928%20C%201383.2002%206852.6928%201381.3987%206859.6941%201379.6987%206866.2941%20C%201376.1987%206876.3941%201368.3998%206904.1943%201363.6998%206924.3943%20C%201362.4998%206929.6943%201360.1997%206935.0941%201358.9997%206936.2941%20C%201357.7997%206937.4941%201357.1997%206940.3942%201357.1997%206942.7942%20C%201357.1997%206945.1942%201355.4001%206950.4922%201353.7001%206954.6922%20C%201351.9001%206958.7922%201346.6003%206973.0932%201341.8003%206985.5932%20C%201323.4003%207036.5932%201284.3009%207105.3925%201254.6009%207138.0925%20C%201228.5009%207167.7925%201212.4989%207183.1939%201194.6989%207196.7939%20C%201166.1989%207218.0939%201143.0998%207228.7933%201103.9998%207238.8933%20C%201098.5998%207240.0933%201074.3012%207241.2945%201049.4012%207241.2945%20C%201000.7012%207240.6945%20979.39891%207237.1925%20956.19891%207224.6925%20C%20941.39891%207216.9925%20915.30009%207196.1937%20905.20009%207183.7937%20C%20895.10009%207171.2937%20881.5005%207146.9928%20883.3005%207144.6928%20C%20884.5005%207144.0928%20913.00164%207142.8935%20947.40164%207142.2935%20C%201017.4016%207141.0935%201052.3999%207136.9929%201093.8999%207124.4929%20C%201124.7999%207114.9929%201165.6996%207094.1925%201187.6996%207076.3925%20C%201220.8996%207049.6925%201263.0001%207000.9944%201287.4001%206961.2944%20C%201292.7001%206952.8944%201300.4995%206939.9945%201304.5995%206932.7945%20C%201316.3995%206914.3945%201340.2003%206865.7934%201345.5003%206850.2934%20C%201347.9003%206842.4934%201351.3997%206834.8934%201352.5997%206831.8934%20C%201354.3997%206829.4934%201356.1018%206824.7923%201357.3018%206821.1923%20C%201358.5018%206818.2923%201361.4013%206809.293%201364.4013%206802.193%20C%201372.7013%206780.293%201381.6008%206751.7915%201396.4008%206700.1915%20C%201399.3008%206687.6915%201403.4996%206675.2916%201404.0996%206671.6916%20C%201405.2996%206668.7916%201407.0017%206665.7915%201408.8017%206665.1915%20C%201409.1642%206665.029%201409.4794%206664.9371%201409.7546%206664.9193%20C%201409.8148%206664.9154%201409.8723%206664.9139%201409.9285%206664.9174%20z%20M%202672.901%206681.1922%20C%202681.901%206681.1922%202676.4007%206682.9918%202676.4007%206684.6918%20C%202676.4007%206688.1918%202681.0997%206700.0924%202686.9997%206712.5924%20C%202688.7997%206716.6924%202690.5012%206720.2935%202690.5012%206721.3935%20C%202690.5012%206722.4935%202695.2005%206733.8931%202701.2005%206746.9931%20C%202739.3005%206828.2931%202785.5991%206876.7934%202903.0991%206959.8934%20C%202910.7991%206965.7934%202920.8999%206973.5928%202925.5999%206977.0928%20C%202955.2999%207001.9928%203006.3012%207032.2931%203057.9012%207055.4931%20C%203071.0012%207061.3931%203079.1991%207066.7923%203078.0991%207067.9923%20C%203077.4991%207069.7923%203065.6012%207077.9928%203051.5012%207087.5928%20C%203037.8012%207096.3928%203025.9006%207104.7927%203025.4006%207105.9927%20C%203024.8006%207107.1927%203021.3012%207108.8929%203018.3012%207110.6929%20C%203014.8012%207112.4929%203008.201%207117.1927%203003.501%207120.6927%20C%202992.801%207129.4927%202948.3012%207160.3924%202919.8012%207179.4924%20C%202907.9012%207187.1924%202895.5007%207195.4936%202891.9007%207198.4936%20C%202888.4007%207200.8936%202884.7%207203.1919%202884.2%207203.1919%20C%202883.7%207203.1919%202872.8998%207209.0921%202861.0998%207216.1921%20C%202837.9998%207230.4921%202791.6994%207254.0934%202759.5994%207268.3934%20C%202748.2994%207273.0934%202729.9018%207281.4934%202719.3018%207286.7934%20C%202708.0018%207292.0934%202694.3994%207298.0938%202689.5994%207299.8938%20C%202684.2994%207302.2938%202678.2992%207305.1939%202676.5992%207306.3939%20C%202674.1992%207308.1939%202670.0005%207309.8922%202667.1005%207311.0922%20C%202663.6005%207312.2922%202657.1014%207314.593%202652.8014%207316.993%20C%202642.2014%207322.893%202559.7004%207361.9927%202558.4004%207361.9927%20C%202558.4004%207361.9927%202545.4005%207367.8925%202529.9005%207375.6925%20C%202514.5005%207382.7925%202494.9005%207391.5918%202486.6005%207394.6918%20C%202461.7005%207404.1918%202458.1%207404.1936%202456.9%207396.4936%20C%202454%207383.9936%202440.9011%207342.4936%202434.4011%207326.4936%20C%202424.9011%207301.5936%202405.3011%207265.9923%202381.0011%207229.1923%20C%202368.5011%207210.1923%202347.1993%207177.5939%202334.0993%207156.2939%20C%202320.3993%207134.8939%202298.5021%207100.4931%202284.8021%207080.3931%20C%202248.0021%207023.4931%202223.1002%206981.2925%202223.1002%206974.1925%20C%202223.1002%206967.0925%202236.1987%206968.2936%202264.6987%206968.2936%20C%202293.1987%206968.2936%202320.4009%206963.5925%202337.6009%206957.5925%20C%202342.3009%206955.7925%202348.3001%206954.0929%202350.1001%206954.0929%20C%202351.9001%206954.0929%202367.3014%206947.5937%202383.9014%206939.7937%20L%202413.6%206924.9936%20L%202502.5993%206835.3931%20C%202587.3993%206751.1931%202663.901%206681.1922%202672.901%206681.1922%20z%20M%204635.3179%206866.262%20C%204637.0194%206866.332%204637.4982%206870.6089%204635.3009%206877.8933%20C%204632.4009%206886.9933%204629.6015%206889.092%204627.3015%206883.692%20C%204627.0015%206882.892%204628.1999%206878.1933%204630.1999%206873.2933%20C%204632.1827%206868.3995%204634.0762%206866.2108%204635.3179%206866.262%20z%20M%204628.1561%206902.4777%20C%204631.3531%206902.3526%204629.8556%206913.6315%204627.0009%206916.0924%20C%204625.5009%206916.7924%204623.4007%206917.1917%204622.3007%206916.6917%20C%204619.5007%206915.6917%204624.601%206902.9928%204628.001%206902.4928%20C%204628.054%206902.4828%204628.1055%206902.4797%204628.1561%206902.4777%20z%22%20transform%3D%22matrix(1.0330354%2C0%2C0%2C1.0330354%2C-145.41428%2C-2499.328)%22%20%2F%3E%0A%20%20%3C%2Fsvg%3E%3C%2Fg%3E%0A%3C%2Fsvg%3E" },
      'kilo': { kind: 'svg-inline', value: "<svg class=\"ah-logo\" aria-hidden=\"true\" focusable=\"false\" xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 100 100\" fill=\"currentColor\">\n  <path d=\"M0,0v100h100V0H0ZM92.5925926,92.5925926H7.4074074V7.4074074h85.1851852v85.1851852ZM61.1111044,71.9096084h9.2592593v7.4074074h-11.6402116l-5.026455-5.026455v-11.6402116h7.4074074v9.2592593ZM77.7777711,71.9096084h-7.4074074v-9.2592593h-9.2592593v-7.4074074h11.6402116l5.026455,5.026455v11.6402116ZM46.2962963,61.1114207h-7.4074074v-7.4074074h7.4074074v7.4074074ZM22.2222222,53.7040133h7.4074074v16.6666667h16.6666667v7.4074074h-19.047619l-5.026455-5.026455v-19.047619ZM77.7777711,38.8888889v7.4074074h-24.0740741v-7.4074074h8.2781918v-9.2592593h-8.2781918v-7.4074074h10.6591442l5.026455,5.026455v11.6402116h8.3884749ZM29.6296296,30.5555556h9.2592593l7.4074074,7.4074074v8.3333333h-7.4074074v-8.3333333h-9.2592593v8.3333333h-7.4074074v-24.0740741h7.4074074v8.3333333ZM46.2962963,30.5555556h-7.4074074v-8.3333333h7.4074074v8.3333333Z\"/>\n</svg>" },
      'kimi': { kind: 'png-data', value: "data:image/png;base64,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" },
      'mimo': { kind: 'png-data', value: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAhcAAAIWCAYAAADkha/tAAAACXBIWXMAAC4jAAAuIwF4pT92AAAgAElEQVR4nO3dzXWkWLb28d3vrTnMeijSAlHDOxJpQeBBIAuELBCyQKQFQhYkskAnLEjCgiIsKMIC3oEuKqVKHxHBhnOA/2+tvXp1dxU6gULwcDgf/xGRSESeBAAAoL/b/2e7BQAAYF4IFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACg6g/bDQA6vu9LGIYShqH4vi8iIsYYqeta6rq22zgA+EQYhhIEgYRhKCIiVVVJXddSVZXlltkTiUhLUbYqjuPWGNN+pqqqNkkS622lKIrqKgiCtiiKtmmaD69dTdO0RVG0QRBYb++IlYkQLihL5fv+l6HivZARhqH1tlMUtexK0/TTUPGeNE2tt3ukykQIF5SFCsPw6D/MTtM0BAyKoqxVURQnXbvatm2LorDe/hEqEyFcUCOX7/ttVVUn/3F2AWNh3YwURTlQaZr2una1bdtmWWb9cwxcmQjhghq58jzv/cfZtm1rjLH+WSiKWk4FQaBy7Wrbdu69rxlTUTGqIAjk6upK5VgXFxcSRZHKsQDgK1mWOXksFxEuMKo4jlWPlySJ6vEA4D2+78t6vVY73mq1eplyP0eEC4xKO1zQcwFgDENca+Z8/SJcYFTdAjNazs7OVI8HAO/RvnYNdUxXEC4wKs/z1I855/QPAFM063ARBIE0TSNt26pU0zQSBIHtj6UqSRK189O2rZRlafsjAQAsm3W4qOta9R2/53lSluVsBuFEUST39/dqx9tut1YGWBpjRv+ZAICPzTpciDzfeK6vr9WOd35+Lnmeqx3PliAIVHsZ9vu9JEkiTdN8+s9tNhu1n9n9XAAY2hAbkM15Q8bZhwsRkTzP5eHhQe146/Va0jRVO97YfN+XsixVxz/EcXzQH592LwOvYQCMYYge0rn3ukZifzWvwUtjyem34ji2/rlOqT7r4r/nmM14NFe4a9u2jaLI+vmkKGoZVZal2rVr5isMZyILCRcizze2UzfLes8UN9DSWBf/tVM24dEKNzP/46QoyrEKw1Dl2tW2s38wykQWFC5EpI2iSO3L0bbPW4D7vm/9cx1ScRw78dl93+8d8qYY7CiKmn5p7I2U57n1zzFwZSILCxci0iZJ0vvL8VpZltY/01fVZ4vz9/TdlbRve6b6SoqiqOkXW65/WZnIAsNF3y/He1zeQneI8SYaXXphGB7drrqu6bGgKMp6ZVl29HVzAT0WXWUiCw0XIqJ+w02SxPpneq80ByG17XEDOA+pJEnauq4//Zl1XbdZlk3mFRRFUfOvMAwPelAty3JpD0XZf+Q5XDzJAvm+L3Vdq03J3O/3EkXRIPOhT5Vlmdzc3Kgd7+HhYbCFsoIgkCiKflsFta5rqarKqXMKAK/5vi9hGP5rKwJjjFRV9eX6PzN0K7LgngsR3dG/3RO2K0/X2mNLqqqy/pkoiqIo5ytbxCJan6mqSi4vL9WOd3Z25sTCTmEYqq4k2vXKAADwlf8RkUBEErvNsKuqKvn27Zva9rdBEMi3b9+shQzf98UYI//973/Vjvm///u/s16qFgCgZiOy8Ncir8sYo/oawdYAz7l8DoqiKGqStewBnW/5vi9VVcnZ2ZnaMf/8889RByMWRSHr9VrteEMO4FyCMAw/3EW3aRoGqmIU730PXfv+dYMi33KtnTjILeHijTAMxRijOoMkCIJRRgsnSaK+hbrWq6I5C8Pwt/J9X87Pz486xm63+21mjDFmMa+huptKd+4+C2Qi/9xsuv9c6Gj8D3WzFqIokjAMv3xY2u12YowRY4yUZTnKuXzdxiAIDvp72e/3L38bZVkSONzGbJH3aoqzLOY868W1CsOwTdNU/fXTe7+Doihmtxqp7/ttHMdtURRfrm9y7LlKkmSR39sgCNosy1TOZ1mWg+x74fu+Whvb9vl3nud5r5WCqcEqEyFcvFsa68e/NuSSrxp7dbzGvh3/rjAM2zzP1S6Mp/xOpn4hjeNYfUG3j5RluYixQkEQqK823DHGqIQM3/cHa2OnKIpJ/23MsDIRwsWHpf1kqr2yZVdTXGlU49yO8R1IkkT9/PY1pQup9tPqsZqmsbqyq8ZGiR/d4NM0VX2o+EifJavHamNnjG0YTln220Y7LVcmQrj4sHzfV78oanc3aj8RjLX2vcvhorshjnlRPFbTNIOFVa1y6RzaChlDhAvf9wd/JffWsTsg+74/Wi/Ve20dMnwTLg6qTIRw8Wm5tpvo60rTVK1dbfvcDTrWeXU1XIz9pNWXMca5MQZRFFnrqfhKXdejjmHRDhdDbEJ4qEM3DbTZxs6Qr3YJFwdVJkK4+LLiOFb4uv/j2KeA90rjovXa2AM4XQsXLt8Qv+LKGJkx3q1rKctylO+7Zrhw4ab91bXLhTZ2mqYZ5BUv4eKgYvnvQ5RlKbe3t2rHOz8/l6IoTv73gyBQXf1zv99LHMeLnM7n+77keS5PT0+q65uMyfM8McZYnTYchqFUVaW6xsqQVquV1HU9qanWZVkePcVZ2/n5uRhjPvz/jTHW29jxPE/yPJ/U73hOCBcHyrJMHh8f1Y63Wq0ky7Kj/z3f96UsS7V1OERE0jRd5Jzx7oZ4dXVluym92QwYSZKIMWZy4czzPPn169ckFolL01QuLi5sN0NEngPGe9euPM+dCRad7u/i9U7LGE8k9rtQJlFDdPkd+/5Xe5CUre45269FkiSZ1NiKQ439ekt7TRhbhhrIrPFaJI5jJ7+rr1/Fab861qa51hCvRQ6qTIRwcVQNMcDz0PflGl/q18qytHYebYeLqY6vOMRYv9e5BIvOEGvRaISLsWeGHKobAD7ErLohaN3QCRcHFWMujlVVlWo3qud5UhTFp8sdi4jEcSw3NzdqP3e73U6iO3gop7ySmorVaiVxHA/6M7SXmnfBer2WPM9tN+NfXHkd8tbFxYVEUSRpmk7ilViaprweGRHh4gRDDPD8bIBmGIa9BoC+td/vJUmSRQ7g7BRFIbvdznYzBnNIYD3VHINF5+rqatGh+1hZlkmaprabcRDP82b9UOEawsWJsiyTh4cHteNdXFy8+9Tk+74URaE6gDNJkkUO4Hxrzhcaz/MGueiHYejk072m+/t7iaLIdjMm4eLiQvXaNLT1ek3vxUj+sN2AKUvTVMIwVBshfXV1JVVV/dZLoT397Pb2VnUa65QVRSFZlql36Xa7N4rIv6btvd5Weuju7jRNJc9ztR6qIWYquaosy9F2M8a4siyjd2oEhIsemqaROI6lqiq1C26e5y/bSOd5rnoDenx8nPXT+inSNJWfP3/2OsZ2u33ZstoYc9QNqdt6eoj31p7nSRzHaq/UiqIY/N366221uy3VO6+3ZI+iaNCQ43melGU5qR6MzWYjxhip61rquhYRkSiKxPd9iePYqXER3d9M0zQvATwIAgmCQKIoGjR4Dz0eCf+IxP7I0knXEKtlai/trbEqqGbZni3Sty3d70hzD4MoitSnOmtNwRtyqmG34+uxq4x2O9UOOU2z7/4t2teGt7pVKA/52w7D0PoKqoduuuf7fpskyWCzUPqs3MlskYMqEyFcqJR2GNCkuZ+JVrkULo65ARhjBt+bQnvKcd/f/VBTDTU3Extq3ZKmaXq1b8hwURTFSW2Lomj0dTOqqjppifqhlpTvM+2YcHFQZSKEC7Wy/VTwEe2dWDXKpXBxSHuMMaOeR801JPo+fWuHnbYdZm8P3/fbPM/V29rnRjRUuOi7JseYe4Bo9JpqP7w1TWP174FwQR1VLm3a03F1W27XwsVHNwGbW5trXVD77HYbBIH6U+4Qm0m9riF6MU7t/RkiXGgt9uX7/uA9GJqvY7Uf3k7d7I9wcVBlIoQL1RriYnyqIVYc1CrXwsV7bXJhO3Ot1RlP/fmaF/SmaUbr/dFeSffUvyXXdy8eekyI9m69mg9vpz40EC4OKlbo1FbXtRMjzLfb7WQWt3HF6/N1fX0tURRZn4qoNbvnlO9kN8tASxzHn+6oqamqKomiSPb7vcrxXFkfQXvxO2OM6no9r93e3qqvp6N5TXPh9zlnhIsBVFUll5eX1n7+krdQ76OqKrm9vZXv3787s1CUMUa2223v45yyW2qapmrTPS8vL0cLFh3tpfpth/Vuqqm2Iaan7/f7Qf6GjDGy2WxUjsVW7MMiXAykKIrBngi+Esfxyzx3HCfLstFvgl/RWKfilKc0rRvz4+Oj6vL1xyjLUn78+KFyLNsLLw11Duu6Vr9WlWU52MONVmih52JYhIsBJUmi8tR5DBtPiBiWRtfysU9pURSpLLrU7WNjU5ZlKvvIeJ5n7bPs9/tBA5r2qr1D9vyVZanyusulRcXmiHAxMM33vl95eHiw9oSI4WiExWM3MdO6iaZpav31XNM0aq80bK3uOPSS/Vo3bBGR3W43+N5FbGHgPsLFwJqmGWWA59K3UJ+7vk/ex+5Po/Gd3e12zoTdsixV3tWvViuF1hxvjN5IrZ8xpbYOtXMwCBejGHqA536/d2KGCoYz5hiaMAxVuoxd28dGK+jY6L0YYxdjrZ8xRlu1/h4Y1DkcwsVIiqJQG1j2lgtTJjEfGkF1v98713VdFIVK17+NID/GDVurN2BKbcVw2BV1RN1Wv5q7OT48PIzyx4zDdDt3djeg7r+LPI9On8IgMo2b55CzBfooikKurq56HWPsp12NwaiH0Pp9jdXLtt/vB90ZF/0QLkZUFIX6H8N6vRZjjDPvtpek2x46iiIJw/DocQ1ji6LooCc+jXDh6pNlWZa9w8WQ24G/Z6ybtdZDypjtHft3gcMRLkaSZdlgg8HyPJeqqujBGEEcxxLHsdpUTdf4vq8SgF17JdLRCj1hGPL3BnyCMRcjSJJEbm5uBju+53lSliUjnwcShqEURSFN08jPnz9lvV7PMliI6HT5b7dbJ1+JdDRmjbAAE/A5wsXAwjAcZSnps7MzZ58Wp6p7jfDr1y9Zr9eLeL+rcdN0/YnexqJkwNIQLgbk+76UZTnaTeni4sKZPTGmrAsVT09Pi3unqxEuXF96XqN99BICnyNcDKgsy9G7z6+urlhM60S+70tRFIsMFR2NmyY9FwAIFwPJ89zaDer+/p6L35GiKJK6rmW9XttuilUa3xuXx1sAGAfhYgBJkvSe7taXMYau2wOlaSpPT0+LGFMB93tWgDkgXCgLw1Du7+9tN0M8z3N2rQGXFEUhd3d3tpuBEdGzAgyPcKHI932nbujn5+csrvWJoigW/xoEAIZAuFBkjHGua329XjPA8x1ZlhEsAGAghAslRVE4u/zz/f09u6a+EkXRoIuawW0sgAUMj3ChIEkS1afg/X4vt7e3ascTeZ4Wy0X1n7VHsFz8HQDDY2+RnqIoUh/AGcexGGMkCAK10NItEb707dmzLBvt1dV2u5W6rqWqKqnr+mXxplPG5RhjRpnarPFzuHkDIFz0EASB+lPw9fX1y80nTVPV3TbPz88lz/PFjsEIgmDQKcK73U7KshRjjBhjFhviXA8Xc971FXAF4eJEQyzt/fj4+Nvy3U3TSBzHUlWV2s9Zr9dS17VkWaZyvCkZ6jM/PDxIURSzuOFoLI3t+gJurocfYA4Yc3GiPM9VB3But9t3exTqulbvabi5uZE4jlWP6Trf99U/82azkW/fvkmSJIMHi7EWRFtCuNBo3xyCJDAkwsUJtKcx7vd7SZLkw270sizVB3gWReH8TUBTHMeqvUyXl5cvS4aPYayZSBo3zbOzM2d7B3zfVzmXrm/OBthGuDhSHMfq0xjTNP1ySeIsy+Tx8VHtZ3qeJ0VRLGaJcK2puPv9Xv78889RFycbexrxbrfrfQxXpz5rtGu/3xMugC8QLo4QhqH6TeXHjx8HHzNJEpULf2dJK3hq3ewOCYLaxn6FpdF74eprN412sTcJ8DXCxYG67bg1u9Y3m42kaXrwP98N8Nzv92ptWK1Wvw0inauzs7Pex9hsNlbC2BTDxWq1cu7ViNa4G8ZbAF8jXBxIewXO/X5/0oWuqqqjAskhrq6uZj09VavXwkYIi6JIJRgdQ+vm6dp3KkkSlYcDFmEDvka4OECe57JarVSP2Wcxq6Io5OHhQbU9eZ4vaoDnKWzcVGzcoOu6Vnn9lqapU2N6NEL5fr/ntQhwAMLFF5IkUV946fr6uvcFKkkS2W63Si36ZwVPl24GLtlsNqP/zDAMrW2uphGkPM9T72U7VZqmKj1A9FoAhyFcfCIMQ/Wu8IeHB7VjRlGkOv7i7OyM98kOsTkWRmtsyc3NjfWxF77vqy2gtpQB0EBfhIsPDLEC53a7VX2S6wZ4alrSDJJjjLGvx2tpmo7+M1+rqkqtZ8z2077W3/FutyN8AwciXHzAGKM6kK4bwKm934QxRq6vr1WPuV6vnRuM54KxxqSEYejE8uxaPSc2A2uWZWohbQmzqgAthIt3aM8MEXkeIzHUwjt5nqsusCUicn9/zwDPN8YIXEP0mJ2qKAq11242AmuSJGoL3u33e3r0gCMQLt5IkkR9EN3t7e3gXcPaAzxFnntF5jDAU3Nq5ZDnw/d99R6zvjSf1u/v70cb4Jkkidzf36sdL8/zxe5yC5yCcPFKGIaqFySR51kGY3RxN00jSZKoDvD0PG82AUNjamW3ZPoQgiAQY8xoe4gcKs9z1e/U3d3d4MvO53mu+ne83+95JQIciXDxf7qnRk273W7U1RWrqlLvej4/P5/FhVVrbYLVaqUeMOI4lqqqnAsWIs+hVbu3Yb1eS1VV6vuPhGEoVVWpTx2n1wI4HuFC/gkWmu+5hxrA+ZWyLOXHjx+qx1yv186sV3AqzeCodXMMgkDKspSfP386McbiI0VRqL9yOzs7k6enJynLsvfYniAIpCgK+fXrl3pA2+12TgyuBaaGcCHPTybaFyUbG1y9/tnaiz7d3d05u9PlIbTHvJyfn7/cHI/tnYrjWIqikL/++kt95dehDDUYc7Vaya9fv16WtT90TYwgCCRJEjHGyF9//TXYYmPMmgJO84ftBtiWpqn6henh4cH6yPI4jqWua9Un4u4pc4rbTdd1LZvNRn3tiNVq9RIQNpuNVFUlTdO8/KfI840wCAIJw1CiKHK6l+IjVVXJ7e2t2uyLt87Pz+Xu7k7u7u5eltiu6/q375rv+xKGoYRhOMo5/PHjB+taACdadLiIokju7u5Uj7ndbp142mmaRqIokl+/fqkds1sivM++KDYVRTHowlQXFxdWF74aWpZlEkXR4J/R8zzr53K73fI6BOhhsa9Fuvfdmk7d6XQoVVXJ5eWl6jGnvIJnURQqs0aWLI5j1dkjLrI1XgqYk0WGi6EWKupeRbhkiB1UV6vVZJ/qpj4w1bauR2zOASOKIuf+joGpWWS4GGIFzuvra2ffz6Zpqj7a/+bmxqlemkOVZWllh9M5qapqkr/7Q1xeXrKlOqBgceEiyzL1EfqPj49OrwXRbXCm/bRZFMUklwhfQtf+0Iwx6q/cbLu8vJzsKz/ANYsKF3Ecq492d2UA51fqulZvZzfAc2oreE6ta3+/3zs5VqQoCvnzzz8ncx4/st/vCRaAssWEizAM1S8e+/1ekiSZzMCvsizl9vZW9ZhnZ2fWt9Q+Rbeuguv2+73TYwC6xcRcDD+H6M4vwQLQtYhwMdQATpsLZZ0qyzL1HVQvLi6cfi30kaIo5Pv3784+eXc3Pte/Y1VVSRiG6t+roW02GwmCwPnzC0zRIsJFWZbqO03++PFjsk87SZKoP2leXV1N4vXQW8YYiaJIfcBrX9vt9mWvjCnoxvVcX187G9Zeu729nex6LcAUzD5c5HmuvhjPZrOZRJf6R4Ya4Jnn+SQHeHZd+9p7spzq9vZ2siuhdt8BV3sxNpuNfPv2bbJTqYGpmHW4SJJEfYdE1xbKOtUQYw6mvEV7t/vn9+/frU1VfXx8nMWNr65riePY6rl8a7PZyPfv350evwLMyWzDRRiGg4wDmFNX6hALbHUBY6q61yTfv38f7en74eFBvn375uQibH3YOJdvvQ4VU/5eAlMz271FhggXVVVN5h34oZIkGeSGFgTBp8ctisLpi70xRowxEgSBxHEsSZKoLby23+/FGCNlWUpZlgeFVY3zZSu4DHku37PdbqUsSymKwnpYq+u69wytMT+D9myyIdn6m9C4brl87dPyHxGJROTJcjsA5wVBIFEUvezMechYnt1uJ3Vdv+zyaYyZXUA9RXcuu/PZJ2zsdruX81qWpfVAAUBuCRdAT1EU/fbf324VjsN05/Ht+XxPt6X9Ep4AgQkiXAAAAFW3sx3QCQAA7CBcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVYQLAACginABAABUES4AAIAqwgUAAFBFuAAAAKoIFwAAQBXhAgAAqCJcAAAAVX/YbgAAQCQIAgmCQKIoEhGRMAzF9/0v/726rn8rY8ywDQUOsLhwEYahhGEoQRBIXddSVZVUVWW7WZPkwrl83YamaaSqqtEvrkEQvLRDRMQYI1VVSdM0o7ZjDl6fS1u/z7FEUfRSYRiK53knHefi4uJf/9tut3v5HpZlKXVd92wtcLxIRNq5V5ZlbV3X7Xvqum7TNLXexqnUV+cySZLB25AkyYdtaJqmzbKs9X1/0DZEUdQaYz5sQ1EUg7dhLrWEc+n7fpskSVuW5bufc0h1Xbd5nrdRFFk/D9QiKhOZebjwfb+tquqgP0BjzOQvYHM/l77vt0VRHNSGqqraMAwHORd5nh/UhqZpBmvDXGru5zKOYyuB4iNd0AiCwPq5oWZbmciMw8UxN8NOVVUEDMVzqd2OYy/SdV2r/z4PvRl2pnpTHKMODYpTO5e+77dpmn7Yu+YKYwy9GdQQlYnMOFwcexPoEDB+r1OCRSfLMrV2pGl6UhvKslRrQxRFJ7VhKjfFMevYYNEZIrRqVhzHbdM0J302WwgZlHJlIjMNF77v9/pjI2D8cx5PDRZt+3xT1TqPfZ4CtW7sH40LOPRcEDCe69Rg0Ynj2PpnGOJz2UbIoJQqE5lpuEiSpPcf2tIDRt9g0dEY4Hlqj0FHowclCILe54KAoXMD1uyN0iqNa44r5jCAlrJa2WwX0ermivdxfn4uxpiD5prPje/7YoyR8/Pz3scKgqD3Mfr+PjW+Dxqfw/M8Mca8TFtdmqIoZL1e9z6Oa+fP933J89x2M9Ss12up61riOLbdFEzUbMOFxo1AZJkBQzNYiLh3IziV1udYasDQChYiImdnZyrH0ZIkycnrVLjK8zz5+fOnlGW5qOsfdMw2XGhaUsDQDhbdMedAcyGipQUMzWDhojk/4a9WK6mqajHfVeiYbbjQXtVvCQFjiGAxJ9orbi4lYMw9WIjMp3fuI2dnZ2KMkSRJbDcFEzHbcFGWpfox5xwwCBZfM8bIfr9XPebcA8YSgoWIzO6VyHs8z5P7+3tJ09R2UzABsw0XVVXJbrdTP+4cAwbB4nBDDNqba8BYSrAQkUGuNa66u7uToihsNwOOm224EJHBuvDmFDAIFsfJ83yQG8ncAsaSgoWILG7zw/V6TcDAp2YdLowxcnl5Ocix5xAwCBbHa5pG4jhWfz0iMp+AsbRgITLMa1jXETDwmdlvud59+e/v79WP3QWMKIomt702weJ0VVVJFGKpkeoAABAySURBVEVijFF/194FjCiKJvk0vMRgIfL8ubMsU50iu9vtpK7rl63n3+rWbnlvy/WxdL9rBnriPZHYX81r8Bpy9bypreSptfLmoYwxvducZZn1NrytMAwH20Niiit5jr30te3P+973oY+yLNs0TU9afjsIgjaO4zbP81H/tjsaq/BSs6pMZCHhQoSAITJ+sGjb+YYLEQJGVzb21LD9md+rJEmO+j6UZTnIPilBELRpmo76t86eJNSrykQWFC5Elh0wbASLtp13uBAhYNjarMv25/7s+/DZBndN07RZlo12rYiiaJTfUdM0bRAE1s8/5URlIgsLFyLLDBi2gkXbzj9ciCw3YNjcBdT2Z/+qut6DLMteyuZurkEQDP77qqrK+nmnnKhMZIHhQmRZAcNmsGjbZYQLkeUFDNvbi9v+/FOtKIoGvR5o7EBMTb4ykYWGC5FlBAzbwaJtlxMuRJYTMGwHi7YlXPStvn9Tn3Hle0pZq/luuX6IoihmvQ4G003H101TnfM6GEuYbhpF0aTXsDlElmXy/fv3Qb6rrH8BkQX3XHQ1xx4MF3osOkvquehqrj0YLvRYdDQ/VxAEbZ7nbV3Xv/2Mpmnaoihm/SQ+1LUiTVPrn42yVpkI4aIVmVfAcClYtO0yw4XI/AKGS8GibfXCRZqmB/28PM9H/w6NVb7vfzrD5RRN0zjxapiyUpkI4eKl5hAwXAsWbbvccCEyn4DhWrBoW51wkef5UT+zKAor36OxSvv3zODOxVYmQrj4raYcMFwMFm277HAhMv2A4WKwaNv+4SKO45N+7py7+7WvIax9sdjKRAgX/6opBgxXg0XbEi5EphswXA0Wbds/XLwdX3GouXf3a19L6L1YZC17tshHpjaLZOhZIUOMJl+aKc4iGXJWiO3vVJIkJ28y5nmexHGs3CJ3NE0jSZKo/Y7SNJ39zBv8G+HiA1MJGEMHi8vLy0nuzumiKQWMIYPFw8OD5Hk+yLEP1XcXzzmHC5Hn72qapirH8jyPXVMXiHDxCdcDxhjBgvnquqYQMIYOFrZvNEEQ9N6mfAlP4kVRyOPjo8qxtIIKpoNw8QVXAwbBYrpcDhhzDxYi3OiOofV65OzsTKIo6t8gTAbh4gCuBQyCxfS5GDCWECxEdF5pNE2j0BL3NU0jWZapHMuV3z/GQbg4kCsBg2AxHy4FjKUEiyiKTh7I+Zoxpn9jJiLPc9ntdr2PM/dxKvgd4eIItgMGwWJ+XAgYSwkWIno3uLIsVY4zFRq9F57n8WpkQQgXR7IVMAgW82UzYCwpWIjohIuHhwep67p/YyakKAp6L3AUwsUJxg4YBIv5sxEwlhYsgiBQeSViexqtLRrXCHouluMP2w0YUxzHEkXRbxfZqqqkLMuj36F2f2j39/eKLXzWBYzuD5Fg4a4gCCRJkt8umk3TSFmWUpblUQP/uoBhjBHP81Tb2QWMKIqkqqrFBQsRnRvbdrtd7LovRVHIzc1Nr2Ocn5+L7/uLGRC7dJHYXyp00ArD8MvlbKuqOmkJ5aGXCh9ySe8kSQ76jH13S5zj8t++73+5NHbTNG0cxyd9X4dcKrwsy0GO3baHb+zV9/fZtscv/33sJmXvmfO+IoeUxvUoiiLrn4MavDKRmYeLJEkOvlA3TXPSF3/IgDGUQ4OFCOHibR2798IpO2kOGTCGcszntBEuNLYUX/omXIduT/8Z9hpZRM17b5EwDCXP84O7mD3Pk7IsJQiCo37OkGMwhsCrkH6OfU21Xq+PXrhpyDEYQ3D1VchrfVfl3O12ixvI+ZbGLBntPXDgplmHi2OCRcfzvJNuvFMJGASLfrIsO2n8S5ZlR6/EOpWAMYVgcewDw3uWtLbFR+q67j1rRON3AffNNlyEYXjyk8rFxcVJ6dr1gEGw6O/Um+ipmze5HjCmECxECBea+g5oHWpwOtwy23DRdz71qf++qwGDYNFfGIa9pjKe+p1yNWBMJViI6ISLpb8S6WjMllnCxm9LN9tw0fe9Xp+LkWsBg2Cho+8Fsc87f9cCxpSChQg9F5o0wgXjLuZvtuGi742g78XIlYBBsNBjewEgVwLG1IKFBtvn3CWsUYFDzDZcuMB2wCBYzI/tgDHVYNH3YWGpC2e9h3OBQxAuBmYrYBAs5stWwJhqsBBhhoImjZ4Lfh/zR7gYwdgBg2Axf2MHjCkHC7iHcDF/hIuRjBUwCBbLMVbAIFgAOBbhYkRDBwyCxfIMHTAIFgBOQbgY2VABg2CxXEMFjDkFC9aocAvTeuePcGGBdsAgWEA7YMwpWIj0Dxesy/APzgUOQbiwRCtgECzQ0QoYcwsWGo7do2jOWF0ThyBcWNQ3YBAs8FbfgDHXYKExfZIn9mca54GFuOaPcGHZqQGDYIGPnBow5hosRHQWfmL65DON88BCXPNHuHDAMQFjv98TLPClLmAcuj32nIOFiM6Tsu3l313R9zywlPoyEC4cURSFfPv2TR4eHj78Zx4eHiQMQ4IFDlJVlYRhKLe3tx9e0LfbrXz//n3WwUJE50mZcPE83qLvlun0WizDH7YbgH/UdS1JkkiaphKGoURRJE3TSFVVUlUV7ylxtKZpJMsyybJMoiiSIAgkCIKX79SSpmhut9teN8bz83PxfX/Rf4caAYtwsQyECwc1TSPGGOaCQ9XSv09VVfV+6o7jeNE9h3Ec9z4G4WIZeC0CYBE0bmoaN9cpI1zgUIQLAIug0XOzWq0WO2skSZLe633s93vCxUIQLgAsQlVVB8+e+czcB79+RONzL/3V3JIQLgAshsbNLU3T/g2ZmDAM5eLiovdxyrJUaA2mgHABYDE0bm6e5y2u90IrUBEuloNwAWAxyrJUWcQpz/NF7bGhMZBzs9ksehrv0hAuACyKVu/Fkl6PaGzctuQpvEtEuACwKFo3uZubGzYzOwKvRJaFcAFgUYwxKrNGRHgaP9TDwwOvRBaGcAFgcfI8VznO+fm52rFctt1ue/37SzhH+B3hAsDiFEWhtjvn1dXV7GeP9Omh2Ww2LJy1QIQLAIvTNI3q0/T9/f2sx18URXHyq6Qsy3Qbg0kgXABYpDzP1XovRJ7Hcsw1YDRNc1LvzI8fP1iVc6EIFwAWSbv3wvO8WQcMY4xcXl4eHMh+/PixqOm6+B3hAsBiZVmmNnNE5J+AEUWR2jFdUhSFhGEoDw8PH/4zm81Gvn//TrBYuD9sNwAAbErTVH7+/Kl2PM/z5OnpSa6vr2c5S6Kua0mSRNI0lSiKXnpq6roWY4zUdW23gXAC4QLAopVlKY+Pj7JarVSPe3d3J1EUSZIks1zjoWkaKcuSxbHwLl6LAFi8JElUB3d2VquV1HWtsjcHMCWECwCLd+psiEN4nic/f/50YrCn7/sSRdFLAUMhXACAPL8e+fHjx2DHv7i4kF+/fr0MihxTFEVijJG///5bnp6eXqptWynLkqABdYQLAPg/aZr2Xur6K+v1Wn79+iXGGEmSZLCt233flzRNpa5reXp6kouLi3f/udVqJU9PT7McfAp7CBcA8EoURYOMv3jr4uJC7u/v5e+//5ayLCVJEgmCoNcxwzCUNE1feinu7u7k7OzsoH/36uqKjdightkiAPBK0zQvrxE8zxvlZ65Wq5fZKvv9XqqqelnZ8rMVLqMoEt/3JQxDCcOwd3vX67VUVUUvBnojXADAG1VVjR4wOp7nycXFxctrjJubm1F/fpZlhAv0xmsRAHhHFzDGeEXiEs/zmDqL3ggXAPCBpQYM21NmMX2ECwD4xBIDBlNT0RfhAgC+0AWMoaepumKOy5VjXIQLADhAFzAeHx9tN2VwVVXZbgImjnABAAdqmkbiOJbr62vbTRkU4QJ9zTZc9O3WY9tgPXO5UH223gCO0/c7YXv8Q57n8ueff87yNclut2OnU/Q223DR9+I1lxuihr43VY2g5sLvs29g3Ww2vdswF32/Ey78fVZVJWEYyu3tre2mqErT1HYTMBORiLRzqzAM2z6CILD+GVwpF86l7/tt0zQntyGKIpVzUdf1yW1I09T679KlmtO5DIKgNcac/HlcURSF9XNJzaIykZmGCxE5+Y/dGGO97a7VqedS82KVZZn132eSJCe1oWma1vd9679HlypN09mdyyiKJhsysiyzfv6o2VQmMuNwEQTB0U+7TdPQa/FOhWFo/Vz6vt9WVXV0G8IwVD0Xp9w8kiSx/jt0sY79fbZt28ZxbL3dX9WUQkZRFFzzKO3KRGYcLkSOuykOcSOaU7lwLo8JGC60oW0JFks+l0EQtEVR9HqlN4S6rtssywgV1FCVicw8XIgc9j7UGMMf2gEVhqH1c+n7fpvnufNtqOt6Ek/Ztmsp5zJJkrYsy08/55CapmmLopj8eaQmUdl/5DlcPMkChGEocRz/trStMUbKsnRi9PmUuHAufd+XOI4lCAIJw1CqqpKmaaQsy9GmEgdB8HIefN8XEXnZLpvpfMdZ0rnsPmcURXJ+fj7Yz9lsNmKMeSlgJLeLChcA4KIoiiQMw5egHASBnJ2dHfzvb7dbaZpGqqqSuq5fQhlgCeECAFwWBIEEQfCv/72uaxb7g6tu/7DdAgDAxwgRmKLZrtAJAADsIFwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFQRLgAAgCrCBQAAUEW4AAAAqggXAABAFeECAACoIlwAAABVhAsAAKCKcAEAAFT9ISKNiGxsNwQAAMxC/f8BBqgHK2JRnjQAAAAASUVORK5CYII=" },
      'muse': { kind: 'svg-data', value: "data:image/svg+xml;utf8,%3Csvg%20width%3D%2232%22%20height%3D%2232%22%20viewBox%3D%220%200%2032%2032%22%20fill%3D%22none%22%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%0A%3Cpath%20d%3D%22M10.5119%206.03125C10.5023%206.03125%2010.4927%206.03128%2010.4831%206.03133L10.4436%209.28995C10.4526%209.28986%2010.4616%209.28978%2010.4707%209.28978H10.4707C12.6156%209.28978%2014.2792%2010.9809%2017.8952%2017.0717L18.1157%2017.4425L18.1301%2017.4668L20.1543%2014.4297L20.1403%2014.4062C19.6639%2013.6315%2019.2062%2012.9186%2018.7673%2012.2677C18.2583%2011.5135%2017.7715%2010.8397%2017.2991%2010.2382C14.907%207.19246%2012.906%206.03125%2010.5119%206.03125Z%22%20fill%3D%22url(%23paint0_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M10.4832%206.03133C8.07758%206.04371%205.95081%207.5993%204.4151%209.97968C4.4106%209.98665%204.40611%209.99363%204.40161%2010.0006L7.22059%2011.5349C7.22516%2011.528%207.22976%2011.5211%207.23436%2011.5142C8.13112%2010.164%209.24711%209.30277%2010.4438%209.28995C10.4528%209.28986%2010.4618%209.28978%2010.4709%209.28978L10.5121%206.03125C10.5025%206.03125%2010.4929%206.03128%2010.4832%206.03133Z%22%20fill%3D%22url(%23paint1_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M4.41535%209.98047C4.41086%209.98744%204.40636%209.99442%204.40187%2010.0014C3.39273%2011.5723%202.64046%2013.5%202.2339%2015.5796C2.23214%2015.5886%202.23039%2015.5976%202.22864%2015.6066L5.39564%2016.3538C5.3973%2016.3448%205.39896%2016.3358%205.40063%2016.3267C5.73914%2014.4991%206.38363%2012.8041%207.22083%2011.5357C7.2254%2011.5288%207.23%2011.5219%207.2346%2011.515L4.41535%209.98047Z%22%20fill%3D%22url(%23paint2_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M5.40046%2016.3253L2.23373%2015.5781C2.23197%2015.5871%202.23021%2015.5961%202.22846%2015.6052C2.00677%2016.7488%201.89399%2017.911%201.89162%2019.0759C1.89161%2019.0853%201.8916%2019.0948%201.8916%2019.1042L5.13949%2019.3947C5.13923%2019.3853%205.13896%2019.376%205.13874%2019.3665C5.13715%2019.2989%205.13634%2019.2304%205.13631%2019.161C5.13793%2018.2189%205.22467%2017.2789%205.39547%2016.3524C5.39712%2016.3434%205.39879%2016.3343%205.40046%2016.3253Z%22%20fill%3D%22url(%23paint3_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M5.23828%2020.4083C5.18002%2020.0735%205.147%2019.7348%205.13949%2019.395C5.13923%2019.3855%205.13896%2019.3762%205.13874%2019.3667L1.89162%2019.0762C1.89161%2019.0856%201.8916%2019.095%201.8916%2019.1044V19.1063C1.8916%2019.8313%201.95207%2020.5101%202.06958%2021.1373C2.07127%2021.1463%202.07294%2021.1552%202.07467%2021.1643L5.24319%2020.4354C5.24152%2020.4264%205.2399%2020.4174%205.23828%2020.4083Z%22%20fill%3D%22url(%23paint4_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M5.97788%2022.0873C5.62446%2021.7015%205.37433%2021.145%205.24283%2020.4334C5.24117%2020.4244%205.23955%2020.4153%205.23793%2020.4062L2.06921%2021.1352C2.07091%2021.1443%202.07258%2021.1532%202.07431%2021.1622C2.31381%2022.4197%202.78352%2023.4677%203.45618%2024.2605C3.46216%2024.2676%203.46816%2024.2746%203.47418%2024.2816L5.99676%2022.1076C5.99045%2022.1009%205.98413%2022.0941%205.97788%2022.0873Z%22%20fill%3D%22url(%23paint5_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M15.3659%2013.0742C13.4565%2016.003%2012.2997%2017.84%2012.2997%2017.84C9.75613%2021.8273%208.87619%2022.7209%207.46004%2022.7209C6.86912%2022.7209%206.37545%2022.5105%205.99724%2022.1083C5.99094%2022.1016%205.98462%2022.0948%205.97837%2022.088L3.45667%2024.2613C3.46265%2024.2683%203.46865%2024.2754%203.47467%2024.2824C4.40346%2025.365%205.71446%2025.9657%207.3363%2025.9657C9.79005%2025.9657%2011.5548%2024.8089%2014.6921%2019.3249C14.6921%2019.3249%2015.9999%2017.0155%2016.8995%2015.4246C16.3422%2014.5248%2015.8351%2013.7459%2015.3659%2013.0742Z%22%20fill%3D%22%230082FB%22%2F%3E%0A%3Cpath%20d%3D%22M18.7696%208.45312C18.7631%208.45996%2018.7566%208.46694%2018.7501%208.47379C18.2487%209.00804%2017.7675%209.60466%2017.2993%2010.2377C17.7717%2010.8392%2018.2594%2011.5143%2018.7685%2012.2684C19.3684%2011.3425%2019.9284%2010.5925%2020.4773%2010.0177C20.4838%2010.0109%2020.4902%2010.0043%2020.4967%209.99749L18.7696%208.45312Z%22%20fill%3D%22url(%23paint6_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M28.0392%208.16596C26.7076%206.82063%2025.1197%206.03125%2023.4223%206.03125C21.6324%206.03125%2020.1269%207.01209%2018.7689%208.45306C18.7625%208.45989%2018.7559%208.46688%2018.7495%208.47373L20.4767%2010.0176C20.4832%2010.0108%2020.4896%2010.0042%2020.4961%209.99742C21.3906%209.06692%2022.2564%208.60233%2023.2161%208.60233H23.2161C24.249%208.60233%2025.2161%209.08859%2026.0536%209.94106C26.0601%209.94774%2026.0666%209.95436%2026.0732%209.96109L28.059%208.18599C28.0524%208.17928%2028.0458%208.17264%2028.0392%208.16596Z%22%20fill%3D%22%230082FB%22%2F%3E%0A%3Cpath%20d%3D%22M31.8895%2018.6478C31.8149%2014.3282%2030.3034%2010.4665%2028.0597%208.18604C28.053%208.17933%2028.0464%208.1727%2028.0398%208.16602L26.0542%209.94111C26.0608%209.94779%2026.0673%209.95441%2026.0738%209.96114C27.7617%2011.695%2028.9195%2014.9199%2029.0248%2018.6468C29.025%2018.6562%2029.0253%2018.6656%2029.0256%2018.675L31.89%2018.6759C31.8898%2018.6665%2031.8897%2018.6572%2031.8895%2018.6478Z%22%20fill%3D%22url(%23paint7_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M31.8892%2018.6756C31.8891%2018.6662%2031.8889%2018.6568%2031.8888%2018.6474L29.024%2018.6465C29.0243%2018.6559%2029.0246%2018.6652%2029.0248%2018.6746C29.0295%2018.8496%2029.0318%2019.0255%2029.0318%2019.2026C29.0318%2020.2187%2028.8801%2021.0401%2028.5714%2021.6331C28.5668%2021.6419%2028.5621%2021.6508%2028.5575%2021.6595L30.6934%2023.8808C30.6987%2023.8728%2030.7039%2023.8647%2030.7091%2023.8566C31.4845%2022.6602%2031.8916%2020.9981%2031.8916%2018.9826C31.8916%2018.88%2031.8908%2018.7776%2031.8892%2018.6756Z%22%20fill%3D%22url(%23paint8_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M28.5715%2021.6328C28.5669%2021.6416%2028.5622%2021.6504%2028.5576%2021.6591C28.2904%2022.159%2027.9092%2022.4924%2027.4108%2022.6382L28.3845%2025.7068C28.5134%2025.663%2028.6389%2025.6139%2028.7611%2025.5593C28.7975%2025.5431%2028.8337%2025.5264%2028.8696%2025.5092C28.8903%2025.4993%2028.9109%2025.4892%2028.9314%2025.479C29.5752%2025.1581%2030.1193%2024.6849%2030.5593%2024.0751C30.5862%2024.0378%2030.6128%2024.0003%2030.6389%2023.9621C30.6573%2023.9351%2030.6755%2023.9079%2030.6934%2023.8805C30.6987%2023.8725%2030.7039%2023.8644%2030.7092%2023.8563L28.5715%2021.6328Z%22%20fill%3D%22url(%23paint9_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M26.7913%2022.7234C26.4648%2022.7234%2026.1767%2022.6748%2025.8948%2022.5488L24.8978%2025.6905C25.4582%2025.8819%2026.0559%2025.9682%2026.7225%2025.9682C27.3367%2025.9682%2027.9005%2025.8762%2028.4116%2025.6991L27.4381%2022.6315C27.2283%2022.6944%2027.0103%2022.7254%2026.7913%2022.7234V22.7234Z%22%20fill%3D%22url(%23paint10_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M24.7959%2021.6464C24.7897%2021.6393%2024.7836%2021.6322%2024.7774%2021.625L22.4834%2024.0108C22.4898%2024.0177%2022.4962%2024.0246%2022.5026%2024.0314C23.2998%2024.8808%2024.0609%2025.4078%2024.9241%2025.697L25.9203%2022.5577C25.5565%2022.4014%2025.2047%2022.1182%2024.7959%2021.6464Z%22%20fill%3D%22url(%23paint11_linear)%22%2F%3E%0A%3Cpath%20d%3D%22M24.7774%2021.6268C24.0893%2020.8266%2023.2381%2019.4942%2021.8991%2017.3398L20.1542%2014.4297L20.1402%2014.4062L18.1156%2017.4426L18.13%2017.4668L19.3664%2019.5467C20.5648%2021.5522%2021.5412%2023.003%2022.4834%2024.0126C22.4898%2024.0195%2022.4962%2024.0263%2022.5026%2024.0331L24.7958%2021.6482C24.7897%2021.6411%2024.7836%2021.634%2024.7774%2021.6268Z%22%20fill%3D%22url(%23paint12_linear)%22%2F%3E%0A%3Cdefs%3E%0A%3ClinearGradient%20id%3D%22paint0_linear%22%20x1%3D%2218.8088%22%20y1%3D%2216.2317%22%20x2%3D%2212.0884%22%20y2%3D%227.42566%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.0006%22%20stop-color%3D%22%230867DF%22%2F%3E%0A%3Cstop%20offset%3D%220.4539%22%20stop-color%3D%22%230668E1%22%2F%3E%0A%3Cstop%20offset%3D%220.8591%22%20stop-color%3D%22%230064E0%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint1_linear%22%20x1%3D%225.72574%22%20y1%3D%2210.5272%22%20x2%3D%2210.333%22%20y2%3D%227.02944%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.1323%22%20stop-color%3D%22%230064DF%22%2F%3E%0A%3Cstop%20offset%3D%220.9988%22%20stop-color%3D%22%230064E0%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint2_linear%22%20x1%3D%223.77317%22%20y1%3D%2215.6609%22%20x2%3D%225.62131%22%20y2%3D%2211.0086%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.0147%22%20stop-color%3D%22%230072EC%22%2F%3E%0A%3Cstop%20offset%3D%220.6881%22%20stop-color%3D%22%230064DF%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint3_linear%22%20x1%3D%223.52202%22%20y1%3D%2219.0203%22%20x2%3D%223.73586%22%20y2%3D%2216.179%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.0731%22%20stop-color%3D%22%23007CF6%22%2F%3E%0A%3Cstop%20offset%3D%220.9943%22%20stop-color%3D%22%230072EC%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint4_linear%22%20x1%3D%223.63962%22%20y1%3D%2220.5639%22%20x2%3D%223.48665%22%20y2%3D%2219.4256%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.0731%22%20stop-color%3D%22%23007FF9%22%2F%3E%0A%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23007CF6%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint5_linear%22%20x1%3D%223.54947%22%20y1%3D%2220.8609%22%20x2%3D%224.50275%22%20y2%3D%2222.8828%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.0731%22%20stop-color%3D%22%23007FF9%22%2F%3E%0A%3Cstop%20offset%3D%221%22%20stop-color%3D%22%230082FB%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint6_linear%22%20x1%3D%2218.2019%22%20y1%3D%2211.0803%22%20x2%3D%2219.4622%22%20y2%3D%229.3373%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.2799%22%20stop-color%3D%22%23007FF8%22%2F%3E%0A%3Cstop%20offset%3D%220.9141%22%20stop-color%3D%22%230082FB%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint7_linear%22%20x1%3D%2227.7838%22%20y1%3D%228.82128%22%20x2%3D%2230.4203%22%20y2%3D%2218.5198%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20stop-color%3D%22%230082FB%22%2F%3E%0A%3Cstop%20offset%3D%220.9995%22%20stop-color%3D%22%230081FA%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint8_linear%22%20x1%3D%2231.0561%22%20y1%3D%2218.8904%22%20x2%3D%2229.3875%22%20y2%3D%2222.2622%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.0619%22%20stop-color%3D%22%230081FA%22%2F%3E%0A%3Cstop%20offset%3D%221%22%20stop-color%3D%22%230080F9%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint9_linear%22%20x1%3D%2228.0615%22%20y1%3D%2224.0495%22%20x2%3D%2229.6212%22%20y2%3D%2222.9872%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20stop-color%3D%22%23027AF3%22%2F%3E%0A%3Cstop%20offset%3D%221%22%20stop-color%3D%22%230080F9%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint10_linear%22%20x1%3D%2225.6157%22%20y1%3D%2224.2585%22%20x2%3D%2227.7831%22%20y2%3D%2224.2585%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20stop-color%3D%22%230377EF%22%2F%3E%0A%3Cstop%20offset%3D%220.9994%22%20stop-color%3D%22%230279F1%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint11_linear%22%20x1%3D%2223.731%22%20y1%3D%2223.0623%22%20x2%3D%2225.2892%22%20y2%3D%2223.9791%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.0019%22%20stop-color%3D%22%230471E9%22%2F%3E%0A%3Cstop%20offset%3D%221%22%20stop-color%3D%22%230377EF%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3ClinearGradient%20id%3D%22paint12_linear%22%20x1%3D%2218.9779%22%20y1%3D%2216.3045%22%20x2%3D%2223.9693%22%20y2%3D%2222.5803%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%0A%3Cstop%20offset%3D%220.2765%22%20stop-color%3D%22%230867DF%22%2F%3E%0A%3Cstop%20offset%3D%221%22%20stop-color%3D%22%230471E9%22%2F%3E%0A%3C%2FlinearGradient%3E%0A%3C%2Fdefs%3E%0A%3C%2Fsvg%3E" },
      'omp': { kind: 'svg-data', value: "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2064%2064%22%3E%0A%20%20%3Cdefs%3E%0A%20%20%20%20%3ClinearGradient%20id%3D%22omp-gradient%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%220%22%20stop-color%3D%22%23ed4abf%22%20%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%22.5%22%20stop-color%3D%22%239b4dff%22%20%2F%3E%0A%20%20%20%20%20%20%3Cstop%20offset%3D%221%22%20stop-color%3D%22%235ad8e6%22%20%2F%3E%0A%20%20%20%20%3C%2FlinearGradient%3E%0A%20%20%3C%2Fdefs%3E%0A%20%20%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2212%22%20fill%3D%22%230f0a14%22%20%2F%3E%0A%20%20%3Cpath%20fill%3D%22url(%23omp-gradient)%22%20d%3D%22M14%2016h36v8H40v32h-8V24h-6v22h-8V24h-4z%22%20%2F%3E%0A%3C%2Fsvg%3E" },
      'opencode': { kind: 'png-data', value: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAABzUlEQVR4AeycQQrCQBAEF1+g6J/0o5LPCXmCnnNx0E2nNqGEPciw024VffV0PZ/fHo7BqflBCSgAxd+aAhQAE4DjbYACYAJwvA1QAEwAjrcBCgAIDBRpA2AZClAATACOtwEKgAnA8TZAATABOD7egNc8tz2ftJ+4gPQD9r5fAbDBDQXALx00XgGwGAUoACYAx9sABcAE4HgboACYABxvAxSwJHC7XFryLNP4bzYg7KBar4CKUHiugDDgar0CKkLhuQLCgKv1CqgIhecKCAOu1iugIhSeKyAMuFqvgIpQeK6AMOBq/XAC7o9H6z5fdlRAtp4PJ2BrAHSeAmADClAATACOtwEKgAnA8TZAATABON4GKAAmAMev2AD4JTuNVwAsTgEKgAnA8TZAATABON4GKAAmAMfbAAXABOB4G9ApoPe6AnoJdt5XQCfA3uvDCXhOU0ueXmBr3x9OwNoPHH2fAmBDClAATACOtwEKgAnA8TZAAX8QONAVGwDLVIACYAJwfLwByf/+2WJ32k9cQPoBe9+vANigAhQAE4DjbYACYAJw/A8NgH/pQeMVAItVgAJgAnC8DVAATACOtwEKgAnA8TZAATABON4GFALS4w8AAAD//x7wkLQAAAAGSURBVAMAKj5LkLSa6SQAAAAASUVORK5CYII=" },
      'pi': { kind: 'png-data', value: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAABX0lEQVR42u3TQQ0AIQxFQRyiACMrgcOaIUERpzXRldE0TJOn4E/bmU8or5Z9RgDAEAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASASgDo74rMbn8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACoAOB2gN8ekRkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFQYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACgD4AbOYRoIFHfGyAAAAAElFTkSuQmCC" },
      'zcode': { kind: 'svg-inline', value: "<svg class=\"ah-logo\" aria-hidden=\"true\" focusable=\"false\" width=\"425\" height=\"425\" viewBox=\"0 0 425 425\" fill=\"none\" xmlns=\"http://www.w3.org/2000/svg\">\n<path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M123 50H302A73 73 0 0 1 375 123V302A73 73 0 0 1 302 375H123A73 73 0 0 1 50 302V123A73 73 0 0 1 123 50ZM135 138H290V178L197 247H290V287H135V247L228 178H135V138Z\" fill=\"currentColor\"/>\n</svg>" },
    };
    /* <<< provider logos */

    /**
     * The mark id of an agent/catalog/provider row, or `null` when the row carries
     * none. Workers and subagents store their harness in `agent`, a catalog provider
     * row in `agent`/`providerId` and a provider tab row in `agent`; a bare `id` is
     * the last candidate so a harness row (`{ id: 'claude' }`) still matches.
     */
    function logoIdOf(agent, providerId) {
      const candidates = [providerId, agent?.agent, agent?.providerId, agent?.provider, agent?.harness, agent?.id];
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_LOGOS, candidate)) return candidate;
      }
      return null;
    }

    /**
     * PandaCode's own rule, without a bundler: a monochrome mark is inlined and drawn
     * in the theme's text colour, every other mark is a `data:` image (this bundle has
     * no build step and the DSH webview cannot resolve a relative asset URL), and an id
     * with no asset keeps the neutral lettered tile at the logo size. The mark is always
     * decorative: the surrounding control supplies the accessible name.
     */
    function providerLogo(id, cls = '') {
      const className = `ah-logo${cls ? ` ${cls}` : ''}`;
      const asset = typeof id === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_LOGOS, id) ? PROVIDER_LOGOS[id] : null;
      if (!asset) {
        return h('span', {
          className: `${className} ah-logo-tile`,
          'data-provider': typeof id === 'string' ? id : '',
          'aria-hidden': 'true',
        }, (typeof id === 'string' && id.length > 0 ? id : '?').slice(0, 1).toUpperCase());
      }
      if (asset.kind === 'svg-inline') {
        return h('span', {
          className: `${className} ah-logo-inline`,
          'data-provider': id,
          'aria-hidden': 'true',
          dangerouslySetInnerHTML: { __html: asset.value },
        });
      }
      return h('img', {
        className,
        'data-provider': id,
        src: asset.value,
        alt: '',
        draggable: 'false',
        'aria-hidden': 'true',
      });
    }

    /**
     * The tile in front of a row: the real mark when the id has one, the brand colour
     * and letter otherwise. One helper keeps every surface (harness rows, provider rows,
     * architect and worker rows, composer, status card) on the same rule.
     */
    function rowMark(agent, className, extra = '', providerId) {
      const markId = logoIdOf(agent, providerId);
      const letter = agent?.letter || (agent?.name ?? providerId ?? '?').slice(0, 1) || '?';
      return h('span', {
        className: `${className}${markId ? ' has-logo' : ''}${extra ? ` ${extra}` : ''}`,
        // A real mark needs no brand-colour plate behind it; a lettered tile does.
        style: markId ? null : { background: agent?.color || 'var(--ah-raised)' },
        'aria-hidden': 'true',
      }, markId ? providerLogo(markId) : letter);
    }

    function installStyle() {
      if (typeof document === 'undefined' || !document.head) return;
      if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)) return;
      const tag = document.createElement('style');
      tag.dataset.plugin = PLUGIN_ID;
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    /* --------------------------------------------------------------- helpers */

    const clone = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));

    function messageOf(error) {
      if (!error) return '请求失败';
      if (typeof error === 'string') return error;
      if (typeof error.message === 'string' && error.message.length > 0) return error.message;
      return String(error);
    }

    async function api(pathname, options = {}) {
      const init = { ...options, headers: { accept: 'application/json', ...(options.headers ?? {}) } };
      if (init.body !== undefined && typeof init.body !== 'string') {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(init.body);
      }
      const response = await fetch(`${API}${pathname}`, init);
      const text = await response.text();
      let payload;
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(text.slice(0, 300) || `HTTP ${response.status}`);
      }
      if (!response.ok || payload?.ok === false) {
        const failure = new Error(payload?.error?.message || payload?.error || `HTTP ${response.status}`);
        // The answer stays on the error for callers that tell one refusal
        // apart from another (a route preview answers `off: true` when off).
        failure.status = response.status;
        failure.payload = payload ?? null;
        throw failure;
      }
      return payload;
    }

    function useOverview({ poll = true } = {}) {
      const [state, setState] = useState({ loading: true, error: '', data: null });
      const alive = useRef(true);
      const load = useCallback(async (silent) => {
        if (!silent) setState((previous) => ({ ...previous, loading: true }));
        try {
          const data = await api('/overview');
          if (!alive.current) return;
          setState({ loading: false, error: '', data });
        } catch (error) {
          if (!alive.current) return;
          setState((previous) => ({ loading: false, error: messageOf(error), data: previous.data }));
        }
      }, []);
      useEffect(() => {
        alive.current = true;
        void load(false);
        if (!poll) return () => { alive.current = false; };
        const timer = setInterval(() => { void load(true); }, POLL_MS);
        return () => { alive.current = false; clearInterval(timer); };
      }, [load, poll]);
      return { ...state, reload: useCallback(() => load(false), [load]) };
    }

    function icon(path, extra) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        ...extra,
      }, path);
    }

    const icons = {
      chevron: icon(h('path', { d: 'M6 3l5 5-5 5' })),
      gear: icon([h('circle', { cx: 8, cy: 8, r: 2.2, key: 'c' }), h('path', { d: 'M8 2v1.4M8 12.6V14M2 8h1.4M12.6 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1', key: 'p' })]),
      close: icon([h('path', { d: 'M4 4l8 8M12 4l-8 8', key: 'x' })]),
      plus: icon([h('path', { d: 'M8 3v10M3 8h10', key: 'p' })]),
      refresh: icon([h('path', { d: 'M13 5.5A5.5 5.5 0 1 0 13.5 8', key: 'p' }), h('path', { d: 'M13.5 2.8V5.8H10.5', key: 'q' })]),
      copy: icon([h('rect', { x: 5.5, y: 5.5, width: 7, height: 7, rx: 1.2, key: 'r' }), h('path', { d: 'M10.5 5.5V4.2A1.2 1.2 0 0 0 9.3 3H4.2A1.2 1.2 0 0 0 3 4.2v5.1A1.2 1.2 0 0 0 4.2 10.5h1.3', key: 'p' })]),
      check: icon(h('path', { d: 'M3 8.5l3.2 3.2L13 4.9' })),
      play: icon(h('path', { d: 'M5.4 3.5l7.2 4.5-7.2 4.5z' })),
      gallery: icon([h('rect', { key: 'frame', x: 2, y: 3, width: 12, height: 10, rx: 2 }), h('path', { key: 'land', d: 'm3 11 3.6-3.6 2.5 2.4 2-2.1L14 11' }), h('circle', { key: 'sun', cx: 10.8, cy: 5.8, r: .65 })]),
      changes: icon(h('path', { d: 'M9.5 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9.5 2v3.5H13M5.5 8.5h4M7.5 6.5v4M6 12h4' })),
      flow: icon(h('path', { d: 'M2 2.5h4v3.8H2zM10 9.7h4v3.8h-4zM4 6.5v3a2 2 0 0 0 2 2h3' })),
      editPrompt: icon(h('path', { d: 'm4 10 7-7 2 2-7 7-3 1zM9.5 4.5l2 2' })),
      sideChat: icon(h('path', { d: 'M2 3.5h9v6H6l-2.6 2V9.5H2zM13 6.5h1v6h-1.5V14l-2-1.5H8' })),
      board: icon([h('rect', { x: 2.4, y: 3, width: 11.2, height: 10, rx: 1.6, key: 'r' }), h('path', { d: 'M6.2 3v10M9.8 3v10', key: 'p' })]),
      folder: icon(h('path', { d: 'M2.5 5A1.5 1.5 0 0 1 4 3.5h2.5L8 5h4a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5z' })),
      down: icon(h('path', { d: 'm4.5 6.5 3.5 3 3.5-3' })),
      up: icon(h('path', { d: 'm4.5 9.5 3.5-3 3.5 3' })),
      sendNow: icon(h('path', { d: 'M3 8h9m-3-3 3 3-3 3M13.5 4v8' })),
      download: icon(h('path', { d: 'M8 2.5v7m-2.5-2.5L8 9.5 10.5 7M3 10v2.5h10V10' })),
      upload: icon(h('path', { d: 'M8 10V3m-2.5 2.5L8 3l2.5 2.5M3 10v2.5h10V10' })),
      issue: icon([h('circle', { key: 'r', cx: 8, cy: 8, r: 5.5 }), h('path', { key: 'p', d: 'M8 5.6v2.7m0 1.8v.1' })]),
      pullRequest: icon([h('path', { key: 'stem', d: 'M4 5.5v5M9 4h1a2 2 0 0 1 2 2v4.5M8 5l1-1-1-1' }),
        h('circle', { key: 'top', cx: 4, cy: 4, r: 1.5 }), h('circle', { key: 'bottom', cx: 4, cy: 12, r: 1.5 }), h('circle', { key: 'branch', cx: 12, cy: 12, r: 1.5 })]),
      merge: icon([h('path', { key: 'stem', d: 'M4 5.5V11m8 0V8a2.5 2.5 0 0 0-2.5-2.5H8m1.5-1.5L8 5.5 9.5 7' }),
        h('circle', { key: 'top', cx: 4, cy: 4, r: 1.5 }), h('circle', { key: 'left', cx: 4, cy: 12.5, r: 1.5 }), h('circle', { key: 'right', cx: 12, cy: 12.5, r: 1.5 })]),
      unlink: icon(h('path', { d: 'm6.8 11.9-1.1 1.2a2 2 0 0 1-2.9-2.8l2.3-2.4m4.2-3.8L10.4 3a2 2 0 0 1 2.9 2.8l-2.4 2.4M3 3l10 10' })),
      alert: icon([h('path', { d: 'M8 2.5l6 10.5H2L8 2.5z', key: 'a' }), h('path', { d: 'M8 6v3.2M8 11.4v.1', key: 'b' })]),
      team: icon([h('circle', { cx: 6, cy: 5.2, r: 2.1, key: 'a' }), h('path', { d: 'M2.4 13.2c0-2 1.7-3.3 3.6-3.3s3.6 1.3 3.6 3.3', key: 'b' }), h('path', { d: 'M10.5 4.7a1.8 1.8 0 0 1 0 3.5M11.6 10.4c1.3.4 2.2 1.4 2.2 2.8', key: 'c' })]),
      search: icon([h('circle', { cx: 7, cy: 7, r: 4.4, key: 'c' }), h('path', { d: 'M10.4 10.4L13.6 13.6', key: 'p' })]),
      more: icon([h('circle', { cx: 3.5, cy: 8, r: 1.15, key: 'a' }), h('circle', { cx: 8, cy: 8, r: 1.15, key: 'b' }), h('circle', { cx: 12.5, cy: 8, r: 1.15, key: 'c' })]),
    };

    // These two source marks consist entirely of axis-aligned blocks. Use their exact
    // coordinates and colours at menu scale, including the negative space inside Pi.
    const pickerBrandVectors = {
      pi: [h('path', { key: 'top', fill: '#e48a7a', d: 'M0 0h12v8H8V4H0z' }),
        h('path', { key: 'left', fill: '#4f8eb3', d: 'M0 4h4v4h4v4H4v4H0z' }),
        h('path', { key: 'leg', fill: '#eab65d', d: 'M12 8h4v8h-4z' })],
      opencode: [h('path', { key: 'base', fill: '#131010', d: 'M0 0h16v16H0z' }),
        h('path', { key: 'frame', fill: '#fff', fillRule: 'evenodd', d: 'M4 3h8v10H4zM6 5v6h4V5z' }),
        h('path', { key: 'shade', fill: '#5a5858', d: 'M6 7h4v4H6z' })],
    };
    const pickerSymbols = {
      history: icon([h('circle', { key: 'rim', cx: 8, cy: 8, r: 5.8 }), h('path', { key: 'hands', d: 'M8 4.5V8l2.4 1.5' })]),
      model: icon(h('path', { d: 'M8 1.8l5.8 3.3v5.8L8 14.2l-5.8-3.3V5.1zM2.5 5.2L8 8.4l5.5-3.2M8 8.4v5.4' })),
      auto: icon(h('path', { d: 'M2 4.5h6m3 0h3M2 11.5h2m3 0h7M8 2.8v3.4M5 9.8v3.4' })),
      effort: icon(h('path', { d: 'M3 12V9m5 3V6m5 6V3' })),
    };

    function Dot({ tone = '' }) {
      return h('span', { className: `ah-dot${tone ? ` ${tone}` : ''}` });
    }

    function Toggle({ checked, onChange, label, disabled = false }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        disabled,
        className: `ah-switch${checked ? ' is-on' : ''}`,
        onClick: () => onChange(!checked),
      }, h('span', { className: 'ah-knob' }));
    }

    function errorBox(error) {
      return error ? h('div', { className: 'ah-error', role: 'alert' }, error) : null;
    }

    function statusText(run) {
      if (run.status === 'running') return '运行中';
      if (run.status === 'done') return '完成';
      if (run.status === 'failed') return '失败';
      if (run.status === 'cancelled') return '已取消';
      return run.status ?? '未知';
    }

    function statusClass(run) {
      if (run.status === 'running') return 'is-running';
      if (run.status === 'done') return 'is-done';
      if (run.status === 'failed') return 'is-failed';
      return '';
    }

    function futureText(value) {
      if (!Number.isFinite(value)) return '';
      const minutes = Math.max(1, Math.ceil((value - Date.now()) / 60_000));
      return `${minutes} 分钟后`;
    }

    function usageText(usage) {
      if (!usage || !usage.runs) return '';
      const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
      const cost = Number(usage.costUsd ?? 0);
      return `${tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : tokens} tok${cost > 0 ? ` · $${cost.toFixed(2)}` : ''}`;
    }

    function relativeTime(value) {
      if (!Number.isFinite(value)) return '';
      const seconds = Math.max(0, Math.round((Date.now() - value) / 1000));
      if (seconds < 60) return '刚刚';
      if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
      if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
      return `${Math.round(seconds / 86400)} 天前`;
    }

    /* ------------------------------------------------------------- settings */

    function agentAvatar(agent, extra = '') {
      const markId = logoIdOf(agent);
      return h('span', {
        className: `ah-avatar${markId ? ' has-logo' : ''}${extra ? ` ${extra}` : ''}`,
        style: markId ? null : { background: agent?.color || 'var(--ah-raised)' },
        'aria-hidden': 'true',
      }, markId ? providerLogo(markId) : (agent?.letter || (agent?.name ?? '?').slice(0, 1)));
    }

    /* ------------------------------------------------------------- capabilities */

    /**
     * The capability matrix (`src/catalog.js` CAPABILITY_ROWS) is the only source
     * of truth for what a harness can do: `true` = supported, `false` = the source
     * refuses it, `null` = the source states nothing. A value is never invented —
     * an absent answer renders 未知, exactly like the backend gates on it.
     */
    const CAPABILITY_LINE = [
      { id: 'resume', label: '续聊' },
      { id: 'planMode', label: '计划' },
      { id: 'effort', label: '推理强度' },
      { id: 'images', label: '图片' },
      { id: 'mcp', label: 'MCP' },
      { id: 'fullAccess', label: '完全访问' },
    ];

    function capabilityState(value) {
      if (value === true) return 'yes';
      if (value === false) return 'no';
      return 'unknown';
    }

    function capabilityWord(value) {
      const state = capabilityState(value);
      return state === 'yes' ? '支持' : state === 'no' ? '不支持' : '未知';
    }

    /** `[{ id, label, state, word }]` for the six features the settings line shows. */
    function capabilityRows(agent) {
      const capabilities = agent?.capabilities ?? null;
      return CAPABILITY_LINE.map((feature) => ({
        id: feature.id,
        label: feature.label,
        state: capabilityState(capabilities?.[feature.id]),
        word: capabilityWord(capabilities?.[feature.id]),
      }));
    }

    /** One compact, never-wrapping row: 续聊 支持 · 计划 不支持 · 推理强度 未知 … */
    function capabilityStrip(agent, extra = '') {
      const rows = capabilityRows(agent);
      return h('span', {
        className: `ah-caps${extra ? ` ${extra}` : ''}`,
        'aria-label': '能力',
        title: rows.map((row) => `${row.label} ${row.word}`).join(' · '),
      }, rows.map((row) => h('span', { className: `ah-cap is-${row.state}`, key: row.id },
        h('b', null, row.label), row.word)));
    }

    /** Effort support is a matrix fact, never a hardcoded adapter list. */
    function capabilityAllows(agent, feature) {
      return agent?.capabilities?.[feature] === true;
    }

    function AgentRow({ agent, expanded, onToggle, onDefault, onCopy, defaultsAgent, update, installing, installError, onInstall }) {
      const alias = Boolean(agent.aliasOf);
      const installed = Boolean(agent.installed) && !alias;
      const isDefault = agent.id === defaultsAgent;
      const availability = alias ? '需配置' : installed ? '已安装' : '未安装';
      const models = agent.models ?? [];
      const line = (label, value) => h('div', { className: 'ah-detail-line' }, h('b', null, label), value);
      // The row is exactly the cached `/updates` entry for this agent: no entry
      // means nothing is claimed, an error is a one-line 检查失败, and a `manual`
      // kind never offers an install button because no fixed command exists.
      const updateNote = (() => {
        if (!update || typeof update !== 'object') return null;
        if (update.error) {
          return h('span', { className: 'ah-update-error', title: oneLineClip(update.error, 200) },
            `检查失败：${oneLineClip(update.error, 80)}`);
        }
        const current = update.current ? `当前 ${update.current}` : '';
        if (update.kind === 'manual') {
          return h('span', { className: 'ah-update-line' }, [current, '需手动更新'].filter(Boolean).join(' · '));
        }
        if (update.updateAvailable) {
          return h('span', { className: 'ah-update-line' },
            current ? h('span', { className: 'ah-update-current' }, current) : null,
            h('span', null, update.latest ? `可更新到 ${update.latest}` : '可更新'),
            h('button', {
              type: 'button',
              className: 'ah-btn',
              disabled: Boolean(installing),
              onClick: onInstall,
            }, installing ? h('span', { className: 'ah-spinner' }) : null, installing ? '安装中…' : '安装'));
        }
        return h('span', { className: 'ah-update-line' }, [current, '已是最新'].filter(Boolean).join(' · '));
      })();
      return h('div', null,
        h('button', {
          type: 'button',
          className: 'ah-agent',
          'aria-expanded': expanded,
          onClick: onToggle,
        },
        agentAvatar(agent),
        h('span', { className: 'ah-agent-main' },
          h('span', { className: 'ah-agent-name' }, agent.name),
          h('span', { className: 'ah-agent-sub' },
            alias
              ? `通过 ${agent.aliasOfName ?? agent.aliasOf} 配置`
              : installed ? (agent.version ? `v${agent.version}` : '已安装，版本未知') : '未检测到可执行文件'),
          capabilityStrip(agent, 'ah-agent-caps')),
        h('span', { className: `ah-agent-status${installed ? ' is-on' : ''}` },
          h(Dot, { tone: installed ? 'is-on' : alias ? 'is-warn' : 'is-off' }),
          availability),
        h('span', { className: `ah-chevron${expanded ? ' is-open' : ''}` }, icons.chevron)),
        expanded ? h('div', { className: 'ah-detail' },
          line('版本', h('span', null,
            agent.version ? `v${agent.version}` : agent.latestVersion ? `v${agent.latestVersion}（最新）` : '—')),
          updateNote ? line('更新', updateNote) : null,
          installError ? line('安装', h('span', { className: 'ah-update-error', title: String(installError) },
            oneLineClip(installError, 200))) : null,
          line('位置', h('span', { className: 'ah-code' }, agent.path || '—')),
          line('模型', h('span', { className: 'ah-detail-models' }, models.length === 0
            ? h('span', null, '—')
            : models.slice(0, 10).map((model) => h('span', { className: 'ah-chip', key: model }, model)))),
          line('适配器', h('span', null, agent.adapter || '仅检测（暂不支持 headless 派发）')),
          h('div', { className: 'ah-detail-actions' },
            installed && agent.team ? h('button', {
              type: 'button',
              className: 'ah-btn',
              disabled: isDefault,
              onClick: onDefault,
            }, isDefault ? '默认智能体' : '设为默认') : null,
            agent.install ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: onCopy }, icons.copy, '复制安装命令') : null,
            agent.docs ? h('a', { className: 'ah-btn ah-btn-ghost', href: agent.docs, target: '_blank', rel: 'noreferrer' }, '文档') : null)) : null);
    }

    /* ----------------------------------------------------------- model picker */

    // Effort values are exactly what the adapters accept (p7 spec §2). `null` is
    // the CLI default, so the row always has a meaningful selection. The labels
    // are the shared vocabulary: a CLI's own palette reorders and limits them,
    // it never invents a new word for them.
    const EFFORT_OPTIONS = [
      { value: null, label: '默认' },
      { value: 'low', label: '低' },
      { value: 'medium', label: '中' },
      { value: 'high', label: '高' },
      { value: 'xhigh', label: '极高' },
      { value: 'max', label: '最高' },
    ];
    const EFFORT_LABELS = Object.freeze({
      off: '关闭',
      minimal: '最少',
      low: '低',
      medium: '中',
      high: '高',
      xhigh: '极高',
      max: '最高',
    });

    /** `[默认, …ids in the CLI's own order]` — the row never shows a level it did not state. */
    function effortOptionList(ids) {
      const values = (Array.isArray(ids) ? ids : [])
        .filter((id) => typeof id === 'string' && id.length > 0)
        .filter((id, index, list) => list.indexOf(id) === index);
      return [{ value: null, label: '默认' }]
        .concat(values.map((value) => ({ value, label: EFFORT_LABELS[value] ?? value })));
    }

    /* ------------------------------------------------ conversation model directory */

    /**
     * The conversation's own model directory.
     *
     * PandaCode's composer picker reconfigures the task it is typed into
     * (`configure_session` / `set_reasoning_effort`, main.ts `showModel`). The
     * engine that answers the DSH composer is chosen in this directory, so the
     * same picker acts on the host's session model selection here: the snapshot is
     * `ctx.modelDirectories.directoryFor(sessionId).store`, the one state the
     * composer seat and `/model` share, and a pick is submitted through
     * `directory.select` (`session.selectModel`). It applies from the next
     * request; a running step keeps the model it started with.
     *
     * The directory holds more than DSH's own agent: the session engine
     * registers a coding CLI as a provider route (`agent-hub:<harness>`,
     * src/engine.js), and a selection on that route makes the CLI answer.
     */
    const CONVERSATION_AGENT = Object.freeze({ id: 'deepseek', name: 'DeepSeek', letter: 'D', color: '#4D6BFE' });

    /** The provider route the session engine registers a harness under: `agent-hub:<harness>`. */
    const ENGINE_PROVIDER_PREFIX = 'agent-hub:';

    /**
     * The harness a provider route answers for, or null for a host provider. A
     * route is told apart by its id alone; its name is whatever the catalog
     * called the harness when the route registered.
     */
    const harnessRouteOf = (providerId) => (typeof providerId === 'string' && providerId.startsWith(ENGINE_PROVIDER_PREFIX)
      ? providerId.slice(ENGINE_PROVIDER_PREFIX.length)
      : null);

    /**
     * The harness catalog row a conversation provider answers as: the harness of
     * its engine route, whose mark its rows wear. null for a host provider, and
     * for a route whose harness the catalog does not list.
     */
    function routeHarnessOf(catalog, providerId) {
      const id = harnessRouteOf(providerId);
      if (!id) return null;
      const owner = catalog?.providers?.find((item) => item.id === id)?.agent ?? id;
      return catalog?.harnesses?.find((item) => item.id === owner) ?? null;
    }

    /** Harnesses that take only the model ids they advertise (model-catalog.ts `advertisedModelsOnly`): no custom id row. */
    const ADVERTISED_ONLY = new Set(['github-copilot', 'devin']);

    /** A complete `{ provider, model, reasoningEffort? }` selection, or null for anything else. */
    const selectionOf = (value) => (typeof value?.provider === 'string' && typeof value?.model === 'string'
      ? {
        provider: value.provider,
        model: value.model,
        ...(typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0
          ? { reasoningEffort: value.reasoningEffort }
          : {}),
      }
      : null);

    /** The host's own order: DeepSeek 账号, the official route, then the catalog order. */
    const providerRank = (id) => (id === 'deepseek-account' ? 0 : id === 'deepseek-official' ? 1 : 2);

    /** One reasoning level with a display name: the plugin's vocabulary first, the host's own name otherwise. */
    const effortLevel = (effort) => ({
      id: effort.id,
      name: EFFORT_LABELS[effort.id]
        ?? (typeof effort.name === 'string' && effort.name.length > 0 ? effort.name : effort.id),
    });

    /** The host names the account route itself; every other group keeps its catalog name. */
    const providerName = (id, name) => (id === 'deepseek-account'
      ? 'DeepSeek 账号'
      : (typeof name === 'string' && name.length > 0 ? name : id));

    /** `ui-model-selection` keeps this text for a session another DSH instance is writing to. */
    const SESSION_HELD_TEXT = '当前会话已被占用，可能是其他正在运行的 DSH 导致的（如其他 dsh web、桌面端），请退出其他正在运行的 DSH 后重试。';

    /** The failure text of one refused selection, with the host's own wording for a held session. */
    function selectionErrorOf(error) {
      if (!error) return '模型切换失败';
      if (error.code === 'session/writer-held') return SESSION_HELD_TEXT;
      const detail = typeof error.message === 'string' && error.message.length > 0 ? error.message : '';
      return [error.code, detail].filter(Boolean).join(': ') || '模型切换失败';
    }

    /**
     * Normalize one directory snapshot into what the seat and the picker read.
     * `chosen` is the saved selection's own row, null once it left the catalog
     * (a removed provider, a signed-out account): the trigger then shows the
     * stored `provider/model` ids, exactly as the host's own seat does.
     */
    function conversationCatalog(snapshot) {
      const state = snapshot ?? {};
      const groups = Array.isArray(state.groups) ? state.groups : [];
      const providers = groups
        .map((group, index) => ({ group, index }))
        .filter(({ group }) => typeof group?.id === 'string' && group.id.length > 0)
        // A stable sort on a copy: equal ranks keep the host's catalog order.
        .sort((left, right) => providerRank(left.group.id) - providerRank(right.group.id) || left.index - right.index)
        .map(({ group }) => ({
          id: group.id,
          name: providerName(group.id, group.name),
          models: (Array.isArray(group.models) ? group.models : [])
            .filter((model) => typeof model?.id === 'string' && model.id.length > 0)
            .map((model) => {
              const efforts = (Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : [])
                .filter((effort) => typeof effort?.id === 'string' && effort.id.length > 0);
              return {
                id: model.id,
                name: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
                description: typeof model.description === 'string' ? model.description : '',
                efforts: efforts.map(effortLevel),
                // What the host says of each level, for the effort row's hint (model-picker.ts `renderSettings`).
                effortNotes: Object.fromEntries(efforts
                  .filter((effort) => typeof effort.description === 'string' && effort.description.length > 0)
                  .map((effort) => [effort.id, effort.description])),
                defaultEffort: typeof model.reasoning?.defaultEffort === 'string'
                  ? model.reasoning.defaultEffort
                  : null,
              };
            }),
        }));
      const models = providers.flatMap((provider) => provider.models.map((model) => ({ provider, model })));
      const current = selectionOf(state.current);
      const chosen = current
        ? models.find((row) => row.provider.id === current.provider && row.model.id === current.model) ?? null
        : null;
      // The saved effort: an explicit choice, else the level the model reports as its default.
      const effort = current ? (current.reasoningEffort ?? chosen?.model.defaultEffort ?? null) : null;
      return {
        status: typeof state.status === 'string' ? state.status : 'idle',
        current,
        pending: selectionOf(state.pending),
        chosen,
        effort,
        // Once the model left the catalog the host keeps the last caption it showed.
        effortLabel: chosen
          ? (effort === null ? null : (chosen.model.efforts.find((level) => level.id === effort)?.name ?? effort))
          : (typeof state.retainedEffort === 'string' && state.retainedEffort.length > 0 ? state.retainedEffort : null),
        error: typeof state.error === 'string' && state.error.length > 0 ? state.error : null,
        providers,
        models,
        failures: (Array.isArray(state.failures) ? state.failures : [])
          .filter((failure) => typeof failure?.id === 'string')
          .map((failure) => ({
            id: failure.id,
            name: providerName(failure.id, failure.name),
            message: typeof failure.message === 'string' ? failure.message : '',
          })),
      };
    }

    /**
     * What the trigger shows: the model's catalog name, or its `provider/model`
     * ids once it left the catalog, and a prompt while the first load runs.
     */
    function conversationLabel(view) {
      if (view.current === null) {
        return view.status === 'loading'
          ? { model: '正在加载模型…', effort: null, waiting: true }
          : { model: '请选择模型', effort: null, waiting: false };
      }
      return {
        model: view.chosen?.model.name ?? `${view.current.provider}/${view.current.model}`,
        effort: view.effortLabel,
        waiting: false,
      };
    }

    // Provider probes the picker keeps in flight at once (GLM, MiMo, … each open
    // their own read; two lanes keep the 提供方 group quick without a burst).
    const PROVIDER_DISCOVERY_LIMIT = 2;
    const RECENT_KEY = 'ah:recent-models';
    const RECENT_MAX = 6;

    /** One recent row's identity: a harness pick, or `conversation:<provider>:<model>` for the conversation's own model. */
    const recentKeyOf = (item) => (item.conversation
      ? `conversation:${item.provider}:${item.model}` + (Object.hasOwn(item, 'connectionId') ? ':' + (item.connectionId ?? 'default') : '')
      : `${item.agent}:${item.providerId ?? ''}:${item.model}`);

    /** localStorage is optional (older host, private mode, tests); never throw. */
    function readRecentModels() {
      try {
        const raw = window.localStorage?.getItem(RECENT_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed
          .filter((item) => (item?.conversation === true
            ? typeof item.provider === 'string' && item.provider.length > 0
              && typeof item.model === 'string' && item.model.length > 0
            : item && typeof item.agent === 'string' && item.agent.length > 0))
          .map((item) => (item.conversation === true
            ? {
              conversation: true,
              provider: item.provider,
              model: item.model,
              effort: typeof item.effort === 'string' && item.effort.length > 0 ? item.effort : null,
              ...(Object.hasOwn(item, 'connectionId') && (item.connectionId === null || typeof item.connectionId === 'string')
                ? { connectionId: item.connectionId, modelName: typeof item.modelName === 'string' ? item.modelName : '' } : {}),
            }
            : {
              agent: item.agent,
              providerId: typeof item.providerId === 'string' && item.providerId.length > 0 ? item.providerId : null,
              model: typeof item.model === 'string' && item.model.length > 0 ? item.model : 'default',
              effort: typeof item.effort === 'string' ? item.effort : null,
            }))
          .slice(0, RECENT_MAX);
      } catch {
        return [];
      }
    }

    /** Prepend a selection, drop the duplicate, keep the last six, persist. */
    function pushRecentModel(selection) {
      const entry = selection.conversation === true
        ? {
          conversation: true,
          provider: selection.provider,
          model: selection.model || 'default',
          effort: selection.effort ?? null,
          ...(Object.hasOwn(selection, 'connectionId') ? { connectionId: selection.connectionId, modelName: selection.modelName } : {}),
        }
        : {
          agent: selection.agent,
          providerId: typeof selection.providerId === 'string' && selection.providerId.length > 0
            ? selection.providerId
            : null,
          model: selection.model || 'default',
          effort: selection.effort ?? null,
        };
      const next = [entry, ...readRecentModels().filter((item) => recentKeyOf(item) !== recentKeyOf(entry))]
        .slice(0, RECENT_MAX);
      try {
        window.localStorage?.setItem(RECENT_KEY, JSON.stringify(next));
      } catch { /* recent rows are a convenience: storage may be unavailable */ }
      return next;
    }

    /* --------------------------------------------------------------- team state */

    /**
     * Whether the team is on: `TeamLibrary.enabled` (profiles.rs:83), which
     * "Use a single agent" turns off. An overview from before the switch
     * existed carries no flag and is on.
     */
    const teamEnabledOf = (overview) => overview?.teamEnabled !== false;

    const profilesOf = (overview) => (Array.isArray(overview?.profiles) ? overview.profiles : []);

    /** The setup in use: the plugin's `last_setup` (profiles.rs:84). */
    const activeProfileOf = (overview) => {
      const profiles = profilesOf(overview);
      return profiles.find((profile) => profile?.id === overview?.activeProfileId) ?? profiles[0] ?? null;
    };

    /** The named agent teams of the library (team-mode.ts `namedTeams`): setups whose lead may only use their own models. */
    const namedTeamsOf = (overview) => profilesOf(overview).filter((profile) => profile?.rosterOnly === true);

    /** What the surfaces say while the team is off (profiles.rs:271-273, "Saved profiles are kept."). */
    const TEAM_OFF_NOTE = '新任务将使用单智能体。已保存的团队配置会保留。';

    /**
     * Whether two setups are the same team (team-mode.ts `sameTeamSetup`), so a
     * saved profile still describes the form: the lead, every worker row, the
     * parallel limit and the guidance. A name or a timestamp is no part of it.
     */
    function sameTeamSetup(left, right) {
      if (!left || !right) return false;
      const lead = (setup) => {
        const architect = setup.architect ?? {};
        return [architect.mode, architect.agent, architect.providerId, architect.model, architect.effort];
      };
      const workers = (setup) => (Array.isArray(setup.workers) ? setup.workers : [])
        .map((worker) => [worker?.id, worker?.name, worker?.provider, worker?.providerId, worker?.model, worker?.effort, worker?.enabled]);
      const key = (setup) => JSON.stringify([
        lead(setup), workers(setup), setup.maxParallel, setup.workspace, String(setup.leadGuidance ?? '').trim(),
      ]);
      return key(left) === key(right);
    }

    /**
     * Put the conversation on a CLI's engine route when that route offers the
     * model (architect.rs `apply_selection`): the next message is answered by
     * that CLI. The architect's own effort is a flag for dispatched work and
     * is not sent. `report` gets '' once the switch went through, or the
     * refusal. Nothing is sent, and false comes back, where there is no such
     * route here: a CLI that is not installed, or whose output cannot be read
     * yet, only leads dispatched work.
     */
    /**
     * Put the conversation on a harness route's model. False when the session has
     * no such route (the CLI only leads dispatched work here); true when the
     * host was asked, with `outcome.refused` set when it said no, so a caller
     * can keep its panel open on the refusal it was shown.
     */
    async function switchToLeadRoute(conversation, sessionModel, agentId, modelId, report, outcome = {}) {
      const provider = ENGINE_PROVIDER_PREFIX + agentId;
      const route = sessionModel?.providers?.find((item) => item.id === provider) ?? null;
      if (!conversation || !route?.models.some((model) => model.id === modelId)) return false;
      report('');
      try {
        const result = await conversation.select({ provider, model: modelId });
        // undefined: this session cannot select a model (an addressed subagent).
        if (result !== undefined && result?.ok === false) {
          outcome.refused = true;
          report(`切换当前对话的模型失败：${selectionErrorOf(result.error)}`);
        }
      } catch (failure) {
        outcome.refused = true;
        report(`切换当前对话的模型失败：${selectionErrorOf(failure)}`);
      }
      return true;
    }

    /** A named agent team's mark: its roster's harnesses stacked, at most three, as main.ts `triggerLogo` draws it. */
    function teamStack(profile) {
      const workers = Array.isArray(profile?.workers) ? profile.workers : [];
      const roster = [...new Set(workers.map((worker) => worker?.provider).filter(Boolean))].slice(0, 3);
      const marks = roster.length > 0 ? roster : [profile?.architect?.agent].filter(Boolean);
      return h('span', { className: 'ah-team-stack', 'aria-hidden': 'true' },
        marks.map((id) => h('span', { className: 'ah-team-stack-mark', key: id }, agentAvatar({ id }))));
    }

    /** An IME is still composing: the key is not a command yet (dom.ts `isImeKey`). */
    const isImeKey = (event) => Boolean(event?.isComposing) || event?.keyCode === 229;
    let pickerSequence = 0;
    /** The DOM id of one picker row, for the search field's `aria-activedescendant` (model-picker.ts `setActive`). */
    const optionId = (key) => `ah-picker-option-${String(key).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    /** The layout effect where there is one, else the plain effect: the fake React of the tests has only the latter. */
    const useLayout = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffect;

    /**
     * Build the picker catalog from one overview payload.
     *
     * Every row of `overview.agents` is a real picker entry (GLM and MiMo are
     * provider aliases of Claude Code, and “随意选择” means they stay selectable).
     * Models come from the static catalog, the discovered per-agent list and the
     * discovered per-provider list attributed through `provider.agent`; ids are
     * deduplicated per harness, first source wins.
     */
    /**
     * The picker catalog. PandaCode never hardcodes release ids: an agent's rows
     * come from the live CLI catalog in `overview.models.agents[id]` (Claude's
     * `initialize` response, Codex's app-server `model/list`, `opencode models`).
     * A live entry is authoritative — the static `agent.models` rows are NOT
     * merged back in, so stale ids can never reappear. Only when discovery has
     * not answered yet (or failed) do we fall back to the catalog's `default`,
     * and the row advertises `live:false` + `error` so the UI can say so.
     */
    /** One normalized picker model row; `null` when the id is unusable. */
    function pickerModelRow(row, effortKnown = false) {
      const modelId = typeof row?.id === 'string' ? row.id.trim() : '';
      if (modelId.length === 0) return null;
      const efforts = Array.isArray(row?.reasoningEfforts)
        ? row.reasoningEfforts
          .map((effort) => (typeof effort === 'string' ? { id: effort } : effort))
          .filter((effort) => typeof effort?.id === 'string' && effort.id.length > 0)
        : [];
      return {
        id: modelId,
        name: typeof row?.name === 'string' && row.name.length > 0 ? row.name : modelId,
        description: typeof row?.description === 'string' ? row.description : '',
        source: typeof row?.source === 'string' ? row.source : '',
        reasoningEfforts: efforts,
        // A live row states its levels even when the list is empty; a row
        // without live metadata is "unknown" and may use the adapter flag.
        effortKnown: effortKnown || efforts.length > 0,
        defaultReasoningEffort: typeof row?.defaultReasoningEffort === 'string' ? row.defaultReasoningEffort : null,
        contextWindow: Number.isFinite(row?.contextWindow) ? row.contextWindow : null,
      };
    }

    function buildModelCatalog(data) {
      const agents = Array.isArray(data?.agents) ? data.agents : [];
      const discoveredAgents = data?.models?.agents ?? {};
      const byId = new Map(agents.map((agent) => [agent.id, agent]));
      // An alias row (GLM, MiMo) is not a framework: it configures the harness it
      // aliases, so it only ever appears as a “提供方” row of that harness. It is
      // kept in `byId` for the brand colour and letter and stays out of the
      // harness list, the harness count and the search groups.
      const harnesses = agents.filter((agent) => !agent.aliasOf).map((agent) => {
        const live = discoveredAgents?.[agent.id];
        const rows = Array.isArray(live?.models) ? live.models : [];
        // What the CLI last reported, whenever it reported anything: a live
        // read, or the list an earlier read returned before a later one failed.
        const liveRows = rows.length > 0 ? rows : null;
        const seen = new Set();
        const models = [];
        const add = (row, effortKnown = false) => {
          const model = pickerModelRow(row, effortKnown);
          if (!model || seen.has(model.id)) return;
          seen.add(model.id);
          models.push(model);
        };
        if (liveRows) {
          // The live list already starts with `default`; make that explicit.
          if (!liveRows.some((row) => row?.id === 'default')) {
            add({ id: 'default', name: 'Default', description: 'Use the model configured in the CLI', source: live?.source });
          }
          for (const row of liveRows) add(row, true);
        } else {
          add({ id: 'default', name: 'Default', description: 'Use the model configured in the CLI', source: 'catalog' });
        }
        return {
          id: agent.id,
          name: agent.name ?? agent.id,
          color: agent.color,
          letter: agent.letter,
          // An alias is “installed” when the harness it configures is present.
          installed: Boolean(agent.installed) || Boolean(agent.aliasOf && byId.get(agent.aliasOf)?.installed),
          aliasOf: agent.aliasOf ?? null,
          adapter: agent.adapter ?? null,
          // The matrix row detection attached to this harness (version-aware).
          // Effort, plan mode and full access are gated by it, never by a list.
          capabilities: agent.capabilities ?? null,
          // `live` is a successful read. `stale` is the list an earlier read
          // returned after the latest one failed: the rows stay on screen,
          // unavailable, with the reason and a 重试, as PandaCode's picker
          // keeps a stored catalog under a failed refresh.
          live: Boolean(liveRows) && live?.ok === true,
          stale: Boolean(liveRows) && live?.ok !== true,
          fetchedAt: Number.isFinite(live?.fetchedAt) ? live.fetchedAt : 0,
          lastOkAt: Number.isFinite(live?.lastOkAt) ? live.lastOkAt : (Number.isFinite(live?.fetchedAt) ? live.fetchedAt : 0),
          ...(live?.notice ? { notice: live.notice } : {}),
          error: typeof live?.error === 'string' && live.error.length > 0 ? live.error : null,
          models,
        };
      });
      // Provider rows (GLM Coding Plan, MiMo, …) are not separate inferences:
      // they run through the harness adapter with the provider env, so a row is
      // selectable exactly when its harness is. Their own catalog lives in
      // `overview.models.providers[id]` (a live `/models` read) and falls back to
      // the provider's saved model list.
      const providerRows = Array.isArray(data?.providers) ? data.providers : [];
      const discoveredProviders = data?.models?.providers ?? {};
      const providers = providerRows
        .filter((row) => typeof row?.id === 'string' && row.id.length > 0)
        .map((row) => {
          const agentId = typeof row.agent === 'string' && row.agent.length > 0 ? row.agent : row.id;
          const harness = harnesses.find((item) => item.id === agentId) ?? null;
          // The alias row of the same id carries the brand colour and letter.
          const brand = byId.get(row.id) ?? null;
          const live = discoveredProviders?.[row.id];
          const liveRows = Array.isArray(live?.models) && live.models.length > 0 ? live.models : null;
          const fallback = Array.isArray(row.models) ? row.models.map((model) => ({ id: model })) : [];
          const seen = new Set();
          const models = [];
          for (const entry of liveRows ?? fallback) {
            const model = pickerModelRow(entry, Boolean(liveRows));
            if (!model || seen.has(model.id)) continue;
            seen.add(model.id);
            models.push(model);
          }
          return {
            id: row.id,
            name: typeof row.name === 'string' && row.name.length > 0 ? row.name : (brand?.name ?? row.id),
            agent: agentId,
            agentName: harness?.name ?? agentId,
            color: brand?.color ?? harness?.color,
            letter: brand?.letter ?? harness?.letter,
            installed: Boolean(harness?.installed),
            adapter: harness?.adapter ?? null,
            // A provider row runs through its harness adapter, so its matrix row
            // is its own alias row when there is one, else the harness's.
            capabilities: row.capabilities ?? brand?.capabilities ?? harness?.capabilities ?? null,
            // `discovered` = the host answered for this provider at all;
            // `ok` = that answer was a successful read. `ok !== true` is what
            // the picker re-asks for, so a failed read is retried, not cached.
            // `stale` = an earlier read's list, kept after the latest one failed.
            discovered: live !== undefined && live !== null,
            ok: live?.ok === true,
            live: Boolean(liveRows) && live?.ok === true,
            stale: Boolean(liveRows) && live?.ok !== true,
            fetchedAt: Number.isFinite(live?.fetchedAt) ? live.fetchedAt : 0,
            lastOkAt: Number.isFinite(live?.lastOkAt) ? live.lastOkAt : (Number.isFinite(live?.fetchedAt) ? live.fetchedAt : 0),
            error: typeof live?.error === 'string' && live.error.length > 0 ? live.error : null,
            models,
          };
        })
        // A row whose harness is not in the catalog cannot be selected or named.
        .filter((item) => harnesses.some((harness) => harness.id === item.agent));
      const teams = (Array.isArray(data?.profiles) ? data.profiles : []).map((profile) => {
        const lead = profile?.architect ?? {};
        const harness = lead.agent ? harnesses.find((item) => item.id === lead.agent) ?? null : null;
        const modelId = typeof lead.model === 'string' && lead.model.length > 0 ? lead.model : 'default';
        const model = harness?.models.find((item) => item.id === modelId) ?? null;
        const team = {
          id: profile.id,
          name: profile.name ?? profile.id,
          agent: harness?.id ?? null,
          model: modelId,
          effort: typeof lead.effort === 'string' ? lead.effort : null,
          leadName: harness?.name ?? '',
          modelName: model?.name ?? modelId,
        };
        // A named agent team is offered as itself in the picker (main.ts
        // `showModel` → `PickerTeam`): its lead's harness first in the roster
        // logos, the worker count, and whether it is the team in use.
        if (profile?.rosterOnly === true) {
          const workers = Array.isArray(profile.workers) ? profile.workers : [];
          team.rosterOnly = true;
          team.providerId = typeof lead.providerId === 'string' && lead.providerId.length > 0 ? lead.providerId : null;
          team.workers = workers.length;
          team.roster = [...new Set([team.agent, ...workers.map((worker) => worker?.provider)].filter(Boolean))];
          team.active = teamEnabledOf(data) && activeProfileOf(data)?.id === profile.id;
          // "lead · N workers" (main.ts `pickerTeamDetail`).
          team.detail = `${model?.name ?? (modelId !== 'default' ? modelId : `${harness?.name ?? team.agent ?? 'default'} 默认`)} · ${workers.length} 个模型`;
        }
        return team;
      });
      // Search counts (documented rule, stable for tests): the model count is
      // every selectable model row — harness rows plus 提供方 rows — and the
      // framework count is every real harness plus every distinct 提供方 row.
      // Aliases are never counted on their own: they are already the 提供方 row
      // of the harness they alias.
      const harnessModelCount = harnesses.reduce((total, harness) => total + harness.models.length, 0);
      const providerModelCount = providers.reduce((total, item) => total + item.models.length, 0);
      return {
        harnesses,
        providers,
        teams,
        modelCount: harnessModelCount + providerModelCount,
        harnessCount: harnesses.length,
        providerCount: providers.length,
        frameworkCount: harnesses.length + providers.length,
        updatedAt: Number.isFinite(data?.models?.updatedAt) ? data.models.updatedAt : 0,
      };
    }

    // PandaCode's picker geometry (model-picker.ts WIDTH/HEIGHT and `position()`):
    // at most 592x500, an 8px gap above the trigger, 12px of viewport padding.
    const PICKER_WIDTH = 592;
    const PICKER_HEIGHT = 500;
    const PICKER_GAP = 8;
    const PICKER_PAD = 12;

    /**
     * Where an anchored panel goes for one trigger rect (model-picker.ts
     * `position()`): its left edge on the trigger's, its bottom one gap above
     * the trigger, and both clamped inside the viewport's padding. The panel is
     * never shorter than 120px, so a very low trigger makes it overlap the
     * composer rather than leave the window.
     */
    function pickerPlacement(rect, innerWidth, innerHeight, preferredHeight = PICKER_HEIGHT) {
      const width = Math.max(0, Math.min(PICKER_WIDTH, innerWidth - PICKER_PAD * 2));
      const height = Math.max(120, Math.min(preferredHeight, innerHeight - PICKER_PAD * 2));
      return {
        width,
        height,
        left: Math.max(PICKER_PAD, Math.min(rect.left, innerWidth - width - PICKER_PAD)),
        top: Math.max(PICKER_PAD, Math.min(rect.top - height - PICKER_GAP, innerHeight - height - PICKER_PAD)),
      };
    }

    /**
     * Searchable model picker (p7 spec §1): floating panel, search row, two
     * columns (当前对话 / recent / Teams / harnesses on the left, the models on
     * the right) and the reasoning-effort row at the bottom. Every surface of
     * this plugin is Chinese (spec §4); only model ids and CLI product names stay.
     *
     * `conversation` is the host's session model directory, passed by the
     * composer seat only. Its rows are the engine that answers the composer and
     * switch through `select`, so the panel opens on them first (PandaCode's
     * `configure_session`). Harness rows keep their own meaning — the team
     * default that new tasks, workers and the architect run on — and go to
     * `onSelect`. That callback may answer `false` to keep the panel open after
     * a failed save. `anchorRef` opens the panel above its trigger instead of
     * in the middle of the window.
     */
    function ModelPicker({
      data, initial, onSelect, onClose, onRefresh, runnableOnly = false,
      conversation = null, anchorRef = null, error = '', conversationOnly = false,
      onTeamSelect = null, onEffortSelect = null, connectionControl = null,
    }) {
      const catalog = useMemo(() => buildModelCatalog(data), [data]);
      const directory = useMemo(
        () => (conversation ? conversationCatalog(conversation.snapshot) : null),
        [conversation, conversation?.snapshot],
      );
      // A named agent team in use: the panel opens on Teams and sets no effort of its own (model-picker.ts `teamSelected`).
      const teamSelected = catalog.teams.some((team) => team.rosterOnly === true && team.active === true);
      // The saved selection's harness seeds the view; else the first installed one.
      const seedAgent = catalog.harnesses.find((item) => item.id === initial?.agent)?.id
        ?? catalog.harnesses.find((item) => item.installed)?.id
        ?? catalog.harnesses[0]?.id
        ?? '';
      // An uninstalled CLI stays out of the rail and the search, as in
      // model-picker.ts `groups()`: there is nothing to pick from it, unless it
      // is the harness the saved selection already uses.
      const listed = (item) => Boolean(item?.installed) || item?.id === seedAgent;
      // The search counts follow the rail: listed harnesses and 提供方 rows.
      const searchableModels = catalog.harnesses.filter(listed).reduce((total, item) => total + item.models.length, 0)
        + catalog.providers.reduce((total, item) => total + item.models.length, 0);
      const searchableFrameworks = catalog.harnesses.filter(listed).length + catalog.providerCount;
      // Why the panel closes. A caller may give the trigger its focus back after
      // Escape or a pick, and must not after a click outside (model-picker.ts
      // `close(restoreFocus)`): that click chose somewhere else to be.
      const close = (reason) => onClose?.(reason);
      const [query, setQuery] = useState('');
      const q = query.trim().toLowerCase();
      const [side, setSide] = useState(teamSelected ? 'teams' : (directory ? 'conversation' : 'harness'));
      const [agentId, setAgentId] = useState(seedAgent);
      const [connectionView, setConnectionView] = useState('');
      const [connectionCatalogs, setConnectionCatalogs] = useState(new Map());
      const previewing = useRef(new Map());
      const namedConnections = conversationOnly ? [] : (conversation?.namedConnections ?? []);
      const connectionFor = id => namedConnections.find(row => row.id === id);
      const railHarnesses = catalog.harnesses.filter(item => listed(item)
        || namedConnections.some(row => row.provider === item.id));
      const hasNamed = provider => namedConnections.some(row => row.provider === provider);
      const defaultConnection = provider => ({ id: null, provider, name: '默认配置' });
      const connectionChoice = side === 'connection' ? connectionFor(connectionView)
        : side === 'harness' && hasNamed(agentId) ? defaultConnection(agentId) : null;
      const previewPi = conversation?.previewPi;
      const previewKey = target => target.id ?? 'default';
      const previewEntry = target => {
        const saved = connectionCatalogs.get(previewKey(target));
        return saved && saved.source === previewPi && saved.revision === (target.revision ?? null) ? saved.entry : null;
      };
      const wantedPi = [];
      if (connectionChoice?.provider === 'pi') wantedPi.push(connectionChoice);
      if (q && hasNamed('pi')) {
        const targets = namedConnections.filter(row => row.provider === 'pi');
        if (catalog.harnesses.some(item => item.id === 'pi' && listed(item))) targets.unshift(defaultConnection('pi'));
        for (const target of targets) {
          if (connectionChoice?.provider !== 'pi' || target.id !== connectionChoice.id) wantedPi.push(target);
        }
      }
      const previewSignature = JSON.stringify(wantedPi.map(target => [previewKey(target), target.revision]));
      useEffect(() => () => {
        for (const request of previewing.current.values()) request.controller.abort();
        previewing.current.clear();
      }, [previewPi]);
      useEffect(() => {
        if (!previewPi) return;
        // A catalog read launches Pi. Drain at most two at a time and share
        // completed reads between search and the connection's own tab.
        for (const [key, revision] of JSON.parse(previewSignature)) {
          const current = previewing.current.get(key);
          const saved = connectionCatalogs.get(key);
          if (current?.revision === revision || (saved?.source === previewPi && saved.revision === revision)) continue;
          if (current) {
            current.controller.abort();
            previewing.current.delete(key);
          }
          if (previewing.current.size >= 2) break;
          const controller = new AbortController();
          previewing.current.set(key, { revision, controller });
          const complete = entry => {
            if (controller.signal.aborted) return;
            previewing.current.delete(key);
            setConnectionCatalogs(previous => new Map(previous).set(key, { source: previewPi, revision, entry }));
          };
          void previewPi(key, controller.signal).then(complete, error => complete({ ok: false, error: messageOf(error) }));
        }
      }, [previewPi, previewSignature, connectionCatalogs]);
      // A saved provider (GLM/MiMo) keeps the harness agent and rides along as
      // its own selectable row; an unknown or mismatched id seeds as none.
      const seedProviderId = providerOf(catalog, seedAgent, initial?.providerId)?.id ?? null;
      const [providerId, setProviderId] = useState(seedProviderId);
      const [modelId, setModelId] = useState(initial?.model ?? 'default');
      const [effort, setEffort] = useState(initial?.effort ?? null);
      const [recentAll, setRecent] = useState(readRecentModels());
      const [discovery, setDiscovery] = useState({ agent: '', loading: false, error: '' });
      // Per-provider discovery state, keyed by provider id (`{ loading, error }`).
      const [providerDiscovery, setProviderDiscovery] = useState({});
      const selecting = useRef(false);
      const [seatPending, setSeatPending] = useState(false);
      const [seatError, setSeatError] = useState('');
      const [saving, setSaving] = useState(false);
      const [anchorPos, setAnchorPos] = useState(null);
      const inputRef = useRef(null);
      // The search autofocuses (spec §1) and so takes the keys (model-picker.ts focuses it on
      // open). A panel anchored to its trigger is laid out hidden until the trigger is measured,
      // and a hidden box cannot be focused: so it is focused once it is shown.
      const [anchored] = useState(() => anchorRef !== null);
      const shown = !anchored || anchorPos !== null;
      useEffect(() => {
        if (shown) inputRef.current?.focus?.({ preventScroll: true });
      }, [shown]);
      // The keyboard cursor (model-picker.ts `activeKey`) and the level the pointer rests on (`hoveredEffort`).
      const [activeKey, setActiveKey] = useState('');
      const movedCursor = useRef(false);
      const [hoveredEffort, setHoveredEffort] = useState(undefined);
      const panelRef = useRef(null);
      const sideRef = useRef(null);
      const listRef = useRef(null);
      const effortRef = useRef(null);
      const [listId] = useState(() => `ah-picker-list-${pickerSequence += 1}`);
      const inflight = useRef(new Set());
      const providerInflight = useRef(new Set());
      // Every provider id this picker already asked about, so a provider that
      // keeps failing can never re-trigger itself on the next render.
      const providerAsked = useRef(new Set());

      // Rows wait for the host while a selection is in flight, whichever entry started it.
      const seatBusy = seatPending || directory?.status === 'selecting';
      /**
       * Where the focus goes back after a save that kept the panel open (model-picker.ts
       * `saveEffort` and `select`): a control disabled for the save loses the focus. The
       * level just saved, or else the search, takes it once the controls can be focused
       * again; a focus that went elsewhere meanwhile was moved on purpose and is left alone.
       */
      const focusBack = useRef(null);
      useEffect(() => {
        const back = focusBack.current;
        if (seatBusy || !back) return;
        focusBack.current = null;
        const active = document.activeElement;
        const effort = back.where === 'effort';
        if (effort ? !(active === document.body || effortRef.current?.contains?.(active)) : active !== document.body) return;
        const target = effort
          ? ([...(effortRef.current?.querySelectorAll?.('[role="radio"]') ?? [])]
            .find((node) => !node.disabled && node.getAttribute?.('data-effort') === (back.effort ?? ''))
            ?? effortRef.current?.querySelector?.('[role="radio"][aria-checked="true"]:not(:disabled)')
            ?? inputRef.current)
          : inputRef.current;
        target?.focus?.({ preventScroll: true });
      }, [seatBusy]);
      // `conversationOnly` is the picker of something that the conversation
      // itself leads (the team dialog's architect in session mode): the models
      // the host provides, and nothing else.
      // On the composer seat the panel opens on 当前对话: the CLI catalog is
      // only probed once a harness is actually being browsed.
      const browsingHarnesses = directory === null || (side !== 'conversation' && !conversationOnly);
      // 最近使用 lists the conversation's own picks only where they can be applied again.
      const recent = recentAll.filter((entry) => {
        if (!directory && entry.conversation) return false;
        if (Object.hasOwn(entry, 'connectionId')) {
          return conversation?.connectionSelection === true
            && (entry.connectionId === null || Boolean(connectionFor(entry.connectionId)));
        }
        if (conversation?.scopedPi && (entry.provider === 'agent-hub:pi' || entry.agent === 'pi')) {
          return conversation.scopedPi.models.some((model) => model.id === entry.model);
        }
        return true;
      });

      // The first Esc clears the query, the next closes (model-picker.ts onEscape).
      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          movedCursor.current = false;
          setActiveKey('');
          if (query) { setQuery(''); return; }
          close('escape');
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [onClose, query]);

      // The cursor row is kept in view when the cursor moves (model-picker.ts `setActive`).
      useEffect(() => {
        if (!activeKey) return;
        listRef.current?.querySelector?.('.is-cursor')?.scrollIntoView?.({ block: 'nearest' });
      }, [activeKey]);
      /** The rail shows an overflow cue while more harnesses sit below the fold. */
      const syncRailOverflow = () => {
        const rail = sideRef.current;
        if (!rail?.classList) return;
        rail.classList.toggle('has-more', rail.scrollTop + rail.clientHeight < rail.scrollHeight - 1);
      };
      // After every render, as the rail's rows come and go; and as it scrolls.
      useLayout(syncRailOverflow);

      // The thumb of the segmented effort track sits under the chosen level (motion.ts `trackSegment`): measured
      // after layout on every render, never guessed; with nothing to measure the chosen level keeps its own fill.
      useLayout(() => {
        const track = effortRef.current;
        if (!track?.style) return undefined;
        const chosen = track.querySelector?.('.ah-picker-effort-option.is-active') ?? null;
        if (!chosen || !Number.isFinite(chosen.offsetLeft)) {
          track.removeAttribute('data-segment-ready');
          return undefined;
        }
        const place = () => {
          if (chosen.parentElement !== track) return;
          track.style.setProperty('--seg-x', `${chosen.offsetLeft}px`);
          track.style.setProperty('--seg-w', `${chosen.offsetWidth}px`);
          track.setAttribute('data-segment-ready', '');
        };
        place();
        window.addEventListener?.('resize', place);
        return () => window.removeEventListener?.('resize', place);
      });

      const visibleHarness = side === 'harness' && !query.trim() ? catalog.harnesses.find(item => item.id === agentId) : null;
      // A compact live catalog needs less space above the input. Leave the full height for
      // search, account controls and extended catalogs; both panes remain scrollable.
      const menuHeight = visibleHarness?.live && visibleHarness.id !== 'codex' && !aliasProvidersOf(catalog, visibleHarness.id).length
        ? Math.min(PICKER_HEIGHT, Math.max(388, 188 + visibleHarness.models.length * 42)) : PICKER_HEIGHT;
      // An anchored panel takes the room above its trigger, clamped inside the
      // viewport, and follows scroll and resize while it is open.
      useEffect(() => {
        if (!anchorRef) return undefined;
        const place = () => {
          const rect = anchorRef.current?.getBoundingClientRect?.();
          setAnchorPos(rect ? pickerPlacement(rect, window.innerWidth, window.innerHeight, menuHeight) : null);
        };
        place();
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        return () => {
          window.removeEventListener('resize', place);
          window.removeEventListener('scroll', place, true);
        };
      }, [anchorRef, menuHeight]);
      useEffect(() => {
        const rail = sideRef.current;
        const active = rail?.querySelector?.('[aria-selected="true"]');
        if (!anchored || !active?.getBoundingClientRect || !rail.getBoundingClientRect) return;
        const bounds = rail.getBoundingClientRect(), tab = active.getBoundingClientRect();
        // Keep the selected row above the 34px scroll fade.
        if (tab.bottom > bounds.bottom - 36) rail.scrollTop += tab.bottom - bounds.bottom + 36;
        else if (tab.top < bounds.top + 6) rail.scrollTop += tab.top - bounds.top - 6;
      }, [anchored, anchorPos?.height, agentId, side, connectionView]);


      const harness = catalog.harnesses.find((item) => item.id === agentId) ?? catalog.harnesses[0] ?? null;
      /**
       * The effort levels a row really offers, in the order its CLI states them.
       *
       * Precedence (p11): an explicit matrix refusal
       * (`capabilities.effort === false`) closes the row even for a harness that
       * used to be listed as supported; a live model's own `reasoningEfforts`
       * still wins over the matrix fallback; `capabilities.effortLevels` is the
       * fallback palette (order and levels) when the CLI states no per-model
       * list. Everything else stays disabled instead of faking a flag.
       */
      const effortIdsFor = (target, id) => {
        if (target?.capabilities?.effort === false) return [];
        // Without a runnable adapter there is no CLI to receive the flag.
        if (!target?.adapter) return [];
        const row = target?.models?.find((item) => item.id === (id || 'default'));
        if (row?.effortKnown) {
          return (row.reasoningEfforts ?? []).map((item) => item.id).filter(Boolean);
        }
        const capabilities = target?.capabilities ?? null;
        if (capabilities?.effort === true) {
          const levels = Array.isArray(capabilities.effortLevels)
            ? capabilities.effortLevels.filter((level) => typeof level === 'string' && level.length > 0)
            : [];
          return levels.length > 0 ? levels : EFFORT_OPTIONS.map((option) => option.value).filter(Boolean);
        }
        return [];
      };
      // The row the effort list and the active highlight follow: the saved
      // provider when there is one, otherwise the harness itself.
      const providerRow = providerOf(catalog, harness?.id, providerId);
      const subject = providerRow ?? harness;
      // “提供方” group: the alias providers that sign into this harness.
      const aliasProviders = aliasProvidersOf(catalog, harness?.id);
      const effortIds = effortIdsFor(subject, modelId);
      const effortOn = effortIds.length > 0;
      const effortOptions = effortOptionList(effortIds);
      // In default/task pickers only harnesses with a verified adapter are
      // selectable. A provider row (GLM/MiMo) runs through its harness adapter
      // with the provider env, so it is enabled exactly when that harness is.
      // A catalog whose latest read failed keeps its rows on screen but takes
      // them out of reach until a 重试 answers (model-picker.ts: a harness whose
      // catalog failed is disabled, and hovering it shows why).
      const pickable = (item) => !item?.stale && (!runnableOnly || Boolean(item?.adapter))
        && !(item?.id === 'pi' && conversation?.scopedPi && !conversation.scopedPi.ok);
      const selected = (item) => directory
        ? directory.current?.provider === ENGINE_PROVIDER_PREFIX + (item.providerId ?? item.id)
          && directory.current.model === item.model
        : item.id === harness?.id && (item.providerId ?? null) === (providerRow?.id ?? null) && item.model === modelId;

      /** Ask the host for one harness's real catalog, then reload the overview. */
      const discover = useCallback(async (id, { force = false } = {}) => {
        const key = `${id}:${force ? 'force' : 'auto'}`;
        if (!id || inflight.current.has(key)) return;
        inflight.current.add(key);
        setDiscovery({ agent: id, loading: true, error: '' });
        try {
          if (id === 'pi' && conversation?.scopedPi) {
            if (force) await conversation.refreshPi();
          } else {
            await api('/models/discover', { method: 'POST', body: { agent_id: id, force } });
            await onRefresh?.();
          }
          setDiscovery({ agent: id, loading: false, error: '' });
        } catch (error) {
          setDiscovery({ agent: id, loading: false, error: messageOf(error) });
        } finally {
          inflight.current.delete(key);
        }
      }, [onRefresh, conversation]);

      // Opening the picker refreshes the selected harness when its live rows are
      // missing or stale; a cached fresh entry is reused (backend TTL).
      useEffect(() => {
        if (!harness?.id || !browsingHarnesses) return;
        if (harness.live && discovery.agent === harness.id && !discovery.error) return;
        void discover(harness.id);
        // `harness` identity changes with every overview reload, so this is
        // keyed on the harness id and its live flag on purpose.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [harness?.id, harness?.live, browsingHarnesses]);

      /**
       * Ask the host for one 提供方 row's real catalog. A provider is read on its
       * own (`provider_id`), independent of the harness probe, and `force` re-reads
       * it even when the cached entry is still fresh.
       */
      const discoverProvider = useCallback(async (id, { force = false } = {}) => {
        if (!id) return;
        const key = `${id}:${force ? 'force' : 'auto'}`;
        if (providerInflight.current.has(key)) return;
        // At most two provider probes run at once: each one opens an HTTP/CLI
        // read, and the group is small enough that a bound keeps it cheap.
        if (providerInflight.current.size >= PROVIDER_DISCOVERY_LIMIT) return;
        providerInflight.current.add(key);
        setProviderDiscovery((prev) => ({ ...prev, [id]: { loading: true, error: '' } }));
        try {
          await api('/models/discover', { method: 'POST', body: { provider_id: id, force } });
          await onRefresh?.();
          setProviderDiscovery((prev) => ({ ...prev, [id]: { loading: false, error: '' } }));
        } catch (error) {
          setProviderDiscovery((prev) => ({ ...prev, [id]: { loading: false, error: messageOf(error) } }));
        } finally {
          providerInflight.current.delete(key);
        }
      }, [onRefresh]);

      // The 提供方 rows of this harness that have no successful live read yet
      // (`ok !== true` covers both “never discovered” and “discovery failed”).
      const providerNeed = aliasProvidersOf(catalog, harness?.id)
        .filter((item) => !item.ok)
        .map((item) => item.id)
        .join(',');
      // Opening the picker also reads those providers, two at a time. Each id is
      // asked once per open (`providerAsked`), so a failing provider shows its
      // error and a 重试 link instead of looping.
      useEffect(() => {
        if (!browsingHarnesses) return;
        const todo = aliasProvidersOf(catalog, harness?.id)
          .filter((item) => !item.ok && !providerAsked.current.has(item.id))
          .map((item) => item.id);
        if (todo.length === 0) return;
        for (const id of todo) providerAsked.current.add(id);
        let index = 0;
        const worker = async () => {
          while (index < todo.length) {
            const id = todo[index];
            index += 1;
            await discoverProvider(id);
          }
        };
        const lanes = Math.min(PROVIDER_DISCOVERY_LIMIT, todo.length);
        void Promise.all(Array.from({ length: lanes }, () => worker()));
        // Keyed on the harness and on which providers still lack a live read.
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [harness?.id, providerNeed, browsingHarnesses]);

      /** A harness row changes the model of the picker’s caller. */
      const commit = (selection) => {
        if (saving) return;
        const agent = selection.agent ?? harness?.id ?? '';
        const target = catalog.harnesses.find((item) => item.id === agent) ?? null;
        // A provider row is selectable when its harness runs; a providerId that
        // does not belong to the agent is dropped instead of saved.
        const provider = providerOf(catalog, agent, selection.providerId);
        if (runnableOnly && !target?.adapter) return;
        if (target?.stale || provider?.stale) return;
        if (selection.providerId && !provider) return;
        if (agent === 'pi' && conversation?.scopedPi
          && !conversation.scopedPi.models.some((row) => row.id === selection.model)) return;
        const allowed = effortIdsFor(provider ?? target, selection.model);
        const wanted = selection.effort ?? null;
        const value = {
          agent,
          providerId: provider?.id ?? null,
          model: selection.model || 'default',
          effort: wanted && allowed.includes(wanted) ? wanted : null,
        };
        if (directory && conversation?.select) {
          void selectConversation({
            provider: ENGINE_PROVIDER_PREFIX + (value.providerId ?? value.agent),
            model: value.model,
            ...(value.effort ? { reasoningEffort: value.effort } : {}),
          }, value);
          return;
        }
        setRecent(pushRecentModel(value));
        const outcome = onSelect?.(value);
        if (outcome && typeof outcome.then === 'function') {
          setSaving(true);
          outcome.then(
            // A `false` answer means the save reports its own error: stay open.
            (result) => { setSaving(false); if (result !== false) close('save'); },
            () => { setSaving(false); close('save'); },
          );
        } else if (outcome !== false) {
          close('save');
        }
      };

      /**
       * One 当前对话 row or reasoning level: submitted to the host, effective
       * on the next request. A refused selection is reported in the panel, which
       * stays open; an accepted model closes it, an accepted reasoning level
       * keeps it open (PandaCode's picker does the same for `saveEffort`).
       */
      const selectConversation = async (selection, remembered, { keepOpen = false } = {}) => {
        if (!conversation?.select || seatBusy || selecting.current) return;
        selecting.current = true;
        // Seen to when the save is over (the effect at `seatBusy`). The level being saved
        // is what the directory shows only once the host answers, so it is kept here.
        focusBack.current = {
          where: effortRef.current?.contains?.(document.activeElement) ? 'effort' : 'search',
          effort: keepOpen ? (selection.reasoningEffort ?? null) : null,
        };
        setSeatError('');
        setSeatPending(true);
        try {
          const result = await conversation.select(selection);
          // undefined: this session cannot select a model (an addressed subagent).
          if (result === undefined) return;
          if (result?.ok === false) {
            setSeatError(selectionErrorOf(result.error));
            return;
          }
          setRecent(pushRecentModel(remembered));
          if (!keepOpen) close('select');
        } catch (error) {
          setSeatError(messageOf(error));
        } finally {
          selecting.current = false;
          setSeatPending(false);
        }
      };

      const connectionModels = target => {
        if (target.provider === 'pi') {
          const entry = previewEntry(target);
          return entry?.ok ? entry.models : [];
        }
        return directory?.providers.find(row => row.id === ENGINE_PROVIDER_PREFIX + target.provider)?.models
          ?? catalog.harnesses.find(row => row.id === target.provider)?.models ?? [];
      };
      const searchingPi = Boolean(q && hasNamed('pi') && previewPi && wantedPi.some(target => !previewEntry(target)));
      /**
       * Search groups. A row is a harness group when the harness name/id or one
       * of its models matches; a 提供方 row is its own group, matched by the
       * provider's name/id or by one of its own model ids, and its rows commit
       * `{ agent, providerId, model, effort }`. Alias rows never appear here:
       * they are not in `catalog.harnesses` in the first place.
       */
      const groups = useMemo(() => {
        if (q.length === 0) return [];
        const hit = (text) => typeof text === 'string' && text.toLowerCase().includes(q);
        const selectable = (owner) => owner.models.filter((entry) => entry.id !== 'default');
        const matching = (owner, nameHit) => (nameHit
          ? selectable(owner)
          : selectable(owner).filter((entry) => hit(entry.id) || hit(entry.name)));
        const result = [];
        // Named agent teams are searched by name and by their line, and by the
        // word "team" itself (model-picker.ts `matchedTeams`).
        const named = catalog.teams.filter((team) => team.rosterOnly === true);
        if (named.length > 0 && !conversationOnly) {
          const teamQuery = q === 'team' || q === '团队';
          const hits = named.filter((team) => teamQuery
            || [team.name, team.detail].some((value) => typeof value === 'string' && value.toLowerCase().includes(q)));
          if (hits.length > 0) result.push({ id: 't:teams', title: '团队', teams: hits });
        }
        // Search covers the conversation's own models first (model-picker.ts:
        // search always covers all).
        if (directory) {
          const named = hit('当前对话') || hit(CONVERSATION_AGENT.name) || hit(CONVERSATION_AGENT.id)
            || directory.providers.some((provider) => hit(provider.name) || hit(provider.id));
          const rows = directory.models.filter((row) => named || hit(row.model.id) || hit(row.model.name));
          if (rows.length > 0) result.push({ id: 'c:conversation', title: '当前对话', conversation: true, models: rows });
        }
        if (conversationOnly) return result;
        for (const item of railHarnesses) {
          const nameHit = hit(item.name) || hit(item.id);
          if (hasNamed(item.id)) {
            const targets = namedConnections.filter(row => row.provider === item.id);
            if (listed(item)) targets.unshift(defaultConnection(item.id));
            for (const target of targets) {
              const connectionHit = hit(target.name);
              const models = connectionModels(target).filter(model => nameHit || connectionHit || hit(model.id) || hit(model.name));
              if (!models.length && !connectionHit) continue;
              result.push({ id: `l:${item.id}:${target.id ?? 'default'}`, title: `${item.name} · ${target.name}`, target, models });
            }
          } else {
            const models = matching(item, nameHit);
            if (nameHit || models.length > 0) result.push({ id: `h:${item.id}`, title: item.name, owner: item, provider: null, models });
          }
        }
        for (const entry of catalog.providers) {
          // The provider that owns the harness id is the harness row itself.
          if (entry.id === entry.agent) continue;
          const nameHit = hit(entry.name) || hit(entry.id);
          const models = matching(entry, nameHit);
          if (!nameHit && models.length === 0) continue;
          result.push({ id: `p:${entry.id}`, title: `${entry.name} · ${entry.agentName}`, owner: entry, provider: entry, models });
        }
        return result;
      }, [catalog, directory, q, seedAgent, namedConnections, connectionCatalogs, previewPi]);

      // Same tile as every other row: the real mark when the id has one (the owner
      // of a picker entry is a catalog harness or a catalog provider row).
      const avatar = (item) => {
        const paths = pickerBrandVectors[item?.id];
        return paths ? h('span', { className: 'ah-picker-mark has-logo', 'aria-hidden': true },
          h('svg', { className: 'ah-logo', viewBox: '0 0 16 16', 'data-provider': item.id, focusable: false }, paths)) :
          rowMark(item, 'ah-picker-mark', '', item?.id);
      };
      // A harness route answers with its CLI, so its 当前对话 rows wear that
      // CLI's mark; a host provider's rows stay as bare as the host's menu has them.
      const routeHarness = (provider) => routeHarnessOf(catalog, provider?.id);

      /**
       * One row of the list (model-picker.ts `model-menu-option`): the button
       * that picks it, known to the keyboard by `optionKey` and marked
       * `aria-selected` while it is the active row. A disabled row stays in
       * the list for what it says, and the keyboard steps over it.
       */
      const optionRow = ({ key, optionKey, optionCurrent, ...props }, ...children) => h('button', {
        ...props,
        disabled: props.disabled || seatBusy,
        key,
        id: optionId(optionKey),
        'data-option-key': optionKey,
        role: 'option',
        tabIndex: -1,
        className: props.className ? `${props.className}${activeKey === optionKey ? ' is-cursor' : ''}` : props.className,
        'aria-selected': activeKey === optionKey ? 'true' : undefined,
        // The row in use, for the keyboard to start on (model-picker.ts `aria-current`).
        ...(optionCurrent && props['aria-current'] === undefined ? { 'aria-current': 'true' } : {}),
        onPointerMove: (event) => {
          if (!props.disabled && !seatBusy) {
            movedCursor.current = true;
            if (activeKey !== optionKey) setActive(optionKey);
          }
          props.onPointerMove?.(event);
        },
      }, ...children);

      /** The rows the keyboard may land on, in list order (model-picker.ts `enabledButtons`). */
      const enabledOptions = () => Array.from(listRef.current?.querySelectorAll?.('button[data-option-key]:not(:disabled)') ?? []);
      const optionKeyOf = (node) => node?.dataset?.optionKey ?? '';
      /** `setActive`: a row is the active one until another takes its place, and is kept in view. */
      const setActive = (key) => {
        setActiveKey(key);
        if (!key) return;
        const node = Array.from(listRef.current?.querySelectorAll?.('button[data-option-key]') ?? []).find((item) => optionKeyOf(item) === key);
        node?.scrollIntoView?.({ block: 'nearest' });
      };
      /** `moveActive`: by a step, wrapping around, or to the first or the last row. */
      const moveActive = (step) => {
        const options = enabledOptions();
        if (options.length === 0) return;
        movedCursor.current = true;
        const index = options.findIndex((node) => optionKeyOf(node) === activeKey);
        const next = step === 'first'
          ? 0
          : step === 'last'
            ? options.length - 1
            : index < 0 ? (step > 0 ? 0 : options.length - 1) : (index + step + options.length) % options.length;
        setActive(optionKeyOf(options[next]));
      };
      // A current model can arrive after the initial directory. Follow it until
      // the user moves the cursor, then keep their position while it is usable.
      useEffect(() => {
        const enabled = enabledOptions();
        const active = enabled.find((node) => optionKeyOf(node) === activeKey);
        const current = q ? undefined : enabled.find((node) => node.getAttribute?.('aria-current') === 'true');
        const next = optionKeyOf((movedCursor.current ? active : current) ?? active ?? current ?? enabled[0]);
        if (next !== activeKey) setActiveKey(next);
      });

      /** The rail's stops in order: 当前对话, 最近使用, 团队, then every listed harness (model-picker.ts `stepView`). */
      const railStops = [
        ...(directory ? ['conversation'] : []),
        ...(conversationOnly ? [] : ['recent', 'teams']),
        ...railHarnesses.flatMap(item => [
          item.id, ...namedConnections.filter(connection => connection.provider === item.id).map(connection => 'connection:' + connection.id),
        ]),
      ];
      /** `showView`: another stop, the search and the active row cleared. */
      const showStop = (stop, focusSearch = false) => {
        movedCursor.current = false;
        setActiveKey('');
        setQuery('');
        if (stop === 'conversation' || stop === 'recent' || stop === 'teams') setSide(stop);
        else if (stop.startsWith('connection:')) {
          const row = connectionFor(stop.slice('connection:'.length));
          if (!row) return;
          setConnectionView(row.id);
          setAgentId(row.provider);
          setSide('connection');
        } else {
          setSide('harness');
          setAgentId(stop);
        }
        if (focusSearch) inputRef.current?.focus?.({ preventScroll: true });
      };
      const stepSide = (step, focusTab = false) => {
        if (railStops.length === 0) return;
        const activeStop = side === 'connection' ? 'connection:' + connectionView : side === 'harness' ? (harness?.id ?? '') : side;
        const index = railStops.indexOf(activeStop);
        const next = step === 'first' ? 0 : step === 'last' ? railStops.length - 1 : (index + step + railStops.length) % railStops.length;
        const stop = railStops[next];
        showStop(stop);
        if (focusTab) {
          const tabs = Array.from(panelRef.current?.querySelectorAll?.('[role="tab"]') ?? []);
          tabs.find(tab => tab.dataset.stop === stop)?.focus?.({ preventScroll: true });
        }
      };
      /** `cycleFocus`: Tab moves between the search, the rail's selected tab and the effort level in use. */
      const cycleFocus = (back) => {
        const panel = panelRef.current;
        const stops = [
          inputRef.current,
          panel?.querySelector?.('[role="tab"][aria-selected="true"]'),
          effortRef.current?.querySelector?.('[role="radio"][aria-checked="true"]:not(:disabled)'),
          ...Array.from(panel?.querySelectorAll?.('[data-ah-task-setting]:not(:disabled):not([hidden])') ?? [])
            .filter((element) => element.getClientRects().length > 0),
        ].filter(Boolean);
        if (stops.length === 0) return;
        const index = stops.findIndex((stop) => stop.contains?.(document.activeElement));
        stops[(index + (back ? -1 : 1) + stops.length) % stops.length].focus?.({ preventScroll: true });
      };
      /** The panel's keys (model-picker.ts `panel.addEventListener('keydown')`). */
      const onPanelKey = (event) => {
        const target = event.target;
        const key = event.key;
        if (key === 'Tab') {
          event.preventDefault();
          cycleFocus(event.shiftKey);
          return;
        }
        if (target?.matches?.('[data-ah-task-setting]')) return;
        // Typing always goes to the search.
        if (target !== inputRef.current && key.length === 1 && key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey) {
          inputRef.current?.focus?.({ preventScroll: true });
          return;
        }
        const radio = target?.closest?.('[role="radio"]');
        if (radio) {
          // A level is chosen by moving to it and is saved at once.
          const radios = Array.from(effortRef.current?.querySelectorAll?.('[role="radio"]') ?? []);
          const index = radios.indexOf(radio);
          const next = key === 'ArrowRight' || key === 'ArrowDown'
            ? Math.min(radios.length - 1, index + 1)
            : key === 'ArrowLeft' || key === 'ArrowUp'
              ? Math.max(0, index - 1)
              : key === 'Home' ? 0 : key === 'End' ? radios.length - 1 : -1;
          if (next < 0) return;
          event.preventDefault();
          if (radios[next] === undefined || radios[next].disabled) return;
          radios[next].focus?.({ preventScroll: true });
          radios[next].click?.();
          return;
        }
        if (target?.closest?.('[role="tab"]')) {
          const step = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : key === 'Home' ? 'first' : key === 'End' ? 'last' : null;
          if (step !== null) {
            event.preventDefault();
            stepSide(step, true);
          } else if (key === 'Enter' || key === 'ArrowRight') {
            event.preventDefault();
            inputRef.current?.focus?.({ preventScroll: true });
          }
          return;
        }
        // An IME is still composing: the key is not a command yet.
        if (target !== inputRef.current || isImeKey(event)) return;
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          event.preventDefault();
          moveActive(key === 'ArrowDown' ? 1 : -1);
        } else if (key === 'Home' || key === 'End') {
          event.preventDefault();
          moveActive(key === 'Home' ? 'first' : 'last');
        } else if ((key === 'ArrowLeft' || key === 'ArrowRight') && !query) {
          event.preventDefault();
          stepSide(key === 'ArrowRight' ? 1 : -1);
        } else if (key === 'Enter') {
          event.preventDefault();
          enabledOptions().find((node) => optionKeyOf(node) === activeKey)?.click?.();
        }
      };
      // The rail's click: another stop, and the search keeps the keys (model-picker.ts `rail.addEventListener('click')`).
      const onRailClick = (event) => {
        const tab = event.target?.closest?.('[role="tab"]');
        if (!tab) return;
        showStop(tab.dataset.stop ?? '', true);
      };

      const modelRow = (item, entry, current) => optionRow({
        key: `${item.id}:${entry.id}`,
        optionKey: `${item.id}:${entry.id}`,
        optionCurrent: current,
        type: 'button',
        className: `ah-picker-model${current ? ' is-active' : ''}`,
        disabled: !pickable(item) || saving,
        // The tooltip carries what the row does not show: the CLI's description
        // and the id the model was reported under (model-picker.ts `title`).
        title: [entry.description, entry.id].filter(Boolean).join(' · ') || undefined,
        onClick: () => {
          if (!pickable(item)) return;
          setProviderId(null);
          setModelId(entry.id);
          commit({ agent: item.id, providerId: null, model: entry.id, effort });
        },
      },
      h('span', { className: 'ah-picker-glyph', 'aria-hidden': true }, pickerSymbols.model),
      h('span', { className: 'ah-picker-model-main' },
        h('span', { className: 'ah-picker-model-name' }, entry.name),
        modelMetaOf(entry) ? h('span', { className: 'ah-picker-model-id ah-picker-context', title: '上下文窗口' }, modelMetaOf(entry)) : null),
      current ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null);

      /** One 提供方 row: clicking it selects the provider and its first model. */
      const providerButton = (entry) => {
        const current = directory ? directory.current?.provider === ENGINE_PROVIDER_PREFIX + entry.id : providerRow?.id === entry.id;
        const fallback = entry.models.find((model) => model.id !== 'default') ?? entry.models[0] ?? null;
        return optionRow({
          key: `provider:${entry.id}`,
          optionKey: `provider:${entry.id}`,
          optionCurrent: current,
          type: 'button',
          className: `ah-picker-model ah-picker-provider${current ? ' is-active' : ''}`,
          disabled: !pickable(entry) || saving,
          onClick: () => {
            if (!pickable(entry)) return;
            const next = fallback?.id ?? 'default';
            setProviderId(entry.id);
            setModelId(next);
            commit({ agent: entry.agent, providerId: entry.id, model: next, effort });
          },
        },
        h('span', { className: 'ah-picker-model-main' },
          h('span', { className: 'ah-picker-model-name' }, entry.name),
          h('span', { className: 'ah-picker-model-id' },
            [fallback?.name ?? '未配置模型', entry.adapter ? (entry.live ? '实时' : (entry.installed ? '已安装' : '未安装')) : '需配置'].filter(Boolean).join(' · '))),
        current ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null);
      };

      /** One model of a 提供方 row: the payload always carries the providerId. */
      const providerModelRow = (entry, model, current) => optionRow({
        key: `provider-model:${entry.id}:${model.id}`,
        optionKey: `provider-model:${entry.id}:${model.id}`,
        optionCurrent: current,
        type: 'button',
        className: `ah-picker-model ah-picker-provider-model${current ? ' is-active' : ''}`,
        disabled: !pickable(entry) || saving,
        onClick: () => {
          if (!pickable(entry)) return;
          setProviderId(entry.id);
          setModelId(model.id);
          commit({ agent: entry.agent, providerId: entry.id, model: model.id, effort });
        },
      },
      h('span', { className: 'ah-picker-model-main' },
        h('span', { className: 'ah-picker-model-name' }, model.name),
        h('span', { className: 'ah-picker-model-id' }, entry.name)),
      current ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null);

      /** Loading / error / 刷新 line of one 提供方 row; never hides its models. */
      const providerLiveLine = (entry) => {
        const status = providerDiscovery[entry.id] ?? null;
        // A failed read is reported either by this request or already by the
        // host's cached entry; `entry.discovered && !entry.ok` is the latter.
        const failure = status?.error
          || (entry.discovered && !entry.ok ? (entry.error ?? '') : '');
        const text = status?.loading
          ? `正在读取 ${entry.name} 的模型…`
          : failure
            ? `读取失败：${messageOf(failure)}${entry.stale ? ` · 以下为 ${timeOf(entry.lastOkAt)} 的结果` : ''}`
            : entry.ok
              ? `实时模型 · ${entry.models.length} 个可选 · 更新于 ${timeOf(entry.fetchedAt)}`
              : '还没有读取到实时模型';
        return h('div', { className: 'ah-picker-live ah-picker-live-provider', key: `live:${entry.id}` },
          failure
            ? h('span', { className: 'ah-picker-live-error' }, text)
            : h('span', null, text),
          status?.loading ? null : h('button', {
            type: 'button',
            className: 'ah-link-btn',
            onClick: () => { void discoverProvider(entry.id, { force: true }); },
          }, failure ? '重试' : '刷新'),
          status?.loading ? h('span', { className: 'ah-spinner', 'aria-hidden': 'true' }) : null);
      };

      /**
       * One model of 当前对话. A new model is submitted on its own (the host
       * applies that model's default effort); the row already in use only closes.
       * `mixed` names the provider under the model, as the host's menu groups do.
       */
      const conversationRow = (provider, model, mixed = false, hasConnectionResult = false) => {
        const current = directory.current?.provider === provider.id && directory.current.model === model.id;
        const waiting = seatBusy && directory.pending?.provider === provider.id && directory.pending.model === model.id;
        const summary = current && hasConnectionResult;
        // A mixed list names the provider at the right, as the host's menu groups
        // do; the model id stays in the tooltip.
        const detail = mixed ? provider.name : '';
        const route = routeHarness(provider);
        return optionRow({
          key: `conversation:${provider.id}:${model.id}`,
          optionKey: `conversation:${provider.id}:${model.id}`,
          optionCurrent: current,
          type: 'button',
          className: `ah-picker-model ah-picker-conversation-model${current ? ' is-active' : ''}${summary ? ' is-current-summary' : ''}`,
          disabled: seatBusy,
          'aria-current': current ? 'true' : undefined,
          title: [model.description, model.name !== model.id ? model.id : ''].filter(Boolean).join(' · ') || undefined,
          onClick: () => {
            if (current) { close('select'); return; }
            void selectConversation(
              { provider: provider.id, model: model.id },
              { conversation: true, provider: provider.id, model: model.id, effort: null },
            );
          },
        },
        route ? avatar(route) : null,
        h('span', { className: 'ah-picker-model-main' },
          h('span', { className: 'ah-picker-model-name' }, model.name),
          detail ? h('span', { className: 'ah-picker-model-id' }, detail) : null),
        waiting
          ? h('span', { className: 'ah-spinner', 'aria-hidden': 'true' })
          : current && !summary ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null);
      };

      /** 当前对话: the host's provider groups, a read state, and every failed provider by name. */
      const conversationPanel = () => {
        const mixed = directory.providers.length > 1;
        const loading = directory.status === 'loading' || directory.status === 'idle';
        const failure = directory.status === 'error' ? (directory.error ?? '') : '';
        const live = loading
          ? '正在读取可用模型…'
          : failure
            ? `读取失败：${messageOf(failure)}`
            : `可用模型 · ${directory.models.length} 个`;
        return [
          h('div', { className: 'ah-picker-main-head', key: 'head' },
            avatar(CONVERSATION_AGENT),
            h('strong', null, '当前对话'),
            h('span', { className: 'ah-picker-main-state' }, '下一条消息起生效')),
          h('div', { className: 'ah-picker-live', key: 'live' },
            h('span', { className: failure ? 'ah-picker-live-error' : '' }, live),
            loading ? null : h('button', {
              type: 'button',
              className: 'ah-link-btn',
              onClick: () => { conversation?.load?.(); },
            }, failure ? '重试' : '刷新'),
            loading ? h('span', { className: 'ah-spinner', 'aria-hidden': 'true' }) : null),
          // The stored selection stays visible after it left the catalog, as it
          // does on the host's own seat: the user must see what is still saved.
          directory.current && !directory.chosen
            ? optionRow({
              key: 'unavailable',
              optionKey: 'unavailable',
              optionCurrent: true,
              type: 'button',
              className: 'ah-picker-model is-active',
              disabled: true,
              title: '这个模型已不在可用目录中，请选择其他模型',
            },
            h('span', { className: 'ah-picker-model-main' },
              h('span', { className: 'ah-picker-model-name' }, `${directory.current.provider}/${directory.current.model}`),
              h('span', { className: 'ah-picker-model-id' }, '当前 · 已不可用')),
            h('span', { className: 'ah-picker-model-check' }, icons.check))
            : null,
          ...directory.providers.flatMap((provider) => [
            // A harness route is headed by its CLI's name even as the only
            // group: its rows answer as that CLI, not as the DSH agent.
            mixed || harnessRouteOf(provider.id)
              ? h('div', { className: 'ah-picker-group', key: `group:${provider.id}` }, provider.name)
              : null,
            ...provider.models.map((model) => conversationRow(provider, model)),
          ]),
          ...directory.failures.map((item) => h('div', {
            className: 'ah-picker-live ah-picker-live-error',
            key: `failure:${item.id}`,
          }, `${item.name} 加载失败：${item.message}`)),
          directory.status === 'ready' && directory.models.length === 0
            ? h('div', { className: 'ah-picker-empty', key: 'empty' }, '没有可用的模型。')
            : null,
        ];
      };

      const harnessPanel = (item) => {
        if (!item) return h('div', { className: 'ah-picker-empty' }, '没有读取到智能体目录。');
        const status = discovery.agent === item.id ? discovery : null;
        // A failed read this picker made, or one the host already cached: the
        // reason is stated and the button offers 重试.
        const failure = status?.error || (item.live ? '' : (item.error ?? ''));
        const liveLine = status?.loading
          ? h('span', null, `正在读取 ${item.name} 的模型…`)
          : failure
            ? h('span', { className: 'ah-picker-live-error' },
              `读取失败：${messageOf(failure)}${item.stale ? ` · 以下为 ${timeOf(item.lastOkAt)} 的结果` : ''}`)
            : item.live
              ? h('span', null, `实时模型 · ${item.models.length - 1} 个可选 · 更新于 ${timeOf(item.fetchedAt)}`)
              : h('span', null, '还没有读取到实时模型');
        return [
          h('div', { className: 'ah-picker-main-head', key: 'head' },
            avatar(item),
            h('strong', null, item.name),
            h('span', { className: 'ah-picker-main-state' }, item.adapter ? (item.installed ? '已安装' : '未安装') : '需配置')),
          h('div', { className: 'ah-picker-live', key: 'live' },
            liveLine,
            status?.loading ? null : h('button', {
              type: 'button',
              className: 'ah-link-btn',
              onClick: () => { void discover(item.id, { force: true }); },
            }, icons.refresh, failure ? '重试' : '刷新'),
            status?.loading ? h('span', { className: 'ah-spinner', 'aria-hidden': 'true' }) : null),
          item.notice ? h('p', { className: 'ah-picker-note', key: 'catalog-notice' }, item.notice) : null,
          optionRow({
            key: 'default',
            optionKey: 'default',
            optionCurrent: selected({ id: item.id, model: 'default' }),
            type: 'button',
            className: `ah-picker-model${selected({ id: item.id, model: 'default' }) ? ' is-active' : ''}`,
            disabled: !pickable(item) || saving,
            // model-catalog.ts `fallbackModel`: Default means the model the
            // harness itself selects; no listed model is claimed to be it.
            title: 'default · 使用 CLI 自己选定的模型',
            onClick: () => {
              if (!pickable(item)) return;
              setProviderId(null);
              setModelId('default');
              commit({ agent: item.id, providerId: null, model: 'default', effort });
            },
          },
          h('span', { className: 'ah-picker-glyph', 'aria-hidden': true }, pickerSymbols.auto),
          h('span', { className: 'ah-picker-model-main' },
            h('span', { className: 'ah-picker-model-name' }, '默认')),
          selected({ id: item.id, model: 'default' }) ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null),
          ...item.models.filter((entry) => entry.id !== 'default').map((entry) => modelRow(item, entry, selected({ id: item.id, model: entry.id }))),
          aliasProviders.length === 0 ? null : h('div', { className: 'ah-picker-group', key: 'providers' }, `提供方 · ${aliasProviders.length}`),
          ...aliasProviders.map((entry) => h('div', { className: 'ah-picker-provider-slot', key: `provider:${entry.id}` },
            providerButton(entry),
            providerLiveLine(entry))),
        ];
      };

      const teamPickable = (team) => !runnableOnly || Boolean(catalog.harnesses.find((item) => item.id === team.agent)?.adapter);
      /**
       * Pick a setup of the 团队 view. A named agent team is applied as itself
       * where the caller can apply it (`onTeamSelect`: the composer seat turns
       * the team on and puts the conversation on its lead); anywhere else, and
       * for any other setup, its lead's model is picked as a harness row is.
       */
      const pickTeam = (team) => {
        if (!teamPickable(team) || seatBusy || selecting.current) return;
        if (team.rosterOnly === true && typeof onTeamSelect === 'function') {
          selecting.current = true;
          setSeatPending(true);
          void Promise.resolve().then(() => onTeamSelect(team)).then((applied) => {
            if (applied !== false) close('select');
          }).catch((failure) => {
            setSeatError(messageOf(failure));
          }).finally(() => {
            selecting.current = false;
            setSeatPending(false);
          });
          return;
        }
        commit({ agent: team.agent ?? harness?.id ?? '', model: team.model, effort: team.effort });
      };
      /**
       * One setup of the 团队 view (model-picker.ts `PickerTeam`): a named agent
       * team wears the stacked marks of its roster and "lead · N models"; any
       * other setup names its lead's harness and model. The team in use is marked.
       */
      const teamRow = (team) => optionRow({
        key: `team:${team.id}`,
        optionKey: `team:${team.id}`,
        optionCurrent: Boolean(team.active),
        type: 'button',
        className: `ah-picker-model${team.rosterOnly === true ? ' ah-picker-team' : ''}${team.active ? ' is-active' : ''}`,
        disabled: !teamPickable(team),
        'aria-label': [team.name, team.detail ?? ''].filter(Boolean).join('，'),
        onClick: () => pickTeam(team),
      },
      team.rosterOnly === true
        ? h('span', { className: 'ah-picker-stack', 'aria-hidden': 'true' },
          (team.roster ?? []).slice(0, 3).map((id) => h('span', { className: 'ah-picker-stack-mark', key: id }, agentAvatar({ id }, 'ah-picker-mark'))))
        : null,
      h('span', { className: 'ah-picker-model-main' },
        h('span', { className: 'ah-picker-model-name' }, team.name),
        h('span', { className: 'ah-picker-model-id' },
          team.rosterOnly === true
            ? (team.detail ?? '')
            : ([team.leadName, team.modelName].filter(Boolean).join(' · ') || '仅会话主导'))),
      team.active ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null);

      const teamsPanel = () => (catalog.teams.length === 0
        ? h('div', { className: 'ah-picker-empty' }, '还没有团队。在“智能体团队”里新建一个。')
        : [
          h('div', { className: 'ah-picker-group', key: 'heading' }, `团队 · ${catalog.teams.length}`),
          ...catalog.teams.map(teamRow),
        ]);

      const recentPanel = () => (recent.length === 0
        ? h('div', { className: 'ah-picker-empty' }, '还没有最近使用。选一个模型后会出现在这里。')
        : [
          h('div', { className: 'ah-picker-group', key: 'heading' }, '最近使用'),
          ...recent.map((entry) => {
            // The conversation's own picks apply again through the host; they
            // only exist where the seat passed its directory.
            if (entry.conversation) {
              const owner = directory?.providers.find((item) => item.id === entry.provider) ?? null;
              const row = owner?.models.find((item) => item.id === entry.model) ?? null;
              const hasConnection = Object.hasOwn(entry, 'connectionId');
              const savedConnection = hasConnection && entry.connectionId ? connectionFor(entry.connectionId) : null;
              const inUse = directory?.current?.provider === entry.provider && directory.current.model === entry.model
                && (!hasConnection || (conversation?.currentConnectionId ?? null) === entry.connectionId);
              const route = routeHarness(owner) ?? routeHarnessOf(catalog, entry.provider);
              return optionRow({
                key: recentKeyOf(entry),
                optionKey: 'recent:' + recentKeyOf(entry),
                optionCurrent: inUse,
                type: 'button',
                className: `ah-picker-model${inUse ? ' is-active' : ''}`,
                disabled: seatBusy || !conversation?.select || (hasConnection && entry.connectionId !== null && !savedConnection),
                onClick: () => {
                  void selectConversation(
                    { provider: entry.provider, model: entry.model, ...(entry.effort ? { reasoningEffort: entry.effort } : {}),
                      ...(hasConnection ? { connectionId: entry.connectionId } : {}) },
                    entry,
                  );
                },
              },
              route ? avatar(route) : null,
              h('span', { className: 'ah-picker-model-main' },
                h('span', { className: 'ah-picker-model-name' }, entry.modelName || row?.name || entry.model),
                h('span', { className: 'ah-picker-model-id' },
                  [hasConnection ? savedConnection?.name ?? (entry.connectionId === null ? '默认配置' : '连接不可用') : '当前对话',
                    row?.name ? entry.model : '', entry.effort ? effortLabelOf(entry.effort) : '']
                    .filter(Boolean).join(' · '))),
              inUse ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null);
            }
            const owner = catalog.harnesses.find((item) => item.id === entry.agent) ?? null;
            const provider = providerOf(catalog, entry.agent, entry.providerId);
            const model = (provider ?? owner)?.models?.find((item) => item.id === entry.model) ?? null;
            return optionRow({
              key: `${entry.agent}:${entry.providerId ?? ''}:${entry.model}`,
              optionKey: `recent:${entry.agent}:${entry.providerId ?? ''}:${entry.model}`,
              optionCurrent: selected({ id: entry.agent, providerId: entry.providerId, model: entry.model }),
              type: 'button',
              className: `ah-picker-model${selected({ id: entry.agent, providerId: entry.providerId, model: entry.model }) ? ' is-active' : ''}`,
              disabled: runnableOnly && !owner?.adapter,
              onClick: () => {
                if (runnableOnly && !owner?.adapter) return;
                commit(entry);
              },
            },
            h('span', { className: 'ah-picker-model-main' },
              h('span', { className: 'ah-picker-model-name' }, model?.name ?? entry.model),
              h('span', { className: 'ah-picker-model-id' },
                [owner?.name ?? entry.agent, provider?.name, entry.model, effortLabelOf(entry.effort)].filter(Boolean).join(' · '))),
            selected({ id: entry.agent, providerId: entry.providerId, model: entry.model })
              ? h('span', { className: 'ah-picker-model-check' }, icons.check)
              : null);
          }),
        ]);

      /**
       * One custom model id (model-picker.ts `modelRow(row, mixed, query)` on
       * its `custom` row): what the user typed, used with the viewed harness,
       * or else the saved one's. The port offers it only when nothing else
       * matched, so a search that found its model, 提供方 or harness is not
       * followed by a suggestion; and never for a harness that takes only the
       * ids it advertises (model-catalog.ts `advertisedModelsOnly`).
       */
      const customModel = () => {
        // A conversation-only picker offers what the host lists and nothing
        // else, even when it was handed the CLI catalog (it only names the CLI
        // behind a harness route).
        if (conversationOnly || searchingPi || groups.length > 0) return null;
        const wanted = query.trim();
        if (wanted.length === 0) return null;
        const target = (side === 'connection' || side === 'harness' ? harness : null)
          ?? catalog.harnesses.find((item) => item.id === seedAgent)
          ?? harness;
        if (!target || !pickable(target) || ADVERTISED_ONLY.has(target.id)
          || (target.id === 'pi' && (hasNamed(target.id) || conversation?.scopedPi))) return null;
        const named = wanted.toLowerCase();
        const exact = (value) => typeof value === 'string' && value.toLowerCase() === named;
        if (catalog.harnesses.some((item) => exact(item.id) || exact(item.name))) return null;
        if (target.models.some((entry) => exact(entry.id) || exact(entry.name))) return null;
        // A 提供方 of this harness lists it too (GLM and MiMo run through Claude
        // Code): that row already offers the id with the provider it needs.
        if (catalog.providers.some((entry) => exact(entry.id) || exact(entry.name)
          || entry.models.some((model) => exact(model.id) || exact(model.name)))) return null;
        const connection = hasNamed(target.id)
          ? (connectionChoice?.provider === target.id ? connectionChoice : defaultConnection(target.id)) : null;
        return { target, wanted, connection };
      };

      const searchPanel = () => {
        const custom = customModel();
        if (custom) {
          const context = custom.connection ? `${custom.target.name} · ${custom.connection.name}` : custom.target.name;
          return [
            h('div', { className: 'ah-picker-group', key: 'g:custom' }, context),
            optionRow({
              key: `custom:${custom.target.id}`,
              optionKey: `custom:${custom.target.id}`,
              type: 'button',
              className: 'ah-picker-model ah-picker-custom',
              'aria-label': `使用“${custom.wanted}” · ${context}`,
              title: `使用“${custom.wanted}” · ${context}`,
              onClick: () => custom.connection
                ? applyConnectionModel(custom.connection, { id: custom.wanted })
                : commit({ agent: custom.target.id, providerId: null, model: custom.wanted, effort }),
            },
            h('span', { className: 'ah-picker-model-main' },
              h('span', { className: 'ah-picker-model-name' }, `使用“${custom.wanted}”`),
              h('span', { className: 'ah-picker-model-id' }, context)),
            h('span', { className: 'ah-picker-model-check' }, icons.plus)),
          ];
        }
        const hasCurrentConnectionResult = groups.some(group => group.target
          && isCurrentConnection(group.target) && group.models.some(model => model.id === directory.current.model));
        return groups.length === 0 && !searchingPi
          ? h('div', { className: 'ah-picker-empty' }, `没有匹配“${query.trim()}”的模型。`)
          : groups.map((group) => [
            h('div', { className: 'ah-picker-group', key: `g:${group.id}` }, group.title),
            // The conversation's rows name their provider; every other row keeps
            // its own group shape.
            ...(group.teams
              ? group.teams.map(teamRow)
              : group.conversation
              ? group.models.map((row) => conversationRow(row.provider, row.model, true, hasCurrentConnectionResult))
              : group.target
              ? group.models.length ? group.models.map(model => connectionModelRow(group.target, model))
                : [connectionSearchStatus(group.target)]
              : [
                // A 提供方 group leads with its own row, then its models; every row of
                // it commits the providerId together with the model.
                ...(group.provider ? [providerButton(group.provider)] : []),
                ...group.models.map((entry) => (group.provider
                  ? providerModelRow(group.provider, entry, selected({ id: group.provider.agent, providerId: group.provider.id, model: entry.id }))
                  : modelRow(group.owner, entry, selected({ id: group.owner.id, model: entry.id })))),
              ]),
          ]);
      };

      const isCurrentConnection = target => (conversation?.currentConnectionId ?? null) === target.id
        && directory?.current?.provider === ENGINE_PROVIDER_PREFIX + target.provider && !teamSelected;
      const applyConnectionModel = (target, model) => {
        const provider = ENGINE_PROVIDER_PREFIX + target.provider;
        void selectConversation({ provider, model: model.id, connectionId: target.id }, {
          conversation: true, provider, model: model.id, modelName: model.name, effort: null, connectionId: target.id,
        });
      };
      const connectionModelRow = (target, model) => {
        const chosen = isCurrentConnection(target) && directory.current.model === model.id;
        const key = (target.id ?? `${target.provider}:default`) + ':' + model.id;
        const label = model.name || model.id;
        return optionRow({
          key, optionKey: key, optionCurrent: chosen,
          type: 'button', className: 'ah-picker-model' + (chosen ? ' is-active' : ''), disabled: seatBusy,
          'aria-label': q ? `${label} · ${target.name} · ${catalog.harnesses.find(row => row.id === target.provider)?.name ?? target.provider}` : undefined,
          title: model.id,
          onClick: () => applyConnectionModel(target, model),
        }, h('span', { className: 'ah-picker-glyph', 'aria-hidden': true }, pickerSymbols.model),
        h('span', { className: 'ah-picker-model-main' }, h('span', { className: 'ah-picker-model-name' }, label)),
        chosen ? h('span', { className: 'ah-picker-model-check' }, icons.check) : null);
      };
      const connectionSearchStatus = target => {
        const stop = target.id === null ? target.provider : 'connection:' + target.id;
        const entry = target.provider === 'pi' ? previewEntry(target) : null;
        const detail = target.provider === 'pi' && !entry ? '正在读取模型目录…'
          : entry?.ok === false ? `读取失败 · ${entry.error || '无法读取模型目录'}` : '暂无可选模型';
        return optionRow({
          key: stop, optionKey: 'open-connection:' + stop, type: 'button', className: 'ah-picker-model',
          onClick: () => showStop(stop, true),
        }, h('span', { className: 'ah-picker-model-main' },
          h('span', { className: 'ah-picker-model-name' }, '查看连接'),
          h('span', { className: 'ah-picker-model-id' }, detail)));
      };
      const connectionPanel = target => {
        const item = catalog.harnesses.find(row => row.id === target.provider);
        const entry = previewEntry(target);
        const models = connectionModels(target);
        return [
          h('div', { key: 'head', className: 'ah-picker-main-head' }, avatar(item),
            h('strong', null, target.name), h('span', { className: 'ah-picker-main-state' }, item?.name)),
          h('p', { key: 'hint', className: 'ah-picker-note' }, isCurrentConnection(target) ? '当前对话正在使用此连接' : '选择模型后应用此连接'),
          target.provider === 'pi' && !entry ? h('p', { key: 'pending', role: 'status', className: 'ah-picker-live' }, '正在读取此连接的模型…')
            : entry?.ok === false ? h('div', { key: 'error', className: 'ah-picker-live' },
              h('span', { role: 'alert' }, entry.error || '无法读取此连接的模型。'),
              h('button', { type: 'button', className: 'ah-link-btn', onClick: () => setConnectionCatalogs(previous => {
                const next = new Map(previous);
                next.delete(previewKey(target));
                return next;
              }) }, '重试'))
              : !models.length ? h('p', { key: 'empty', className: 'ah-picker-note' }, '此连接暂无可选模型。') : null,
          ...models.map(model => connectionModelRow(target, model)),
        ];
      };
      const searchPiFailed = q && wantedPi.some(target => previewEntry(target)?.ok === false);
      const panel = q.length > 0
        ? [searchPanel(),
          searchingPi ? h('p', { key: 'pending', role: 'status', className: 'ah-picker-live' }, '正在读取 Pi 连接的模型…') : null,
          searchPiFailed ? h('p', { key: 'failure', role: 'status', className: 'ah-picker-note' }, '部分 Pi 连接的目录读取失败，可从左栏打开对应连接重试。') : null]
        : side === 'conversation' && directory
          ? conversationPanel()
          : side === 'teams'
            ? teamsPanel()
            : side === 'recent'
              ? recentPanel()
              : connectionChoice ? connectionPanel(connectionChoice) : harnessPanel(harness);

      // On 当前对话 the row follows the host's contract for that exact model:
      // the levels its adapter published, and a 默认 level only when the model
      // reports no default of its own. A click saves at once (PandaCode `saveEffort`).
      const seatEfforts = directory?.chosen?.model.efforts ?? [];
      const seatEffortOptions = !directory?.chosen
        ? []
        : [
          ...(directory.chosen.model.defaultEffort === null ? [{ value: null, label: '默认' }] : []),
          ...seatEfforts.map((level) => ({ value: level.id, label: level.name })),
        ];
      const seatEffortOn = directory !== null && side === 'conversation';
      const rowOptions = connectionChoice ? [] : seatEffortOn ? seatEffortOptions : effortOptions;
      const rowActive = seatEffortOn ? directory.effort : (effort ?? null);
      const rowEnabled = seatEffortOn
        ? seatEfforts.length > 0 && !seatBusy && Boolean(directory.current)
        : effortOn && !seatBusy;
      const rowHint = connectionChoice ? '选择模型后可调整推理强度。'
        : (seatEffortOn ? seatEfforts.length === 0 : !effortOn) ? '当前模型不提供推理强度。' : null;
      const floating = anchorRef !== null;
      const shownError = seatError || error;
      const panelStyle = floating
        ? (anchorPos
          ? {
            left: `${anchorPos.left}px`,
            top: `${anchorPos.top}px`,
            width: `${anchorPos.width}px`,
            height: `${anchorPos.height}px`,
          }
          // Laid out but hidden until the trigger is measured, never shown at 0,0
          // (the host's own seat uses the same rule for its menu).
          : { visibility: 'hidden', left: 0, top: 0 })
        : null;

      return h('div', {
        className: `ah-picker-overlay${floating ? ' is-anchor' : ''}`,
        role: 'presentation',
        onClick: (event) => { if (event.target === event.currentTarget) close('backdrop'); },
      },
      h('div', {
        className: `ah-picker${floating ? ' is-anchored' : ''}`,
        role: 'dialog',
        'aria-modal': 'true',
        ref: panelRef,
        onKeyDown: onPanelKey,
        'aria-label': conversationOnly ? '选择当前对话的模型' : '选择模型',
        ...(panelStyle ? { style: panelStyle } : {}),
      },
      h('div', { className: 'ah-picker-search' },
        h('div', { className: 'ah-picker-query' }, h('span', { className: 'ah-picker-search-icon' }, icons.search),
        h('input', {
          ref: inputRef,
          className: 'ah-picker-search-input',
          type: 'search',
          role: 'combobox',
          'aria-expanded': 'true',
          'aria-autocomplete': 'list',
          'aria-controls': listId,
          ...(activeKey ? { 'aria-activedescendant': optionId(activeKey) } : {}),
          autoComplete: 'off',
          value: query,
          autoFocus: true,
          placeholder: conversationOnly
            ? `搜索 ${directory?.models.length ?? 0} 个模型…`
            : `搜索 ${searchableModels + (directory?.models.length ?? 0)} 个模型、${searchableFrameworks} 个框架…`,
          'aria-label': '搜索模型',
          onChange: (event) => setQuery(event.target.value),
        })),
        h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭', onClick: () => close('button') }, icons.close)),
      shownError ? h('p', { className: 'ah-picker-error', role: 'alert' }, shownError) : null,
      connectionControl ? h('div', { className: 'ah-picker-tools' }, connectionControl) : null,
      h('div', { className: 'ah-picker-body' },
        // A conversation-only picker has the one view: no rail, the list takes the whole panel.
        conversationOnly ? null : h('aside', { className: 'ah-picker-side', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': directory ? '模型与智能体框架' : '智能体框架', onClick: onRailClick },
          h('div', { className: 'ah-picker-scopes' }, directory ? h('button', {
            key: 'conversation',
            'data-stop': 'conversation',
            type: 'button',
            role: 'tab',
            'aria-selected': q.length === 0 && side === 'conversation',
            tabIndex: q.length === 0 && side === 'conversation' ? 0 : -1,
            className: `ah-picker-side-item ah-picker-conversation${q.length === 0 && side === 'conversation' ? ' is-active' : ''}`,
            title: '当前对话使用的模型',
            onClick: () => showStop('conversation', true),
          },
          avatar(CONVERSATION_AGENT),
          h('span', { className: 'ah-picker-side-name' }, '当前对话'),
          h('span', { className: 'ah-picker-side-count' }, String(directory.models.length))) : null,
          h('button', {
            key: 'recent',
            'data-stop': 'recent',
            type: 'button',
            role: 'tab',
            'aria-selected': q.length === 0 && side === 'recent',
            tabIndex: q.length === 0 && side === 'recent' ? 0 : -1,
            className: `ah-picker-side-item${q.length === 0 && side === 'recent' ? ' is-active' : ''}`,
            onClick: () => showStop('recent', true),
          }, pickerSymbols.history, h('span', null, '最近使用'), h('span', { className: 'ah-picker-side-count' }, String(recent.length))),
          h('button', {
            key: 'teams',
            'data-stop': 'teams',
            type: 'button',
            role: 'tab',
            'aria-selected': q.length === 0 && side === 'teams',
            tabIndex: q.length === 0 && side === 'teams' ? 0 : -1,
            className: `ah-picker-side-item${q.length === 0 && side === 'teams' ? ' is-active' : ''}`,
            onClick: () => showStop('teams', true),
          }, icons.team, h('span', null, '团队'), h('span', { className: 'ah-picker-side-count' }, String(catalog.teams.length)))),
          h('div', { className: 'ah-picker-rail', ref: sideRef, onScroll: syncRailOverflow },
          h('div', {
            key: 'head',
            className: 'ah-picker-side-head',
            title: directory ? '选择当前对话使用的 CLI 和模型' : undefined,
          }, directory ? '当前对话 · CLI 智能体' : '智能体框架'),
            // Only harnesses there is something to pick from are listed. The dot
            // (`has-current`) marks the one the saved selection uses, whoever is
            // being viewed; `is-dim` is one that cannot be picked from right now
            // (model-picker.ts `railItem`).
            railHarnesses.flatMap((item) => [h('button', {
              key: item.id,
              'data-stop': item.id,
              type: 'button',
              role: 'tab',
              'aria-selected': q.length === 0 && side === 'harness' && item.id === harness?.id,
              tabIndex: q.length === 0 && side === 'harness' && item.id === harness?.id ? 0 : -1,
              className: `ah-picker-harness${q.length === 0 && side === 'harness' && item.id === harness?.id ? ' is-active' : ''}${item.id === seedAgent ? ' has-current' : ''}${!item.installed || !item.adapter || item.stale ? ' is-dim' : ''}`,
              onClick: () => showStop(item.id, true),
            },
            avatar(item),
            h('span', { className: 'ah-picker-harness-main' },
              h('span', { className: 'ah-picker-harness-name' }, item.name),
              h('span', { className: 'ah-picker-harness-state' },
                item.stale ? '读取失败'
                  : item.adapter ? (item.installed ? '已安装' : '未安装') : '需配置')),
            (directory ? routeHarnessOf(catalog, directory.current?.provider)?.id === item.id : item.id === seedAgent)
              && !namedConnections.some(row => row.provider === item.id && row.id === conversation?.currentConnectionId)
              ? h(Dot, { tone: 'is-on' }) : null),
            ...namedConnections.filter(row => row.provider === item.id).map(row => {
              const active = q.length === 0 && side === 'connection' && connectionView === row.id;
              return h('button', {
                key: row.id, 'data-stop': 'connection:' + row.id, type: 'button', role: 'tab',
                'aria-selected': active, tabIndex: active ? 0 : -1,
                className: 'ah-picker-harness is-connection' + (active ? ' is-active' : ''),
                title: row.name, onClick: () => showStop('connection:' + row.id, true),
              }, icon(h('path', { d: 'M4 4v4a4 4 0 0 0 4 4h3m-2-2 2 2-2 2' })),
              h('span', { className: 'ah-picker-harness-name' }, row.name),
              conversation?.currentConnectionId === row.id && directory?.current?.provider === ENGINE_PROVIDER_PREFIX + row.provider
                ? h(Dot, { tone: 'is-on' }) : null);
            }),
          ])),
          h('span', { className: 'ah-picker-rail-cue', 'aria-hidden': true },
            icon(h('path', { d: 'm5 7 3 3 3-3' })))),
          h('section', { className: 'ah-picker-main', id: listId, ref: listRef, role: 'listbox', 'aria-label': '模型' }, panel)),
        h('div', { className: 'ah-picker-effort' },
          h('span', { className: 'ah-picker-effort-label' }, pickerSymbols.effort, '推理强度'),
          h('div', {
            className: 'ah-picker-effort-options',
            role: 'radiogroup',
            'aria-label': '推理强度',
            ref: effortRef,
            // The level the pointer rests on (model-picker.ts `hoveredEffort`).
            onPointerOver: (event) => { const radio = event.target?.closest?.('[data-effort]'); setHoveredEffort(radio ? (radio.dataset.effort || null) : undefined); },
            onPointerLeave: () => setHoveredEffort(undefined),
          },
            rowOptions
              .map((option) => h('button', {
                key: option.value ?? 'default',
                type: 'button',
                role: 'radio',
                'data-effort': option.value ?? '',
                className: `ah-picker-effort-option${rowActive === option.value ? ' is-active' : ''}`,
                disabled: !rowEnabled,
                tabIndex: rowActive === option.value ? 0 : -1,
                'aria-checked': rowActive === option.value,
                onClick: () => {
                  if (!rowEnabled) return;
                  if (seatEffortOn) {
                    if (!directory.current || (directory.effort ?? null) === (option.value ?? null)) return;
                    void selectConversation(
                      {
                        provider: directory.current.provider,
                        model: directory.current.model,
                        ...(option.value ? { reasoningEffort: option.value } : {}),
                      },
                      {
                        conversation: true,
                        provider: directory.current.provider,
                        model: directory.current.model,
                        effort: option.value,
                      },
                      { keepOpen: true },
                    );
                    return;
                  }
                  setEffort(option.value);
                },
              }, option.label))),
          rowHint ? h('span', { className: 'ah-picker-effort-hint' }, rowHint) : null)));
    }

    function effortLabelOf(value) {
      if (value === null || value === undefined) return '默认';
      return EFFORT_LABELS[value] ?? String(value);
    }

    /** `200K` for a context window, the way model-picker.ts writes it; '' when none was reported. */
    function tokenCount(value) {
      if (!Number.isFinite(value) || value <= 0) return '';
      return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
    }

    /**
     * A model row's meta, at the right of its name: the context window the CLI
     * reported, then the id it was reported under when that differs from the
     * name. Nothing is invented for a CLI that reports no window.
     */
    function modelMetaOf(entry) {
      return tokenCount(entry?.contextWindow);
    }

    /**
     * The alias provider rows of one harness (GLM Coding Plan and MiMo sign into
     * Claude Code). The provider that owns the harness id is not an alias: it is
     * the harness row itself and never repeats under “提供方”.
     */
    function aliasProvidersOf(catalog, harnessId) {
      return (catalog?.providers ?? []).filter((item) => item.agent === harnessId && item.id !== harnessId);
    }

    /** The provider row that belongs to (agent, providerId); null on a mismatch. */
    function providerOf(catalog, agentId, providerId) {
      if (typeof providerId !== 'string' || providerId.length === 0) return null;
      const row = (catalog?.providers ?? []).find((item) => item.id === providerId) ?? null;
      if (!row) return null;
      return row.agent === agentId ? row : null;
    }

    /** Provider display name for a saved id; the raw id is the fallback. */
    function providerNameOf(catalog, providerId) {
      if (typeof providerId !== 'string' || providerId.length === 0) return '';
      return (catalog?.providers ?? []).find((item) => item.id === providerId)?.name ?? providerId;
    }

    /**
     * The providerId a payload may carry: only when that provider really belongs
     * to the agent being saved. A mismatch is sent as null, which clears it.
     */
    function providerIdForSend(catalog, agentId, providerId) {
      return providerOf(catalog, agentId, providerId)?.id ?? null;
    }

    /**
     * The display name the live catalog reports for a saved (agent, model)
     * pair. A saved id that is no longer advertised still renders — the user
     * must be able to see what is stored, never a blank row.
     */
    function modelNameOf(catalog, agentId, modelId, providerId) {
      const id = typeof modelId === 'string' && modelId.length > 0 ? modelId : 'default';
      // A providerId is shown even when the catalog no longer lists the provider,
      // so a saved row can never render blank.
      const providerRow = typeof providerId === 'string' && providerId.length > 0
        ? (catalog?.providers ?? []).find((item) => item.id === providerId) ?? null
        : null;
      const rows = providerRow ? providerRow.models : catalog?.harnesses?.find((item) => item.id === agentId)?.models;
      const row = rows?.find((item) => item.id === id);
      if (row) return row.name;
      return id === 'default' ? '默认' : id;
    }

    /** `Harness · Provider · model` once a provider is saved, else the model name. */
    function selectionLabelOf(catalog, agentId, modelId, providerId) {
      const modelName = modelNameOf(catalog, agentId, modelId, providerId);
      if (typeof providerId !== 'string' || providerId.length === 0) return modelName;
      const harnessName = catalog?.harnesses?.find((item) => item.id === agentId)?.name ?? agentId;
      return [harnessName, providerNameOf(catalog, providerId), modelName].filter(Boolean).join(' · ');
    }

    /** HH:MM for a discovery timestamp; `--:--` when it was never fetched. */
    function timeOf(at) {
      if (!Number.isFinite(at) || at <= 0) return '--:--';
      const date = new Date(at);
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }

    function FrameworkTab({ overview }) {
      const [expanded, setExpanded] = useState('');
      const [busy, setBusy] = useState('');
      const [actionError, setActionError] = useState('');
      const [agent, setAgent] = useState('');
      const [model, setModel] = useState('');
      // The saved provider (GLM/MiMo) rides on the default triple.
      const [providerId, setProviderId] = useState(null);
      const [copied, setCopied] = useState('');
      const [advanced, setAdvanced] = useState(false);
      // The update surface reads the cached snapshot the overview already carries;
      // `checkError` is a short row-local message, never a page-level block.
      const [checkError, setCheckError] = useState('');
      const [installing, setInstalling] = useState('');
      const [installFailure, setInstallFailure] = useState(null);
      // `picker` holds the seed for the shared model picker: null means closed.
      const [picker, setPicker] = useState(null);
      const data = overview.data;
      const agents = data?.agents ?? [];
      const defaults = data?.defaults ?? {};
      const installedAgents = useMemo(
        () => agents.filter((item) => item.installed && item.team),
        [agents],
      );
      // One diagnostic row per real harness; GLM/MiMo are provider aliases of Claude Code.
      const harnesses = useMemo(() => agents.filter((item) => !item.aliasOf), [agents]);
      // `overview.updates` is the cached `/updates` snapshot: agents missing from it
      // stay silent, so the row never claims a version it did not check.
      const updateRows = data?.updates?.agents ?? {};
      const checkedText = updateStampText(data?.updates?.checkedAt);
      const discoveryErrors = useMemo(() => {
        const catalog = data?.models?.providers ?? {};
        return Object.entries(catalog)
          .filter(([, value]) => value?.error)
          .map(([id, value]) => ({
            id,
            name: (data?.providers ?? []).find((provider) => provider.id === id)?.name ?? id,
            error: messageOf(value.error),
          }));
      }, [data?.models, data?.providers]);

      // The picker catalog is built once per overview; it also resolves the
      // discovered display name for the current model row.
      const catalog = useMemo(() => buildModelCatalog(data), [data]);

      useEffect(() => {
        if (!data?.defaults) return;
        setAgent(data.defaults.agent);
        setModel(data.defaults.model);
        setProviderId(data.defaults.providerId ?? null);
      }, [data?.defaults?.agent, data?.defaults?.model, data?.defaults?.providerId]);

      const saveDefaults = useCallback(async (patch) => {
        setBusy('defaults');
        setActionError('');
        try {
          await api('/defaults', { method: 'POST', body: { ...defaults, ...patch } });
          await overview.reload();
        } catch (error) {
          setActionError(messageOf(error));
        } finally {
          setBusy('');
        }
      }, [defaults, overview]);

      // Both default rows open one picker, seeded from the saved defaults.
      const openPicker = useCallback(() => {
        setPicker({
          agent: defaults.agent ?? '',
          providerId: defaults.providerId ?? null,
          model: defaults.model ?? 'default',
          effort: defaults.effort ?? null,
        });
      }, [defaults.agent, defaults.model, defaults.effort, defaults.providerId]);
      // Selecting a model posts the whole default triple, including effort and
      // the provider it belongs to; a mismatch (or none) is sent as null, which
      // clears it, and an adapter without the flag is never faked.
      const applyPicker = useCallback((selection) => {
        const nextProviderId = providerIdForSend(catalog, selection.agent, selection.providerId);
        setAgent(selection.agent);
        setModel(selection.model);
        setProviderId(nextProviderId);
        void saveDefaults({
          agent: selection.agent,
          providerId: nextProviderId,
          model: selection.model,
          effort: selection.effort,
        });
      }, [catalog, saveDefaults]);

      // A check reads every release source in one bounded pass (it can take a few
      // seconds), then the shared overview reload exposes `overview.updates`. The
      // force flag skips the backend throttle; no timer is added for this.
      const checkUpdates = useCallback(async () => {
        setBusy('updates');
        setCheckError('');
        try {
          await api('/updates/check', { method: 'POST', body: { force: true } });
          await overview.reload();
        } catch (error) {
          setCheckError(oneLineClip(messageOf(error), 160));
        } finally {
          setBusy('');
        }
      }, [overview]);

      // 安装 runs exactly one agent's fixed updater. The backend refuses what it
      // cannot verify and answers `{ ok, result: { ok, error } }`; a refusal keeps
      // the snapshot as it was and shows the returned message verbatim.
      const installUpdate = useCallback(async (id) => {
        setInstalling(id);
        setInstallFailure(null);
        try {
          const payload = await api('/updates/install', { method: 'POST', body: { agent_id: id } });
          const result = payload?.result ?? null;
          if (result && result.ok === false) {
            setInstallFailure({ id, error: messageOf(result.error) || '安装失败' });
            return;
          }
          await overview.reload();
        } catch (error) {
          setInstallFailure({ id, error: messageOf(error) });
        } finally {
          setInstalling('');
        }
      }, [overview]);

      const refresh = useCallback(async () => {
        setBusy('refresh');
        setActionError('');
        try {
          await api('/refresh', { method: 'POST', body: {} });
          await overview.reload();
        } catch (error) {
          setActionError(messageOf(error));
        } finally {
          setBusy('');
        }
      }, [overview]);

      const discoverAll = useCallback(async () => {
        setBusy('discover');
        setActionError('');
        try {
          await api('/models/discover', { method: 'POST', body: {} });
          await overview.reload();
        } catch (error) {
          setActionError(messageOf(error));
        } finally {
          setBusy('');
        }
      }, [overview]);

      const currentAgent = agents.find((item) => item.id === agent) ?? installedAgents[0] ?? agents[0];
      // A saved provider shows `<Harness> · <Provider> · <model>`; without one the
      // row keeps the plain model display name.
      const modelLabel = (() => {
        if (!model) return '选择模型';
        return selectionLabelOf(catalog, agent || currentAgent?.id, model, providerId);
      })();

      const copyInstall = useCallback(async (value) => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(value);
          setTimeout(() => setCopied(''), 1500);
        } catch {
          setActionError('无法写入剪贴板，请手动复制。');
        }
      }, []);

      if (overview.loading && !data) {
        return h('div', { className: 'ah-root' }, h('div', { className: 'ah-loading' }, h('span', { className: 'ah-spinner' }), '正在读取智能体目录…'));
      }

      return h('div', { className: 'ah-root' },
        errorBox(actionError),
        h('section', { className: 'ah-card' },
          h('div', { className: 'ah-rows' },
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' }, h('strong', null, '默认智能体'), h('small', null, '省略 agent 参数时使用这个 harness')),
              h('div', { className: 'ah-row-value' },
                h('button', {
                  type: 'button',
                  className: 'ah-pick ah-pick-button',
                  'aria-haspopup': 'dialog',
                  'aria-label': '默认智能体',
                  onClick: openPicker,
                },
                agentAvatar(currentAgent),
                h('span', { className: 'ah-pick-label' }, currentAgent?.name ?? '选择智能体'),
                h('span', { className: 'ah-chevron' }, icons.chevron)))),
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' }, h('strong', null, '默认模型'), h('small', null, '可搜索所有框架的模型')),
              h('div', { className: 'ah-row-value' },
                h('button', {
                  type: 'button',
                  className: 'ah-pick ah-pick-button',
                  'aria-haspopup': 'dialog',
                  'aria-label': '默认模型',
                  onClick: openPicker,
                },
                h('span', { className: 'ah-pick-label' }, modelLabel),
                h('span', { className: 'ah-chevron' }, icons.chevron)))),
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' }, h('strong', null, '智能体更新'), h('small', null, '只向各发布源查询版本；安装需你手动点击')),
              h('div', { className: 'ah-row-value ah-update-row' },
                h('span', { className: 'ah-update-stamp' }, checkedText || '还没有检查过'),
                h('button', { type: 'button', className: 'ah-btn', onClick: checkUpdates, disabled: busy === 'updates' },
                  busy === 'updates' ? h('span', { className: 'ah-spinner' }) : icons.refresh,
                  busy === 'updates' ? '检查中…' : '检查更新'),
                checkError ? h('span', { className: 'ah-error ah-update-error', role: 'alert' }, checkError) : null)),
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' },
                h('strong', null, '每轮结束后检查项目'),
                h('small', null, '普通项目会话完成后，按当前权限运行项目声明的测试或检查。失败时最多排入一次修复，可在发送前编辑或取消。')),
              h('div', { className: 'ah-row-value' },
                h(Toggle, {
                  checked: Boolean(defaults.checkAfterEachRound),
                  label: '每轮结束后检查项目',
                  onChange: (value) => void saveDefaults({ checkAfterEachRound: value }),
                }))))),
        h('div', { className: 'ah-heading' },
          h('h3', null, '已安装智能体'),
          h('div', { className: 'ah-heading-actions' },
            h('button', {
              type: 'button',
              className: 'ah-icon-btn',
              onClick: refresh,
              disabled: busy === 'refresh',
              'aria-label': '刷新智能体',
              title: '刷新智能体',
            }, icons.refresh))),
        h('section', { className: 'ah-card' },
          h('div', { className: 'ah-rows' }, harnesses.length === 0
            ? h('div', { className: 'ah-empty' }, '没有读取到智能体目录。')
            : harnesses.map((item) => h(AgentRow, {
              key: item.id,
              agent: item,
              expanded: expanded === item.id,
              defaultsAgent: defaults.agent,
              update: updateRows[item.id] ?? null,
              installing: installing === item.id,
              installError: installFailure?.id === item.id ? installFailure.error : '',
              onInstall: () => void installUpdate(item.id),
              onToggle: () => setExpanded(expanded === item.id ? '' : item.id),
              onDefault: () => {
                setAgent(item.id);
                setModel(item.models?.[0] ?? 'default');
                // A provider of another harness would be a mismatch: clear it.
                setProviderId(null);
                void saveDefaults({ agent: item.id, providerId: null, model: item.models?.[0] ?? 'default' });
              },
              onCopy: () => {
                if (item.install) void copyInstall(item.install);
              },
            }))),
          h('p', { className: 'ah-note' },
            copied ? '安装命令已复制。' : '版本只反映本机 PATH 与各发布源的查询结果；安装只执行该智能体固定的升级命令，不会改动其他环境。')),
        h('details', {
          className: 'ah-advanced',
          open: advanced,
          onToggle: (event) => setAdvanced(event.currentTarget.open),
        },
        h('summary', { className: 'ah-fold' },
          h('span', { className: `ah-chevron${advanced ? ' is-open' : ''}` }, icons.chevron),
          '高级'),
        h('div', { className: 'ah-fold-body' },
          h('div', { className: 'ah-provider-actions' },
            h('button', {
              type: 'button',
              className: 'ah-btn',
              disabled: busy === 'discover',
              onClick: () => void discoverAll(),
            },
            busy === 'discover' ? h('span', { className: 'ah-spinner' }) : icons.refresh,
            busy === 'discover' ? '发现中…' : '发现全部模型')),
          h('p', { className: 'ah-note' }, 'GLM 与 MiMo 复用 Claude Code 的 harness：在模型选择器的“提供方”分组里单独列出，不单独计数。'),
          discoveryErrors.length === 0
            ? null
            : h('div', { className: 'ah-detail' }, discoveryErrors.map((item) => h('div', { className: 'ah-detail-line', key: item.id },
              h('b', null, clip(item.name, 16)),
              h('span', { className: 'ah-error' }, clip(item.error, 200))))))),
        picker ? h(ModelPicker, {
          data,
          initial: picker,
          onSelect: applyPicker,
          onClose: () => setPicker(null),
          onRefresh: () => overview.reload(),
          runnableOnly: true,
        }) : null);
    }

    /* ---------------------------------------------------------- settings tabs */

    const SETTINGS_TABS = [
      { id: 'frameworks', label: '智能体框架' },
      { id: 'providers', label: '提供方' },
      { id: 'teams', label: '智能体团队' },
      { id: 'routing', label: '模型路由' },
    ];

    function SettingsPage() {
      const overview = useOverview();
      const [tab, setTab] = useState('frameworks');
      const data = overview.data;

      if (overview.loading && !data) {
        return h('div', { className: 'ah-root ah-settings' },
          h('div', { className: 'ah-loading' }, h('span', { className: 'ah-spinner' }), '正在读取智能体目录…'));
      }

      const content = tab === 'frameworks'
        ? h(FrameworkTab, { overview })
        : tab === 'providers'
          ? h(ProvidersTab, { overview })
          : tab === 'teams'
            ? h(TeamsTab, { overview })
            : h(RoutingTab, { overview });

      return h('div', { className: 'ah-root ah-settings' },
        h('header', { className: 'ah-head' },
          h('div', null, h('h2', null, '智能体'))),
        h('nav', { className: 'ah-tabs', role: 'tablist', 'aria-label': '智能体设置' },
          SETTINGS_TABS.map((item) => h('button', {
            key: item.id,
            type: 'button',
            role: 'tab',
            'aria-selected': tab === item.id,
            className: `ah-tab${tab === item.id ? ' is-active' : ''}`,
            onClick: () => setTab(item.id),
          }, item.label))),
        errorBox(overview.error),
        content);
    }

    const accountGlyph = icon([h('circle', { key: 'head', cx: 8, cy: 5.4, r: 2.5 }), h('path', { key: 'shoulders', d: 'M2.8 13.5a5.3 5.3 0 0 1 10.4 0' })]);
    const resetCardGlyph = icon(h('path', { d: 'M2 3.5h12v3a1.5 1.5 0 0 0 0 3v3H2v-3a1.5 1.5 0 0 0 0-3v-3z M9.7 5.5v1 M9.7 9.5v1' }));
    const resetTimeGlyph = icon([h('circle', { key: 'face', cx: 8, cy: 8, r: 5.8 }), h('path', { key: 'hands', d: 'M8 4.3v4l2.5 1.5' })], { width: 12, height: 12 });

    function quotaWindow(win, index) {
      const remaining = Number.isFinite(win.remainingPercent) ? Math.max(0, Math.min(100, win.remainingPercent)) : null;
      const date = Number.isFinite(win.resetsAt) ? new Date(win.resetsAt) : null;
      const hasDate = date && Number.isFinite(date.getTime());
      const when = hasDate ? date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false }) : '';
      return h('div', { key: index, className: 'ah-quota-window' + (remaining !== null && remaining <= 15 ? ' is-low' : '') },
        h('div', { className: 'ah-quota-top' }, h('span', null, win.label),
          h('strong', null, remaining === null ? '剩余额度未知' : '剩余 ' + remaining + '%')),
        remaining === null ? h('span', { className: 'ah-quota-unknown', 'aria-hidden': true })
          : h('svg', { className: 'ah-quota-meter', viewBox: '0 0 100 6', preserveAspectRatio: 'none', role: 'meter',
            'aria-label': win.label + '剩余额度', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': remaining, 'aria-valuetext': remaining + '%' },
            h('rect', { className: 'ah-quota-meter-track', width: 100, height: 6 }),
            h('rect', { className: 'ah-quota-meter-fill', width: remaining, height: 6 })),
        h('small', { className: 'ah-quota-reset' }, resetTimeGlyph, hasDate
          ? h('time', { dateTime: date.toISOString(), title: date.toLocaleString() }, when + ' 重置') : '重置时间未知'));
    }

    function CodexAccountQuota({ account }) {
      const [quota, setQuota] = useState(null);
      const [phase, setPhase] = useState('loading');
      const [error, setError] = useState('');
      const [confirm, setConfirm] = useState(false);
      const revision = useRef(0);
      const consuming = useRef(false);
      const label = account.label || account.email || account.id;

      async function request(consume = false) {
        if (consuming.current || (consume && !quota?.confirmation)) return;
        const current = ++revision.current;
        consuming.current = consume;
        setConfirm(false);
        setError('');
        setPhase(consume ? 'using' : 'loading');
        try {
          const result = consume
            ? await api('/accounts/codex/reset-card', { method: 'POST', body: { id: account.id, confirmation: quota.confirmation } })
            : await api('/accounts/codex/quota?id=' + encodeURIComponent(account.id));
          if (revision.current !== current) return;
          const next = result.quota ?? {};
          const outcomeMessage = result.message || (result.outcome === 'reset' ? '已使用 1 张重置卡。' : '');
          const message = next.message?.includes(outcomeMessage) ? next.message : [outcomeMessage, next.message].filter(Boolean).join(' ');
          setQuota({ ...next, message });
          setPhase('ready');
        } catch (failure) {
          if (revision.current !== current) return;
          setQuota(null);
          setError(messageOf(failure));
          setPhase('failed');
        } finally {
          if (revision.current === current) consuming.current = false;
        }
      }
      useEffect(() => {
        if (account.signedIn) void request();
        return () => { revision.current++; consuming.current = false; };
      }, [account.id, account.signedIn]);
      if (!account.signedIn) return h('p', { className: 'ah-account-quota' }, '登录后可查看额度和重置卡。');
      const pending = phase === 'using' || phase === 'loading';
      const count = quota?.resetCredits;
      const canUse = !pending && phase !== 'failed' && quota?.canReset === true && Boolean(quota.confirmation) && count !== 0;
      return h('section', { className: 'ah-account-quota', 'aria-label': label + ' 的额度与重置卡' },
        h('div', { className: 'ah-quota-actions' }, h('strong', { className: 'ah-quota-credits' }, resetCardGlyph, Number.isInteger(count) ? '重置卡 ' + count + ' 张' : '重置卡数量未知'),
          h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: pending, onClick: () => void request(),
            'aria-label': '刷新 ' + label + ' 的额度' }, phase === 'loading' ? '查询中…' : '刷新额度'),
          !confirm && canUse ? h('button', { type: 'button', className: 'ah-btn ah-quota-use', onClick: () => setConfirm(true) }, '使用重置卡') : null),
        quota?.windows?.length ? h('div', { className: 'ah-quota-windows' }, quota.windows.map(quotaWindow)) : null,
        quota?.message ? h('small', { role: 'status' }, quota.message) : null,
        confirm ? h('div', { className: 'ah-quota-actions', role: 'group', 'aria-label': '确认使用重置卡' },
          h('span', null, '为「' + label + '」使用 1 张重置卡？'),
          h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: () => setConfirm(false) }, '取消'),
          h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: !canUse,
            onClick: () => { if (canUse) void request(true); } }, '确认使用')) : null,
        phase === 'using' ? h('small', { role: 'status' }, '正在使用重置卡…') : null,
        errorBox(error));
    }

    function AccountPanel({ provider, accounts, onChanged }) {
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [homeDraft, setHomeDraft] = useState('');
      const [code, setCode] = useState('');
      const rows = useMemo(() => {
        const byHome = new Map();
        for (const account of (accounts?.accounts ?? []).filter((item) => item.provider === provider)) {
          const existing = byHome.get(account.home);
          if (!existing || existing.source === 'native') byHome.set(account.home, account);
        }
        return [...byHome.values()];
      }, [accounts, provider]);
      const activeId = accounts?.active?.[provider] ?? null;
      const pool = Boolean(accounts?.pools?.[provider]);
      const run = (accounts?.runs ?? []).find((item) => item.provider === provider);
      const native = rows.find((item) => item.source === 'native');

      const act = async (pathname, body, method = 'POST') => {
        setBusy(pathname);
        setError('');
        try {
          await api(pathname, { method, body });
          await onChanged?.();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      return h('div', { className: 'ah-account-panel' },
        h('div', { className: 'ah-account-head' },
          h('h4', null, '账号'),
          h('div', { className: 'ah-account-head-actions' },
            native?.signedIn && !native.imported
              ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy === '/accounts/import', onClick: () => void act('/accounts/import', { provider }) }, '导入当前账号')
              : null,
            h('button', { type: 'button', className: 'ah-btn', disabled: Boolean(run) || busy === '/accounts/login', onClick: () => void act('/accounts/login', { provider }) }, run ? '登录中…' : '添加账号'))),
        h('div', { className: 'ah-account-list' }, rows.length === 0
          ? h('p', { className: 'ah-note' }, '还没有账号。先导入当前 CLI 登录，或点“添加账号”创建独立配置目录。')
          : rows.map((account) => {
            const active = activeId ? account.id === activeId : account.source === 'native';
            return h('div', { className: `ah-account-row${active ? ' is-active' : ''}${provider === 'codex' ? ' ah-account-with-quota' : ''}`, key: account.id },
              h('span', { className: 'ah-account-identity', 'aria-hidden': true }, accountGlyph),
              h('div', { className: 'ah-account-main' },
                h('strong', null, account.label || account.email || account.id),
                h('small', null, [
                  account.email && account.label !== account.email ? account.email : '',
                  account.plan ? `${account.plan} 套餐` : '',
                  usageText(account.usage),
                  account.limitedUntil > Date.now() ? `限额冷却至 ${futureText(account.limitedUntil)}` : '',
                  account.home,
                ].filter(Boolean).join(' · '))),
              h('span', { className: 'ah-account-state' }, active && !(account.limitedUntil > Date.now()) ? icons.check : null, account.limitedUntil > Date.now() ? '限额中' : active ? '使用中' : account.signedIn ? '已登录' : '未登录'),
              h('div', { className: 'ah-account-actions' },
                active ? null : h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: !account.signedIn || busy === '/accounts/active', onClick: () => void act('/accounts/active', { provider, id: account.id }) }, '使用'),
                account.source !== 'native'
                  ? h('button', { type: 'button', className: 'ah-icon-btn', title: '移除账号', disabled: busy === '/accounts', onClick: () => void act('/accounts', { id: account.id }, 'DELETE') }, icons.close)
                  : null),
              provider === 'codex' ? h(CodexAccountQuota, { key: account.id, account }) : null);
          })),
        h('div', { className: 'ah-account-options' },
          h('label', { className: 'ah-check' },
            h('input', { type: 'checkbox', checked: pool, onChange: (event) => void act('/accounts/pool', { provider, enabled: event.target.checked }) }),
            '账号池'),
          h('span', null, pool ? '在多个账号间轮换' : '始终使用当前账号')),
        run ? h('div', { className: 'ah-login' },
          h('div', { className: 'ah-login-title' },
            h('span', { className: 'ah-spinner' }),
            h('strong', null, run.state === 'needs-code' ? '等待登录验证码' : '等待浏览器登录…')),
          run.url ? h('a', { className: 'ah-login-link', href: run.url, target: '_blank', rel: 'noreferrer' }, run.url) : null,
          run.message ? h('div', { className: 'ah-error' }, run.message) : null,
          h('div', { className: 'ah-login-row' },
            h('input', { className: 'ah-input', value: code, placeholder: '粘贴登录页上的验证码（如需要）', onChange: (event) => setCode(event.target.value) }),
            h('button', { type: 'button', className: 'ah-btn', disabled: !code.trim(), onClick: () => void act('/accounts/login/code', { id: run.id, code }) }, '提交代码'),
            h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: () => void act('/accounts/login/cancel', { id: run.id }) }, '取消'))) : null,
        h('div', { className: 'ah-account-import' },
          h('input', { className: 'ah-input', value: homeDraft, placeholder: '从已有配置目录导入，例如 C:\\Users\\me\\.codex-work', onChange: (event) => setHomeDraft(event.target.value) }),
          h('button', { type: 'button', className: 'ah-btn', disabled: !homeDraft.trim(), onClick: () => void act('/accounts/import', { provider, home: homeDraft }) }, '从目录导入')),
        errorBox(error));
    }

    function providerStateWord(provider) {
      if (provider.keyState === 'saved') return { word: '已保存密钥', cls: 'ah-key-saved' };
      if (provider.keyState === 'env') return { word: '来自环境变量', cls: 'ah-key-env' };
      if (provider.alias && !provider.baseUrl) return { word: '需配置', cls: 'ah-key-warn' };
      if (provider.installed) return { word: '已安装', cls: 'ah-key-none' };
      return { word: '未配置密钥', cls: 'ah-key-none' };
    }

    const activityDayMs = 86_400_000;
    const activityDateLabel = new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: 'long', day: 'numeric', weekday: 'short', timeZone: 'UTC',
    });
    const activityNumber = new Intl.NumberFormat('zh-CN');

    // Treat local calendar keys as civil dates to keep day and week math
    // independent of daylight saving shifts in the renderer.
    function activityDay(key) {
      if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
      const date = new Date(key + 'T00:00:00Z');
      return Number.isFinite(date.getTime()) && date.toISOString().startsWith(key) ? date : null;
    }

    function usageCalendarDays(today, rows) {
      const end = activityDay(today);
      if (!end) return { days: [], weeks: 0, total: 0, active: 0, hasTokens: false };
      const counts = new Map();
      const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'reportedTurns', 'turns'];
      const blank = Object.fromEntries(fields.map(field => [field, 0]));
      let oldest = end;
      for (const row of rows) {
        const date = activityDay(row.date);
        if (!date || date > end) continue;
        const bucket = counts.get(row.date) ?? { ...blank };
        for (const field of fields) {
          const value = row[field];
          if (Number.isFinite(value) && value >= 0) bucket[field] += value;
        }
        counts.set(row.date, bucket);
        if (date < oldest) oldest = date;
      }
      const daysFromSunday = end.getUTCDay();
      const weeks = Math.min(53, Math.max(20, Math.ceil(((end - oldest) / activityDayMs - daysFromSunday) / 7) + 1));
      const prior = daysFromSunday + (weeks - 1) * 7;
      const days = Array.from({ length: prior + 1 }, (_, i) => {
        const date = new Date(end.getTime() + (i - prior) * activityDayMs);
        const key = date.toISOString().slice(0, 10);
        return { key, date, ...(counts.get(key) ?? blank) };
      });
      const hasTokens = days.some(day => day.reportedTurns > 0);
      const amount = day => hasTokens ? day.totalTokens : day.turns;
      const peak = Math.max(0, ...days.map(amount));
      let total = 0;
      let active = 0;
      let latest = days.length - 1;
      let lastMonth = -4;
      for (const [index, day] of days.entries()) {
        const value = amount(day);
        total += value;
        if (day.turns || day.reportedTurns) { active += 1; latest = index; }
        day.level = value > 0 ? Math.ceil(4 * Math.sqrt(value / peak)) : 0;
        const week = Math.floor(index / 7);
        const firstMonthHasRoom = index === 0 && new Date(day.date.getTime() + 21 * activityDayMs).getUTCMonth() === day.date.getUTCMonth();
        if ((firstMonthHasRoom || day.date.getUTCDate() === 1) && week - lastMonth >= 3) {
          day.month = day.date.getUTCMonth() + 1;
          lastMonth = week;
        }
      }
      return { days, weeks, total, active, latest, hasTokens };
    }

    const activityColumns = [
      ['inputTokens', '输入 Token'], ['outputTokens', '输出 Token'],
      ['totalTokens', '累计 Token'], ['reportedTurns', '请求数'],
    ];

    const activityUSD = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });

    function estimatedUsageLabel(amount) {
      if (amount === null) return '未定价';
      return amount > 0 && amount < 0.000001 ? '< US$0.000001' : 'US$' + activityUSD.format(amount);
    }

    function pricingSourceLabel(pricing) {
      const sources = { live: '当前 LiteLLM 价目表', saved: '已保存的 LiteLLM 价目表', bundled: '随包附带的价目表' };
      const name = sources[pricing.source];
      if (!name || !Number.isFinite(pricing.fetchedAt)) return name;
      return name + '（' + new Date(pricing.fetchedAt).toLocaleDateString('zh-CN') + '）';
    }

    function activityBreakdown(rows, today, length, by) {
      const end = activityDay(today);
      if (!end) return [];
      const start = new Date(end.getTime() - (length - 1) * activityDayMs).toISOString().slice(0, 10);
      const entries = new Map();
      function add(key, label, provider, amounts) {
        const bucket = entries.get(key) ?? {
          key, label, provider, inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedTurns: 0,
          estimatedUsd: null, pricedRequests: 0,
        };
        for (const [field] of activityColumns) {
          if (Number.isFinite(amounts[field]) && amounts[field] >= 0) bucket[field] += amounts[field];
        }
        if (Number.isFinite(amounts.estimatedUsd) && Number.isSafeInteger(amounts.pricedRequests) && amounts.pricedRequests > 0) {
          bucket.estimatedUsd = (bucket.estimatedUsd ?? 0) + amounts.estimatedUsd;
          bucket.pricedRequests += amounts.pricedRequests;
        }
        entries.set(key, bucket);
      }
      for (const row of rows) {
        if (row.date < start || row.date > today || !(row.reportedTurns > 0)) continue;
        if (by === 'date') {
          add(row.date, row.date, null, row);
        } else {
          const models = row.models?.length ? row.models : [{ ...row, model: null }];
          for (const model of models) {
            add(JSON.stringify([row.provider, model.model ?? null]), model.model ?? '未知模型', row.provider, model);
          }
        }
      }
      return [...entries.values()].sort((a, b) => by === 'date' ? b.label.localeCompare(a.label)
        : b.totalTokens - a.totalTokens || a.label.localeCompare(b.label));
    }

    function activityCostTrend(rows, today, length) {
      const todayDate = activityDay(today);
      if (!todayDate || ![7, 30, 365].includes(length)) return [];
      const width = length === 365 ? 7 : 1;
      const count = Math.ceil(length / width);
      const dateKey = offset => new Date(todayDate.getTime() - offset * activityDayMs).toISOString().slice(0, 10);
      const buckets = Array.from({ length: count }, (_, index) => {
        const offset = (count - index - 1) * width;
        return {
          start: dateKey(Math.min(length - 1, offset + width - 1)),
          end: dateKey(offset),
          estimatedUsd: null,
          pricedRequests: 0,
          reportedTurns: 0,
          segments: new Map(),
        };
      });

      for (const row of rows) {
        const date = activityDay(row.date);
        if (!date || typeof row.provider !== 'string' || !row.provider ||
            !Number.isSafeInteger(row.reportedTurns) || row.reportedTurns <= 0) continue;
        const daysAgo = (todayDate - date) / activityDayMs;
        if (daysAgo < 0 || daysAgo >= length) continue;
        const bucket = buckets[count - 1 - Math.floor(daysAgo / width)];
        bucket.reportedTurns += row.reportedTurns;
        if (!Number.isFinite(row.estimatedUsd) || row.estimatedUsd < 0 ||
            !Number.isSafeInteger(row.pricedRequests) || row.pricedRequests <= 0 || row.pricedRequests > row.reportedTurns) continue;
        bucket.estimatedUsd = (bucket.estimatedUsd ?? 0) + row.estimatedUsd;
        bucket.pricedRequests += row.pricedRequests;
        bucket.segments.set(row.provider, (bucket.segments.get(row.provider) ?? 0) + row.estimatedUsd);
      }

      return buckets.map(bucket => ({
        ...bucket,
        segments: [...bucket.segments].map(([provider, estimatedUsd]) => ({ provider, estimatedUsd }))
          .sort((a, b) => a.provider.localeCompare(b.provider)),
      }));
    }

    function UsageCostTrend({ buckets, providerName }) {
      const [position, setPosition] = useState(null);
      const [hover, setHover] = useState(null);
      const plot = useRef(null);
      const instance = useRef(null);
      if (instance.current === null) instance.current = 'ah-activity-trend-' + (++activityInstance) + '-';

      const latest = buckets.findLastIndex(bucket => bucket.reportedTurns > 0);
      const selected = Math.min(position ?? (latest >= 0 ? latest : buckets.length - 1), buckets.length - 1);
      const active = hover ?? selected;
      const bucket = buckets[active];
      if (!bucket) return null;

      const labels = result => {
        const { start, end, reportedTurns, pricedRequests, estimatedUsd } = result;
        return {
          date: start === end ? end : start + ' 至 ' + end,
          amount: reportedTurns ? estimatedUsageLabel(estimatedUsd) : '无用量记录',
          counts: reportedTurns ? activityNumber.format(pricedRequests) + ' / ' + activityNumber.format(reportedTurns) + ' 次已定价' : '',
          coverage: !reportedTurns ? 'none' : !pricedRequests ? 'unpriced' : pricedRequests < reportedTurns ? 'partial' : 'priced',
        };
      };
      const choose = index => {
        setHover(null);
        setPosition(Math.min(buckets.length - 1, Math.max(0, index)));
      };
      const handleKey = event => {
        if (event.ctrlKey || event.metaKey || event.altKey || isImeKey(event.nativeEvent ?? event)) return;
        const next = { ArrowLeft: selected - 1, ArrowRight: selected + 1, Home: 0, End: buckets.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        choose(next);
      };
      const highest = Math.max(...buckets.map(result => result.estimatedUsd ?? 0));
      const left = 83, right = 628, top = 15, baseline = 103;
      const width = (right - left) / buckets.length;
      const barWidth = Math.min(width * .72, 34);
      const tickIndices = [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1];
      const providers = [...new Set(buckets.flatMap(result => result.segments.map(segment => segment.provider)))].sort();
      const hasPricingGaps = buckets.some(result => result.pricedRequests < result.reportedTurns);
      const readout = labels(bucket);
      return h('figure', { className: 'ah-activity-trend' },
        h('figcaption', null, h('strong', null, '费用趋势'), h('span', null, buckets.length > 30 ? '每周估算 · USD' : '每日估算 · USD')),
        h('svg', { ref: plot, viewBox: '0 0 640 127', role: 'listbox', tabIndex: 0,
          'aria-label': '费用趋势', 'aria-activedescendant': instance.current + selected,
          onKeyDown: handleKey, onPointerLeave: () => setHover(null) },
          h('g', { 'aria-hidden': true },
            h('line', { className: 'ah-activity-plot-grid', x1: left, x2: right, y1: baseline, y2: baseline }),
            highest > 0 ? h(React.Fragment, null,
              h('line', { className: 'ah-activity-plot-grid', x1: left, x2: right, y1: top, y2: top }),
              h('text', { className: 'ah-activity-plot-axis', x: left - 8, y: top + 4, textAnchor: 'end' }, estimatedUsageLabel(highest)),
              h('text', { className: 'ah-activity-plot-axis', x: left - 8, y: baseline, textAnchor: 'end' }, 'US$0')) : null,
            tickIndices.map(index => h('text', { key: index, className: 'ah-activity-plot-axis',
              x: left + (index + .5) * width, y: 121, textAnchor: 'middle' }, buckets[index].end.slice(5).replace('-', '/')))),
          buckets.map((result, index) => {
            const label = labels(result);
            const x = left + width * index;
            const center = x + width / 2;
            let bottom = baseline;
            const bars = result.segments.map(segment => {
              const height = highest > 0 ? segment.estimatedUsd / highest * (baseline - top) : 0;
              bottom -= height;
              return height > 0 ? h('rect', { key: segment.provider, className: 'ah-activity-plot-bar',
                'data-provider': segment.provider, x: center - barWidth / 2, width: barWidth, y: bottom, height }) : null;
            });
            return h('g', { key: result.end, id: instance.current + index, role: 'option', className: 'ah-activity-plot-bucket',
              'data-start': result.start, 'data-end': result.end, 'data-coverage': label.coverage,
              'aria-selected': index === selected, 'aria-label': [label.date, label.amount, label.counts].filter(Boolean).join('，'),
              onPointerEnter: () => setHover(index),
              onClick: () => { choose(index); plot.current?.focus({ preventScroll: true }); },
            }, h('rect', { x, y: top, width, height: baseline - top + 2, fill: 'transparent' }),
            index === active ? h('rect', { className: 'ah-activity-plot-active', x, y: top, width, height: baseline - top + 2 }) : null,
            bars,
            label.coverage === 'partial' || label.coverage === 'unpriced'
              ? h('circle', { className: 'ah-activity-plot-gap', cx: center, cy: Math.max(6, bottom - 6), r: Math.min(3, width * .26) })
              : result.pricedRequests > 0 && result.estimatedUsd === 0
                ? h('circle', { className: 'ah-activity-plot-priced-zero', cx: center, cy: baseline - 3, r: Math.min(3, width * .26) }) : null);
          })),
        providers.length > 1 || hasPricingGaps ? h('div', { className: 'ah-activity-plot-legend' },
          providers.length > 1 ? providers.map(provider => h('span', { key: provider },
            h('i', { 'data-provider': provider, 'aria-hidden': true }), providerName(provider))) : null,
          hasPricingGaps ? h('span', null, h('i', { className: 'ah-plot-legend-gap', 'aria-hidden': true }), '含未定价请求') : null) : null,
        h('p', { className: 'ah-activity-trend-readout', role: 'status' },
          h('span', null, readout.date), h('strong', null, readout.amount), readout.counts ? h('span', null, readout.counts) : null,
          bucket.segments.length > 1 ? bucket.segments.map(segment => h('span', { key: segment.provider },
            providerName(segment.provider), ' ', estimatedUsageLabel(segment.estimatedUsd))) : null));
    }

    function UsageBreakdown({ rows, today, providerName, pricing }) {
      const [length, setLength] = useState(30);
      const [by, setBy] = useState('model');
      const entries = useMemo(() => activityBreakdown(rows, today, length, by), [rows, today, length, by]);
      const buckets = useMemo(() => activityCostTrend(rows, today, length), [rows, today, length]);
      const tableLabel = by === 'model' ? '按模型的 Token 用量' : '按日期的 Token 用量';
      const source = pricing ? pricingSourceLabel(pricing) : null;
      const total = Object.fromEntries(activityColumns.map(([key]) => [key, entries.reduce((sum, row) => sum + row[key], 0)]));
      const priced = entries.filter(row => row.pricedRequests > 0);
      total.pricedRequests = priced.reduce((sum, row) => sum + row.pricedRequests, 0);
      total.estimatedUsd = priced.length ? priced.reduce((sum, row) => sum + row.estimatedUsd, 0) : null;
      const cells = row => [
        ...activityColumns.map(([key]) => h('td', { key }, activityNumber.format(row[key]))),
        pricing ? h('td', { key: 'estimate' }, estimatedUsageLabel(row.estimatedUsd),
          row.pricedRequests > 0 && row.pricedRequests < row.reportedTurns ? h('small', null,
            activityNumber.format(row.pricedRequests) + ' / ' + activityNumber.format(row.reportedTurns) + ' 次已定价') : null) : null,
      ];
      return h('details', { className: 'ah-activity-breakdown' },
        h('summary', null, '用量明细'),
        h('header', { className: 'ah-activity-breakdown-head' },
          h('h5', null, 'Token 用量明细'),
          h('div', { className: 'ah-activity-tools' },
            h('select', { className: 'ah-select', 'aria-label': '明细时间范围', value: length,
              onChange: event => setLength(Number(event.target.value)) },
              [7, 30, 365].map(days => h('option', { key: days, value: days }, '最近 ' + days + ' 天'))),
            h('div', { className: 'ah-change-segments', role: 'group', 'aria-label': '用量分组' },
              [['model', '按模型'], ['date', '按日期']].map(([key, label]) => h('button', {
                key, type: 'button', className: 'ah-btn', 'aria-pressed': by === key, onClick: () => setBy(key),
              }, label))))),
        pricing ? h('p', { className: 'ah-activity-meta' }, '标准 API 费率估算',
          source ? ' · ' + source : '',
          '。订阅额度、代理费率和工具费用请以实际账单为准。') : null,
        pricing ? h(UsageCostTrend, { key: length, buckets, providerName }) : null,
        entries.length ? h('div', { className: 'ah-activity-breakdown-table', tabIndex: 0, role: 'region', 'aria-label': '用量明细表格' },
          h('table', { 'aria-label': tableLabel },
            h('thead', null, h('tr', null, h('th', { scope: 'col' }, by === 'model' ? '模型' : '日期'),
              activityColumns.map(([key, label]) => h('th', { key, scope: 'col' }, label)),
              pricing ? h('th', { scope: 'col' }, '估算费用') : null)),
            h('tbody', null, entries.map(row => h('tr', { key: row.key },
              h('th', { scope: 'row' }, row.label, row.provider ? h('small', null, providerName(row.provider)) : null),
              cells(row)))),
            h('tfoot', null, h('tr', null, h('th', { scope: 'row' }, '合计'), cells(total)))))
          : h('p', { className: 'ah-activity-meta', role: 'status' }, '这段时间没有可用的 Token 记录。'));
    }

    const activityGlyph = icon(h('path', { d: 'M2.5 4.5h11v9h-11zM2.5 7h11M5 2.5v3.2M11 2.5v3.2M5 10h1M8 10h1M11 10h.1' }));
    let activityInstance = 0;

    function UsageActivity({ agents }) {
      const [activity, setActivity] = useState(null);
      const [filter, setFilter] = useState('');
      const [selected, setSelected] = useState(null);
      const [hovered, setHovered] = useState(null);
      const [refresh, setRefresh] = useState(0);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const instance = useRef(null);
      const grid = useRef(null);
      const scroll = useRef(null);
      if (instance.current === null) instance.current = 'ah-activity-day-' + (++activityInstance) + '-';

      useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError('');
        void api(refresh ? '/usage/activity?refresh=1' : '/usage/activity', { signal: controller.signal }).then(({ activity: result }) => {
          if (controller.signal.aborted) return;
          setActivity(result?.available ? result : { available: false });
        }).catch(failure => {
          if (!controller.signal.aborted) setError(messageOf(failure));
        }).finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
        return () => controller.abort();
      }, [refresh]);

      const rows = useMemo(() => Array.isArray(activity?.days) ? activity.days : [], [activity]);
      const providers = useMemo(() => [...new Set(rows.map(row => row.provider).filter(Boolean))], [rows]);
      const currentFilter = providers.includes(filter) ? filter : '';
      const filteredRows = useMemo(() => currentFilter ? rows.filter(row => row.provider === currentFilter) : rows, [currentFilter, rows]);
      const calendar = useMemo(() => usageCalendarDays(activity?.today, filteredRows), [activity, filteredRows]);
      const { days, weeks, active, total, hasTokens, latest } = calendar;
      const picked = days.findIndex(day => day.key === selected);
      const index = picked >= 0 ? picked : latest;
      const activeKey = days[index]?.key;
      const shown = days[hovered] ?? days[index];

      useEffect(() => {
        if (!scroll.current || picked >= 0 || !activeKey) return;
        const cell = grid.current?.querySelector('[data-date="' + activeKey + '"]');
        if (cell) scroll.current.scrollLeft = cell.offsetLeft + cell.offsetWidth + 4 - scroll.current.clientWidth;
      }, [weeks, picked, activeKey]);

      const choose = (next, focus = false) => {
        const day = days[Math.min(days.length - 1, Math.max(0, next))];
        if (!day) return;
        setHovered(null);
        setSelected(day.key);
        if (focus) grid.current?.focus({ preventScroll: true });
        const cell = grid.current?.querySelector('[data-date="' + day.key + '"]');
        if (!cell || !scroll.current) return;
        const scroller = scroll.current;
        if (cell.offsetLeft - 4 < scroller.scrollLeft) scroller.scrollLeft = cell.offsetLeft - 4;
        else if (cell.offsetLeft + cell.offsetWidth + 4 > scroller.scrollLeft + scroller.clientWidth) {
          scroller.scrollLeft = cell.offsetLeft + cell.offsetWidth + 4 - scroller.clientWidth;
        }
      };
      const keys = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
      const onGridKey = event => {
        if (event.ctrlKey || event.metaKey || event.altKey || isImeKey(event.nativeEvent ?? event)) return;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? days.length - 1
          : Object.hasOwn(keys, event.key) ? index + keys[event.key] : null;
        if (next === null) return;
        event.preventDefault();
        event.stopPropagation();
        choose(next);
      };
      const providerName = id => agents.find(agent => agent.id === id)?.name ?? id;
      const tokensLabel = amount => activityNumber.format(amount) + ' Token';
      const promptsLabel = amount => activityNumber.format(amount) + ' 条已发送提示';
      const dayAmount = day => day.reportedTurns ? tokensLabel(day.totalTokens)
        : day.turns ? hasTokens ? promptsLabel(day.turns) + '，无 Token 记录' : promptsLabel(day.turns) : '无活动记录';
      const scope = active ? hasTokens ? '本机 CLI 日志' : 'DSH 已发送提示' : '本机 CLI 日志与 DSH 已发送提示';
      return h('section', { className: 'ah-activity-card', 'aria-label': '本机用量活动' },
        h('header', { className: 'ah-activity-head' },
          h('div', null, h('h4', null, activityGlyph, '用量活动'),
            h('p', { className: 'ah-activity-scope' }, scope)),
          h('div', { className: 'ah-activity-tools' },
            providers.length ? h('select', { className: 'ah-select', 'aria-label': '智能体框架', value: currentFilter,
              onChange: event => { setFilter(event.target.value); setSelected(null); setHovered(null); } },
            h('option', { value: '' }, '全部框架'), providers.map(id => h('option', { key: id, value: id }, providerName(id)))) : null,
            h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: loading,
              onClick: () => setRefresh(value => value + 1) }, icons.refresh, '更新用量'))),
        errorBox(error),
        loading ? h('p', { className: 'ah-activity-meta', role: 'status' }, '正在读取本机用量…') : null,
        activity?.available === false ? h('p', { className: 'ah-activity-meta' }, '当前宿主无法读取本机用量。') : null,
        days.length ? h(React.Fragment, null,
          h('p', { className: 'ah-activity-meta' },
            active ? (hasTokens ? tokensLabel(total) + ' 已报告' : promptsLabel(total)) + ' · ' + active + ' 个活跃日' : '暂无用量记录'),
          h('div', { className: 'ah-activity-board' },
            h('div', { className: 'ah-activity-week', 'aria-hidden': true },
              ['周一', '周三', '周五'].map((label, i) => h('span', { key: label, style: { gridRow: 3 + i * 2 } }, label))),
            h('div', { className: 'ah-activity-scroll', ref: scroll },
              h('div', { ref: grid, className: 'ah-activity-grid', style: { '--ah-activity-weeks': weeks },
                role: 'listbox', 'aria-label': '每日用量', tabIndex: 0, 'aria-activedescendant': instance.current + days[index].key,
                onKeyDown: onGridKey, onPointerLeave: () => setHovered(null) },
              days.map((day, i) => day.month ? h('span', { key: day.key, className: 'ah-activity-month',
                'aria-hidden': true, style: { gridRow: 1, gridColumn: Math.floor(i / 7) + 1 } }, day.month + '月') : null),
              days.map((day, i) => h('span', { key: day.key, id: instance.current + day.key,
                className: 'ah-activity-cell', role: 'option', 'data-date': day.key, 'data-level': day.level,
                'data-missing': hasTokens && day.turns > 0 && !day.reportedTurns ? 'true' : undefined,
                'aria-selected': i === index, 'aria-label': activityDateLabel.format(day.date) + '，' + dayAmount(day),
                style: { gridRow: 2 + (i % 7), gridColumn: Math.floor(i / 7) + 1 },
                onPointerEnter: () => setHovered(i), onClick: () => choose(i, true),
              }))))),
          h('footer', { className: 'ah-activity-footer' },
            h('p', { className: 'ah-activity-readout', role: 'status' },
              h('time', { dateTime: shown.key }, activityDateLabel.format(shown.date)),
              h('strong', null, dayAmount(shown)),
              shown.reportedTurns ? h('span', null, '输入 ' + activityNumber.format(shown.inputTokens) + ' · 输出 ' + activityNumber.format(shown.outputTokens)) : null),
            active ? h('span', { className: 'ah-activity-legend', 'aria-hidden': true }, '少',
              [0, 1, 2, 3, 4].map(level => h('i', { key: level, className: 'ah-activity-cell', 'data-level': level })), '多') : null),
          hasTokens ? h(UsageBreakdown, { rows: filteredRows, today: activity.today, providerName, pricing: activity.pricing }) : null) : null);
    }

    const readinessGlyph = icon(h('path', { d: 'M2 8h3l2-4 2 8 2-4h3' }));
    const antigravityReadinessLabels = {
      ready: '连接就绪',
      authenticationRequired: '需要登录',
      missing: '未找到 ACP 程序',
      startupFailed: 'ACP 启动失败',
      sessionFailed: '无法建立会话',
    };
    function AntigravityReadiness({ disabled = false }) {
      const [pending, setPending] = useState(false);
      const [result, setResult] = useState(null);
      const [failed, setFailed] = useState(false);
      const active = useRef(null);
      useEffect(() => () => active.current?.abort(), []);

      async function check() {
        if (disabled || active.current) return;
        const request = new AbortController();
        active.current = request;
        setPending(true);
        setFailed(false);
        try {
          const { connection } = await api('/providers/check-connection', {
            method: 'POST', body: { provider: 'antigravity' }, signal: request.signal,
          });
          if (!Object.hasOwn(antigravityReadinessLabels, connection?.state)) throw new Error('Antigravity connection state unavailable');
          if (!request.signal.aborted) setResult(connection);
        } catch {
          if (!request.signal.aborted) { setResult(null); setFailed(true); }
        } finally {
          if (!request.signal.aborted) { active.current = null; setPending(false); }
        }
      }

      return h('section', { className: 'ah-provider-readiness', 'aria-label': 'Antigravity 连接检查' },
        h('div', { className: 'ah-provider-readiness-head' },
          h('div', { className: 'ah-provider-readiness-state', 'data-state': pending ? 'checking' : result?.state, role: 'status' },
            readinessGlyph, pending ? '正在检查…' : failed ? '连接检查暂不可用' : antigravityReadinessLabels[result?.state] ?? '尚未检查'),
          h('button', { type: 'button', className: 'ah-btn', disabled: disabled || pending, onClick: () => void check() },
            pending ? '检查中…' : result || failed ? '重新检查' : '检查连接')),
        !pending ? h('p', null, result?.message ||
          (failed ? '可重试检查已保存的 Antigravity 程序设置。' : '检查 ACP 启动和会话建立，无需发送消息。')) : null);
    }

    function ProvidersTab({ overview }) {
      const data = overview.data;
      const rows = data?.providers ?? [];
      const agents = Array.isArray(data?.agents) ? data.agents : [];
      // Discovered catalog is per provider: overview.models.providers[id].
      const discoveredOf = (id) => data?.models?.providers?.[id] ?? null;
      // The connection row shows the harness logo the provider signs into, so
      // every row keeps PandaCode's per-provider colour and letter.
      const agentOf = (provider) => agents.find((item) => item.id === (provider.agent ?? provider.id))
        ?? agents.find((item) => item.id === provider.id)
        ?? null;

      const [expanded, setExpanded] = useState('');
      const [showActivity, setShowActivity] = useState(false);
      const [baseDrafts, setBaseDrafts] = useState({});
      const [keyDrafts, setKeyDrafts] = useState({});
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');

      useEffect(() => {
        setBaseDrafts((previous) => {
          const next = { ...previous };
          for (const provider of rows) {
            if (next[provider.id] === undefined) next[provider.id] = provider.baseUrl ?? '';
          }
          return next;
        });
      }, [rows]);

      const saveBase = async (provider) => {
        setBusy(`base:${provider.id}`);
        setError('');
        try {
          const providers = rows.map((item) => ({
            id: item.id,
            agent: item.agent,
            name: item.name,
            protocol: item.protocol,
            baseUrl: item.id === provider.id ? (baseDrafts[item.id] ?? '') : (baseDrafts[item.id] ?? item.baseUrl ?? ''),
            keyEnv: item.keyEnv,
            models: item.models,
            enabled: item.enabled,
          }));
          await api('/providers', { method: 'PUT', body: { providers } });
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      const saveKey = async (provider) => {
        const key = keyDrafts[provider.id] ?? '';
        if (!key.trim()) return;
        setBusy(`key:${provider.id}`);
        setError('');
        try {
          await api('/providers/key', { method: 'POST', body: { id: provider.id, key } });
          setKeyDrafts((previous) => ({ ...previous, [provider.id]: '' }));
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      const removeKey = async (provider) => {
        setBusy(`remove:${provider.id}`);
        setError('');
        try {
          await api('/providers/key', { method: 'DELETE', body: { id: provider.id } });
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      const discoverModels = async (provider) => {
        setBusy(`models:${provider.id}`);
        setError('');
        try {
          await api('/models/discover', { method: 'POST', body: { provider_id: provider.id, force: true } });
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      return h('div', { className: 'ah-root' },
        h('div', { className: 'ah-heading' }, h('h3', null, '登录与密钥'),
          h('div', { className: 'ah-heading-actions' },
            h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', 'aria-expanded': showActivity,
              onClick: () => setShowActivity(value => !value) }, activityGlyph, '用量活动'))),
        showActivity ? h(UsageActivity, { agents }) : null,
        errorBox(error),
        h('div', { className: 'ah-provider-list' }, rows.length === 0
          ? h('div', { className: 'ah-empty' }, '没有可配置的提供方。')
          : rows.map((provider) => {
            const open = expanded === provider.id;
            const state = providerStateWord(provider);
            const discovered = discoveredOf(provider.id);
            const models = provider.models ?? [];
            const account = provider.id === 'codex' || provider.id === 'claude' ? provider.id : '';
            const discovering = busy === `models:${provider.id}`;
            // The capability line follows the provider's own row (GLM, MiMo) and
            // falls back to the harness it signs into.
            const capsAgent = agents.find((item) => item.id === provider.id) ?? agentOf(provider);
            return h('section', { className: 'ah-provider', key: provider.id },
              h('button', {
                type: 'button',
                className: 'ah-provider-head',
                'aria-expanded': open,
                onClick: () => setExpanded(open ? '' : provider.id),
              },
              // A connection row shows the provider's own mark and falls back to the
              // harness logo it signs into (GLM/MiMo have both; a bare harness does not).
              rowMark(agentOf(provider), 'ah-provider-icon', '', provider.id),
              h('span', { className: 'ah-provider-main' },
                h('strong', null, provider.name),
                h('small', null, `${provider.agent} · ${provider.keyEnv}`, capabilityStrip(capsAgent, 'ah-provider-caps'))),
              h('span', { className: `ah-key-state ${state.cls}` }, state.word),
              h('span', { className: `ah-chevron${open ? ' is-open' : ''}` }, icons.chevron)),
              open ? h('div', { className: 'ah-provider-body' },
                h('p', null, provider.protocol === 'anthropic'
                  ? 'Anthropic 兼容端点。Base URL 为空表示沿用 CLI 自己的登录与端点。'
                  : 'OpenAI 兼容端点。Base URL 为空表示沿用 CLI 自己的登录与端点。'),
                h('div', { className: 'ah-provider-grid' },
                  h('label', null,
                    h('span', null, 'Base URL'),
                    h('input', {
                      className: 'ah-input',
                      value: baseDrafts[provider.id] ?? provider.baseUrl ?? '',
                      placeholder: provider.protocol === 'anthropic' ? 'Anthropic API 基础地址' : 'OpenAI 兼容基础地址',
                      'aria-label': `${provider.name} 基础地址`,
                      onChange: (event) => setBaseDrafts((previous) => ({ ...previous, [provider.id]: event.target.value })),
                    }),
                    h('button', { type: 'button', className: 'ah-btn', disabled: busy === `base:${provider.id}`, onClick: () => void saveBase(provider) }, '保存')),
                  h('label', null,
                    h('span', null, 'API 密钥'),
                    h('input', {
                      className: 'ah-input',
                      type: 'password',
                      value: keyDrafts[provider.id] ?? '',
                      placeholder: provider.keyState === 'none' ? '粘贴密钥（只存本机）' : '输入新密钥以替换',
                      autoComplete: 'off',
                      'aria-label': `${provider.name} API 密钥`,
                      onChange: (event) => setKeyDrafts((previous) => ({ ...previous, [provider.id]: event.target.value })),
                    }),
                    h('div', { className: 'ah-provider-actions' },
                      h('button', { type: 'button', className: 'ah-btn', disabled: busy === `key:${provider.id}` || !(keyDrafts[provider.id] ?? '').trim(), onClick: () => void saveKey(provider) }, '保存密钥'),
                      provider.keyState === 'saved'
                        ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy === `remove:${provider.id}`, onClick: () => void removeKey(provider) }, '移除')
                        : null))),
                h('p', { className: 'ah-provider-hint' }, '密钥只写入本机 secrets.json（0600），不会回传浏览器，也不会写入会话日志。'),
                h('div', { className: 'ah-provider-models' },
                  models.slice(0, 6).map((model) => h('span', { className: 'ah-chip', key: model }, model)),
                  provider.installed ? h('span', { className: 'ah-chip is-ok' }, '已安装') : h('span', { className: 'ah-chip' }, '未安装')),
                h('div', { className: 'ah-provider-discovered' },
                  h('div', { className: 'ah-provider-actions' },
                    h('button', {
                      type: 'button',
                      className: 'ah-btn ah-btn-ghost',
                      disabled: discovering,
                      onClick: () => void discoverModels(provider),
                    },
                    discovering ? h('span', { className: 'ah-spinner' }) : icons.refresh,
                    discovering ? '发现中…' : '发现模型'),
                    discovered?.fetchedAt
                      ? h('span', { className: 'ah-key-state' }, `${relativeTime(discovered.fetchedAt)}发现`)
                      : null),
                  discovered?.error
                    ? h('div', { className: 'ah-error', role: 'alert' }, clip(discovered.error, 160))
                    : null,
                  (discovered?.models ?? []).length > 0
                    ? h('div', { className: 'ah-provider-models' }, discovered.models.slice(0, 12).map((model) =>
                      h('span', { className: 'ah-chip is-ok', key: model.id, title: model.name || model.id }, clip(model.id, 42))))
                    : h('small', null, discovered
                      ? '未发现模型。'
                      : '尚未发现模型 — 点“发现模型”读取本机 CLI 与端点。')),
                account ? h(AccountPanel, {
                  provider: account,
                  accounts: data?.accounts,
                  onChanged: () => overview.reload(),
                }) : null) : null);
          })),
        h(HarnessSettingsPanel, { overview }),
        h(ConnectionSettings, { agents: agents.filter(({ id }) => id !== 'harbor') }),
        h('p', { className: 'ah-note' }, '密钥只写入 $DSH_HOME/agent-hub/secrets.json（0600），不会回传浏览器或写入会话日志。Base URL 为空表示沿用 CLI 自己的登录与端点。'));
    }

    const CONNECTION_FOLDERS = {
      claude: 'CLAUDE_CONFIG_DIR', glm: 'CLAUDE_CONFIG_DIR', mimo: 'CLAUDE_CONFIG_DIR',
      codex: 'CODEX_HOME', pi: 'PI_CODING_AGENT_DIR', opencode: 'OPENCODE_CONFIG_DIR', kilo: 'KILO_CONFIG_DIR',
    };

    function NamedConnectionPool({ provider, label, snapshot, onAdd, loginBusy }) {
      const [pool, setPool] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      useEffect(() => {
        if (!snapshot) return undefined;
        let live = true;
        api(`/connections/pool?provider=${provider}`).then((answer) => { if (live) setPool(answer); })
          .catch((failure) => { if (live) setError(messageOf(failure)); });
        return () => { live = false; };
      }, [provider, snapshot]);
      const change = async (suffix, method, body) => {
        setBusy(true);
        setError('');
        try {
          setPool(await api(`/connections/pool${suffix}`, { method, body: { provider, ...body } }));
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };
      const canEnable = pool?.members.some((member) => member.id);
      return h('div', { className: 'ah-provider', 'aria-label': `${label} 命名连接账号池` },
        h('div', { className: 'ah-provider-body' },
          h('label', null,
            h('input', {
              type: 'checkbox', checked: pool?.enabled === true, disabled: busy || !pool || (!pool.enabled && !canEnable),
              onChange: (event) => void change('', 'PUT', { enabled: event.target.checked }),
            }), `${label} 命名连接账号池`),
          errorBox(error),
          pool && !canEnable && !pool.enabled ? h('p', null, '添加一个命名连接即可启用。')
            : pool?.enabled ? h('p', null, '达到限额时，任务可以迁到另一个已登录且已纳入的账号。') : null,
          h('button', { type: 'button', className: 'ah-btn', disabled: loginBusy, onClick: () => onAdd(provider), 'aria-label': `添加 ${label} 账号` }, '添加账号'),
          pool?.members.map((member) => {
            const status = !member.signedIn ? '未登录'
              : member.sameAs !== null ? '与另一成员共用登录'
                : member.limitedUntil ? `限额至 ${new Date(member.limitedUntil).toLocaleString()}`
                  : member.nearUntil ? '接近限额' : member.active ? `运行中 ${member.active}` : '可用';
            const connection = snapshot?.connections?.find(row => row.id === member.id);
            const separateHome = connection?.configDir || Object.entries(connection?.env ?? {})
              .some(([key, value]) => key.toUpperCase() === 'CODEX_HOME' && value);
            const showQuota = provider === 'codex' && member.id && member.sameAs == null && separateHome;
            return h('div', { key: member.id }, h('div', { className: 'ah-env-row' },
              h('span', null, member.name), h('small', null, status),
              (member.limitedUntil || member.nearUntil) ? h('button', {
                className: 'ah-btn', type: 'button', disabled: busy,
                onClick: () => void change('/hold', 'DELETE', { id: member.id }),
              }, '立即重试') : null,
              h('label', null, h('input', {
                type: 'checkbox', checked: !member.excluded, disabled: busy,
                'aria-label': `在账号池中使用 ${member.name}`,
                onChange: (event) => void change('/member', 'PUT', { id: member.id, included: event.target.checked }),
              }), '纳入账号池')), showQuota ? h(CodexAccountQuota, { key: member.id + ':' + connection.revision,
                account: { id: member.id, label: member.name, signedIn: member.signedIn } }) : null);
          })));
    }

    function ConnectionSettings({ agents }) {
      const [snapshot, setSnapshot] = useState(null);
      const [draft, setDraft] = useState(null);
      const [confirmDelete, setConfirmDelete] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [signIn, setSignIn] = useState(null);
      const [loginCode, setLoginCode] = useState('');
      useEffect(() => {
        let live = true;
        api('/connections').then((answer) => {
          if (live) {
            setSnapshot(answer);
            if (answer.logins?.length) setSignIn(answer.logins[0]);
          }
        })
          .catch((failure) => { if (live) setError(messageOf(failure)); });
        return () => { live = false; };
      }, []);
      const signingIn = signIn?.state === 'waiting' || signIn?.state === 'needs-code';
      const signInId = signingIn ? signIn.id : null;
      useEffect(() => {
        if (!signInId) return undefined;
        let live = true;
        let timer;
        async function poll() {
          try {
            const { run } = await api(`/connections/login?id=${encodeURIComponent(signInId)}`);
            if (!live) return;
            if (run?.state === 'waiting' || run?.state === 'needs-code') {
              setSignIn((current) => current?.id === signInId && ['waiting', 'needs-code'].includes(current.state) ? run : current);
              timer = setTimeout(poll, 600);
            } else {
              const answer = await api('/connections');
              if (live) setSnapshot(answer);
              if (live) setSignIn(run);
            }
          } catch (failure) {
            if (live) {
              setError(messageOf(failure));
              timer = setTimeout(poll, 1200);
            }
          }
        }
        timer = setTimeout(poll, 350);
        return () => { live = false; clearTimeout(timer); };
      }, [signInId]);

      const login = async (suffix, body) => {
        setBusy(true);
        setError('');
        try {
          const answer = await api(`/connections/login${suffix}`, { method: 'POST', body });
          setSignIn(answer.run);
          setLoginCode('');
          if (answer.connections) setSnapshot(answer);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };

      const edit = (row) => {
        setError('');
        setConfirmDelete('');
        setDraft({
          id: row?.id, provider: row?.provider ?? agents[0]?.id ?? '',
          name: row?.name ?? '', executable: row?.executable ?? '', configDir: row?.configDir ?? '',
          args: (row?.args ?? []).join('\n'),
          env: [
            ...Object.entries(row?.env ?? {}).map(([name, value]) => ({ name, value, secret: false })),
            ...(row?.secretEnv ?? []).map((name) => ({ name, value: '', secret: true, saved: true })),
          ],
        });
      };
      const update = (field, value) => setDraft((row) => ({ ...row, [field]: value }));
      const updateVariable = (index, field, value) => setDraft((row) => ({
        ...row, env: row.env.map((entry, i) => i === index ? { ...entry, [field]: value } : entry),
      }));
      const change = async (method, body) => {
        setBusy(true);
        setError('');
        try {
          const answer = await api('/connections', { method, body });
          setSnapshot(answer);
          setDraft(null);
          setConfirmDelete('');
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };
      const input = (label, field) => h('label', { className: 'ah-field' },
        h('span', null, label),
        h('input', {
          className: 'ah-input', value: draft[field], autoComplete: 'off',
          onChange: (event) => update(field, event.target.value),
        }));
      const button = (label, onClick, primary = false) => h('button', {
        type: 'button', className: primary ? 'ah-btn ah-btn-primary' : 'ah-btn', disabled: busy, onClick,
      }, label);
      return h('section', { className: 'ah-root' },
        h('div', { className: 'ah-heading' }, h('h3', null, '命名连接')),
        errorBox(error),
        snapshot ? h('div', { className: 'ah-provider-list' },
          h(NamedConnectionPool, { provider: 'claude', label: 'Claude Code', snapshot, loginBusy: busy || signingIn, onAdd: (provider) => void login('', { provider }) }),
          h(NamedConnectionPool, { provider: 'codex', label: 'Codex', snapshot, loginBusy: busy || signingIn, onAdd: (provider) => void login('', { provider }) }),
          signIn ? h('div', { className: 'ah-login', role: 'status' },
            h('strong', null, ({ waiting: '等待浏览器登录…', 'needs-code': '等待登录验证码', done: '账号已登录', cancelled: '已取消登录', failed: '登录失败' })[signIn.state]),
            signIn.url ? h('a', { className: 'ah-login-link', href: signIn.url, target: '_blank', rel: 'noreferrer' }, '打开登录页面') : null,
            signIn.message && signIn.state === 'failed' ? errorBox(signIn.message) : null,
            signingIn ? h('div', { className: 'ah-login-row' },
              signIn.state === 'needs-code' ? h('input', {
                type: 'password', className: 'ah-input', value: loginCode, 'aria-label': '登录验证码', autoComplete: 'off',
                onChange: (event) => setLoginCode(event.target.value),
              }) : null,
              signIn.state === 'needs-code' ? h('button', {
                type: 'button', className: 'ah-btn', disabled: busy || !loginCode.trim(),
                onClick: () => void login('/code', { id: signIn.id, code: loginCode }),
              }, '提交验证码') : null,
              button('取消登录', () => void login('/cancel', { id: signIn.id }))) : button('关闭', () => setSignIn(null))) : null,
          snapshot.connections.map((row) => h('div', { className: 'ah-provider', key: row.id },
            h('div', { className: 'ah-provider-body' },
              h('strong', null, row.name),
              h('small', null, agents.find(({ id }) => id === row.provider)?.name ?? row.provider),
              h('div', { className: 'ah-provider-actions' },
                row.configDir && ['claude', 'codex'].includes(row.provider) && !signingIn
                  ? button('登录账号', () => void login('', { id: row.id })) : null,
                button('编辑', () => edit(row)),
                confirmDelete === row.id
                  ? [button('取消', () => setConfirmDelete('')), button('确认删除', () => void change('DELETE', { id: row.id }))]
                  : button('删除', () => setConfirmDelete(row.id)))))),
          draft ? h('div', { className: 'ah-provider' }, h('div', { className: 'ah-provider-body' },
            h('label', { className: 'ah-field' }, h('span', null, 'CLI'),
              h('select', {
                className: 'ah-select', disabled: Boolean(draft.id), value: draft.provider,
                onChange: (event) => setDraft((row) => ({ ...row, provider: event.target.value, configDir: '' })),
              }, agents.map(({ id, name }) => h('option', { key: id, value: id }, name)))),
            input('名称', 'name'),
            input('可执行文件路径', 'executable'),
            Object.hasOwn(CONNECTION_FOLDERS, draft.provider)
              ? input(`配置目录（${CONNECTION_FOLDERS[draft.provider]}）`, 'configDir') : null,
            h('label', { className: 'ah-field' }, h('span', null, '启动参数（每行一项）'),
              h('textarea', {
                className: 'ah-textarea', rows: 3, value: draft.args,
                onChange: (event) => update('args', event.target.value),
              })),
            draft.env.map(({ name, value, secret, saved }, index) => h('div', { key: index, className: 'ah-env-row' },
              h('input', {
                className: 'ah-input', 'aria-label': '变量名', placeholder: '变量名', value: name,
                onChange: (event) => updateVariable(index, 'name', event.target.value),
              }),
              h('input', {
                className: 'ah-input', 'aria-label': '变量值', autoComplete: 'off',
                type: secret ? 'password' : 'text', placeholder: secret && saved ? '已保存，留空保留' : '变量值', value,
                onChange: (event) => updateVariable(index, 'value', event.target.value),
              }),
              h('label', null, h('input', {
                type: 'checkbox', checked: secret,
                onChange: (event) => updateVariable(index, 'secret', event.target.checked),
              }), '密钥'),
              button('移除', () => update('env', draft.env.filter((_, i) => i !== index))))),
            h('div', { className: 'ah-provider-actions' },
              button('添加变量', () => update('env', [...draft.env, { name: '', value: '', secret: false }])),
              button('取消', () => setDraft(null)),
              button('保存连接', () => void change('PUT', {
                ...draft,
                args: draft.args.split('\n').filter((arg) => arg.length > 0),
                env: draft.env.map(({ name, value, secret }) => ({ name, value, secret })),
              }), true))))
            : button('添加连接', () => edit(null))) : null);
    }

    function SessionConnection({ sessionId, harness, onAssigned }) {
      const [snapshot, setSnapshot] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      useEffect(() => {
        let live = true;
        api('/connections').then((answer) => { if (live) setSnapshot(answer); })
          .catch((failure) => { if (live) setError(messageOf(failure)); });
        return () => { live = false; };
      }, [sessionId, harness]);

      const rows = snapshot?.connections.filter((row) => row.provider === harness) ?? [];
      const assigned = Object.hasOwn(snapshot?.tasks ?? {}, sessionId) ? snapshot.tasks[sessionId] : null;
      const select = async (value) => {
        setBusy(true);
        setError('');
        try {
          setSnapshot(await api('/connections/assignment', {
            method: 'PUT', body: { sessionId, connectionId: value || null },
          }));
          onAssigned?.();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };
      if (rows.length === 0 && !error) return null;
      return h('div', { className: 'ah-picker-search' },
        rows.length > 0 ? h('label', null, '连接 ', h('select', {
          'aria-label': '当前对话的连接',
          className: 'ah-select', 'data-ah-task-setting': '', disabled: busy,
          value: rows.some((row) => row.id === assigned) ? assigned : '',
          onChange: (event) => void select(event.target.value),
        },
        h('option', { value: '' }, '默认配置'),
        rows.map(({ id, name }) => h('option', { key: id, value: id }, name)))) : null,
        errorBox(error));
    }

    function CodexTaskSettings({ sessionId }) {
      const [settings, setSettings] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      useEffect(() => {
        let live = true;
        api(`/codex-settings?sessionId=${encodeURIComponent(sessionId)}`)
          .then((answer) => { if (live) setSettings(answer.settings); })
          .catch((failure) => { if (live) setError(messageOf(failure)); });
        return () => { live = false; };
      }, [sessionId]);
      const change = async (action, enabled) => {
        setBusy(true);
        setError('');
        try {
          const answer = await api('/codex-settings', { method: 'PUT', body: { sessionId, action, enabled } });
          setSettings(answer.settings);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };
      return h('div', { className: 'ah-picker-search', role: 'group', 'aria-label': '当前对话的 Codex 设置' },
        settings ? [['plan', '计划协作'], ['fast', '快速模式']].map(([action, label]) => h('label', { key: action },
          h('input', {
            type: 'checkbox', 'data-ah-task-setting': '', checked: settings[action] === true, disabled: busy,
            onChange: (event) => void change(action, event.target.checked),
          }), label)) : null,
        errorBox(error));
    }

    const goalStatusLabels = {
      active: '正在执行目标', paused: '已暂停', blocked: '需要处理',
      usageLimited: '已达用量上限', budgetLimited: '已达 Token 预算上限', complete: '目标已完成',
    };
    const goalNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

    function goalSummary(goal) {
      const budget = goal.tokenBudget == null ? '' : ` / ${goalNumber.format(goal.tokenBudget)}`;
      const parts = [goalStatusLabels[goal.status] ?? goal.status, `${goalNumber.format(goal.tokensUsed)}${budget} tokens`];
      const seconds = goal.timeUsedSeconds;
      if (seconds >= 3600) parts.push(`${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分钟`);
      else if (seconds >= 60) parts.push(`${Math.floor(seconds / 60)} 分钟 ${seconds % 60} 秒`);
      else if (seconds > 0) parts.push(`${seconds} 秒`);
      return parts.join(' · ');
    }

    function CodexTaskActivity({ sessionId, sessionRunning }) {
      const [state, setState] = useState(null);
      const [expanded, setExpanded] = useState(false);
      const [selected, setSelected] = useState(null);
      const returnFocus = useRef(null);
      const [child, setChild] = useState(null);
      const [childError, setChildError] = useState('');
      const [childNotice, setChildNotice] = useState('');
      const [reviewInstructions, setReviewInstructions] = useState('');
      const [objective, setObjective] = useState('');
      const [budget, setBudget] = useState('');
      const goalDraftDirty = useRef(false);
      const budgetField = useRef(null);
      const [working, setWorking] = useState(false);
      const [notice, setNotice] = useState('');
      const [error, setError] = useState('');
      const endpoint = `/codex-task-state?sessionId=${encodeURIComponent(sessionId)}`;
      useEffect(() => {
        if (working) return undefined;
        let live = true;
        let timer;
        async function refresh() {
          try {
            const answer = await api(endpoint);
            if (live) {
              setState(answer);
              if (expanded && (sessionRunning || answer.pauseSettling)) timer = setTimeout(refresh, 1000);
            }
          } catch (failure) {
            if (live) {
              setError(messageOf(failure));
              if (expanded && sessionRunning) timer = setTimeout(refresh, 1000);
            }
          }
        }
        void refresh();
        return () => { live = false; clearTimeout(timer); };
      }, [endpoint, expanded, sessionRunning, working]);
      useEffect(() => {
        if (!selected) return undefined;
        let live = true;
        let timer;
        async function refreshChild() {
          try {
            const { child: detail } = await api(`${endpoint}&childId=${encodeURIComponent(selected)}`);
            if (live) { setChild(detail); setChildError(''); }
          } catch (failure) {
            if (live) setChildError(messageOf(failure));
          }
          if (live && sessionRunning) timer = setTimeout(refreshChild, 1000);
        }
        void refreshChild();
        return () => { live = false; clearTimeout(timer); };
      }, [endpoint, selected, sessionRunning]);
      const action = async (name) => {
        if (name === 'set' && !budgetField.current?.reportValidity()) return;
        setWorking(true);
        setError('');
        setNotice('');
        try {
          const route = ['compact', 'review'].includes(name) ? '/codex-command' : '/codex-goal';
          const answer = await api(route, { method: 'PUT', body: {
            sessionId, action: name === 'refresh' ? 'get' : name,
            ...(name === 'set' ? { objective, tokenBudget: budget === '' ? null : Number(budget) } : {}),
            ...(name === 'review' && reviewInstructions.trim() ? { instructions: reviewInstructions.trim() } : {}),
          } });
          if (answer?.queued) setNotice('已发送到当前对话。');
          if (name === 'review') setReviewInstructions('');
          if (name === 'set' || name === 'clear') {
            goalDraftDirty.current = false;
            if (answer && Object.hasOwn(answer, 'goal')) {
              setObjective(answer.goal?.objective ?? '');
              setBudget(answer.goal?.tokenBudget == null ? '' : String(answer.goal.tokenBudget));
            }
          }
          setState(await api(endpoint));
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setWorking(false);
        }
      };
      const control = (name, label, disabled) => h('button', {
        type: 'button', className: 'ah-btn', 'data-ah-task-setting': '', disabled: working || disabled,
        onClick: () => void action(name),
      }, label);
      const goal = state?.goal;
      const savedObjective = goal?.objective ?? '';
      const savedBudget = goal?.tokenBudget == null ? '' : String(goal.tokenBudget);
      useEffect(() => {
        if (goalDraftDirty.current) return;
        setObjective(savedObjective);
        setBudget(savedBudget);
      }, [savedObjective, savedBudget]);
      const running = sessionRunning ?? (state?.running === true);
      const statusLabel = (status) => ({
        running: '运行中', waiting: '等待中', completed: '已完成', failed: '失败', stopped: '已停止',
      }[status] ?? status);
      const childLabel = (row) => {
        const name = row.name?.trim();
        return name && !/[\\/]/.test(name) && !/^(?:subagent|agent)$/i.test(name) ? name : `#${row.number}`;
      };
      const detail = child?.id === selected ? child : null;
      const childrenById = new Map(state?.childThreads?.map((row) => [row.id, row]));
      const parentRow = childrenById.get(detail?.parent);
      const copyChild = (label, value) => h('button', {
        type: 'button', className: 'ah-btn', 'data-ah-task-setting': '',
        async onClick() {
          try {
            await navigator.clipboard.writeText(value);
            setChildNotice(`${label}已复制`);
          } catch (failure) {
            setChildNotice(messageOf(failure));
          }
        },
      }, `复制${label}`);
      if (selected) return h('section', { className: 'ah-codex-activity', 'aria-label': 'Codex 子线程' },
        h('button', {
          type: 'button', className: 'ah-btn', 'data-ah-task-setting': '', autoFocus: true,
          onClick: () => { returnFocus.current = selected; setSelected(null); setChild(null); setChildError(''); setChildNotice(''); },
        }, '返回子线程列表'),
        errorBox(childError),
        detail ? h(React.Fragment, null,
          h('h3', null, childLabel(detail)),
          h('p', null, statusLabel(detail.status)),
          parentRow ? h('p', null, `由 ${childLabel(parentRow)} 发起`) : null,
          detail.prompt ? h('details', null,
            h('summary', { 'data-ah-task-setting': '' }, '分配任务'), h('pre', null, detail.prompt),
            copyChild('任务', detail.prompt)) : null,
          detail.response ? h(React.Fragment, null, h('pre', null, detail.response), copyChild('回复', detail.response))
            : h('p', { role: 'status' }, ['running', 'waiting'].includes(detail.status)
              ? '正在等待子线程的首次回复…' : '此子线程未提供回复。'),
          childNotice ? h('p', { role: 'status' }, childNotice) : null,
          detail.tools?.length ? h('ul', { className: 'ah-codex-child-list', 'aria-label': '工具轨迹' },
            detail.tools.map((tool) => h('li', { key: tool.id },
              h('details', null,
                h('summary', { 'data-ah-task-setting': '' }, `${tool.name} · ${statusLabel(tool.status)}`),
                tool.input ? h('pre', { 'aria-label': '输入' }, tool.input) : null,
                tool.output ? h('pre', { 'aria-label': '输出' }, tool.output) : null,
                tool.error && tool.error !== tool.output ? h('pre', { 'aria-label': '错误' }, tool.error) : null)))) : null,
          detail.toolsHidden ? h('p', null, '更早的工具调用已隐藏。') : null)
          : !childError ? h('p', { role: 'status' }, '正在读取子线程…') : null);
      return h('details', {
        className: 'ah-codex-activity', open: expanded,
        onToggle: (event) => setExpanded(event.currentTarget.open),
      },
        h('summary', { 'data-ah-task-setting': '' }, 'Codex 命令、目标与子线程'),
        h('div', { className: 'ah-provider-actions' },
          control('compact', '压缩上下文', running),
          control('review', reviewInstructions.trim() ? '按说明审查' : '审查未提交改动', running)),
        h('textarea', {
          className: 'ah-input', 'data-ah-task-setting': '', 'aria-label': '审查说明（可选）',
          placeholder: '审查说明（可选）', value: reviewInstructions, rows: 2, disabled: working || running,
          onChange: (event) => setReviewInstructions(event.target.value),
        }),
        goal ? h('div', null,
          h('strong', null, goal.objective),
          h('p', { role: 'status' }, goalSummary(goal)))
          : h('span', null, '当前没有目标'),
        h('textarea', {
          className: 'ah-input', 'data-ah-task-setting': '', 'aria-label': 'Codex 目标', rows: 3, maxLength: 16384,
          placeholder: '输入目标', value: objective, disabled: working,
          onChange: (event) => { goalDraftDirty.current = true; setObjective(event.target.value); },
        }),
        h('input', {
          className: 'ah-input', 'data-ah-task-setting': '', 'aria-label': 'Token 预算（可选）',
          ref: budgetField, type: 'number', min: 1, step: 1, max: Number.MAX_SAFE_INTEGER, inputMode: 'numeric',
          placeholder: 'Token 预算（可选）', value: budget, disabled: working,
          onChange: (event) => { goalDraftDirty.current = true; setBudget(event.target.value); },
        }),
        h('div', { className: 'ah-provider-actions' },
          control('set', goal ? '保存目标' : '开始目标', !state || !objective.trim()),
          control('pause', '暂停目标', goal?.status !== 'active'),
          control('resume', '继续目标', state?.pauseSettling || !['paused', 'blocked', 'usageLimited', 'budgetLimited'].includes(goal?.status)),
          control('clear', '清除目标', !goal),
          control('refresh', '刷新状态', false)),
        notice ? h('p', { role: 'status' }, notice) : null,
        errorBox(error),
        state?.childThreads?.length ? h('ul', { className: 'ah-codex-child-list', 'aria-label': '子线程' },
          state.childThreads.map((row) => h('li', { key: row.id }, h('button', {
            type: 'button', className: 'ah-btn', 'data-ah-task-setting': '',
            ref: (button) => {
              if (button && returnFocus.current === row.id) {
                returnFocus.current = null;
                button.focus({ preventScroll: true });
              }
            },
            onClick: () => setSelected(row.id),
          }, `${childLabel(row)} · ${statusLabel(row.status)}`,
          childrenById.has(row.parent) ? h('small', null, ` · 由 ${childLabel(childrenById.get(row.parent))} 发起`) : null)))) : null);
    }

    /** The variables of one scope (the global list, or a harness's own), and a row to add one. */
    function EnvVars({ vars, onAdd, onRemove, busy, error }) {
      const [name, setName] = useState('');
      const [value, setValue] = useState('');
      const entries = Object.entries(vars ?? {}).sort(([one], [other]) => one.localeCompare(other));
      const add = async () => {
        if (!await onAdd(name.trim(), value)) return;
        setName('');
        setValue('');
      };
      return h('div', { className: 'ah-env-rows' },
        entries.map(([key, val]) => h('div', { className: 'ah-env-row', key: key },
          h('code', { title: key }, key),
          h('span', { className: 'ah-key-state', title: val }, val.length > 0 ? val : '（空）'),
          h('button', {
            type: 'button',
            className: 'ah-icon-btn',
            title: `移除 ${key}`,
            'aria-label': `移除 ${key}`,
            disabled: busy,
            onClick: () => onRemove(key),
          }, icons.close))),
        h('div', { className: 'ah-env-row' },
          h('input', {
            className: 'ah-input',
            value: name,
            disabled: busy,
            placeholder: '变量名，如 HTTPS_PROXY',
            'aria-label': '变量名',
            autoComplete: 'off',
            spellCheck: false,
            onChange: (event) => setName(event.target.value),
          }),
          h('input', {
            className: 'ah-input',
            value: value,
            disabled: busy,
            placeholder: '值（普通的值；密钥填在上面）',
            'aria-label': '变量的值',
            autoComplete: 'off',
            onChange: (event) => setValue(event.target.value),
          }),
          h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy || name.trim().length === 0, onClick: add }, '添加')),
        errorBox(error));
    }

    /**
     * Per-harness settings (`src/harness-settings.js`, the reference's provider
     * settings): the program a CLI is taken from when the user chose one, and
     * the environment every process of it starts with — its runs, model
     * discovery, the version probe. GLM and MiMo have no program of their own:
     * they follow Claude Code's.
     */
    function HarnessSettingsPanel({ overview }) {
      const agents = Array.isArray(overview.data?.agents) ? overview.data.agents : [];
      const [config, setConfig] = useState(null);
      const [open, setOpen] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [drafts, setDrafts] = useState({});
      const [configurationRevision, setConfigurationRevision] = useState(0);

      useEffect(() => {
        let live = true;
        api('/harness-settings')
          .then((answer) => { if (live) setConfig(answer.configuration); })
          .catch((failure) => { if (live) setError({ message: messageOf(failure) }); });
        return () => { live = false; };
      }, []);

      const change = async (pathname, body, method = 'PUT', envScope) => {
        setBusy(true);
        setError(null);
        try {
          const answer = await api(pathname, { method, body });
          setConfig(answer.configuration);
          setConfigurationRevision(value => value + 1);
          await overview.reload();
          return true;
        } catch (failure) {
          setError({ message: messageOf(failure), envScope });
          return false;
        } finally {
          setBusy(false);
        }
      };

      if (config === null) return errorBox(error?.message);
      const saved = (id) => config.executablePaths[id]
        ?? ((id === 'glm' || id === 'mimo') ? config.executablePaths.claude : undefined);
      // GLM and MiMo run Claude Code's program: they are where Claude Code is.
      const claudeInstalled = Boolean(agents.find((agent) => agent.id === 'claude')?.installed);
      const present = (agent) => agent.installed || ((agent.id === 'glm' || agent.id === 'mimo') && claudeInstalled);
      // Installed harnesses first, then by name.
      const order = [...agents].sort((one, other) => (Number(Boolean(present(other))) - Number(Boolean(present(one)))) || one.name.localeCompare(other.name));
      const detail = (agent) => (agent.id === 'glm' || agent.id === 'mimo'
        ? 'Claude Code 的程序'
        : agent.installed ? `v${agent.version ?? '?'}` : '未安装');
      return h('div', { className: 'ah-root' },
        h('div', { className: 'ah-heading' }, h('h3', null, 'CLI 程序与环境变量')),
        errorBox(error?.envScope === undefined ? error?.message : ''),
        h('p', { className: 'ah-provider-hint' }, '每一家 CLI 都可以指定要启动的程序（比如装在非默认位置的桌面应用自带的那份），以及启动它时带的环境变量。运行、模型发现、检测版本都带上。'),
        h('section', { className: 'ah-provider' },
          h('div', { className: 'ah-provider-body' },
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' },
                h('strong', null, '关闭智能体遥测'),
                h('small', null, '使用各 CLI 自带的退出选项，下次启动时生效。')),
              h(Toggle, {
                checked: config.telemetryOff === true,
                label: '关闭智能体遥测',
                disabled: busy,
                onChange: (off) => change('/harness-settings/telemetry', { off }),
              })),
            h('details', null,
              h('summary', null, '查看各 CLI 的覆盖范围'),
              h('ul', null,
                h('li', null, '已接入退出选项：Claude Code（含 GLM、MiMo）、Codex、Kimi、Grok、DeepSeek、Command Code、OpenCode、Pi 和 Muse。'),
                h('li', null, 'Cline 需在自身设置中关闭遥测。'),
                h('li', null, 'Oh My Pi、Copilot CLI、Antigravity、ZCode、Kilo、Devin 和 Hermes 的退出开关尚未验证。')),
              h('p', null, '开启后，Claude Code 会停用远程功能开关和远程会话，OpenCode 会停用会话分享。')))),
        h('section', { className: 'ah-provider' },
          h('div', { className: 'ah-provider-body' },
            h('strong', null, '全局环境变量'),
            h('p', null, '每一家都带上，除非它自己关掉了。'),
            h(EnvVars, {
              vars: config.globalEnvironment,
              busy,
              error: error?.envScope === '*' ? error.message : '',
              onAdd: (name, value) => change('/harness-settings/global-environment', { name, value }, 'PUT', '*'),
              onRemove: (name) => change('/harness-settings/global-environment', { name }, 'DELETE', '*'),
            }))),
        h('div', { className: 'ah-provider-list' }, order.map((agent) => {
          const id = agent.id;
          const isOpen = open === id;
          const chosen = saved(id);
          const followsClaude = id === 'glm' || id === 'mimo';
          return h('section', { className: 'ah-provider', key: id },
            h('button', {
              type: 'button',
              className: 'ah-provider-head',
              'aria-expanded': isOpen,
              onClick: () => setOpen(isOpen ? '' : id),
            },
            rowMark(agent, 'ah-provider-icon', '', id),
            h('span', { className: 'ah-provider-main' },
              h('strong', null, agent.name),
              h('small', null, `${id} · ${detail(agent)}`)),
            h('span', { className: `ah-key-state ${chosen ? 'ah-key-saved' : present(agent) ? 'ah-key-none' : 'ah-key-warn'}` },
              chosen ? '已指定程序' : present(agent) ? '自动查找' : '未找到'),
            h('span', { className: `ah-chevron${isOpen ? ' is-open' : ''}` }, icons.chevron)),
            isOpen ? h('div', { className: 'ah-provider-body' },
              followsClaude
                ? h('p', null, 'GLM 和 MiMo 用的是 Claude Code 的程序，跟随上面 Claude Code 的设置。')
                : h('label', null,
                  h('span', { className: 'ah-provider-hint' }, '可执行文件：本机上的绝对路径；留空则自动查找'),
                  h('div', { className: 'ah-harness-path' },
                    h('input', {
                      className: 'ah-input',
                      value: drafts[id] ?? chosen ?? '',
                      placeholder: agent.path ? `自动查找：${agent.path}` : '没有找到可执行文件',
                      'aria-label': `${agent.name} 可执行文件`,
                      autoComplete: 'off',
                      spellCheck: false,
                      onChange: (event) => setDrafts((previous) => ({ ...previous, [id]: event.target.value })),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'ah-btn',
                      disabled: busy,
                      onClick: () => void change('/harness-settings/executable', { provider: id, path: drafts[id] ?? chosen ?? '' }),
                    }, '保存'),
                    chosen ? h('button', {
                      type: 'button',
                      className: 'ah-btn ah-btn-ghost',
                      disabled: busy,
                      onClick: () => {
                        setDrafts((previous) => ({ ...previous, [id]: '' }));
                        void change('/harness-settings/executable', { provider: id, path: '' });
                      },
                    }, '清除') : null)),
              id === 'antigravity' ? h(AntigravityReadiness, { key: configurationRevision, disabled: busy }) : null,
              h('label', { className: 'ah-check' },
                h('input', {
                  type: 'checkbox',
                  checked: !config.globalEnvironmentDisabled.includes(id),
                  disabled: busy,
                  onChange: (event) => void change('/harness-settings/use-global', { provider: id, useGlobal: event.target.checked }),
                }),
                '使用全局环境变量'),
              h('strong', null, '这一家自己的环境变量'),
              h(EnvVars, {
                vars: config.environment[id] ?? {},
                busy,
                error: error?.envScope === id ? error.message : '',
                onAdd: (name, value) => change('/harness-settings/environment', { provider: id, name, value }, 'PUT', id),
                onRemove: (name) => change('/harness-settings/environment', { provider: id, name }, 'DELETE', id),
              }))
              : null);
        })));
    }

    function ArchitectPanel({ overview }) {
      const [goal, setGoal] = useState('');
      const [photos, setPhotos] = useState([]);
      const [drafts, setDrafts] = useState([]);
      const requestInFlight = useRef(false);
      const formDraft = useRef(null);
      const listVersion = useRef(0);
      async function readDrafts() {
        const version = ++listVersion.current;
        const answer = await api('/architect/drafts');
        const rows = answer.drafts ?? [];
        if (version === listVersion.current) {
          if (formDraft.current && !rows.some(row => row.id === formDraft.current.id)) formDraft.current = null;
          setDrafts(rows);
        }
      }
      useEffect(() => {
        void readDrafts().catch(() => {});
        return () => { listVersion.current += 1; };
      }, []);
      const photoInput = useRef(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [expanded, setExpanded] = useState(null);
      const data = overview.data;
      const runs = overview.data?.architectRuns ?? [];
      const agents = Array.isArray(data?.agents) ? data.agents : [];
      const profiles = Array.isArray(data?.profiles) ? data.profiles : [];
      // The setup's architect leads an external run (architect.js `start`); a
      // session-led setup has no lead of its own and runs Claude Code, the one
      // harness whose headless form carries the hub's MCP server.
      const activeProfile = profiles.find((row) => row?.id === data?.activeProfileId) ?? profiles[0] ?? null;
      const lead = activeProfile?.architect?.mode === 'cli' && activeProfile.architect.agent
        ? activeProfile.architect
        : null;
      const leadEntry = agents.find((item) => item.id === (lead?.agent ?? 'claude')) ?? null;
      const leadText = `${leadEntry?.name ?? lead?.agent ?? 'Claude Code'}${leadEntry?.adapter === 'claude' ? ' + MCP' : ''}`;
      // Resume continues a run that stopped short (architect.js: `force` is the
      // Resume), with the goal it was given.
      const latest = runs[0] ?? null;
      const resumable = Boolean(!busy && latest && latest.status !== 'running' && latest.goal
        && (latest.paused || latest.silent || latest.status === 'failed'));
      // What led one recorded run: `Claude Code · opus · 高` (older records kept only the model).
      const runLead = (run) => {
        const entry = agents.find((item) => item.id === run.agent) ?? null;
        return [
          entry?.name ?? (run.agent ? run.agent : ''),
          run.model && run.model !== 'default' ? run.model : '',
          run.effort ? effortLabelOf(run.effort) : '',
        ].filter(Boolean).join(' · ');
      };

      const launch = async (body, { done, route = '/architect/start' } = {}) => {
        if (requestInFlight.current) return;
        requestInFlight.current = true;
        setBusy(true);
        setError('');
        try {
          const previous = formDraft.current;
          if (route === '/architect/start' && !body.draftId && previous && previous.goal === body.goal && previous.photos === photos) {
            body = { draftId: previous.id };
          }
          if (route === '/architect/start' && !body.draftId && photos.length) {
            const images = await Promise.all(photos.map(file => new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve({ mediaType: file.type, data: String(reader.result).split(',', 2)[1], name: file.name });
              reader.onerror = () => reject(new Error('图片读取失败。'));
              reader.readAsDataURL(file);
            })));
            const staged = await api('/architect/drafts', { method: 'POST', body: { ...body, images } });
            formDraft.current = { id: staged.draft.id, goal: body.goal, photos };
            body = { draftId: staged.draft.id };
          }
          const answer = await api(route, { method: 'POST', body });
          if (answer.architect?.ok === false) setError(answer.architect.error || '架构师运行未完成。');
          else done?.();
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          await readDrafts().catch(() => {});
          requestInFlight.current = false;
          setBusy(false);
        }
      };
      function addPhotos(files) {
        const selection = [...photos, ...files];
        if (selection.length > 4 || selection.some(file => !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)
          || !file.size || file.size > 5 * 1024 * 1024) || selection.reduce((sum, file) => sum + file.size, 0) > 12 * 1024 * 1024) {
          setError('最多添加 4 张 PNG、JPEG、WebP 或 GIF，每张限 5 MB，合计限 12 MB。');
          return;
        }
        setError('');
        setPhotos(selection);
      }
      const start = () => (goal.trim() ? launch({ goal: goal.trim() }, { done: () => { setGoal(''); setPhotos([]); } }) : undefined);
      const resume = () => launch({ id: latest.id }, { route: '/architect/resume' });
      async function discardDraft(id) {
        if (requestInFlight.current) return;
        requestInFlight.current = true;
        setBusy(true);
        setError('');
        try {
          await api('/architect/drafts', { method: 'DELETE', body: { id } });
          await readDrafts();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          requestInFlight.current = false;
          setBusy(false);
        }
      }

      return h('section', { className: 'ah-card' },
        h('div', { className: 'ah-card-head' },
          h('h3', null, '外部架构师'),
          h('span', null, leadText)),
        h('div', { className: 'ah-architect-form' },
          h('textarea', {
            className: 'ah-textarea',
            value: goal,
            placeholder: lead
              ? `给 ${leadText} 一个目标；它会读取目录、派发工作智能体，并验证结果。`
              : '给外部架构师一个目标；它会读取目录、派发工作智能体，并通过 MCP 验证结果。',
            onChange: (event) => setGoal(event.target.value),
            disabled: busy,
            onPaste: event => {
              const files = [...(event.clipboardData?.files ?? [])];
              if (files.length && !busy) { event.preventDefault(); addPhotos(files); }
            },
          }),
          h('div', { className: 'ah-architect-photos' },
            h('input', { type: 'file', ref: photoInput, hidden: true, multiple: true, accept: 'image/png,image/jpeg,image/webp,image/gif',
              onChange: event => { addPhotos(event.target.files ?? []); event.target.value = ''; } }),
            h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => photoInput.current?.click() }, icons.gallery, '添加参考图'),
            photos.map((photo, index) => h('button', { type: 'button', className: 'ah-btn ah-architect-photo', key: index,
              disabled: busy, title: photo.name, 'aria-label': '移除 ' + photo.name,
              onClick: () => setPhotos(current => current.filter((_, at) => at !== index)) },
            h('span', null, photo.name), icons.close))),
          h('div', { className: 'ah-architect-actions' },
            h('span', null, busy ? '架构师运行中，通常需要 1–2 分钟…' : `${runs.length} 次运行`),
            resumable
              ? h('button', {
                type: 'button',
                className: 'ah-btn',
                title: latest.pauseReason ?? latest.error ?? '继续上一次停下来的那一轮',
                onClick: () => void resume(),
              }, '继续上次运行')
              : null,
            h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: busy || !goal.trim(), onClick: () => void start() }, busy ? '运行中…' : '启动外部架构师'))),
        errorBox(error),
        drafts.length ? h('div', { className: 'ah-architect-drafts' }, drafts.map(draft => {
          const status = draft.status === 'pending' ? '参考图待发送' : draft.status === 'dispatching' ? '正在发送' : '发送状态未知';
          return h('div', { key: draft.id, className: 'ah-architect-draft' },
            icons.gallery, h('div', { className: 'ah-architect-draft-title', title: draft.goal }, status, h('span', null, draft.goal)),
            draft.status === 'pending' ? h('button', { type: 'button', className: 'ah-btn', disabled: busy,
              onClick: () => void launch({ draftId: draft.id }) }, '继续发送') : null,
            draft.status !== 'dispatching' ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy,
              onClick: () => void discardDraft(draft.id) }, '清除记录') : null);
        })) : null,
        h('div', { className: 'ah-architect-runs' }, runs.length === 0
          ? h('div', { className: 'ah-empty' }, '还没有外部架构师运行记录。')
          : runs.map((run) => {
            const open = expanded === run.id;
            const led = runLead(run);
            return h('div', { className: 'ah-architect-run', key: run.id },
              h('button', { type: 'button', className: 'ah-architect-summary', onClick: () => setExpanded(open ? null : run.id) },
                h('span', { className: `ah-dot ${run.status === 'done' ? 'is-on' : 'is-off'}` }),
                h('span', { className: 'ah-architect-goal' }, run.goal || '（无目标）'),
                h('span', { className: 'ah-architect-meta' }, `${statusText(run)}${led ? ` · ${led}` : ''} · ${run.toolCalls?.length ?? 0} 次调用 · ${Math.round((run.durationMs ?? 0) / 1000)}s`),
                h('span', null, open ? '收起' : '打开')),
              open ? h('div', { className: 'ah-architect-detail' },
                run.toolCalls?.length ? h('div', { className: 'ah-timeline' }, run.toolCalls.map((call, index) => h('div', { className: `ah-timeline-item${call.ok ? '' : ' is-error'}`, key: `${run.id}-${index}` },
                  h('span', { className: 'ah-timeline-dot' }),
                  h('div', null,
                    h('strong', null, `${call.tool} · ${call.durationMs}ms`),
                    h('small', null, call.args || '{}'))))) : null,
                run.output ? h('pre', { className: 'ah-architect-output' }, run.output) : null,
                run.error ? h('div', { className: 'ah-error' }, run.error) : null) : null);
          })),
        h('p', { className: 'ah-note' },
          '架构师为派发出去的工作做规划和审查，通过本地 127.0.0.1 MCP 服务器调用 agent_hub_*；它不是当前对话的 agent，回答你的始终是 DSH 的会话 agent。时间线是真实的 JSON-RPC 数据。'));
    }

    /* ------------------------------------------- task board / approvals */

    const TASK_STAGES = [
      { id: 'pending', label: '待处理' },
      { id: 'in_progress', label: '进行中' },
      { id: 'review', label: '待审查' },
      { id: 'completed', label: '已结算' },
    ];

    const APPROVAL_MODES = [
      { id: 'ask', label: '标准' },
      { id: 'auto', label: '自动接受编辑' },
      { id: 'review', label: '代理审批' },
      { id: 'plan', label: '计划模式' },
      { id: 'full', label: '完全访问' },
    ];

    /** The matrix feature an approval mode needs; modes without one are always offered. */
    const APPROVAL_FEATURES = Object.freeze({ plan: 'planMode', full: 'fullAccess' });

    /**
     * One approval option gated by the capability matrix: a mode whose feature the
     * matrix refuses (`false`) is disabled and explained in Chinese instead of
     * being offered as a fake choice. `null` (unknown) stays selectable, exactly
     * like the backend's `capabilityAllows()`.
     */
    function approvalSupport(agent, id) {
      const feature = APPROVAL_FEATURES[id];
      if (!feature) return { enabled: true, note: '' };
      if (agent?.capabilities?.[feature] !== false) return { enabled: true, note: '' };
      return {
        enabled: false,
        note: id === 'plan' ? '这个 CLI 不支持计划模式，已禁用。' : '这个 CLI 不支持完全访问，已禁用。',
      };
    }

    function approvalOptionsFor(agent) {
      return APPROVAL_MODES.map((item) => ({ ...item, ...approvalSupport(agent, item.id) }));
    }

    /** The short Chinese note for every mode this agent cannot run ('' when none). */
    function approvalNoteFor(agent) {
      return approvalOptionsFor(agent)
        .filter((item) => !item.enabled)
        .map((item) => item.note)
        .join(' ');
    }

    const APPROVAL_STATUS_LABELS = {
      pending: '待审批',
      approved: '已批准',
      denied: '已拒绝',
      expired: '已过期',
      consumed: '已使用',
    };

    function clip(value, max) {
      const text = value == null ? '' : String(value);
      return text.length > max ? `${text.slice(0, max)}…` : text;
    }

    /** A probe error is a sentence; a row is one line, so collapse before clipping. */
    function oneLineClip(value, max) {
      return clip(String(value == null ? '' : value).replace(/\s+/g, ' ').trim(), max);
    }

    /** `更新于 HH:MM` from the cached `/updates` stamp; '' when it never ran. */
    function updateStampText(checkedAt) {
      const at = typeof checkedAt === 'string' ? Date.parse(checkedAt) : checkedAt;
      if (!Number.isFinite(at) || at <= 0) return '';
      return `更新于 ${timeOf(at)}`;
    }

    function approvalStatusClass(status) {
      if (status === 'pending') return ' is-running';
      if (status === 'denied' || status === 'expired') return ' is-failed';
      return '';
    }

    function expiryText(approval) {
      if (approval.status !== 'pending') return '';
      if (!Number.isFinite(approval.expiresAt)) return '';
      return approval.expiresAt <= Date.now() ? '已过期' : `${futureText(approval.expiresAt)}到期`;
    }

    function TaskCard({ task, busy, confirmDelete, onStart, onStop, onSettle, onReopen, onDelete, onOpenWorker }) {
      const running = task.stage === 'in_progress';
      const startable = !running && String(task.description ?? '').trim().length > 0;
      return h('div', { className: 'ah-task' },
        h('div', { className: 'ah-task-title' }, task.title || '（未命名任务）'),
        h('div', { className: 'ah-task-meta' },
          h('span', null, task.agent ?? '—'),
          h('span', null, clip(task.model || 'default', 26)),
          h('span', null, task.approval ?? 'ask'),
          task.worktreeId ? h('span', null, `工作树 ${clip(task.worktreeId, 10)}`) : null,
          task.workerId ? h('span', null, `工作智能体 ${clip(task.workerId, 10)}`) : null),
        task.error ? h('div', { className: 'ah-task-error' }, clip(task.error, 140)) : null,
        h('div', { className: 'ah-task-actions' },
          running
            ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy, onClick: () => onStop(task) }, '停止')
            : task.stage === 'completed'
              ? null
              : h('button', {
                type: 'button',
                className: 'ah-btn ah-btn-primary',
                disabled: busy || !startable,
                title: startable ? '启动任务' : '先补充任务描述再启动',
                onClick: () => onStart(task),
              }, '启动'),
          running || task.stage === 'review'
            ? h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => onSettle(task) }, '结算')
            : null,
          task.stage === 'completed'
            ? h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => onReopen(task) }, '重新打开')
            : null,
          !running
            ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy, onClick: () => onDelete(task) }, confirmDelete === task.id ? '确认删除' : '删除')
            : null,
          task.workerId
            ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: () => onOpenWorker(task.workerId) }, '打开工作智能体')
            : null));
    }

    function TaskBoard({ overview, onOpenWorker }) {
      const data = overview.data;
      const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
      const agents = useMemo(
        () => (data?.agents ?? []).filter((item) => item.installed && item.team),
        [data?.agents],
      );
      const activeWorktrees = useMemo(
        () => (data?.worktrees ?? []).filter((item) => item.status === 'active'),
        [data?.worktrees],
      );
      const [draft, setDraft] = useState({ title: '', description: '', agent: '', approval: 'ask', worktreeId: '' });
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [confirmDelete, setConfirmDelete] = useState(null);

      const act = useCallback(async (key, runner) => {
        setBusy(key);
        setError('');
        try {
          await runner();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      }, []);

      const create = () => act('create', async () => {
        const title = draft.title.trim();
        if (!title) return;
        setNotice(null);
        const body = { title, approval: draft.approval };
        if (draft.description.trim()) body.description = draft.description.trim();
        if (draft.agent) body.agent = draft.agent;
        if (draft.worktreeId) body.worktreeId = draft.worktreeId;
        await api('/tasks', { method: 'POST', body });
        setDraft((previous) => ({ ...previous, title: '', description: '' }));
        await overview.reload();
      });

      const start = (task) => act(`start:${task.id}`, async () => {
        setNotice(null);
        const answer = await api('/tasks/start', { method: 'POST', body: { id: task.id, wait: false } });
        if (answer?.pendingApproval) {
          setNotice({
            title: `「${clip(task.title, 40)}」需要审批`,
            detail: `${answer.pendingApproval.summary ?? '完全访问任务'} · 在下方“审批”里批准后，再点一次启动。`,
            id: answer.pendingApproval.id,
          });
        }
        await overview.reload();
      });

      const stop = (task) => act(`stop:${task.id}`, async () => {
        await api('/tasks/stop', { method: 'POST', body: { id: task.id } });
        await overview.reload();
      });

      const settle = (task) => act(`settle:${task.id}`, async () => {
        await api('/tasks/settle', { method: 'POST', body: { id: task.id } });
        await overview.reload();
      });

      const reopen = (task) => act(`reopen:${task.id}`, async () => {
        await api('/tasks/reopen', { method: 'POST', body: { id: task.id } });
        await overview.reload();
      });

      // Deleting is two clicks: the first arms the card, the second removes it.
      const remove = (task) => {
        if (confirmDelete !== task.id) {
          setConfirmDelete(task.id);
          setTimeout(() => setConfirmDelete((current) => (current === task.id ? null : current)), 4000);
          return;
        }
        void act(`delete:${task.id}`, async () => {
          await api('/tasks', { method: 'DELETE', body: { id: task.id } });
          setConfirmDelete(null);
          await overview.reload();
        });
      };

      const columns = TASK_STAGES.map((stage) => ({
        ...stage,
        items: tasks.filter((task) => task.stage === stage.id),
      }));
      // Approval modes follow the capability matrix of the agent the task names.
      const draftAgent = agents.find((item) => item.id === draft.agent) ?? null;
      const approvalOptions = approvalOptionsFor(draftAgent);
      const approvalNote = approvalNoteFor(draftAgent);

      return h('section', { className: 'ah-card' },
        h('div', { className: 'ah-card-head' },
          h('h3', null, '任务看板'),
          h('span', null, `${tasks.length} 个任务`)),
        h('div', { className: 'ah-task-form' },
          h('input', {
            className: 'ah-input',
            value: draft.title,
            placeholder: '任务标题',
            maxLength: 200,
            'aria-label': '任务标题',
            onChange: (event) => setDraft((previous) => ({ ...previous, title: event.target.value })),
          }),
          h('input', {
            className: 'ah-input',
            value: draft.description,
            placeholder: '描述（作为 Worker 提示词，启动前必须填写）',
            'aria-label': '任务描述',
            onChange: (event) => setDraft((previous) => ({ ...previous, description: event.target.value })),
          }),
          h('select', {
            className: 'ah-select',
            value: draft.agent,
            'aria-label': '任务智能体',
            onChange: (event) => setDraft((previous) => ({ ...previous, agent: event.target.value })),
          },
          h('option', { value: '' }, '默认智能体'),
          agents.map((item) => h('option', { key: item.id, value: item.id }, item.name))),
          h('select', {
            className: 'ah-select',
            value: draft.approval,
            'aria-label': '任务权限模式',
            onChange: (event) => setDraft((previous) => ({ ...previous, approval: event.target.value })),
          }, approvalOptions.map((item) => h('option', {
            key: item.id,
            value: item.id,
            disabled: !item.enabled,
          }, item.label))),
          approvalNote ? h('p', { className: 'ah-note ah-field-note' }, approvalNote) : null,
          h('select', {
            className: 'ah-select',
            value: draft.worktreeId,
            'aria-label': '任务工作树',
            onChange: (event) => setDraft((previous) => ({ ...previous, worktreeId: event.target.value })),
          },
          h('option', { value: '' }, '共享 checkout'),
          activeWorktrees.map((item) => h('option', { key: item.id, value: item.id }, clip(item.branch, 32)))),
          h('button', {
            type: 'button',
            className: 'ah-btn ah-btn-primary',
            disabled: busy === 'create' || !draft.title.trim(),
            onClick: () => void create(),
          }, busy === 'create' ? '创建中…' : '创建任务')),
        notice ? h('div', { className: 'ah-notice' },
          h('div', null,
            h('b', null, notice.title),
            h('small', null, notice.detail)),
          h('button', { type: 'button', className: 'ah-icon-btn', onClick: () => setNotice(null), 'aria-label': '关闭提示' }, icons.close)) : null,
        errorBox(error),
        h('div', { className: 'ah-board' }, columns.map((column) => h('div', { className: 'ah-board-col', key: column.id },
          h('div', { className: 'ah-board-head' },
            h('strong', null, column.label),
            h('span', null, String(column.items.length))),
          column.items.length === 0
            ? h('div', { className: 'ah-board-empty' }, overview.loading ? '读取中…' : '暂无')
            : column.items.slice(0, 40).map((task) => h(TaskCard, {
              key: task.id,
              task,
              busy: busy.endsWith(task.id),
              confirmDelete,
              onStart: start,
              onStop: stop,
              onSettle: settle,
              onReopen: reopen,
              onDelete: remove,
              onOpenWorker: (id) => onOpenWorker(id),
            }))))));
    }

    /* ------------------------------------------- project board (P6 §5) */

    const BOARD_STAGES = [
      { id: 'pending', label: '待处理', empty: '想法等待开始' },
      { id: 'in_progress', label: '进行中', empty: '工作在这里发生' },
      { id: 'review', label: '待审查', empty: '等你反馈' },
      { id: 'completed', label: '已结算', empty: '已结算完成' },
    ];

    /** Last path segment of the workspace or task cwd, for the card meta line. */
    function baseName(value) {
      const text = String(value ?? '').replace(/[\\/]+$/, '');
      if (!text) return '';
      const parts = text.split(/[\\/]/);
      return parts[parts.length - 1] || text;
    }

    /** A run is live only while the newest one is still running. */
    function boardLiveRun(task) {
      const runs = Array.isArray(task?.runs) ? task.runs : [];
      return runs.length > 0 && runs[runs.length - 1]?.status === 'running';
    }

    const githubPullStates = { open: '开放', draft: '草稿', closed: '已关闭', merged: '已合并' };

    function BoardGithubLink({ source, pull = false }) {
      if (!Number.isSafeInteger(source?.number) || !/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+$/.test(source.url)
        || !source.url.endsWith(`/${pull ? 'pull' : 'issues'}/${source.number}`)) return null;
      return h('a', { className: 'ah-board-issue-link', href: source.url, target: '_blank', rel: 'noopener noreferrer',
        title: source.title, 'aria-label': `GitHub ${pull ? 'PR' : 'Issue'} #${source.number}` },
        pull ? icons.pullRequest : icons.issue, `${pull ? 'PR ' : ''}#${source.number}`,
        (pull || source.state === 'closed') && Object.hasOwn(githubPullStates, source.state)
          ? h('span', { className: 'ah-board-pull-state' }, githubPullStates[source.state]) : null);
    }

    function BoardGithubLinks({ task }) {
      if (!task.githubIssue && !task.githubPullRequest) return null;
      return h('div', { className: 'ah-board-links' }, h(BoardGithubLink, { source: task.githubIssue }),
        h(BoardGithubLink, { source: task.githubPullRequest, pull: true }));
    }

    function BoardCard({ task, agent, worktree, workspace, selected, busy, onSelect, onStart }) {
      const live = boardLiveRun(task);
      const startable = task.stage === 'pending' || (task.stage === 'in_progress' && !live);
      return h('article', { className: `ah-board-card${selected ? ' is-selected' : ''}` },
        h('button', {
          type: 'button',
          className: 'ah-board-card-open',
          'aria-label': `打开任务：${task.title || task.id}`,
          'aria-current': selected ? 'true' : undefined,
          onClick: () => onSelect(task.id),
        },
        h('strong', null, task.title || '（未命名任务）'),
        task.description ? h('span', { className: 'ah-board-card-desc' }, clip(task.description, 240)) : null,
        h('span', { className: 'ah-board-card-meta' },
          agentAvatar(agent, 'is-sm'),
          h('span', { className: 'ah-board-card-agent' }, agent?.name ?? task.agent ?? 'CLI'),
          workspace ? h('span', { className: 'ah-board-card-ws' }, workspace) : null,
          task.worktreeId
            ? h('span', {
              className: 'ah-board-chip ah-board-chip-worktree',
              title: `工作树 ${worktree?.branch ?? task.worktreeId}`,
            }, clip(worktree?.branch ?? task.worktreeId, 20))
            : null,
          live ? h('span', { className: 'ah-board-running', title: '智能体工作中', 'aria-label': '智能体工作中' }) : null)),
        h(BoardGithubLinks, { task }),
        task.error ? h('div', { className: 'ah-board-card-error' }, clip(task.error, 140)) : null,
        startable
          ? h('button', {
            type: 'button',
            className: 'ah-board-card-start',
            disabled: busy,
            'aria-label': `${task.stage === 'pending' ? '启动' : '重试'}任务：${task.title || task.id}`,
            onClick: () => onStart(task),
          }, icons.play, task.stage === 'pending' ? '启动' : '重试')
          : null);
    }

    function BoardReplyQueue({ task, busy, working, onQueue }) {
      const [edit, setEdit] = useState(null);
      const dragging = useRef(null);
      const [dropTarget, setDropTarget] = useState(null);
      const queue = Array.isArray(task.queue) ? task.queue : [];
      if (!queue.length || !onQueue) return null;
      const hold = task.queueHold;
      const note = {
        stopped: '任务已停止，队列已暂停。', failed: '上次运行失败，队列已暂停。', restart: '应用已重启，继续后将发送待处理回复。',
        approval: '完全访问任务的回复需逐条审批。', unsettled: '任务结束后将继续发送。', settled: '重新打开任务后可继续队列。',
        unavailable: '当前工作智能体不可用。', uncertain: '有一条回复的送达状态待确认。请核对对话后再移除该条。',
      }[hold];
      const canResume = hold && !working && task.stage !== 'completed' && hold !== 'uncertain';
      const approval = hold === 'approval' || task.approval === 'full';
      const priorityId = task.queuePriority?.id;
      const changeOrder = queue.length > 1 && !busy && !task.queueEditing && !task.queueClaim && !priorityId;
      const move = (from, to) => {
        if (!changeOrder || from < 0 || to < 0 || from === to || to >= queue.length) return;
        const ids = queue.map(entry => entry.id);
        const [id] = ids.splice(from, 1);
        ids.splice(to, 0, id);
        void onQueue(task, 'reorder', undefined, ids);
      };
      const clearDrag = () => { dragging.current = null; setDropTarget(null); };
      const begin = async entry => {
        if (await onQueue(task, 'edit', entry.id)) setEdit({ id: entry.id, prompt: entry.prompt });
      };
      const finish = async (action, entryId, prompt) => {
        if (await onQueue(task, action, entryId, prompt)) setEdit(null);
      };
      return h('div', { className: 'ah-board-queue', role: 'group', 'aria-label': '回复队列' },
        h('div', { className: 'ah-board-queue-head' }, h('span', null, '回复队列'), h('span', null, `${queue.length} 条`)),
        h('ol', { className: 'ah-board-queue-list' }, queue.map((entry, index) => {
          const claimed = task.queueClaim === entry.id;
          if (edit?.id === entry.id) return h('li', { className: 'ah-board-queue-entry is-editing', key: entry.id },
            h('textarea', { className: 'ah-textarea', 'aria-label': '排队回复内容', autoFocus: true, maxLength: 20000,
              readOnly: busy, value: edit.prompt,
              onChange: event => setEdit({ id: entry.id, prompt: event.target.value }),
              onKeyDown: event => {
                if (busy || isImeKey(event.nativeEvent ?? event)) return;
                if (event.key === 'Escape') {
                  event.preventDefault();
                  void finish('cancel-edit', entry.id);
                } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && edit.prompt.trim()) {
                  event.preventDefault();
                  void finish('save-edit', entry.id, edit.prompt.trim());
                }
              },
            }), h('div', { className: 'ah-board-queue-edit-actions' },
              h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => void finish('cancel-edit', entry.id) }, '取消编辑'),
              h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: busy || !edit.prompt.trim(),
                onClick: () => void finish('save-edit', entry.id, edit.prompt.trim()) }, '保存回复')));
          return h('li', { className: `ah-board-queue-entry${dropTarget === entry.id ? ' is-drop-target' : ''}`, key: entry.id,
            onDragOver: event => {
              if (!changeOrder || !dragging.current || dragging.current === entry.id) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setDropTarget(entry.id);
            },
            onDrop: event => {
              if (!dragging.current || !changeOrder) return;
              event.preventDefault();
              move(queue.findIndex(row => row.id === dragging.current), index);
              clearDrag();
            },
          },
            h('span', { title: entry.prompt, draggable: changeOrder,
              onDragStart: event => {
                if (!changeOrder) return;
                dragging.current = entry.id;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', entry.id);
              }, onDragEnd: clearDrag,
            }, clip(entry.prompt, 320), claimed || priorityId === entry.id ? h('span', {
              className: 'ah-muted', style: { display: 'block' },
            }, priorityId === entry.id ? '正在准备优先发送' : hold === 'uncertain' ? '送达待核对' : '等待送达确认') : null),
            h('div', { className: 'ah-board-queue-actions' },
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '上移排队回复', title: '上移排队回复',
              disabled: !changeOrder || index === 0, onClick: () => move(index, index - 1) }, icons.up),
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '下移排队回复', title: '下移排队回复',
              disabled: !changeOrder || index === queue.length - 1, onClick: () => move(index, index + 1) }, icons.down),
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '立即发送', title: '优先发送，必要时停止当前回合',
              disabled: busy || Boolean(task.queueClaim || priorityId || task.queueEditing) || task.stage === 'completed',
              onClick: () => void onQueue(task, 'now', entry.id) }, icons.sendNow),
            working && task.queueEditing !== entry.id ? h('button', { type: 'button', className: 'ah-icon-btn',
              'aria-label': '插话此回复', title: '插话此回复', disabled: busy || claimed || Boolean(priorityId) || hold === 'uncertain',
              onClick: () => void onQueue(task, 'steer', entry.id) }, icons.play) : null,
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '编辑排队回复', title: '编辑排队回复',
              disabled: busy || claimed || priorityId === entry.id || Boolean(task.queueEditing && task.queueEditing !== entry.id),
              onClick: () => void begin(entry) }, icons.editPrompt),
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '移除排队回复', title: '移除排队回复',
              disabled: busy || priorityId === entry.id || (claimed && hold !== 'uncertain'), onClick: () => void onQueue(task, 'remove', entry.id) }, icons.close)));
        })),
        task.queueEditing ? h('p', { className: 'ah-board-queue-note' }, '正在编辑的回复保存或取消后才会发送。') : null,
        note ? h('p', { className: 'ah-board-queue-note' }, note) : null,
        canResume ? h('button', { type: 'button', className: 'ah-btn', disabled: busy || Boolean(priorityId),
          onClick: () => onQueue(task, approval ? 'send' : 'resume', queue[0].id),
        }, approval ? '发送下一条' : '继续队列') : null);
    }

    function BoardDetail({ task, agent, worker: overviewWorker, worktree, workspace, busy, confirmDelete, notice, editRef, onEdit, pullRef, onLinkPull, createPullRef, onCreatePull, viewPullRef, onViewPull, onClose, onStart, onStop, onSettle, onReopen, onDelete, draft = '', onDraft, onReply, onQueue, onSteer }) {
      const [storedWorker, setStoredWorker] = useState(null);
      useEffect(() => {
        if (overviewWorker || !task.workerId) return undefined;
        const controller = new AbortController();
        void api(`/workers/read?id=${encodeURIComponent(task.workerId)}`, { signal: controller.signal }).then(answer => {
          if (!controller.signal.aborted) setStoredWorker(answer.worker ?? null);
        }).catch(() => {});
        return () => controller.abort();
      }, [overviewWorker, task.workerId, task.updatedAt]);
      const worker = overviewWorker ?? (storedWorker?.id === task.workerId ? storedWorker : null);
      const runs = Array.isArray(task.runs) ? task.runs : [];
      const live = boardLiveRun(task);
      const workerBusy = ['running', 'parked'].includes(worker?.status);
      const working = live || workerBusy;
      const replyAvailable = task.stage !== 'completed' && (task.stage === 'pending' || working || Boolean(worker?.sessionId));
      const enqueue = working || Boolean(task.queue?.length);
      const stage = BOARD_STAGES.find((item) => item.id === task.stage);
      const primary = task.stage === 'completed'
        ? h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => onReopen(task) }, '重新打开')
        : task.stage === 'review'
          ? h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: busy, onClick: () => onSettle(task) }, icons.check, '结算')
          : live
            ? h('span', { className: 'ah-board-detail-working' }, h('span', { className: 'ah-board-running' }), '智能体工作中')
            : h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: busy, onClick: () => onStart(task) },
              icons.play, task.stage === 'pending' ? '启动任务' : '重试任务');
      const turns = worker && Array.isArray(worker.transcript) ? worker.transcript.slice(-10) : [];
      return h('aside', { className: 'ah-board-detail', 'aria-label': '任务详情' },
        h('div', { className: 'ah-board-detail-toolbar' },
          h('span', { className: 'ah-board-detail-stage', 'data-stage': task.stage },
            h('span', { className: 'ah-board-stage-dot' }),
            stage?.label ?? task.stage),
          h('span', { className: 'ah-board-detail-tools' },
            onViewPull && task.githubPullRequest ? h('button', { type: 'button', className: 'ah-icon-btn', ref: viewPullRef,
              onClick: () => onViewPull(task), 'aria-label': '查看 Pull Request', title: '查看 Pull Request', 'aria-haspopup': 'dialog' }, icons.changes) : null,
            onCreatePull && !task.githubPullRequest ? h('button', { type: 'button', className: 'ah-icon-btn', ref: createPullRef, disabled: busy,
              onClick: () => onCreatePull(task), 'aria-label': '创建 Pull Request', title: '创建 Pull Request', 'aria-haspopup': 'dialog' }, icons.upload) : null,
            onLinkPull ? h('button', { type: 'button', className: 'ah-icon-btn', ref: pullRef, disabled: busy,
              onClick: () => onLinkPull(task), 'aria-label': '关联 Pull Request', title: '关联 Pull Request', 'aria-haspopup': 'dialog' }, icons.pullRequest) : null,
            h('button', { type: 'button', className: 'ah-icon-btn', ref: editRef, disabled: busy || working,
              onClick: () => onEdit?.(task), 'aria-label': '编辑任务详情', title: '编辑任务详情' }, icons.editPrompt),
            h('button', { type: 'button', className: 'ah-icon-btn', onClick: onClose, 'aria-label': '关闭任务详情' }, icons.close))),
        h('h2', { className: 'ah-board-detail-title' }, task.title || '（未命名任务）'),
        h('div', { className: 'ah-board-detail-meta' },
          agentAvatar(agent, 'is-sm'),
          h('span', null, agent?.name ?? task.agent ?? 'CLI'),
          h('span', null, clip(task.model || 'default', 30)),
          h('span', { className: 'ah-board-chip' }, task.approval ?? 'ask'),
          h('span', { className: 'ah-board-chip ah-board-chip-worktree' }, task.worktreeId
            ? `工作树 · ${clip(worktree?.branch ?? task.worktreeId, 22)}`
            : '共享 checkout'),
          workspace ? h('span', { className: 'ah-board-chip' }, workspace) : null),
        h(BoardGithubLinks, { task }),
        task.description ? h('p', { className: 'ah-board-detail-desc' }, task.description) : null,
        h('div', { className: 'ah-board-detail-actions' },
          primary,
          live ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy, onClick: () => onStop(task) }, '停止') : null,
          h('button', {
            type: 'button',
            className: 'ah-btn ah-btn-ghost',
            disabled: busy,
            onClick: () => onDelete(task),
          }, confirmDelete ? '确认删除' : '删除')),
        notice ? h('div', { className: 'ah-board-detail-notice' },
          h('b', null, notice.title),
          h('small', null, notice.detail)) : null,
        h('div', { className: 'ah-board-detail-section' },
          h('div', { className: 'ah-board-detail-label' }, '运行记录'),
          runs.length === 0
            ? h('div', { className: 'ah-board-detail-empty' }, '还没有运行记录')
            : runs.slice().reverse().slice(0, 6).map((run, index) => h('div', { className: 'ah-board-run', key: `${task.id}-run-${index}` },
              h('div', { className: 'ah-board-run-head' },
                h('span', { className: `ah-board-run-state ${statusClass(run)}` }, statusText(run)),
                run.startedAt ? h('span', null, relativeTime(run.startedAt)) : null,
                run.workerId ? h('span', null, `工作智能体 ${clip(run.workerId, 12)}`) : null),
              run.outputPreview ? h('pre', { className: 'ah-board-run-out' }, clip(run.outputPreview, 600)) : null,
              run.error ? h('div', { className: 'ah-board-card-error' }, clip(run.error, 200)) : null))),
        h('div', { className: 'ah-board-detail-section' },
          h('div', { className: 'ah-board-detail-label' }, '工作智能体对话'),
          worker
            ? h('div', { className: 'ah-board-detail-turns' },
              h('div', { className: 'ah-board-run-head' },
                h('span', null, `${worker.name || '工作智能体'} · ${clip(worker.model || 'default', 26)}`),
                h('span', { className: `ah-board-run-state ${workerStatusClass(worker)}` }, workerStatusText(worker))),
              turns.length === 0 ? h('div', { className: 'ah-board-detail-empty' }, '还没有回合') : null,
              turns.map((turn, index) => h('div', {
                className: `ah-board-turn${turn.role === 'assistant' ? ' is-assistant' : ''}`,
                key: `${worker.id}-turn-${index}`,
              },
              h('b', null, turn.role === 'user' ? '你' : (worker.name || '工作智能体')),
              h('p', null, clip(turn.text, 1200)))),
              worker.liveOutput ? h('pre', { className: 'ah-board-live' }, clip(worker.liveOutput, 800)) : null)
            : h('div', { className: 'ah-board-detail-empty' }, '还没有常驻工作智能体 · 启动任务后会创建'),
          h(BoardReplyQueue, { task, busy, working, onQueue }),
          replyAvailable && onReply ? h('form', {
            className: 'ah-board-reply', onSubmit: event => {
              event.preventDefault();
              if (!busy && draft.trim()) onReply(task, draft.trim(), enqueue);
            },
          }, h(BoardDescription, {
            label: '任务回复', value: draft, onChange: value => onDraft(task.id, value),
            source: `/tasks/files?taskId=${encodeURIComponent(task.id)}`,
            placeholder: enqueue ? '任务空闲后依序发送…' : task.stage === 'pending' ? '发送回复将启动任务' : '继续向工作智能体提问…',
            readOnly: busy, maxLength: 20000,
          }), h('div', { className: 'ah-board-reply-actions' },
            working && onSteer ? h('button', { type: 'button', className: 'ah-btn', title: '送入当前回合', disabled: busy || !draft.trim(),
              onClick: () => onSteer(task, draft.trim()) }, icons.play, '插话') : null,
            h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: busy || !draft.trim() }, enqueue ? '加入队列' : '发送回复'))) : null));
    }

    let boardMentionId = 0;

    function boardMentionToken({ value, selectionStart: caret, selectionEnd }) {
      if (caret !== selectionEnd || typeof caret !== 'number') return null;
      const raw = /(?:^|[\s([{])(@(?:["\u201C](?:[^"\u201C\u201D\\\r\n]|\\.)*|[^\s"\u201C\u201D@()[\]{},;]*))$/.exec(value.slice(0, caret))?.[1];
      if (!raw) return null;
      const start = caret - raw.length;
      let end = caret;
      let query = raw.slice(1);
      if (/^["\u201C]/.test(query)) {
        query = query.slice(1);
        try { query = JSON.parse('"' + query + '"'); } catch { /* partial escape */ }
        const tail = /^(?:[^"\u201C\u201D\\\r\n]|\\.)*["\u201D]?/.exec(value.slice(caret));
        end += tail?.[0].length ?? 0;
      } else end += /^[^\s"\u201C\u201D@()[\]{},;]*/.exec(value.slice(caret))[0].length;
      return query.length <= 256 ? { start, end, query } : null;
    }

    function BoardDescription({ value, readOnly, source, onChange, label = '描述', placeholder = '描述就是工作智能体的提示词；启动前必须填写。', maxLength }) {
      const input = useRef(null);
      const listRef = useRef(null);
      const id = useRef('');
      if (!id.current) id.current = `ah-board-mentions-${++boardMentionId}`;
      const composing = useRef(false);
      const dismissed = useRef(null);
      const restoreCaret = useRef(null);
      const [token, setToken] = useState(null);
      const [lookup, setLookup] = useState(null);
      const [active, setActive] = useState(0);
      const path = source && token && !readOnly ? `${source}&q=${encodeURIComponent(token.query)}` : '';
      const ready = Boolean(path && lookup?.path === path);
      const files = ready ? lookup.files : [];
      const optionId = index => `${id.current}-${index}`;
      useEffect(() => {
        if (!path) return undefined;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
          try {
            const result = await api(path, { signal: controller.signal });
            if (!controller.signal.aborted) setLookup({ path, files: Array.isArray(result.files) ? result.files : [], error: '' });
          } catch (failure) {
            if (!controller.signal.aborted) setLookup({ path, files: [], error: messageOf(failure) });
          }
        }, 110);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [path]);
      useLayout(() => {
        const caret = restoreCaret.current;
        if (caret === null) return;
        restoreCaret.current = null;
        input.current?.setSelectionRange(caret, caret);
      }, [value, path]);

      const refresh = (target) => {
        const next = !composing.current && dismissed.current !== target.value ? boardMentionToken(target) : null;
        if (next?.query !== token?.query) setActive(0);
        setToken(next);
      };
      const choose = (file) => {
        const node = input.current;
        const current = node && boardMentionToken(node);
        if (!file || !current || current.query !== token?.query) return;
        const relative = file.isDir ? `${file.path}/` : file.path;
        const reference = '@' + (/^[\p{L}\p{N}_./-]+$/u.test(relative) ? relative : JSON.stringify(relative));
        const suffix = node.value.slice(current.end);
        const insertion = /^\s/.test(suffix) ? reference : reference + ' ';
        const next = node.value.slice(0, current.start) + insertion + suffix;
        if (maxLength && next.length > maxLength) return;
        dismissed.current = next;
        restoreCaret.current = current.start + reference.length + 1;
        setToken(null);
        onChange(next);
      };
      const onKey = event => {
        if (!path || composing.current || isImeKey(event.nativeEvent ?? event) || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
        const key = event.key;
        if (key === 'Escape') {
          dismissed.current = event.currentTarget.value;
          setToken(null);
        } else if (key === 'ArrowUp' || key === 'ArrowDown') {
          if (files.length) {
            const next = (active + (key === 'ArrowDown' ? 1 : -1) + files.length) % files.length;
            setActive(next);
            listRef.current?.children?.[next]?.scrollIntoView?.({ block: 'nearest' });
          }
        } else if (key === 'Tab' || key === 'Enter') {
          if (key === 'Tab' && ready && !files.length) return;
          if (files.length) choose(files[active] ?? files[0]);
        } else return;
        event.preventDefault();
        event.stopPropagation();
      };

      return h('div', { className: 'ah-board-field' },
        h('label', { htmlFor: `${id.current}-input` }, label),
        h('textarea', {
          id: `${id.current}-input`, className: 'ah-textarea', ref: input, value,
          readOnly, placeholder, maxLength,
          'aria-description': source ? '输入 @ 搜索项目文件。' : undefined,
          ...(path ? { role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': true, 'aria-controls': id.current,
            'aria-activedescendant': files.length ? optionId(files[active] ? active : 0) : undefined } : {}),
          onChange: event => { dismissed.current = null; onChange(event.currentTarget.value); refresh(event.currentTarget); },
          onFocus: event => refresh(event.currentTarget), onClick: event => refresh(event.currentTarget), onKeyUp: event => refresh(event.currentTarget),
          onBlur: () => setToken(null), onKeyDown: onKey,
          onCompositionStart: () => { composing.current = true; setToken(null); },
          onCompositionEnd: event => { composing.current = false; refresh(event.currentTarget); },
        }),
        path ? h('div', { className: 'ah-board-mention-menu' },
          h('div', { className: 'ah-board-mentions', id: id.current, ref: listRef, role: 'listbox', 'aria-label': '项目文件', 'aria-busy': !ready },
            files.map((file, index) => h('button', {
              key: file.path, id: optionId(index), type: 'button', role: 'option', tabIndex: -1, title: file.path,
              className: 'ah-board-mention-row', 'data-file-path': file.path,
              'aria-selected': index === (files[active] ? active : 0),
              onMouseDown: event => event.preventDefault(), onClick: () => choose(file),
            }, file.isDir ? icons.folder : icons.changes,
            h('span', null, file.isDir ? `${file.name}/` : file.name, file.path !== file.name ? h('small', null, file.path) : null)))),
          !files.length ? h('p', { className: 'ah-board-mention-status', role: 'status' }, !ready ? '正在搜索…' : lookup.error || '没有匹配的项目文件。') : null) : null);
    }

    function BoardDialog({ draft, busy, error, selectable, catalogData, activeWorktrees, workspace, project, descriptionSource, onChange, onCreate, onClose, onPicker, onRefresh, editing = false }) {
      // One shared picker (spec §3.4): agent + model + effort in one row.
      const [picker, setPicker] = useState(null);
      const agents = Array.isArray(catalogData?.agents)
        ? catalogData.agents
        : (Array.isArray(selectable) ? selectable : []);
      const pickerData = catalogData ?? { agents };
      const currentAgent = agents.find((item) => item.id === draft.agent) ?? null;
      const catalog = buildModelCatalog(pickerData);
      const providerLabel = providerNameOf(catalog, draft.providerId);
      const modelLabel = modelNameOf(catalog, draft.agent, draft.model, draft.providerId);
      const agentLabel = currentAgent?.name ?? '默认智能体';
      const pickLabel = providerLabel
        ? [agentLabel, providerLabel, modelLabel].filter(Boolean).join(' · ')
        : `${agentLabel} · ${modelLabel}`;
      // 计划模式 / 完全访问 only exist in the matrix; a refusal is a disabled
      // option with a Chinese note, never a fake choice.
      const approvalOptions = approvalOptionsFor(currentAgent);
      const approvalNote = approvalNoteFor(currentAgent);
      // The parent board keeps Escape from closing the dialog under the picker.
      const showPicker = (seed) => { setPicker(seed); onPicker?.(true); };
      const hidePicker = () => { setPicker(null); onPicker?.(false); };
      const title = editing ? '编辑任务详情' : '添加任务';
      const canClose = !editing || !busy;
      const submitLabel = editing ? (busy ? '保存中…' : '保存详情') : (busy ? '添加中…' : '添加任务');

      return h('div', {
        className: 'ah-board-dialog-wrap',
        onMouseDown: (event) => { if (canClose && event.target === event.currentTarget) onClose(); },
      },
      h('form', {
        className: 'ah-board-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
        onSubmit: (event) => { event.preventDefault(); onCreate(); },
      },
      h('div', { className: 'ah-board-dialog-head' },
        h('h2', null, title),
        h('button', { type: 'button', className: 'ah-icon-btn', disabled: !canClose, onClick: onClose, 'aria-label': editing ? '关闭编辑任务详情' : '关闭添加任务' }, icons.close)),
      project ? h('div', { className: 'ah-board-project-target', role: 'group', 'aria-label': '任务所属项目' }, project.name, h('small', null, project.path)) : null,
      h('label', { className: 'ah-board-field' },
        h('span', null, '标题'),
        h('input', {
          className: 'ah-input',
          value: draft.title,
          autoFocus: editing,
          readOnly: editing && busy,
          maxLength: 200,
          placeholder: '让智能体做什么？',
          onChange: (event) => onChange({ title: event.target.value }),
        })),
      h(BoardDescription, { value: draft.description, readOnly: editing && busy, source: descriptionSource,
        onChange: description => onChange({ description }) }),
      editing ? null : h('div', { className: 'ah-board-field' },
        h('span', null, '智能体'),
        h('button', {
          type: 'button',
          className: 'ah-pick ah-pick-button ah-board-agent-pick',
          'aria-haspopup': 'dialog',
          'aria-label': '智能体与模型',
          onClick: () => showPicker({
            agent: draft.agent ?? '',
            providerId: draft.providerId ?? null,
            model: draft.model ?? 'default',
            effort: draft.effort ?? null,
          }),
        },
        agentAvatar(currentAgent),
        h('span', { className: 'ah-pick-label' }, pickLabel),
        h('span', { className: 'ah-chevron' }, icons.chevron))),
      editing ? null : h('label', { className: 'ah-board-field' },
        h('span', null, '审批'),
        h('select', {
          className: 'ah-select',
          value: draft.approval,
          onChange: (event) => onChange({ approval: event.target.value }),
        }, approvalOptions.map((item) => h('option', {
          key: item.id,
          value: item.id,
          disabled: !item.enabled,
        }, item.label))),
        approvalNote ? h('small', { className: 'ah-field-note' }, approvalNote) : null),
      editing ? null : h('label', { className: 'ah-board-field' },
        h('span', null, '工作树'),
        h('select', {
          className: 'ah-select',
          value: draft.worktreeId,
          onChange: (event) => onChange({ worktreeId: event.target.value }),
        },
        h('option', { value: '' }, workspace ? `共享 checkout · ${workspace}` : '共享 checkout'),
        activeWorktrees.map((item) => h('option', { key: item.id, value: item.id }, clip(item.branch ?? item.id, 40))))),
      errorBox(error),
      h('div', { className: 'ah-board-dialog-foot' },
        h('button', { type: 'button', className: 'ah-btn', disabled: !canClose, onClick: onClose }, '取消'),
        h('button', {
          type: 'submit',
          className: 'ah-btn ah-btn-primary',
          disabled: busy || !String(draft.title ?? '').trim(),
        }, submitLabel))),
      picker ? h(ModelPicker, {
        data: pickerData,
        initial: picker,
        runnableOnly: true,
        onSelect: (selection) => {
          onChange({
            agent: selection.agent,
            providerId: providerIdForSend(catalog, selection.agent, selection.providerId),
            model: selection.model,
            effort: selection.effort,
          });
          hidePicker();
        },
        onClose: hidePicker,
        onRefresh,
      }) : null);
    }

    /** Right-hand board drawer: one panel or the task detail at a time. */
    function BoardDrawer({ title, onClose, children }) {
      return h('aside', { className: 'ah-board-drawer', 'aria-label': title },
        h('div', { className: 'ah-board-drawer-head' },
          h('h2', null, title),
          h('button', { type: 'button', className: 'ah-icon-btn', onClick: onClose, 'aria-label': `关闭 ${title}` }, icons.close)),
        h('div', { className: 'ah-board-drawer-body' }, children));
    }

    /**
     * Persistent worker roster (PandaCode architect-panel): name, model, state,
     * turns and session id, with the transcript, live output, a follow-up box
     * and cancel. Everything reads the shared overview poll.
     */
    function WorkersPanel({ overview }) {
      const data = overview?.data ?? overview ?? null;
      const workers = Array.isArray(data?.workers) ? data.workers : [];
      const agents = Array.isArray(data?.agents) ? data.agents : [];
      // A worker dispatched through a provider (GLM/MiMo) names it in the row.
      const catalog = useMemo(() => buildModelCatalog(data), [data]);
      const [expanded, setExpanded] = useState('');
      const [drafts, setDrafts] = useState({});
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');

      const act = useCallback(async (key, runner) => {
        setBusy(key);
        setError('');
        try {
          await runner();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      }, []);

      const reload = useCallback(async () => {
        if (typeof overview?.reload === 'function') await overview.reload();
      }, [overview]);

      const followUp = (worker) => {
        const prompt = String(drafts[worker.id] ?? '').trim();
        if (!prompt) return;
        return act(`followup:${worker.id}`, async () => {
          await api('/workers/followup', { method: 'POST', body: { id: worker.id, prompt, wait: false } });
          setDrafts((previous) => ({ ...previous, [worker.id]: '' }));
          await reload();
        });
      };

      const cancel = (worker) => act(`cancel:${worker.id}`, async () => {
        await api('/workers/cancel', { method: 'POST', body: { id: worker.id } });
        await reload();
      });

      const checkpoint = (worker) => {
        const entry = worker?.checkpoint;
        const blocker = entry?.blocker;
        if (!entry || (!entry.summary && !entry.next && !blocker)) return null;
        return h('div', { className: 'ah-workers-checkpoint' },
          entry.summary ? h('span', null, clip(entry.summary, 200)) : null,
          entry.next ? h('small', null, `下一步 · ${clip(entry.next, 160)}`) : null,
          blocker ? h('small', { className: 'ah-workers-blocker' }, `受阻 · ${clip(blocker, 160)}`) : null);
      };

      const row = (worker) => {
        const agent = agents.find((item) => item.id === worker.agent) ?? null;
        const open = expanded === worker.id;
        const turns = Array.isArray(worker.transcript) ? worker.transcript.slice(-10) : [];
        return h('div', { className: 'ah-workers-row', key: worker.id },
          h('button', {
            type: 'button',
            className: 'ah-workers-head',
            'aria-expanded': open,
            onClick: () => setExpanded(open ? '' : worker.id),
          },
          agentAvatar(agent, 'is-sm'),
          h('div', { className: 'ah-workers-main' },
            h('strong', null, clip(worker.name || '工作智能体', 42)),
            h('small', null, [
              agent?.name ?? worker.agent ?? 'CLI',
              providerNameOf(catalog, worker.providerId),
              clip(modelNameOf(catalog, worker.agent, worker.model, worker.providerId) || 'default', 30),
            ].filter(Boolean).join(' · '))),
          h('span', { className: `ah-workers-state ${workerStatusClass(worker)}` }, workerStatusText(worker)),
          h('span', { className: 'ah-workers-meta' }, `${worker.turns ?? 0} 回合`),
          h('span', { className: 'ah-workers-meta' }, worker.sessionId ? `会话 ${clip(worker.sessionId, 10)}` : '无会话'),
          h('span', { className: `ah-chevron${open ? ' is-open' : ''}` }, icons.chevron)),
          open ? h('div', { className: 'ah-workers-body' },
            checkpoint(worker),
            h('div', { className: 'ah-workers-transcript' }, turns.length === 0
              ? h('div', { className: 'ah-board-detail-empty' }, '还没有回合')
              : turns.map((turn, index) => h('div', {
                className: `ah-workers-turn${turn.role === 'assistant' ? ' is-assistant' : ''}`,
                key: `${worker.id}-turn-${index}`,
              },
              h('b', null, turn.role === 'user' ? '你' : (worker.name || '工作智能体')),
              h('p', null, clip(turn.text, 1200))))),
            worker.liveOutput ? h('pre', { className: 'ah-workers-live' }, clip(worker.liveOutput, 800)) : null,
            h('div', { className: 'ah-workers-followup' },
              h('input', {
                className: 'ah-input',
                value: drafts[worker.id] ?? '',
                placeholder: '继续和这个工作智能体对话…',
                'aria-label': `继续对话 ${worker.name || '工作智能体'}`,
                onChange: (event) => setDrafts((previous) => ({ ...previous, [worker.id]: event.target.value })),
              }),
              h('button', {
                type: 'button',
                className: 'ah-btn ah-btn-primary',
                disabled: busy === `followup:${worker.id}` || !String(drafts[worker.id] ?? '').trim(),
                onClick: () => void followUp(worker),
              }, '发送')),
            h('div', { className: 'ah-workers-actions' },
              h('button', {
                type: 'button',
                className: 'ah-btn ah-btn-ghost',
                disabled: busy === `cancel:${worker.id}`,
                onClick: () => void cancel(worker),
              }, '取消工作智能体'),
              h('span', { title: worker.failover || undefined }, worker.error ? clip(worker.error, 160)
                : worker.failover ? clip(worker.failover, 160) : `审批 · ${worker.approval ?? 'ask'} · 更新于 ${relativeTime(worker.updatedAt)}`)))
          : null);
      };

      return h('section', { className: 'ah-card ah-workers-panel' },
        h('div', { className: 'ah-card-head' },
          h('h3', null, '工作智能体'),
          h('span', null, `${workers.length} 个工作智能体`)),
        errorBox(error),
        workers.length === 0
          ? h('div', { className: 'ah-empty' }, '还没有工作智能体')
          : h('div', { className: 'ah-workers-list' }, workers.map(row)),
        h('p', { className: 'ah-note' }, '常驻工作智能体会保留原生 CLI 会话；追问会接着同一次对话。'));
    }

    const BOARD_PROJECT_KEY = 'ah:board-project';
    const emptyBoardWorkspaces = () => null;
    const subscribeNoBoardWorkspaces = () => () => {};

    function BoardProjectPicker({ projects, selected, open, setOpen, onSelect, triggerRef }) {
      const rootRef = useRef(null);
      const [query, setQuery] = useState('');
      const close = () => { setOpen(false); triggerRef.current?.focus?.(); };
      useEffect(() => {
        if (!open) return undefined;
        const outside = event => { if (!rootRef.current?.contains(event.target)) setOpen(false); };
        document.addEventListener('mousedown', outside);
        return () => document.removeEventListener('mousedown', outside);
      }, [open, setOpen]);
      const wanted = query.trim().toLowerCase();
      const options = [{ key: '', name: '全部项目', path: '' }, ...projects]
        .filter(project => !wanted || `${project.name} ${project.path}`.toLowerCase().includes(wanted));
      const choose = project => { onSelect(project.key); close(); };
      return h('div', { className: 'ah-board-project', ref: rootRef },
        h('h1', { 'aria-label': selected?.name ?? '全部项目' }, h('button', {
          type: 'button', className: 'ah-board-project-trigger', ref: triggerRef, title: selected?.path,
          'aria-label': '筛选项目', 'aria-haspopup': 'dialog', 'aria-expanded': open,
          onClick: () => { setQuery(''); setOpen(!open); },
        }, h('span', null, selected?.name ?? '全部项目'), icons.down)),
        open ? h('form', {
          className: 'ah-board-project-menu', role: 'dialog', 'aria-label': '筛选项目',
          onSubmit: event => { event.preventDefault(); if (options[0]) choose(options[0]); },
        }, h('div', { className: 'ah-board-project-query' }, icons.search, h('input', {
          type: 'search', 'aria-label': '搜索项目', placeholder: '搜索项目…', autoFocus: true, value: query,
          onChange: event => setQuery(event.target.value),
        })), h('div', { className: 'ah-board-project-options' }, options.length ? options.map(project => h('button', {
          key: project.key, type: 'button', className: 'ah-board-project-option', title: project.path || undefined,
          'aria-pressed': (selected?.key ?? '') === project.key, onClick: () => choose(project),
        }, icons.folder, h('span', null, project.name, project.path ? h('small', null, project.path) : null),
        (selected?.key ?? '') === project.key ? icons.check : null)) : h('p', { className: 'ah-picker-empty' }, '没有匹配的项目。'))) : null);
    }

    const boardPullTabs = [['overview', '概览'], ['commits', '提交'], ['files', '文件']];
    const boardPullCheckLabels = { success: '通过', failure: '失败', pending: '进行中', skipped: '已跳过', neutral: '中性' };
    const boardPullReviewLabels = { approved: '已批准', changes_requested: '要求修改', review_required: '等待审查',
      commented: '审查评论', dismissed: '已撤销的审查', pending: '待提交的审查' };
    const boardPullMergeMethods = { squash: '压缩并合并', merge: '创建合并提交', rebase: '变基并合并' };

    function boardPullFilePatches(patch) {
      const paths = new Map();
      const decodePath = value => {
        if (!value.startsWith('"') || !value.endsWith('"')) return value;
        return value.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, encoded => {
          const bytes = encoded.match(/[0-7]{3}/g);
          return bytes ? new TextDecoder().decode(Uint8Array.from(bytes, byte => parseInt(byte, 8)))
            : ({ t: '\t', r: '\r', n: '\n', b: '\b', f: '\f', v: '\v', a: '\x07' }[encoded[1]] ?? encoded[1]);
        });
      };
      for (const section of patch.split(/^(?=diff --git )/m)) {
        const [header, ...metadata] = section.split(/^@@|^GIT binary patch/m, 1)[0].split('\n');
        if (!header.startsWith('diff --git ')) continue;
        const target = metadata.find(line => /^(rename to |copy to )/.test(line));
        const after = metadata.find(line => line.startsWith('+++ '));
        const before = metadata.find(line => line.startsWith('--- '));
        const headerTarget = header.match(/ ("(?:[^"\\]|\\.)*")$/)?.[1] ?? header.match(/ (b\/.*)$/)?.[1] ?? '';
        const path = target ? decodePath(target.replace(/^(rename to |copy to )/, ''))
          : after && after !== '+++ /dev/null' ? decodePath(after.slice(4).split('\t')[0]).slice(2)
            : before ? decodePath(before.slice(4).split('\t')[0]).slice(2) : decodePath(headerTarget).slice(2);
        if (path) paths.set(path, section);
      }
      return paths;
    }

    function BoardPullDate({ value }) {
      const date = new Date(value);
      return value && !Number.isNaN(date.getTime()) ? h('time', { dateTime: value }, date.toLocaleString('zh-CN')) : null;
    }

    function BoardPullMarkdown({ nodes, text, className = '' }) {
      if (!Array.isArray(nodes)) return h('div', { className: className },
        h('p', { className: 'ah-board-pull-plain' }, text));
      const inline = { strong: 'strong', emphasis: 'em', delete: 'del', paragraph: 'p', blockquote: 'blockquote' };
      const render = (node, key) => {
        const children = () => node.children?.map(render);
        if (Object.hasOwn(inline, node.type)) return h(inline[node.type], { key }, children());
        switch (node.type) {
          case 'text': return node.value;
          case 'inlineCode': return h('code', { key }, node.value);
          case 'code': return h('pre', { key, tabIndex: 0 }, h('code', null, node.value));
          case 'break': return h('br', { key });
          case 'thematicBreak': return h('hr', { key });
          case 'heading': return h('h' + Math.min(6, 3 + node.depth), { key }, children());
          case 'link':
            return /^https?:\/\//i.test(node.url)
              ? h('a', { key, href: node.url, target: '_blank', rel: 'noopener noreferrer' }, children())
              : h('span', { key }, children());
          case 'list': return h(node.ordered ? 'ol' : 'ul', { key, start: node.ordered ? node.start : undefined }, children());
          case 'listItem': {
            const task = typeof node.checked === 'boolean';
            return h('li', { key, 'data-task': task ? '' : undefined },
              task ? h('input', { type: 'checkbox', checked: node.checked, disabled: true, 'aria-label': node.checked ? '已完成' : '未完成' }) : null, children());
          }
          case 'table': {
            const row = (item, head, index) => h('tr', { key: index }, item.children.map((cell, column) =>
              h(head ? 'th' : 'td', { key: column, scope: head ? 'col' : undefined,
                style: node.align?.[column] ? { textAlign: node.align[column] } : undefined }, cell.children?.map(render))));
            const [head, ...rows] = node.children ?? [];
            return head ? h('div', { key, className: 'ah-board-pull-table', tabIndex: 0 }, h('table', null,
              h('thead', null, row(head, true, 0)), h('tbody', null, rows.map((item, index) => row(item, false, index))))) : null;
          }
          default: return h(React.Fragment, { key }, children());
        }
      };
      return h('div', { className: ('ah-board-pull-markdown ' + className).trim() }, nodes.map(render));
    }

    function BoardPullOverview({ detail, mergeControls }) {
      const mergeable = { mergeable: '无合并冲突', conflicting: '存在合并冲突', unknown: '合并状态待确认' }[detail.mergeable];
      return h(React.Fragment, null,
        h('section', { className: 'ah-board-pull-section' }, h('h3', null, '描述'),
          h(BoardPullMarkdown, { nodes: detail.body ? detail.bodyMarkdown : null, text: detail.body || '没有描述。', className: 'ah-board-pull-copy' }),
          detail.bodyTruncated ? h('p', { className: 'ah-board-pull-truncated' }, '描述已截断，可在 GitHub 查看全文。') : null),
        h('section', { className: 'ah-board-pull-section' }, h('h3', null, '检查'),
          detail.checks.length ? h('ul', { className: 'ah-board-pull-list' }, detail.checks.map((check, index) =>
            h('li', { className: 'ah-board-pull-row', key: index },
              check.state === 'success' ? icons.check : check.state === 'failure' ? icons.close : icons.refresh,
              check.url ? h('a', { href: check.url, target: '_blank', rel: 'noopener noreferrer' }, check.name || '检查')
                : h('span', null, check.name || '检查'),
              h('span', { className: 'ah-board-pull-amount ah-board-pull-meta', 'data-state': check.state },
                boardPullCheckLabels[check.state] ?? check.state))))
            : h('p', { className: 'ah-board-pull-meta' }, '没有检查记录。')),
        h('section', { className: 'ah-board-pull-section' }, h('h3', null, '审查和活动'),
          h('div', { className: 'ah-board-pull-meta' }, [boardPullReviewLabels[detail.reviewDecision], mergeable].filter(Boolean).join(' · ')),
          mergeControls,
          detail.timeline.length ? h('ul', { className: 'ah-board-pull-list' }, detail.timeline.map((entry, index) =>
            h('li', { className: 'ah-board-pull-timeline', key: index },
              h('div', { className: 'ah-board-pull-meta' }, h('strong', null, entry.author || 'GitHub 用户'),
                h('span', null, boardPullReviewLabels[entry.state] ?? (entry.kind === 'comment' ? '评论' : '审查')),
                h(BoardPullDate, { value: entry.createdAt })),
              entry.body ? h(BoardPullMarkdown, { nodes: entry.markdown, text: entry.body }) : null)))
            : h('p', { className: 'ah-board-pull-meta' }, '没有审查或评论。')));
    }

    function BoardPullPatch({ file, diff, onRetry }) {
      if (!diff) return h('p', { className: 'ah-board-pull-meta', role: 'status' }, '正在读取补丁…');
      if (diff.error) return h(React.Fragment, null, errorBox(diff.error), h('button', { type: 'button', className: 'ah-btn', onClick: onRetry }, '重试读取补丁'));
      const patch = diff.patches.get(file);
      const lines = patch?.split('\n');
      const lineClass = line => line.startsWith('@@') ? 'ah-change-hunk'
        : line.startsWith('+') && !line.startsWith('+++') ? 'ah-change-add'
          : line.startsWith('-') && !line.startsWith('---') ? 'ah-change-del' : '';
      return h(React.Fragment, null,
        diff.truncated ? h('p', { className: 'ah-board-pull-meta', role: 'status' }, '补丁已截断，部分文件或行可能缺失。') : null,
        patch ? h('pre', { className: 'ah-change-code ah-board-pull-patch', 'aria-label': 'PR 补丁', tabIndex: 0 },
          lines.length > 2000 ? patch : lines.map((line, index) => h(React.Fragment, { key: index },
            h('span', { className: lineClass(line) }, line || ' '), index < lines.length - 1 ? '\n' : null)))
          : h('p', { className: 'ah-board-pull-meta' }, '没有可显示的文本补丁。'));
    }

    function BoardGithubPullDetail({ task, onClose, onMerged, onUnlinked, busyRef }) {
      const source = task.githubPullRequest;
      const query = new URLSearchParams({ taskId: task.id, expectedUrl: source.url }).toString();
      const [revision, setRevision] = useState(0);
      const [read, setRead] = useState(null);
      const [tab, setTab] = useState('overview');
      const [file, setFile] = useState(null);
      const [diff, setDiff] = useState(null);
      const [method, setMethod] = useState('squash');
      const [confirmMerge, setConfirmMerge] = useState(false);
      const [mergePending, setMergePending] = useState(false);
      const [staleBinding, setStaleBinding] = useState(false);
      const [write, setWrite] = useState({ busy: '', error: '', notice: '' });
      const diffRequest = useRef(null);
      const tabRefs = useRef({});
      const mergeStart = useRef(null);
      const mergeCancel = useRef(null);
      useEffect(() => {
        const controller = new AbortController();
        void api('/tasks/github/pull/details?' + query, { signal: controller.signal }).then(answer => {
          if (!controller.signal.aborted) setRead({ detail: answer.detail });
        }).catch(error => { if (!controller.signal.aborted) setRead({ error: messageOf(error) }); });
        return () => {
          controller.abort();
          diffRequest.current?.abort();
        };
      }, [query, revision]);
      const refresh = (latest = null) => {
        setRead(latest ? { detail: latest } : null);
        setFile(null);
        setDiff(null);
        diffRequest.current?.abort();
        diffRequest.current = null;
        setRevision(value => value + 1);
      };
      useEffect(() => {
        if (confirmMerge) mergeCancel.current?.focus({ preventScroll: true });
      }, [confirmMerge]);
      const detail = read?.detail;
      const merge = async () => {
        if (!confirmMerge || busyRef.current || detail?.state !== 'open' || detail.mergeable === 'conflicting') return;
        busyRef.current = true;
        setWrite({ busy: 'merge', error: '', notice: '' });
        try {
          const answer = await api('/tasks/github/pull/merge', { method: 'POST', body: {
            id: task.id, expectedUrl: source.url, method, confirm: true,
          } });
          const merged = answer.pull?.state === 'merged';
          setConfirmMerge(false);
          setMergePending(!merged);
          setStaleBinding(!answer.task);
          const notice = merged ? 'PR 已合并。' : answer.refreshError ? 'GitHub 已接受请求，合并状态待确认。'
            : 'GitHub 已接受合并请求，等待合并。';
          setWrite({ busy: '', error: answer.task ? '' : '任务关联已变更，请关闭此窗口。', notice });
          if (answer.task) refresh(answer.pull ? { ...detail, ...answer.pull } : detail);
          await onMerged(answer.task);
        } catch (error) {
          setWrite({ busy: '', error: messageOf(error), notice: '' });
          requestAnimationFrame(() => mergeCancel.current?.focus({ preventScroll: true }));
        } finally { busyRef.current = false; }
      };
      const unlink = async () => {
        if (busyRef.current) return;
        busyRef.current = true;
        setWrite({ busy: 'unlink', error: '', notice: '' });
        try {
          const answer = await api('/tasks/github/pull', { method: 'DELETE', body: { id: task.id, expectedUrl: source.url } });
          await onUnlinked(answer.task);
        } catch (error) {
          setWrite({ busy: '', error: messageOf(error), notice: '' });
        } finally { busyRef.current = false; }
      };
      const loadDiff = () => {
        if (diffRequest.current || diff?.patches) return;
        const controller = new AbortController();
        diffRequest.current = controller;
        setDiff(null);
        void api('/tasks/github/pull/diff?' + query, { signal: controller.signal }).then(({ diff: payload }) => {
          if (!controller.signal.aborted) setDiff({ patches: boardPullFilePatches(payload.patch), truncated: payload.truncated });
        }).catch(error => { if (!controller.signal.aborted) setDiff({ error: messageOf(error) }); })
          .finally(() => { if (diffRequest.current === controller) diffRequest.current = null; });
      };
      const selectTab = (event, index) => {
        const count = boardPullTabs.length;
        const nextIndex = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 }[event.key];
        if (nextIndex === undefined) return;
        event.preventDefault();
        const nextTab = boardPullTabs[nextIndex][0];
        setTab(nextTab);
        tabRefs.current[nextTab]?.focus();
      };
      const mergeBlocked = detail?.mergeable === 'conflicting';
      const methodSelect = h('select', { className: 'ah-select', value: method, 'aria-label': '合并方式',
        disabled: Boolean(write.busy) || mergeBlocked || mergePending, onChange: event => setMethod(event.target.value) },
      Object.entries(boardPullMergeMethods).map(([id, label]) => h('option', { key: id, value: id }, label)));
      const mergeControls = detail?.state === 'open' && !staleBinding ? h('div', {
        className: 'ah-board-pull-merge', role: 'group', 'aria-label': '合并 PR #' + detail.number,
      }, methodSelect, confirmMerge
        ? h(React.Fragment, null,
          h('button', { type: 'button', className: 'ah-btn ah-btn-primary', onClick: merge,
            disabled: Boolean(write.busy) || mergeBlocked || mergePending }, icons.merge, write.busy === 'merge' ? '正在合并…' : '确认合并'),
          h('button', { type: 'button', className: 'ah-btn', ref: mergeCancel, disabled: Boolean(write.busy),
            onClick: () => { setConfirmMerge(false); requestAnimationFrame(() => mergeStart.current?.focus({ preventScroll: true })); } }, '取消'))
        : h('button', { type: 'button', className: 'ah-btn ah-btn-primary', onClick: () => setConfirmMerge(true), ref: mergeStart,
          disabled: Boolean(write.busy) || mergeBlocked || mergePending }, icons.merge, boardPullMergeMethods[method]),
      mergeBlocked ? h('p', { className: 'ah-board-pull-meta' }, '请先解决合并冲突。') : null) : null;
      let content;
      if (tab === 'overview' && detail) content = h(BoardPullOverview, { detail, mergeControls });
      if (tab === 'commits' && detail) content = detail.commits.length ? h('ul', { className: 'ah-board-pull-list' }, detail.commits.map((commit, index) =>
        h('li', { className: 'ah-board-pull-row', key: index }, h('code', null, commit.oid), h('span', null, commit.headline),
          h('span', { className: 'ah-board-pull-meta' }, commit.author, h(BoardPullDate, { value: commit.date })))))
        : h('p', { className: 'ah-board-pull-meta' }, '没有提交记录。');
      if (tab === 'files' && detail) content = h(React.Fragment, null,
        h('p', { className: 'ah-board-pull-meta' }, detail.changedFiles + ' 个文件 · +' + detail.additions + ' −' + detail.deletions),
        h('ul', { className: 'ah-board-pull-list' }, detail.files.map(entry => h('li', { key: entry.path },
          h('button', { type: 'button', className: 'ah-btn ah-board-pull-row', 'aria-label': entry.path,
            'aria-expanded': file === entry.path, onClick: () => {
              setFile(file === entry.path ? null : entry.path);
              if (file !== entry.path) loadDiff();
            } }, icons.changes, h('span', null, entry.path),
            h('span', { className: 'ah-board-pull-amount ah-board-pull-count' }, '+' + entry.additions + ' −' + entry.deletions)),
          file === entry.path ? h('div', { className: 'ah-board-pull-section' }, h(BoardPullPatch, { file, diff, onRetry: loadDiff })) : null))));
      return h('div', { className: 'ah-board-dialog-wrap', onMouseDown: event => { if (event.target === event.currentTarget) onClose(); } },
        h('div', { className: 'ah-board-dialog ah-board-pull-detail', role: 'dialog', 'aria-modal': true, 'aria-label': 'Pull Request 详情' },
          h('div', { className: 'ah-board-dialog-head' }, h('h2', null, detail?.title || source.title || 'Pull Request #' + source.number),
            h('div', { className: 'ah-board-pull-toolbar' },
              h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '刷新 PR 详情', title: '刷新 PR 详情',
                disabled: Boolean(write.busy) || staleBinding, onClick: () => {
                  setConfirmMerge(false);
                  setMergePending(false);
                  setWrite({ busy: '', error: '', notice: '' });
                  refresh();
                } }, icons.refresh),
              h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '取消关联 PR', title: '取消关联 PR',
                disabled: Boolean(write.busy) || staleBinding, onClick: unlink }, icons.unlink),
              h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭 PR 详情', title: '关闭 PR 详情',
                autoFocus: true, disabled: Boolean(write.busy), onClick: onClose }, icons.close))),
          h('div', { className: 'ah-board-pull-meta' }, h(BoardGithubLink, { source: detail ?? source, pull: true }),
            detail?.author ? h('span', null, detail.author) : null,
            detail?.base && detail?.head ? h(React.Fragment, null, h('code', null, detail.base), '←', h('code', null, detail.head)) : null,
            h(BoardPullDate, { value: detail?.mergedAt || detail?.createdAt }), detail?.labels.map(label => h('code', { key: label }, label))),
          write.notice ? h('p', { className: 'ah-board-pull-meta', role: 'status' }, write.notice) : null,
          errorBox(write.error),
          !read ? h('p', { className: 'ah-board-pull-meta', role: 'status' }, '正在读取 Pull Request…') : errorBox(read.error),
          detail ? h(React.Fragment, null,
            h('div', { className: 'ah-board-pull-tabs', role: 'tablist', 'aria-label': 'PR 详情视图' }, boardPullTabs.map(([id, label], index) =>
              h('button', { key: id, id: 'ah-pr-tab-' + id, className: 'ah-btn', type: 'button', role: 'tab',
                'aria-controls': 'ah-pr-panel', 'aria-selected': tab === id, tabIndex: tab === id ? 0 : -1,
                ref: element => { tabRefs.current[id] = element; }, onKeyDown: event => selectTab(event, index), onClick: () => setTab(id) }, label))),
            detail.truncated ? h('p', { className: 'ah-board-pull-meta', role: 'status' }, '详情较长，部分数据已截断。') : null,
            h('div', { className: 'ah-board-pull-content', role: 'tabpanel', id: 'ah-pr-panel', 'aria-labelledby': 'ah-pr-tab-' + tab }, content)) : null));
    }

    function BoardGithubCreatePullDialog({ task, onClose, onCreated, busyRef }) {
      const [preparation, setPreparation] = useState(null);
      const [revision, setRevision] = useState(0);
      const [title, setTitle] = useState(task.title ?? '');
      const initialBody = task.description?.trim() ?? '';
      const [body, setBody] = useState(initialBody);
      const [base, setBase] = useState('');
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const [remotePull, setRemotePull] = useState(null);
      useEffect(() => {
        const controller = new AbortController();
        setPreparation(null);
        setError('');
        void api(`/tasks/github/pull/prepare?taskId=${encodeURIComponent(task.id)}`, { signal: controller.signal }).then(answer => {
          if (controller.signal.aborted) return;
          const prepared = answer.preparation;
          setPreparation(prepared);
          setBase(previous => prepared.branches.includes(previous) ? previous : prepared.repo.defaultBranch);
          const issue = task.githubIssue;
          if (issue?.url?.toLowerCase().startsWith(`${prepared.repo.url.toLowerCase()}/issues/`)) {
            setBody(previous => previous === initialBody ? `${initialBody}\n\nCloses #${issue.number}`.trim() : previous);
          }
        }).catch(problem => { if (!controller.signal.aborted) setError(messageOf(problem)); });
        return () => controller.abort();
      }, [task.id, revision]);
      const branch = preparation?.branch;
      const blocked = preparation && (!preparation.clean ? '工作区有未提交的更改，请先提交或暂存。'
        : !branch || !preparation.head ? '请先切换到已有提交的分支。' : branch === base ? '源分支与目标分支需要不同。' : '');
      const submit = async () => {
        if (busyRef.current || !preparation || blocked || !base || !title.trim() || remotePull) return;
        busyRef.current = true;
        setSaving(true);
        setError('');
        try {
          const answer = await api('/tasks/github/pull/create', {
            method: 'POST', body: { id: task.id, repoUrl: preparation.repo.url, branch, head: preparation.head,
              base, title: title.trim(), body, confirm: true },
          });
          if (answer.task) await onCreated(answer.task);
          else setRemotePull(answer.pull);
        } catch (failure) { setError(messageOf(failure)); }
        finally { busyRef.current = false; setSaving(false); }
      };
      const close = () => { if (!busyRef.current) onClose(); };
      return h('div', { className: 'ah-board-dialog-wrap', onMouseDown: event => { if (event.target === event.currentTarget) close(); } },
        h('form', { className: 'ah-board-dialog ah-board-github', role: 'dialog', 'aria-modal': true, 'aria-label': '创建 Pull Request',
          onSubmit: event => { event.preventDefault(); void submit(); } },
        h('div', { className: 'ah-board-dialog-head' }, h('h2', null, '创建 Pull Request'),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭创建 PR', disabled: saving, onClick: close }, icons.close)),
        h('p', { className: 'ah-board-github-meta', role: 'status' }, preparation
          ? `${preparation.repo.nameWithOwner} · ${branch || '分离的 HEAD'}` : error ? '尚未确认推送范围。' : '正在检查仓库和分支…'),
        h('label', { className: 'ah-board-field' }, h('span', null, 'PR 标题'), h('input', { className: 'ah-input', value: title,
          maxLength: 256, required: true, autoFocus: true, readOnly: saving || Boolean(remotePull), onChange: event => setTitle(event.target.value) })),
        h('label', { className: 'ah-board-field' }, h('span', null, 'PR 描述'), h('textarea', { className: 'ah-textarea', value: body,
          rows: 6, maxLength: 65536, readOnly: saving || Boolean(remotePull), onChange: event => setBody(event.target.value) })),
        h('label', { className: 'ah-board-field' }, h('span', null, '目标分支'), h('select', { className: 'ah-select', value: base,
          disabled: saving || !preparation || Boolean(remotePull), onChange: event => setBase(event.target.value) },
          preparation?.branches.map(name => h('option', { key: name, value: name }, name)))),
        preparation && branch && !blocked ? h('p', { className: 'ah-board-github-meta' }, `确认后推送 ${branch}，并向 ${base} 开启 PR。`) : null,
        errorBox(error || blocked),
        remotePull ? h('div', { role: 'status' }, 'PR 已创建，任务关联未保存。', h(BoardGithubLink, { source: remotePull, pull: true })) : null,
        h('div', { className: 'ah-board-dialog-foot' },
          !saving && !remotePull && (error || blocked) ? h('button', { type: 'button', className: 'ah-btn', onClick: () => setRevision(value => value + 1) }, '重新检查') : null,
          h('button', { type: 'button', className: 'ah-btn', disabled: saving, onClick: close }, remotePull ? '关闭' : '取消'),
          h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: saving || !preparation || Boolean(blocked || remotePull) || !title.trim() || !base },
            icons.upload, saving ? '正在创建…' : '推送并创建 PR'))));
    }

    function BoardGithubPullDialog({ task, onClose, onLinked, busyRef }) {
      const [read, setRead] = useState(null);
      const [reference, setReference] = useState(task.githubPullRequest?.url ?? '');
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const repo = read?.status?.repo;
      useEffect(() => {
        const controller = new AbortController();
        void api(`/tasks/github/pulls?taskId=${encodeURIComponent(task.id)}`, { signal: controller.signal }).then(answer => {
          if (!controller.signal.aborted) setRead(answer);
        }).catch(problem => { if (!controller.signal.aborted) setRead({ error: messageOf(problem) }); });
        return () => controller.abort();
      }, [task.id]);
      const save = async value => {
        if (busyRef.current || !repo || !value) return;
        busyRef.current = true;
        setSaving(true);
        setError('');
        try {
          const answer = await api('/tasks/github/pull', { method: 'PUT', body: { id: task.id, reference: value, repoUrl: repo.url } });
          await onLinked(answer.task);
        } catch (failure) { setError(messageOf(failure)); }
        finally { busyRef.current = false; setSaving(false); }
      };
      const close = () => { if (!busyRef.current) onClose(); };
      return h('div', { className: 'ah-board-dialog-wrap', onMouseDown: event => { if (event.target === event.currentTarget) close(); } },
        h('form', { className: 'ah-board-dialog ah-board-github', role: 'dialog', 'aria-modal': true, 'aria-label': '关联 Pull Request',
          onSubmit: event => { event.preventDefault(); void save(reference.trim()); } },
        h('div', { className: 'ah-board-dialog-head' }, h('h2', null, '关联 Pull Request'),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭 PR 关联', disabled: saving, onClick: close }, icons.close)),
        h('p', { className: 'ah-board-github-meta' }, repo ? `${task.title} · ${repo.nameWithOwner}` : task.title),
        h('label', { className: 'ah-board-field' }, h('span', null, 'PR 编号或链接'), h('input', { className: 'ah-input', value: reference,
          placeholder: '#123', maxLength: 512, autoComplete: 'off', autoFocus: true, readOnly: saving,
          onChange: event => { setReference(event.target.value); setError(''); } })),
        h('div', { className: 'ah-board-github-issues', role: 'group', 'aria-label': '开放 Pull Request', 'aria-busy': !read },
          !read ? h('p', { className: 'ah-board-github-meta', role: 'status' }, '正在读取项目仓库和开放 PR…')
            : read.error || read.status?.error ? errorBox(read.error || read.status.error)
              : read.listError ? h('p', { className: 'ah-board-github-meta', role: 'status' }, '列表不可用，可以输入 PR 编号或链接。')
                : !read.pulls?.length ? h('p', { className: 'ah-board-github-meta', role: 'status' }, '没有开放的 Pull Request。')
                  : read.pulls.map(pull => h('button', { type: 'button', className: 'ah-board-github-row ah-board-pull-option',
                    key: pull.number, disabled: saving, onClick: () => { setReference(`#${pull.number}`); void save(`#${pull.number}`); } },
                  icons.pullRequest, h('span', null, `#${pull.number} ${pull.title}`, h('small', null, [githubPullStates[pull.state], pull.author].filter(Boolean).join(' · ')))))),
        errorBox(error),
        h('div', { className: 'ah-board-dialog-foot' },
          h('button', { type: 'button', className: 'ah-btn', disabled: saving, onClick: close }, '取消'),
          h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: saving || !repo || !reference.trim() }, saving ? '正在关联…' : '关联 PR'))));
    }

    function BoardGithubImport({ project, onClose, onImported, busyRef }) {
      const [status, setStatus] = useState(null);
      const [mine, setMine] = useState(false);
      const [label, setLabel] = useState('');
      const [query, setQuery] = useState('');
      const [read, setRead] = useState(null);
      const [selected, setSelected] = useState(new Set());
      const [revision, setRevision] = useState(0);
      const [statusRevision, setStatusRevision] = useState(0);
      const [saving, setSaving] = useState(false);
      const [saveError, setSaveError] = useState('');
      const projectQuery = `projectPath=${encodeURIComponent(project.path)}`;
      const repo = status?.repo;
      const issueQuery = repo ? `${projectQuery}&repoUrl=${encodeURIComponent(repo.url)}&mine=${mine ? '1' : '0'}&label=${encodeURIComponent(label)}&query=${encodeURIComponent(query)}` : '';

      useEffect(() => {
        const controller = new AbortController();
        setStatus(null);
        void api(`/tasks/github/status?${projectQuery}`, { signal: controller.signal }).then(answer => {
          if (!controller.signal.aborted) setStatus(answer.status ?? { error: 'GitHub 状态不可用。' });
        }).catch(error => { if (!controller.signal.aborted) setStatus({ error: messageOf(error) }); });
        return () => controller.abort();
      }, [projectQuery, statusRevision]);

      useEffect(() => {
        if (!issueQuery) return undefined;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
          try {
            const answer = await api(`/tasks/github/issues?${issueQuery}`, { signal: controller.signal });
            if (!controller.signal.aborted) setRead({ query: issueQuery, revision, issues: answer.issues ?? [], linked: answer.linked ?? [] });
          } catch (error) {
            if (!controller.signal.aborted) setRead({ query: issueQuery, revision, issues: [], linked: [], error: messageOf(error) });
          }
        }, 220);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [issueQuery, revision]);

      const ready = Boolean(issueQuery && read?.query === issueQuery && read.revision === revision);
      const issues = ready ? read.issues : [];
      const linked = new Map((ready ? read.linked : []).map(item => [item.url.toLowerCase(), item]));
      const picked = issues.filter(issue => selected.has(issue.number) && !linked.has(issue.url.toLowerCase()));
      const changeFilter = (set, value) => { set(value); setSelected(new Set()); setSaveError(''); };
      const toggle = (number, checked) => setSelected(previous => {
        const next = new Set(previous);
        if (checked) next.add(number);
        else next.delete(number);
        return next;
      });
      const save = async (numbers, refresh) => {
        if (busyRef.current || !numbers.length || !repo) return;
        busyRef.current = true;
        setSaving(true);
        setSaveError('');
        try {
          const answer = await api('/tasks/github/import', {
            method: 'POST', body: { projectPath: project.path, repoUrl: repo.url, numbers, ...(refresh ? { refresh: true } : {}) },
          });
          setSelected(new Set());
          if (!refresh && !answer.created?.length) setSaveError('所选问题已在看板中。');
          if (refresh || !answer.created?.length) setRevision(value => value + 1);
          await onImported(!refresh && Boolean(answer.created?.length));
        } catch (error) { setSaveError(messageOf(error)); }
        finally { busyRef.current = false; setSaving(false); }
      };
      const close = () => { if (!busyRef.current) onClose(); };
      return h('div', { className: 'ah-board-dialog-wrap', onMouseDown: event => { if (event.target === event.currentTarget) close(); } },
        h('form', { className: 'ah-board-dialog ah-board-github', role: 'dialog', 'aria-modal': true, 'aria-label': '从 GitHub 导入',
          onSubmit: event => { event.preventDefault(); void save(picked.map(issue => issue.number), false); } },
        h('div', { className: 'ah-board-dialog-head' }, h('h2', null, '从 GitHub 导入'),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭 GitHub 导入', disabled: saving, onClick: close }, icons.close)),
        h('p', { className: 'ah-board-github-meta' }, repo ? `${repo.nameWithOwner} → ${project.name} · 待处理任务` : project.name),
        !status ? h('p', { className: 'ah-board-github-meta', role: 'status' }, '正在读取项目仓库…') : null,
        status && !repo ? h('div', null, errorBox(status.error),
          h('button', { type: 'button', className: 'ah-btn', onClick: () => setStatusRevision(value => value + 1) }, '重试')) : null,
        repo ? h('div', { className: 'ah-board-github-filters' },
          h('label', null, h('input', { type: 'checkbox', checked: mine, disabled: saving, onChange: event => changeFilter(setMine, event.target.checked) }), '只看分配给我'),
          h('input', { className: 'ah-input', value: label, 'aria-label': '按标签筛选', placeholder: '标签', maxLength: 100, disabled: saving, onChange: event => changeFilter(setLabel, event.target.value) }),
          h('input', { className: 'ah-input', value: query, type: 'search', 'aria-label': '搜索问题', placeholder: '搜索问题…', maxLength: 200, disabled: saving, onChange: event => changeFilter(setQuery, event.target.value) })) : null,
        repo ? h('div', { className: 'ah-board-github-issues', role: 'group', 'aria-label': 'GitHub 问题', 'aria-busy': !ready },
          !ready ? h('p', { className: 'ah-board-github-meta', role: 'status' }, '正在读取开放问题…') : read.error ? errorBox(read.error)
            : !issues.length ? h('p', { className: 'ah-board-github-meta', role: 'status' }, '没有匹配的开放问题。') : issues.map(issue => {
              const item = linked.get(issue.url.toLowerCase());
              const changed = item?.updatedAt && issue.updatedAt ? item.updatedAt !== issue.updatedAt : item?.title !== issue.title;
              return h('div', { className: 'ah-board-github-row', key: issue.number },
                h('label', null, h('input', { type: 'checkbox', 'aria-label': `导入 #${issue.number} ${issue.title}`, disabled: saving || Boolean(item),
                  checked: Boolean(item) || selected.has(issue.number), onChange: event => toggle(issue.number, event.target.checked) }),
                h('span', null, `#${issue.number} ${issue.title}`, issue.labels?.length ? h('small', null, issue.labels.join(' · ')) : null)),
                item?.canRefresh && changed ? h('button', { type: 'button', className: 'ah-btn', disabled: saving, onClick: () => void save([issue.number], true) }, '同步任务')
                  : item ? h('small', null, '已导入') : null);
            })) : null,
        errorBox(saveError),
        h('div', { className: 'ah-board-dialog-foot' },
          h('span', { className: 'ah-board-github-count', role: 'status' }, picked.length ? `已选择 ${picked.length} 条` : ''),
          h('button', { type: 'button', className: 'ah-btn', disabled: saving, onClick: close }, '取消'),
          h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: saving || !picked.length }, saving ? '处理中…' : '导入所选问题'))));
    }

    /** Full-page project board: four stages, a selected-task panel and the add dialog. */
    function ProjectBoard({ overview, onClose, sessionId = null }) {
      const data = overview?.data ?? overview ?? null;
      const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
      const agents = Array.isArray(data?.agents) ? data.agents : [];
      const workers = Array.isArray(data?.workers) ? data.workers : [];
      const worktrees = Array.isArray(data?.worktrees) ? data.worktrees : [];
      const hostCwd = typeof data?.host?.cwd === 'string' ? data.host.cwd : '';
      const workspace = baseName(hostCwd);
      const store = hostServices.boardWorkspaces;
      const hostProjects = useExternalStore(store?.subscribe ?? subscribeNoBoardWorkspaces,
        store?.getSnapshot ?? emptyBoardWorkspaces)?.items ?? [];
      const projectKey = path => {
        if (typeof path !== 'string' || !path) return '';
        const windows = data?.host?.platform === 'win32' || /^(?:[a-z]:[\\/]|\\\\)/i.test(path);
        const normalized = windows ? path.replace(/\\/g, '/').toLowerCase() : path;
        return normalized.replace(/\/+$/, '') || '/';
      };
      const taskProject = task => worktrees.find(item => item.id === task.worktreeId)?.repo || task.cwd || hostCwd;
      const projectsByPath = new Map();
      const addProject = (path, name) => {
        const key = projectKey(path);
        if (key && !projectsByPath.has(key)) projectsByPath.set(key, { key, name: name || baseName(path) || path, path });
      };
      for (const item of hostProjects) addProject(item.path, item.title);
      for (const task of tasks) addProject(taskProject(task));
      for (const worktree of worktrees) addProject(worktree.repo);
      if (projectsByPath.size === 0) addProject(hostCwd);
      const projects = [...projectsByPath.values()];
      const [filterKey, setFilterKey] = useState(() => {
        try { return window.localStorage?.getItem(BOARD_PROJECT_KEY) ?? ''; } catch { return ''; }
      });
      const [filterOpen, setFilterOpen] = useState(false);
      const filterRef = useRef(null);
      const selectedProject = projectsByPath.get(filterKey);
      const nativeCurrent = sessionId ? hostProjects.find(item => item.sessionIds?.includes(sessionId)) : null;
      const defaultProject = projectsByPath.get(projectKey(nativeCurrent?.path))
        ?? projectsByPath.get(projectKey(hostProjects[0]?.path));
      const targetProject = selectedProject ?? defaultProject;
      const targetCwd = targetProject?.path ?? hostCwd;
      const githubAvailable = Boolean(targetProject && hostProjects.some(item => projectKey(item.path) === targetProject.key));
      const visibleTasks = selectedProject ? tasks.filter(task => projectKey(taskProject(task)) === selectedProject.key) : tasks;
      const selectable = agents.filter((item) => item.installed && item.team);
      const activeWorktrees = worktrees.filter((item) => item.status === 'active');
      const targetWorktrees = targetProject
        ? activeWorktrees.filter(item => projectKey(item.repo) === targetProject.key)
        : activeWorktrees;
      const rawPending = data?.pendingApprovals;
      const pendingApprovals = Number.isFinite(rawPending) ? rawPending : Number(rawPending ?? 0) || 0;
      const coordination = data?.coordination ?? {};
      const messages = Array.isArray(coordination.messages) ? coordination.messages : [];
      const [selectedId, setSelectedId] = useState(null);
      const [panel, setPanel] = useState('');
      const [dialogOpen, setDialogOpen] = useState(false);
      const [dialogPickerOpen, setDialogPickerOpen] = useState(false);
      const [githubProject, setGithubProject] = useState(null);
      const [pullTask, setPullTask] = useState(null);
      const [createPullTask, setCreatePullTask] = useState(null);
      const [viewPullTask, setViewPullTask] = useState(null);
      const githubTrigger = useRef(null);
      const pullTrigger = useRef(null);
      const createPullTrigger = useRef(null);
      const viewPullTrigger = useRef(null);
      const githubBusy = useRef(false);
      const [edit, setEdit] = useState(null);
      const editRef = useRef(null);
      const restoreEditFocus = useRef(false);
      const [replyDrafts, setReplyDrafts] = useState({});
      const [draft, setDraft] = useState({
        title: '',
        description: '',
        agent: data?.defaults?.agent ?? '',
        providerId: data?.defaults?.providerId ?? null,
        model: data?.defaults?.model ?? 'default',
        effort: data?.defaults?.effort ?? null,
        approval: 'ask',
        worktreeId: '',
      });
      const draftTree = targetWorktrees.find(item => item.id === draft.worktreeId);
      const draftDirectory = draftTree?.repo || targetCwd;
      const draftSource = draftDirectory ? `/tasks/files?projectPath=${encodeURIComponent(draftDirectory)}`
        + (draftTree ? `&worktreeId=${encodeURIComponent(draftTree.id)}` : '') : null;
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);
      const [confirmDelete, setConfirmDelete] = useState(null);

      // Reload goes through the shared overview hook: no second poll timer.
      const reload = useCallback(async () => {
        if (typeof overview?.reload === 'function') await overview.reload();
      }, [overview]);

      // The drawer panels keep the existing section components; they read the
      // same overview data and reload through the shared hook.
      const panelOverview = useMemo(() => ({
        ...(overview && typeof overview === 'object' ? overview : {}),
        data,
        loading: Boolean(overview?.loading),
        reload: async () => { await reload(); },
      }), [overview, data, reload]);

      const openPanel = useCallback((next) => {
        setSelectedId(null);
        setPanel((current) => (current === next ? '' : next));
      }, []);

      const selectTask = useCallback((id) => {
        setPanel('');
        setSelectedId(id);
      }, []);

      const selectProject = key => {
        setFilterKey(key);
        setSelectedId(null);
        setDraft(previous => ({ ...previous, worktreeId: '' }));
        try { window.localStorage?.setItem(BOARD_PROJECT_KEY, key); } catch { /* filtering still works */ }
      };

      const closeEdit = () => {
        restoreEditFocus.current = true;
        setEdit(null);
      };
      const closeGithub = () => {
        setGithubProject(null);
        githubTrigger.current?.focus?.({ preventScroll: true });
      };
      const closePull = () => {
        setPullTask(null);
        pullTrigger.current?.focus?.({ preventScroll: true });
      };
      const closeCreatePull = () => {
        setCreatePullTask(null);
        (createPullTrigger.current ?? pullTrigger.current)?.focus?.({ preventScroll: true });
      };
      const closeViewPull = () => {
        if (githubBusy.current) return;
        setViewPullTask(null);
        (viewPullTrigger.current ?? pullTrigger.current)?.focus?.({ preventScroll: true });
      };
      const unlinkViewedPull = async task => {
        setViewPullTask(null);
        setNotice({ taskId: task.id, title: '已取消关联 PR', detail: '任务已保留。' });
        pullTrigger.current?.focus?.({ preventScroll: true });
        await reload();
      };
      const updateViewedPull = async task => {
        if (task?.githubPullRequest) setViewPullTask(task);
        await reload();
      };
      const openLinkedPull = async task => {
        await reload();
        setCreatePullTask(null);
        setPullTask(null);
        setViewPullTask(task);
      };
      useEffect(() => {
        if (edit || busy || !restoreEditFocus.current) return;
        restoreEditFocus.current = false;
        editRef.current?.focus?.({ preventScroll: true });
      }, [edit, busy]);

      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          // An open model picker consumes Escape on its own.
          if (dialogOpen && dialogPickerOpen) return;
          if (viewPullTask) closeViewPull();
          else if (createPullTask) { if (!githubBusy.current) closeCreatePull(); }
          else if (pullTask) { if (!githubBusy.current) closePull(); }
          else if (githubProject) { if (!githubBusy.current) closeGithub(); }
          else if (edit) { if (!busy) closeEdit(); }
          else if (filterOpen) { setFilterOpen(false); filterRef.current?.focus?.(); }
          else if (dialogOpen) setDialogOpen(false);
          else if (panel) setPanel('');
          else onClose?.();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [viewPullTask, createPullTask, pullTask, githubProject, edit, busy, filterOpen, dialogOpen, dialogPickerOpen, panel, onClose]);

      const act = useCallback(async (key, runner) => {
        setBusy(key);
        setError('');
        try {
          await runner();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      }, []);

      const changeReply = (id, value) => setReplyDrafts(previous => ({ ...previous, [id]: value }));
      const startOrReply = (task, prompt = null) => {
        const reply = prompt !== null;
        if (reply && busy) return;
        selectTask(task.id);
        return act(`${reply ? 'reply' : 'start'}:${task.id}`, async () => {
          setNotice(null);
          const answer = await api(reply ? '/tasks/followup' : '/tasks/start', {
            method: 'POST', body: { id: task.id, wait: false, ...(reply ? { prompt } : {}) },
          });
          if (answer?.pendingApproval) {
            setNotice({
              taskId: task.id,
              title: `“${clip(task.title, 40)}”需要审批`,
              detail: `${answer.pendingApproval.summary ?? '完全访问任务'} · 批准后${reply ? '重新发送回复' : '再启动'}。`,
            });
          } else if (reply) changeReply(task.id, '');
          await reload();
        });
      };
      const start = task => startOrReply(task);
      const reply = (task, prompt, enqueue) => {
        if (!enqueue) return startOrReply(task, prompt);
        return act(`queue:${task.id}`, async () => {
          await api('/tasks/queue', { method: 'POST', body: { id: task.id, prompt } });
          changeReply(task.id, '');
          await reload();
        });
      };
      const showSteerResult = (task, delivery) => {
        const detail = { steered: '已送入当前回合。', queued: '当前回合未接收，已加入队列。', retained: '回复仍在队列。' }[delivery];
        setNotice(detail ? { taskId: task.id, title: '插话', detail } : null);
      };
      const steer = (task, prompt) => act(`queue:${task.id}`, async () => {
        const answer = await api('/tasks/steer', { method: 'POST', body: { id: task.id, prompt } });
        changeReply(task.id, '');
        showSteerResult(task, answer.delivery);
        await reload();
      });
      const updateQueue = async (task, action, entryId, value) => {
        const [endpoint, method] = {
          remove: ['/tasks/queue', 'DELETE'], edit: ['/tasks/queue/edit', 'POST'],
          'cancel-edit': ['/tasks/queue/edit', 'DELETE'], 'save-edit': ['/tasks/queue', 'PUT'],
          steer: ['/tasks/steer', 'POST'], send: ['/tasks/queue/send', 'POST'], resume: ['/tasks/queue/resume', 'POST'],
          now: ['/tasks/queue/now', 'POST'], reorder: ['/tasks/queue/order', 'PUT'],
        }[action];
        let saved = false;
        await act(`queue:${task.id}`, async () => {
          const body = action === 'reorder' ? { id: task.id, ids: value } : { id: task.id, entryId, ...(value === undefined ? {} : { prompt: value }) };
          const answer = await api(endpoint, { method, body });
          saved = true;
          if (answer?.pendingApproval) {
            setNotice({ taskId: task.id, title: '队列回复需要审批', detail: action === 'now' ? '批准后，再次点击该条回复的「立即发送」。' : '批准后，点击「发送下一条」。' });
          } else if (action === 'steer') showSteerResult(task, answer.delivery);
          else if (action === 'now' && answer.delivery === 'stopping') {
            setNotice({ taskId: task.id, priorityId: entryId, title: '立即发送', detail: '正在停止当前回合，结束后优先发送所选回复。' });
          } else if (action === 'now' && ['steered', 'steering', 'retained'].includes(answer.delivery)) showSteerResult(task, answer.delivery);
          else setNotice(null);
          await reload();
        });
        return saved;
      };

      const stop = (task) => act(`stop:${task.id}`, async () => {
        await api('/tasks/stop', { method: 'POST', body: { id: task.id } });
        await reload();
      });

      const settle = (task) => act(`settle:${task.id}`, async () => {
        await api('/tasks/settle', { method: 'POST', body: { id: task.id } });
        await reload();
      });

      const reopen = (task) => act(`reopen:${task.id}`, async () => {
        await api('/tasks/reopen', { method: 'POST', body: { id: task.id } });
        await reload();
      });

      // Deleting is two clicks: the first arms the panel button, the second removes.
      const remove = (task) => {
        if (confirmDelete !== task.id) {
          setConfirmDelete(task.id);
          setTimeout(() => setConfirmDelete((current) => (current === task.id ? null : current)), 4000);
          return;
        }
        void act(`delete:${task.id}`, async () => {
          await api('/tasks', { method: 'DELETE', body: { id: task.id } });
          setConfirmDelete(null);
          if (selectedId === task.id) setSelectedId(null);
          await reload();
        });
      };

      const create = () => act('create', async () => {
        const title = draft.title.trim();
        if (!title) return;
        const body = { title, approval: draft.approval };
        if (draft.description.trim()) body.description = draft.description.trim();
        if (draft.agent) body.agent = draft.agent;
        if (draft.model) body.model = draft.model;
        if (draft.effort) body.effort = draft.effort;
        // The provider belongs to the agent the task will really run as; a
        // mismatch is sent as null so a stale id can never leak into a task.
        body.providerId = providerIdForSend(buildModelCatalog(data), draft.agent || data?.defaults?.agent, draft.providerId);
        if (draft.worktreeId && targetWorktrees.some(item => item.id === draft.worktreeId)) body.worktreeId = draft.worktreeId;
        if (targetCwd && (!body.worktreeId || targetProject)) body.cwd = targetCwd;
        const answer = await api('/tasks', { method: 'POST', body });
        setDraft({ title: '', description: '', agent: '', providerId: null, model: '', effort: null, approval: 'ask', worktreeId: '' });
        setDialogPickerOpen(false);
        setDialogOpen(false);
        if (answer?.task?.id) selectTask(answer.task.id);
        await reload();
      });

      const selected = visibleTasks.find((task) => task.id === selectedId) ?? null;
      const projectName = task => projectsByPath.get(projectKey(taskProject(task)))?.name || workspace;
      const selectedGithubAvailable = selected && hostProjects.some(item => projectKey(item.path) === projectKey(taskProject(selected)));
      const linkProject = selectedProject ?? (selected ? projectsByPath.get(projectKey(taskProject(selected))) : null) ?? defaultProject;
      const refreshProjectPath = linkProject && hostProjects.some(item => projectKey(item.path) === linkProject.key)
        && visibleTasks.some(task => (task.githubIssue || task.githubPullRequest) && projectKey(taskProject(task)) === linkProject.key)
        ? linkProject.path : '';
      const reloadOverview = overview?.reload;
      const refreshGithubOnPoll = useRef(null);
      useEffect(() => {
        if (!refreshProjectPath) return undefined;
        const controller = new AbortController();
        let pending = false;
        let nextPoll = 0;
        const refresh = async (focus = false) => {
          const at = Date.now();
          if (pending || document.visibilityState === 'hidden' || (!focus && at < nextPoll)) return;
          if (at >= nextPoll) nextPoll = at + 5 * 60 * 1000;
          pending = true;
          try {
            const answer = await api('/tasks/github/refresh-links', { method: 'POST', signal: controller.signal,
              body: { projectPath: refreshProjectPath } });
            if (!controller.signal.aborted && answer.updated) await reloadOverview?.();
          } catch { /* Offline and partial failure leave the last known links visible. */ }
          finally { pending = false; }
        };
        refreshGithubOnPoll.current = refresh;
        void refresh();
        const onFocus = () => void refresh(true);
        window.addEventListener('focus', onFocus);
        return () => { controller.abort(); refreshGithubOnPoll.current = null; window.removeEventListener('focus', onFocus); };
      }, [refreshProjectPath, reloadOverview]);
      // Use the existing overview polling heartbeat for five-minute checks.
      useEffect(() => { void refreshGithubOnPoll.current?.(); }, [data?.host?.now]);
      const openEdit = (task) => {
        setError('');
        setEdit({ id: task.id, title: task.title ?? '', description: task.description ?? '',
          project: projectsByPath.get(projectKey(taskProject(task))) });
      };
      const saveEdit = () => {
        if (!edit?.title.trim() || busy) return;
        return act(`edit:${edit.id}`, async () => {
          await api('/tasks', { method: 'PUT', body: { id: edit.id, title: edit.title.trim(), description: edit.description.trim() } });
          closeEdit();
          await reload();
        });
      };

      return h('div', {
        className: 'ah-root ah-board-overlay',
        role: 'region',
        'aria-label': '任务看板',
      },
      h('div', { className: 'ah-board-top' },
        h('div', { className: 'ah-board-title' },
          h('span', { className: 'ah-board-eyebrow' }, icons.board, '任务看板'),
          h(BoardProjectPicker, {
            projects, selected: selectedProject, open: filterOpen, setOpen: setFilterOpen, onSelect: selectProject, triggerRef: filterRef,
          })),
        h('div', { className: 'ah-board-actions' },
          h('button', {
            type: 'button',
            className: `ah-board-panel-btn${panel === 'approvals' ? ' is-active' : ''}`,
            'aria-pressed': panel === 'approvals',
            onClick: () => openPanel('approvals'),
          }, '审批', h('span', { className: 'ah-board-count' }, String(pendingApprovals))),
          h('button', {
            type: 'button',
            className: `ah-board-panel-btn${panel === 'worktrees' ? ' is-active' : ''}`,
            'aria-pressed': panel === 'worktrees',
            onClick: () => openPanel('worktrees'),
          }, '工作树', h('span', { className: 'ah-board-count' }, String(activeWorktrees.length))),
          h('button', {
            type: 'button',
            className: `ah-board-panel-btn${panel === 'workers' ? ' is-active' : ''}`,
            'aria-pressed': panel === 'workers',
            onClick: () => openPanel('workers'),
          }, '工作智能体', h('span', { className: 'ah-board-count' }, String(workers.length))),
          h('button', {
            type: 'button',
            className: `ah-board-panel-btn${panel === 'messages' ? ' is-active' : ''}`,
            'aria-pressed': panel === 'messages',
            onClick: () => openPanel('messages'),
          }, '消息', h('span', { className: 'ah-board-count' }, String(messages.length))),
          h('button', {
            type: 'button',
            className: `ah-board-panel-btn${panel === 'architect' ? ' is-active' : ''}`,
            'aria-pressed': panel === 'architect',
            onClick: () => openPanel('architect'),
          }, '架构师'),
          h('button', { type: 'button', className: 'ah-btn ah-btn-primary', onClick: () => setDialogOpen(true) }, icons.plus, '添加任务'),
          githubAvailable ? h('button', { type: 'button', className: 'ah-icon-btn', ref: githubTrigger, 'aria-label': '从 GitHub 导入',
            title: '从 GitHub 导入', 'aria-haspopup': 'dialog', onClick: () => setGithubProject(targetProject) }, icons.download) : null,
          h('button', { type: 'button', className: 'ah-icon-btn', onClick: onClose, 'aria-label': '关闭任务看板' }, icons.close))),
      errorBox(error),
      h('div', { className: 'ah-board-body' },
        h('div', { className: 'ah-board-grid' }, BOARD_STAGES.map((column) => {
          const items = visibleTasks
            .filter((task) => task.stage === column.id)
            .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
          return h('section', { className: 'ah-board-col', 'data-stage': column.id, key: column.id, 'aria-label': column.label },
            h('div', { className: 'ah-board-col-head' },
              h('span', { className: 'ah-board-stage-dot' }),
              h('h2', null, column.label),
              h('span', { className: 'ah-board-count' }, String(items.length)),
              column.id === 'pending'
                ? h('button', { type: 'button', className: 'ah-icon-btn', onClick: () => setDialogOpen(true), 'aria-label': '添加任务', title: '添加任务' }, icons.plus)
                : null),
            h('div', { className: 'ah-board-cards' }, items.length === 0
              ? h('div', { className: 'ah-board-empty' }, column.empty)
              : items.map((task) => h(BoardCard, {
                key: task.id,
                task,
                agent: agents.find((item) => item.id === task.agent) ?? null,
                worktree: worktrees.find((item) => item.id === task.worktreeId) ?? null,
                workspace: projectName(task),
                selected: task.id === selectedId,
                busy: busy.endsWith(task.id),
                onSelect: selectTask,
                onStart: start,
              }))));
        })),
        panel
          ? h(BoardDrawer, {
            title: panel === 'approvals' ? '审批'
              : panel === 'worktrees' ? '工作树'
                : panel === 'workers' ? '工作智能体'
                  : panel === 'messages' ? '消息'
                    : '架构师',
            onClose: () => setPanel(''),
          },
          panel === 'approvals' ? h(ApprovalsSection, { overview: panelOverview })
            : panel === 'worktrees' ? h(WorktreeSection, { overview: panelOverview })
              : panel === 'workers' ? h(WorkersPanel, { overview: panelOverview })
                : panel === 'messages' ? h(TeamMessagesSection, { overview: panelOverview })
                  : h(ArchitectPanel, { overview: panelOverview }))
          : selected ? h(BoardDetail, {
            key: selected.id,
            task: selected,
            agent: agents.find((item) => item.id === selected.agent) ?? null,
            worker: workers.find((item) => item.id === selected.workerId) ?? null,
            worktree: worktrees.find((item) => item.id === selected.worktreeId) ?? null,
            workspace: projectName(selected),
            busy: busy.endsWith(selected.id),
            confirmDelete: confirmDelete === selected.id,
            notice: notice && notice.taskId === selected.id && (!notice.priorityId || notice.priorityId === selected.queuePriority?.id) ? notice : null,
            editRef,
            onEdit: openEdit,
            pullRef: pullTrigger,
            onLinkPull: selectedGithubAvailable ? setPullTask : null,
            createPullRef: createPullTrigger,
            onCreatePull: selectedGithubAvailable ? setCreatePullTask : null,
            viewPullRef: viewPullTrigger,
            onViewPull: setViewPullTask,
            draft: replyDrafts[selected.id] ?? '',
            onDraft: changeReply,
            onReply: reply,
            onQueue: updateQueue,
            onSteer: steer,
            onClose: () => setSelectedId(null),
            onStart: start,
            onStop: stop,
            onSettle: settle,
            onReopen: reopen,
            onDelete: remove,
          }) : null),
      viewPullTask ? h(BoardGithubPullDetail, {
        key: viewPullTask.id + ':' + viewPullTask.githubPullRequest.url, task: viewPullTask, onClose: closeViewPull,
        onMerged: updateViewedPull, onUnlinked: unlinkViewedPull, busyRef: githubBusy,
      }) : createPullTask ? h(BoardGithubCreatePullDialog, {
        key: createPullTask.id, task: createPullTask, onClose: closeCreatePull, busyRef: githubBusy,
        onCreated: openLinkedPull,
      }) : pullTask ? h(BoardGithubPullDialog, {
        key: pullTask.id, task: pullTask, onClose: closePull, busyRef: githubBusy,
        onLinked: openLinkedPull,
      }) : githubProject ? h(BoardGithubImport, {
        key: githubProject.key, project: githubProject, onClose: closeGithub, busyRef: githubBusy,
        onImported: async close => { await reload(); if (close) closeGithub(); },
      }) : edit ? h(BoardDialog, {
        editing: true,
        draft: edit,
        busy: Boolean(busy),
        error,
        project: edit.project,
        descriptionSource: `/tasks/files?taskId=${encodeURIComponent(edit.id)}`,
        onChange: patch => setEdit(previous => previous ? { ...previous, ...patch } : null),
        onCreate: saveEdit,
        onClose: closeEdit,
      }) : dialogOpen
        ? h(BoardDialog, {
          draft,
          busy: busy === 'create',
          error,
          selectable,
          catalogData: data,
          onRefresh: () => overview.reload(),
          activeWorktrees: targetWorktrees,
          workspace: targetProject?.name ?? workspace,
          project: targetProject,
          descriptionSource: draftSource,
          onChange: (patch) => setDraft((previous) => ({ ...previous, ...patch })),
          onPicker: setDialogPickerOpen,
          onCreate: () => void create(),
          onClose: () => setDialogOpen(false),
        })
        : null);
    }

    function ApprovalsSection({ overview }) {
      const data = overview.data;
      const approvals = Array.isArray(data?.approvals) ? data.approvals : [];
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [historyOpen, setHistoryOpen] = useState(false);
      const pending = useMemo(
        () => approvals
          .filter((item) => item.status === 'pending')
          .sort((left, right) => (right.createdAt ?? 0) - (left.createdAt ?? 0)),
        [approvals],
      );
      const decided = useMemo(
        () => approvals
          .filter((item) => item.status !== 'pending')
          .sort((left, right) => (right.decidedAt ?? right.createdAt ?? 0) - (left.decidedAt ?? left.createdAt ?? 0)),
        [approvals],
      );
      const pendingCount = Number.isFinite(data?.pendingApprovals) ? Math.max(Number(data.pendingApprovals), pending.length) : pending.length;

      const decide = async (approval, decision) => {
        setBusy(approval.id);
        setError('');
        try {
          await api('/approvals/decide', { method: 'POST', body: { id: approval.id, decision, by: 'user' } });
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      const row = (approval) => h('div', { className: `ah-approval${approval.status === 'pending' ? ' is-pending' : ''}`, key: approval.id },
        h('div', { className: 'ah-approval-head' },
          h('strong', null, clip(approval.summary || approval.kind, 120)),
          h('span', { className: `ah-wsession-state${approvalStatusClass(approval.status)}` }, APPROVAL_STATUS_LABELS[approval.status] ?? approval.status ?? '未知')),
        h('div', { className: 'ah-approval-meta' },
          h('span', null, approval.kind || '未分类'),
          approval.createdAt ? h('span', null, relativeTime(approval.createdAt)) : null,
          expiryText(approval) ? h('span', null, expiryText(approval)) : null,
          approval.decidedBy ? h('span', null, `由 ${clip(approval.decidedBy, 20)}`) : null,
          approval.usedAt ? h('span', null, '已使用') : null),
        approval.detail ? h('div', { className: 'ah-approval-detail' }, clip(approval.detail, 200)) : null,
        approval.status === 'pending'
          ? h('div', { className: 'ah-approval-actions' },
            h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: busy === approval.id, onClick: () => void decide(approval, 'approved') }, '批准'),
            h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy === approval.id, onClick: () => void decide(approval, 'denied') }, '拒绝'))
          : null);

      return h('section', { className: 'ah-card' },
        h('div', { className: 'ah-card-head' },
          h('h3', null, '审批'),
          h('span', null, pendingCount > 0 ? `${pendingCount} 项待审批` : '没有待处理审批')),
        errorBox(error),
        h('div', { className: 'ah-approvals' }, pending.length === 0
          ? h('div', { className: 'ah-empty' }, '没有待处理审批。完全访问任务和强制移除工作树会先排在这里。')
          : pending.map(row)),
        decided.length > 0
          ? h('div', null,
            h('button', { type: 'button', className: 'ah-fold', 'aria-expanded': historyOpen, onClick: () => setHistoryOpen((value) => !value) },
              h('span', { className: `ah-chevron${historyOpen ? ' is-open' : ''}` }, icons.chevron),
              historyOpen ? '收起历史' : '历史',
              h('span', null, String(decided.length))),
            historyOpen ? h('div', { className: 'ah-approvals' }, decided.slice(0, 30).map(row)) : null)
          : null);
    }

    function WorktreeSection({ overview }) {
      const data = overview.data;
      const trees = Array.isArray(data?.worktrees) ? data.worktrees : [];
      const [form, setForm] = useState({ repo: '', name: '', startPoint: '' });
      const [statuses, setStatuses] = useState({});
      const [confirmForce, setConfirmForce] = useState('');
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [notice, setNotice] = useState(null);

      const act = useCallback(async (key, runner) => {
        setBusy(key);
        setError('');
        try {
          await runner();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      }, []);

      const create = () => act('create', async () => {
        if (!form.repo.trim() || !form.name.trim()) return;
        setNotice(null);
        const body = { repo: form.repo.trim(), name: form.name.trim() };
        if (form.startPoint.trim()) body.start_point = form.startPoint.trim();
        await api('/worktrees', { method: 'POST', body });
        setForm((previous) => ({ ...previous, name: '', startPoint: '' }));
        await overview.reload();
      });

      const refreshStatus = (tree) => act(`status:${tree.id}`, async () => {
        const answer = await api(`/worktrees/status?id=${encodeURIComponent(tree.id)}`);
        setStatuses((previous) => ({ ...previous, [tree.id]: answer.status ?? null }));
        await overview.reload();
      });

      const remove = (tree, force) => act(`remove:${tree.id}`, async () => {
        setNotice(null);
        const body = { id: tree.id };
        if (force) body.force = true;
        const answer = await api('/worktrees/remove', { method: 'POST', body });
        if (answer?.pendingApproval) {
          // Keep the force button armed: after approving, the user must click
          // it again to consume the approval and actually remove the tree.
          setConfirmForce(tree.id);
        } else {
          setConfirmForce('');
        }
        if (answer?.pendingApproval) {
          setNotice({
            title: `强制移除“${clip(tree.branch, 40)}”需要审批`,
            detail: `${answer.pendingApproval.summary ?? '强制移除工作树'} · 批准后再点一次“强制移除”。`,
          });
        }
        setStatuses((previous) => {
          const next = { ...previous };
          delete next[tree.id];
          return next;
        });
        await overview.reload();
      });

      // First click removes without force. A dirty tree fails there, which arms
      // the second click: force removal goes through the approval queue.
      const firstRemove = async (tree) => {
        setBusy(`remove:${tree.id}`);
        setError('');
        setNotice(null);
        try {
          const answer = await api('/worktrees/remove', { method: 'POST', body: { id: tree.id } });
          setConfirmForce('');
          if (answer?.pendingApproval) {
            setNotice({
              title: `移除“${clip(tree.branch, 40)}”需要审批`,
              detail: `${answer.pendingApproval.summary ?? '移除工作树'} · 批准后再试一次。`,
            });
          }
          await overview.reload();
        } catch (failure) {
          setError(`${messageOf(failure)}。如果 checkout 有未提交的改动，点“强制移除（需审批）”创建审批。`);
          setConfirmForce(tree.id);
        } finally {
          setBusy('');
        }
      };

      return h('section', { className: 'ah-card' },
        h('div', { className: 'ah-card-head' },
          h('h3', null, '工作树'),
          h('span', null, `${trees.length} · 隔离分支`)),
        h('div', { className: 'ah-wtree-form' },
          h('input', {
            className: 'ah-input',
            value: form.repo,
            placeholder: '仓库路径，例如 D:\\work\\repo',
            'aria-label': '仓库路径',
            onChange: (event) => setForm((previous) => ({ ...previous, repo: event.target.value })),
          }),
          h('input', {
            className: 'ah-input',
            value: form.name,
            placeholder: '分支名，例如 feat/task-board',
            'aria-label': '分支名',
            onChange: (event) => setForm((previous) => ({ ...previous, name: event.target.value })),
          }),
          h('input', {
            className: 'ah-input',
            value: form.startPoint,
            placeholder: '起点（默认 HEAD）',
            'aria-label': '起点',
            onChange: (event) => setForm((previous) => ({ ...previous, startPoint: event.target.value })),
          }),
          h('button', {
            type: 'button',
            className: 'ah-btn ah-btn-primary',
            disabled: busy === 'create' || !form.repo.trim() || !form.name.trim(),
            onClick: () => void create(),
          }, busy === 'create' ? '创建中…' : '创建工作树')),
        notice ? h('div', { className: 'ah-notice' },
          h('div', null, h('b', null, notice.title), h('small', null, notice.detail)),
          h('button', { type: 'button', className: 'ah-icon-btn', onClick: () => setNotice(null), 'aria-label': '关闭' }, icons.close)) : null,
        errorBox(error),
        h('div', { className: 'ah-worktrees' }, trees.length === 0
          ? h('div', { className: 'ah-empty' }, overview.loading ? '正在读取工作树…' : '还没有工作树。先从一个仓库创建，再把任务指向它作为工作目录。')
          : trees.map((tree) => {
            const info = statuses[tree.id];
            const dirty = info ? Boolean(info.dirty) : null;
            const ahead = info && Number.isFinite(info.ahead) ? info.ahead : null;
            return h('div', { className: 'ah-worktree', key: tree.id },
              h('div', { className: 'ah-worktree-head' },
                h('strong', null, tree.branch || '（detached）'),
                h('span', { className: 'ah-wsession-state' }, tree.status === 'removed' ? '已移除' : tree.status === 'missing' ? '缺失' : '使用中')),
              h('div', { className: 'ah-worktree-path' }, clip(tree.path || '—', 120)),
              h('div', { className: 'ah-worktree-meta' },
                dirty === null ? h('span', { className: 'ah-chip' }, '未检查') : h('span', { className: `ah-chip${dirty ? ' is-warn' : ' is-ok'}` }, dirty ? `${info.changes ?? 1} 处改动` : '干净'),
                ahead === null ? null : h('span', { className: 'ah-chip' }, `领先 ${ahead} 个提交`),
                tree.taskId ? h('span', { className: 'ah-chip' }, `任务 ${clip(tree.taskId, 12)}`) : null),
              h('div', { className: 'ah-worktree-actions' },
                h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy === `status:${tree.id}`, onClick: () => void refreshStatus(tree) }, icons.refresh, '刷新'),
                confirmForce === tree.id
                  ? h('button', { type: 'button', className: 'ah-btn', disabled: busy === `remove:${tree.id}`, onClick: () => void remove(tree, true) }, '强制移除（需审批）')
                  : h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', disabled: busy === `remove:${tree.id}`, onClick: () => firstRemove(tree) }, '移除'),
                confirmForce === tree.id
                  ? h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: () => setConfirmForce('') }, '取消')
                  : null));
          })),
        h('p', { className: 'ah-note' }, '移除会删除 checkout 并保留分支。有未提交改动时需再点一次；强制移除会先走审批。'));
    }

    function TeamMessagesSection({ overview }) {
      const data = overview.data;
      const coordination = data?.coordination ?? {};
      const notes = Array.isArray(coordination.notes) ? coordination.notes : [];
      const messages = Array.isArray(coordination.messages) ? coordination.messages : [];
      const rawUnread = coordination.unread;
      const unread = Number.isFinite(rawUnread) ? rawUnread : Number(rawUnread?.unread ?? 0);
      const [draft, setDraft] = useState({ key: '', value: '' });
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [messagesOpen, setMessagesOpen] = useState(true);

      const act = useCallback(async (key, runner) => {
        setBusy(key);
        setError('');
        try {
          await runner();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      }, []);

      const saveNote = () => act('note', async () => {
        const key = draft.key.trim();
        const value = draft.value.trim();
        if (!key || !value) return;
        await api('/coordination/notes', { method: 'POST', body: { key, value } });
        setDraft({ key: '', value: '' });
        await overview.reload();
      });

      const deleteNote = (note) => act(`note:${note.key}`, async () => {
        await api('/coordination/notes', { method: 'DELETE', body: { key: note.key } });
        await overview.reload();
      });

      return h('section', { className: 'ah-card' },
        h('div', { className: 'ah-card-head' },
          h('h3', null, '团队消息'),
          h('span', null, `${notes.length} 条笔记 · ${unread > 0 ? `${unread} 条未读` : '没有未读'}`)),
        errorBox(error),
        h('div', { className: 'ah-note-input' },
          h('input', {
            className: 'ah-input',
            value: draft.key,
            placeholder: '笔记键，例如 p5-status',
            maxLength: 80,
            'aria-label': '笔记键',
            onChange: (event) => setDraft((previous) => ({ ...previous, key: event.target.value })),
          }),
          h('input', {
            className: 'ah-input',
            value: draft.value,
            placeholder: '共享事实',
            'aria-label': '笔记内容',
            onChange: (event) => setDraft((previous) => ({ ...previous, value: event.target.value })),
          }),
          h('button', {
            type: 'button',
            className: 'ah-btn',
            disabled: busy === 'note' || !draft.key.trim() || !draft.value.trim(),
            onClick: () => void saveNote(),
          }, '保存笔记')),
        h('div', { className: 'ah-notes' }, notes.length === 0
          ? h('div', { className: 'ah-empty' }, overview.loading ? '正在读取团队笔记…' : '还没有共享笔记。加一条，架构师和工作智能体就能读到。')
          : notes.slice(0, 20).map((note) => h('div', { className: 'ah-note-row', key: note.key },
            h('div', { className: 'ah-note-main' },
              h('strong', null, clip(note.key, 60)),
              h('small', null, clip(note.value, 240)),
              note.updatedAt ? h('small', null, relativeTime(note.updatedAt)) : null),
            h('button', { type: 'button', className: 'ah-icon-btn', disabled: busy === `note:${note.key}`, onClick: () => void deleteNote(note), 'aria-label': `删除笔记 ${note.key}` }, icons.close)))),
        h('button', { type: 'button', className: 'ah-fold', 'aria-expanded': messagesOpen, onClick: () => setMessagesOpen((value) => !value) },
          h('span', { className: `ah-chevron${messagesOpen ? ' is-open' : ''}` }, icons.chevron),
          '最近消息',
          h('span', null, unread > 0 ? `${unread} 条未读 / ${messages.length}` : String(messages.length))),
        messagesOpen
          ? h('div', { className: 'ah-msg-list' }, messages.length === 0
            ? h('div', { className: 'ah-empty' }, '还没有团队消息。')
            : messages.slice(0, 20).map((message) => h('div', { className: 'ah-msg-line', key: message.id },
              h('div', { className: 'ah-msg-line-head' },
                h('b', null, clip(message.from || '未知', 20)),
                h('span', null, '→'),
                h('b', null, clip(message.to || 'all', 20)),
                h('span', { style: { marginLeft: 'auto' } }, relativeTime(message.at))),
              h('p', null, clip(message.text, 400)))))
          : null);
    }

    /** Named agent teams list at most this many models, like the automatic roster (team-mode.ts `TEAM_MODELS_MAX`). */
    const TEAM_MODELS_MAX = 24;
    const TEAM_MODELS_FULL = '最多 24 个模型，以保持主控的提示简短。';

    /** A roster entry ID the backend accepts: ASCII letters, digits, `_` and `-` (team-mode.ts `rosterId`). */
    function rosterId(model, taken) {
      const base = `${model.provider}-${model.model || 'default'}`
        .toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72) || model.provider;
      let id = base;
      for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
      taken.add(id);
      return id;
    }

    /** `N 个模型 · 由 X 主控`: the lead's own row when it lists one (team-mode.ts `teamDetail`). */
    function teamDetail(profile, agents) {
      const architect = profile?.architect ?? {};
      const workers = Array.isArray(profile?.workers) ? profile.workers : [];
      const lead = workers.find((worker) => worker?.provider === architect.agent && worker?.model === architect.model);
      const harness = agents.find((item) => item.id === architect.agent)?.name ?? architect.agent ?? 'default';
      return `${workers.length} 个模型 · 由 ${lead?.name ?? `${architect.model && architect.model !== 'default' ? architect.model : '默认'} · ${harness}`} 主控`;
    }

    function TeamsTab({ overview }) {
      const data = overview.data;
      const agents = data?.agents ?? [];
      const defaults = data?.defaults ?? {};
      const profiles = profilesOf(data);
      // Named agent teams are the list (team-mode.ts `namedTeams`); the other
      // saved setups belong to the 架构师与工作智能体 dialog.
      const teams = namedTeamsOf(data);
      const teamOn = teamEnabledOf(data);
      const activeId = activeProfileOf(data)?.id ?? '';
      const [editor, setEditor] = useState(null);
      const [guidanceDraft, setGuidanceDraft] = useState(null);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [status, setStatus] = useState('');

      // The app-wide guidance (architect.ts `guidanceHelp`, profiles.rs:87-89):
      // every team that sets none of its own follows it. A local draft wins
      // until it is saved, so polling cannot erase typing.
      const savedGuidance = typeof defaults.leadGuidance === 'string' ? defaults.leadGuidance : '';
      const guidance = guidanceDraft ?? savedGuidance;

      const leadAgentOf = useCallback((profile) => agents.find((item) => item.id === profile?.architect?.agent)
        ?? null, [agents]);

      // Installed, dispatchable harnesses only, each with the rows its CLI
      // reports (names and reasoning levels). Saved entries whose harness or
      // model is gone stay in the editor as extras so editing never drops them
      // silently.
      const picker = useMemo(() => buildModelCatalog(data), [data]);
      const catalog = useMemo(() => picker.harnesses
        .filter((item) => item.installed && agents.some((agent) => agent.id === item.id && agent.team && !agent.aliasOf))
        .flatMap((harness) => harness.models.map((row) => ({
          key: `${harness.id}:${row.id}`,
          provider: harness.id,
          harness: harness.name,
          model: row.id,
          name: row.name,
          efforts: (row.reasoningEfforts ?? []).map((effort) => ({
            id: effort.id,
            name: EFFORT_LABELS[effort.id] ?? effort.name ?? effort.id,
          })),
          agent: agents.find((agent) => agent.id === harness.id) ?? null,
        }))), [picker, agents]);

      const saveDefaults = useCallback(async (patch) => {
        setBusy('classic');
        setError('');
        setStatus('');
        try {
          await api('/defaults', { method: 'POST', body: { ...defaults, ...patch } });
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      }, [defaults, overview]);

      /**
       * Settings → Agents → Lead guidance (agent-teams.ts `guidanceSave`, the
       * reference's `architect_set_lead_guidance`, profiles.rs:337-353): one
       * text for every team that sets none of its own. Blank clears it; the
       * host's answer is what the box shows again. A NUL byte is refused by
       * the host and its message is shown.
       */
      const saveGuidance = async () => {
        if (busy) return;
        setBusy('guidance');
        setError('');
        setStatus('');
        try {
          const wanted = guidance.trim();
          await api('/lead-guidance', { method: 'PUT', body: { guidance: wanted || null } });
          await overview.reload();
          setGuidanceDraft(null);
          setStatus(wanted ? '主导指导已保存。每个团队从下一轮开始遵循。' : '主导指导已清空。团队使用内置规则。');
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      const openEditor = (profile) => {
        const workers = Array.isArray(profile?.workers) ? profile.workers : [];
        const chosen = workers.map((worker) => `${worker.provider}:${worker.model}`);
        const leadKey = profile?.architect?.agent != null && profile?.architect?.model != null
          ? `${profile.architect.agent}:${profile.architect.model}`
          : '';
        const efforts = {};
        for (const worker of workers) efforts[`${worker.provider}:${worker.model}`] = worker.effort ?? null;
        setEditor({
          id: profile?.id ?? '',
          name: profile?.name ?? '',
          selected: chosen,
          // Only included models can lead; the first one leads until another is chosen.
          lead: chosen.includes(leadKey) ? leadKey : '',
          // The lead's effort is its own; its worker entry keeps the row's.
          leadEffort: chosen.includes(leadKey) ? (profile.architect.effort ?? null) : null,
          efforts,
          filter: '',
        });
        setError('');
        setStatus('');
      };

      const closeEditor = () => setEditor(null);

      const updateEditor = (patch) => setEditor((previous) => (previous ? { ...previous, ...patch } : previous));

      const toggleModel = (key) => setEditor((previous) => {
        if (!previous) return previous;
        const wasLead = previous.lead === key;
        const selected = previous.selected.includes(key)
          ? previous.selected.filter((item) => item !== key)
          // At the cap an unchecked row stays unchecked (agent-teams.ts `sync`).
          : (previous.selected.length >= TEAM_MODELS_MAX ? previous.selected : previous.selected.concat([key]));
        return {
          ...previous,
          selected,
          lead: !wasLead || selected.includes(key) ? previous.lead : '',
          leadEffort: !wasLead || selected.includes(key) ? previous.leadEffort : null,
        };
      });

      // The saved team being edited: its roster rows no catalog reports any more
      // stay listed, and its limits carry over to the next save.
      const editing = editor ? profiles.find((item) => item.id === editor.id) ?? null : null;
      const savedWorkers = Array.isArray(editing?.workers) ? editing.workers : [];
      const extraModels = savedWorkers
        .filter((worker, index) => savedWorkers.findIndex((item) => item.provider === worker.provider && item.model === worker.model) === index)
        .filter((worker) => !catalog.some((model) => model.key === `${worker.provider}:${worker.model}`))
        .map((worker) => {
          const agent = agents.find((item) => item.id === worker.provider) ?? null;
          return {
            key: `${worker.provider}:${worker.model}`,
            provider: worker.provider,
            harness: agent?.name ?? worker.provider,
            model: worker.model,
            name: String(worker.name ?? worker.model).split(' · ')[0],
            efforts: [],
            agent,
            extra: true,
          };
        });
      const allModels = catalog.concat(extraModels);
      const query = (editor?.filter ?? '').trim().toLowerCase();
      const groups = [];
      if (editor) {
        const seen = new Set();
        for (const model of allModels) {
          if (seen.has(model.key)) continue;
          seen.add(model.key);
          if (query && !`${model.name} ${model.model} ${model.harness} ${model.key}`.toLowerCase().includes(query)) continue;
          let group = groups.find((item) => item.id === model.provider);
          if (!group) {
            group = { id: model.provider, agent: model.agent, models: [] };
            groups.push(group);
          }
          group.models.push(model);
        }
      }
      // Included models in catalog order, the way the reference reads its checkboxes.
      const included = editor ? allModels.filter((model) => editor.selected.includes(model.key)) : [];
      const leadModel = included.find((model) => model.key === editor?.lead) ?? included[0] ?? null;
      const lead = leadModel?.key ?? '';
      const leadEfforts = leadModel?.efforts ?? [];
      const wantedLeadEffort = editor?.leadEffort ?? null;
      const leadEffort = wantedLeadEffort && leadEfforts.some((level) => level.id === wantedLeadEffort)
        ? wantedLeadEffort
        : null;

      /**
       * Save the team (agent-teams.ts `save()` → `namedTeamSetup`, and the
       * reference's `architect_save_profile`). Nothing is applied by a save:
       * `save_profile` never moves the setup in use or touches the team switch
       * (profiles.rs:214-223), so the switch is sent as it is instead of being
       * left out, which would turn the team back on.
       */
      const saveTeam = async (event) => {
        event.preventDefault?.();
        if (!editor || busy) return;
        const name = editor.name.trim();
        setError('');
        setStatus('');
        if (!name) {
          setError('给这个团队起个名字。');
          return;
        }
        // Two team profiles may not share a name, case-insensitively (profiles.rs:190-196).
        if (profiles.some((item) => item.id !== editor.id && String(item.name ?? '').trim().toLowerCase() === name.toLowerCase())) {
          setError('已经有同名的团队配置。');
          return;
        }
        if (included.length === 0 || !leadModel) {
          setError('至少选择一个模型。');
          return;
        }
        if (included.length > TEAM_MODELS_MAX) {
          setError(TEAM_MODELS_FULL);
          return;
        }
        // The limits of the team being edited, else of the setup in use
        // (`editing?.setup.config ?? library?.lastSetup?.config`).
        const previous = editing;
        const limits = previous ?? activeProfileOf(data);
        // This editor lists harness models only; a provider chosen in the model
        // picker survives as long as the same (harness, model) pair is kept.
        const keptProviderId = (saved, agentId, modelId) => (
          saved && saved.agent === agentId && saved.model === modelId && typeof saved.providerId === 'string'
            ? saved.providerId
            : null
        );
        const savedLead = previous?.architect?.agent === leadModel.provider && previous?.architect?.model === leadModel.model;
        const taken = new Set();
        const profile = {
          id: editor.id || `team-${Date.now().toString(36)}`,
          name,
          // A named agent team: its lead may only orchestrate the models it lists.
          rosterOnly: true,
          architect: {
            mode: 'session',
            agent: leadModel.provider,
            providerId: keptProviderId(previous?.architect, leadModel.provider, leadModel.model),
            model: leadModel.model,
            // The lead's effort applies to the lead only. A lead that states no
            // levels keeps the effort it was saved with.
            effort: leadEfforts.length > 0 ? (leadEffort || null) : (savedLead ? (previous.architect.effort ?? null) : null),
          },
          leadGuidance: typeof limits?.leadGuidance === 'string' ? limits.leadGuidance : '',
          workers: included.map((model) => {
            const saved = savedWorkers.find((item) => item.provider === model.provider && item.model === model.model) ?? null;
            return {
              id: rosterId(model, taken),
              name: `${model.name} · ${model.harness}`.slice(0, 80),
              provider: model.provider,
              providerId: keptProviderId(saved, model.provider, model.model),
              model: model.model,
              effort: rowEffort(model),
              enabled: true,
            };
          }),
          maxParallel: Number(limits?.maxParallel) || 0,
          workspace: 'shared',
          updatedAt: Date.now(),
        };
        const exists = profiles.some((item) => item.id === profile.id);
        const next = exists
          ? profiles.map((item) => (item.id === profile.id ? profile : item))
          : profiles.concat([profile]);
        setBusy('team');
        try {
          await api('/profiles', { method: 'PUT', body: { profiles: next, activeProfileId: activeId, teamEnabled: teamOn } });
          setEditor(null);
          await overview.reload();
          setStatus(teamOn && profile.id === activeId
            ? `团队“${name}”已保存并使用中。`
            : `团队“${name}”已保存。${teamOn ? '在模型选择器里选它即可使用。' : '团队当前关闭，打开后即可使用。'}`);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      const removeProfile = async (profile) => {
        if (busy || profiles.length <= 1) return;
        setBusy(`delete-${profile.id}`);
        setError('');
        setStatus('');
        try {
          const next = profiles.filter((item) => item.id !== profile.id);
          const nextActive = next.some((item) => item.id === activeId) ? activeId : next[0].id;
          await api('/profiles', { method: 'PUT', body: { profiles: next, activeProfileId: nextActive, teamEnabled: teamOn } });
          if (editor?.id === profile.id) setEditor(null);
          await overview.reload();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy('');
        }
      };

      // One roster row (agent-teams.ts `renderModels`): include, lead, and the
      // worker effort for a model that advertises levels. "Default effort" is
      // the harness's own; a level the model no longer lists is not offered.
      const effortOptions = (efforts) => [
        h('option', { key: '', value: '' }, '默认强度'),
        ...efforts.map((level) => h('option', { key: level.id, value: level.id }, level.name)),
      ];
      // The effort a row saves: its choice while the model still states that level.
      const rowEffort = (model) => {
        const value = editor?.efforts?.[model.key] ?? null;
        return value && model.efforts.some((level) => level.id === value) ? value : null;
      };

      const modelRow = (model) => {
        const checked = included.some((item) => item.key === model.key);
        // An unchecked row is refused once the team is full.
        const full = !checked && included.length >= TEAM_MODELS_MAX;
        const label = `${model.name} · ${model.harness}`;
        return h('div', { className: 'ah-team-model', key: model.key, title: full ? TEAM_MODELS_FULL : undefined },
          h('label', { className: 'ah-team-check' },
            h('input', {
              type: 'checkbox',
              checked,
              disabled: full,
              'aria-label': `包含 ${label}`,
              onChange: () => toggleModel(model.key),
            }),
            h('span', null, model.extra ? `${model.name} · ${model.harness}（已保存）` : model.name)),
          h('label', { className: 'ah-team-lead' },
            h('input', {
              type: 'radio',
              name: 'ah-team-lead',
              checked: checked && lead === model.key,
              disabled: !checked,
              'aria-label': `${label} 主控`,
              // Another lead starts on that model's default effort (agent-teams.ts `sync`).
              onChange: () => updateEditor({ lead: model.key, leadEffort: null }),
            }),
            h('span', null, '主控')),
          model.efforts.length === 0 ? null : h('select', {
            className: 'ah-select ah-team-effort',
            value: rowEffort(model) ?? '',
            disabled: !checked,
            'aria-label': `${label} 的工作强度`,
            onChange: (event) => updateEditor({ efforts: { ...editor.efforts, [model.key]: event.target.value || null } }),
          }, effortOptions(model.efforts)));
      };

      return h('div', { className: 'ah-root' },
        errorBox(error),
        h('section', { className: 'ah-card' },
          h('div', { className: 'ah-rows' },
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' },
                h('strong', null, '经典团队设置'),
                h('small', null, '开启后，团队入口打开“架构师与工作智能体”面板。')),
              h('div', { className: 'ah-row-value' },
                h(Toggle, {
                  checked: Boolean(defaults.classicTeamSetup),
                  label: '经典团队设置',
                  onChange: (value) => void saveDefaults({ classicTeamSetup: value }),
                }))),
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' },
                h('strong', null, '智能体团队'),
                h('small', null, '在模型选择器里选一个团队，主控只编排它包含的模型。')),
              h('div', { className: 'ah-row-value' },
                editor ? null : h('button', { type: 'button', className: 'ah-btn', onClick: () => openEditor(null) }, icons.plus, '新建团队'))),
            h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' },
                h('strong', null, '主导指导'),
                h('small', null, '追加到架构师的内置规则，对每个团队生效。')),
              h('div', { className: 'ah-row-value' },
                h('button', {
                  type: 'button',
                  className: 'ah-btn',
                  disabled: busy === 'guidance',
                  onClick: () => void saveGuidance(),
                }, busy === 'guidance' ? h('span', { className: 'ah-spinner' }) : null, '保存')))),
          h('div', { className: 'ah-guidance-row' },
            h('textarea', {
              className: 'ah-textarea',
              rows: 3,
              value: guidance,
              spellCheck: false,
              placeholder: '留空则使用内置规则。例如：你只负责主导，从不自己改文件。',
              'aria-label': '主导指导',
              disabled: busy === 'guidance',
              onChange: (event) => { setGuidanceDraft(event.target.value); setStatus(''); },
            })),
          status ? h('p', { className: 'ah-team-status', role: 'status' }, status) : null,
          // What "Use a single agent" leaves: nothing runs a team until a setup is applied again.
          teamOn ? null : h('p', { className: 'ah-team-status', role: 'status' }, TEAM_OFF_NOTE),
          teams.length === 0
            ? h('div', { className: 'ah-empty' }, '还没有团队。新建一个团队，选择它可编排的模型和主控模型。')
            : h('div', { className: 'ah-team-list', role: 'list', 'aria-label': '智能体团队' }, teams.map((profile) => h('div', {
              className: 'ah-team-row',
              key: profile.id,
              role: 'listitem',
              title: profile.updatedAt ? `更新于 ${relativeTime(profile.updatedAt)}` : undefined,
            },
            agentAvatar(leadAgentOf(profile), 'is-lg'),
            h('div', { className: 'ah-team-main' },
              h('strong', null, profile.name),
              h('small', null, teamDetail(profile, agents))),
            teamOn && profile.id === activeId ? h('span', { className: 'ah-chip is-ok' }, '使用中') : null,
            h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: () => openEditor(profile) }, '编辑'),
            h('button', {
              type: 'button',
              className: 'ah-icon-btn',
              disabled: profiles.length <= 1 || busy === `delete-${profile.id}`,
              'aria-label': `删除 ${profile.name}`,
              title: profiles.length <= 1 ? '至少保留一个团队' : '删除团队',
              onClick: () => void removeProfile(profile),
            }, icons.close)))),
          editor ? h('form', {
            className: 'ah-team-editor',
            'aria-label': '智能体团队',
            onSubmit: saveTeam,
            // Escape closes the editor, not the Settings page around it.
            onKeyDown: (event) => {
              if (event.key === 'Escape' && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                closeEditor();
              }
            },
          },
          h('label', { className: 'ah-team-field' },
            h('span', null, '团队名称'),
            h('input', {
              className: 'ah-input',
              type: 'text',
              value: editor.name,
              maxLength: 80,
              autoComplete: 'off',
              spellCheck: false,
              placeholder: '评审组',
              'aria-label': '团队名称',
              onChange: (event) => updateEditor({ name: event.target.value }),
            })),
          h('input', {
            className: 'ah-input ah-team-filter',
            type: 'search',
            value: editor.filter,
            autoComplete: 'off',
            spellCheck: false,
            placeholder: '筛选模型…',
            'aria-label': '筛选模型',
            onChange: (event) => updateEditor({ filter: event.target.value }),
          }),
          h('div', { className: 'ah-team-models', role: 'group', 'aria-label': '团队模型' },
            groups.length === 0
              ? h('p', { className: 'ah-note' }, query ? '没有匹配的模型。' : '没有已安装的智能体报告模型。先安装并刷新智能体。')
              : groups.map((group) => h('section', {
                className: 'ah-team-group',
                key: group.id,
                'aria-label': group.agent?.name ?? group.id,
              },
              h('h4', null, group.agent ? agentAvatar(group.agent) : null, group.agent?.name ?? group.id),
              group.models.map(modelRow)))),
          // The lead's own effort; a lead that states no levels has nothing to set.
          leadEfforts.length === 0 ? null : h('label', { className: 'ah-team-field' },
            h('span', null, '主控强度'),
            h('select', {
              className: 'ah-select ah-team-lead-effort',
              value: leadEffort ?? '',
              'aria-label': '主控强度',
              onChange: (event) => updateEditor({ leadEffort: event.target.value || null }),
            }, effortOptions(leadEfforts))),
          h('div', { className: 'ah-team-actions' },
            h('span', { className: 'ah-team-model-count', 'aria-live': 'polite' },
              included.length >= TEAM_MODELS_MAX ? TEAM_MODELS_FULL : (included.length ? `${included.length} 个模型` : '选择模型')),
            h('button', { type: 'button', className: 'ah-btn', onClick: closeEditor }, '取消'),
            h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: busy === 'team' },
              busy === 'team' ? h('span', { className: 'ah-spinner' }) : null,
              busy === 'team' ? '保存中…' : '保存团队'))) : null,
          h('p', { className: 'ah-note' }, '团队是一份命名配置：主控只能编排所选模型，并且必须是其中之一。保存后在模型选择器里选它即可使用。')));
    }

    const money = (usd) => (usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`);
    const percent = (value) => `${Math.round(value * 100)}%`;

    /** `model-routing.ts` `MODES`: Cheap takes the lowest cost above the minimum chance of success and moves up only if review fails; Best takes the likeliest to succeed. */
    const ROUTING_MODE_OPTIONS = [
      { id: 'cheapest', label: '最便宜' },
      { id: 'balanced', label: '均衡' },
      { id: 'quality', label: '最佳' },
    ];
    /** `model-tiers.ts` `TIERS`: strongest first; a model with no tier sits in 未分级. */
    const ROUTING_TIERS = ['S', 'A', 'B', 'C', 'D'];
    const ROUTING_HELP = 'Panda Router 在本地运行：对每个任务预测哪些已安装的模型可能成功，再按模式选一个。均衡权衡成功率与成本；最便宜取成功率不低于下限的最低成本，评审不过才往上走；最佳取最可能成功的。';
    const TIERS_HELP = '分级在 Panda Router 的选择里权重最大：一个模型的成功率 70% 看分级、30% 看路由器自己的评分，所以分级高的通常先被选中。未分级的模型沿用路由器自己的评分。';
    const UNRATED_HELP = 'Panda Router 没有这个模型的评分。给它分级后路由器才会用它。';
    const POOL_HELP = '关闭的框架和模型永远不会被选作团队 worker：Panda Router 跳过它们，配置和回退不会派给它们，失败的 worker 也不会换到它们上。主导被明确要求使用的模型仍然会运行。';
    const HEALTH_HELP = '这些模型的运行失败过，冷却结束前 Panda Router 跳过它们；某个框架上的 worker 如果用的是其中之一，会换到另一个框架上的同一个模型。「立即允许」让路由器重新选它。';

    /** One row of a route preview (`model-routing.ts` `row`): label, name, chance of success, estimated cost. */
    function routeRow(label, entry, agents, isPick, key) {
      const agent = agents.find((item) => item.id === entry.agent);
      return h('div', { className: `ah-route-row${isPick ? ' is-pick' : ''}`, key },
        h('span', { className: 'ah-route-label' }, label),
        h('span', { className: 'ah-route-name', title: entry.model }, agentAvatar(agent, 'ah-routing-logo'), entry.name ?? entry.model),
        h('span', null, percent(entry.pSuccess ?? 0)),
        h('span', null, money(entry.estCostUsd ?? 0)));
    }

    /**
     * Settings → 模型路由 (`model-routing.ts`): Panda Router's switch, its
     * mode and minimum chance of success, a preview for a task, the models
     * paused after failures, the models teams may use, and their ranks
     * (`model-tiers.ts`).
     */
    function RoutingTab({ overview }) {
      const data = overview.data;
      const routing = data?.routing ?? { enabled: true, mode: 'balanced', minP: 0.5 };
      const agents = data?.agents ?? [];
      const installed = agents.filter((item) => item.installed);
      const [mode, setMode] = useState(routing.mode);
      const [minP, setMinP] = useState(routing.minP);
      const [enabled, setEnabled] = useState(routing.enabled !== false);
      const [text, setText] = useState('');
      const [result, setResult] = useState(null);
      const [busy, setBusy] = useState('');
      const [error, setError] = useState('');
      const [unhealthy, setUnhealthy] = useState([]);
      // The switched-off models as the server last confirmed them (`saved`), and as shown while a save runs (`shown`).
      const [saved, setSaved] = useState({ providers: [], models: [] });
      const [shown, setShown] = useState({ providers: [], models: [] });
      const [poolLoaded, setPoolLoaded] = useState(false);
      const [tiers, setTiers] = useState({});
      const [rankable, setRankable] = useState([]);
      const [expanded, setExpanded] = useState('');
      const [menu, setMenu] = useState('');
      const [resetAsk, setResetAsk] = useState(false);
      // The clock the countdowns are read against: each render reads it again.
      const clock = Date.now();

      useEffect(() => {
        setMode(routing.mode);
        setMinP(routing.minP);
        setEnabled(routing.enabled !== false);
      }, [routing.mode, routing.minP, routing.enabled]);

      const fail = (cause) => setError(cause instanceof Error ? cause.message : String(cause));

      const save = async (patch) => {
        setError('');
        try {
          await api('/routing', { method: 'PUT', body: { routing: patch } });
          await overview.reload();
        } catch (cause) {
          fail(cause);
        }
      };

      /** The rankable models and their ranks. The server leaves out the switched-off and the paused ones, so they are read again whenever either changes. */
      const loadTiers = async () => {
        try {
          const answer = await api('/routing/tiers');
          setTiers(answer?.tiers ?? {});
          setRankable(Array.isArray(answer?.models) ? answer.models : []);
        } catch (cause) {
          fail(cause);
        }
      };
      const loadExclusions = async () => {
        try {
          const answer = await api('/routing/exclusions');
          const next = { providers: answer?.providers ?? [], models: answer?.models ?? [] };
          setSaved(next);
          setShown(next);
          setPoolLoaded(true);
        } catch (cause) {
          fail(cause);
        }
      };
      const loadHealth = async (clear = false, body = {}) => {
        try {
          const answer = await api(clear ? '/routing/health/clear' : '/routing/health', clear ? { method: 'POST', body } : {});
          setUnhealthy(Array.isArray(answer?.unhealthy) ? answer.unhealthy : []);
          if (clear) await loadTiers();
        } catch (cause) {
          fail(cause);
        }
      };
      useEffect(() => {
        void loadHealth();
        void loadExclusions().then(loadTiers);
      }, []);
      // The paused models follow the overview (the page keeps no timer of its
      // own): each reload of the hub state reads the list again.
      const stamp = overview.data;
      useEffect(() => { void loadHealth(); }, [stamp]);

      const chooseMode = (next) => {
        setMode(next);
        void save({ mode: next });
      };
      /** The segment's keys (`trackSegment`): the arrows move, and moving is choosing. */
      const onModeKey = (event) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const buttons = Array.from(event.currentTarget?.querySelectorAll?.('[data-mode]') ?? []);
        const next = buttons[(buttons.findIndex((button) => button.dataset.mode === mode) + step + buttons.length) % buttons.length];
        if (!next) return;
        next.focus?.();
        chooseMode(next.dataset.mode);
      };
      const setMinimum = (value) => {
        const clamped = Math.min(90, Math.max(30, Math.round(Number(value)) || 50));
        setMinP(clamped / 100);
        void save({ minP: clamped / 100 });
      };

      const preview = async () => {
        if (!text.trim()) return;
        setBusy('route');
        setError('');
        try {
          setResult(await api('/route', { method: 'POST', body: { text, mode } }));
        } catch (cause) {
          fail(cause);
        } finally {
          setBusy('');
        }
      };
      const alternatives = result?.ok && result.pick
        ? (result.ranking ?? []).filter((model) => model.cardId !== result.pick.cardId).slice(0, 4)
        : [];

      const providerName = (id) => agents.find((item) => item.id === id)?.name ?? id;
      const modelName = (provider, model) => data?.models?.agents?.[provider]?.models?.find?.((row) => row.id === model)?.name ?? model;
      const minutesLeft = (until) => Math.max(1, Math.ceil((until - clock) / 60_000));

      const providerOff = (id) => shown.providers.includes(id);
      const modelOff = (id, model) => shown.models.some((entry) => entry.provider === id && entry.model === model);
      /** A harness's models: what its CLI reported, else the catalog's ids. */
      const modelsOf = (item) => {
        const live = data?.models?.agents?.[item.id]?.models;
        return (Array.isArray(live) && live.length > 0 ? live : (item.models ?? []).map((id) => ({ id })))
          .filter((row) => row && typeof row.id === 'string' && row.id.length > 0)
          .map((row) => ({ id: row.id, name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id }));
      };
      // Saves send the newest set; a failure of the newest save reverts to the
      // last set the server confirmed.
      const saveExclusions = async (next) => {
        setShown(next);
        try {
          const answer = await api('/routing/exclusions', { method: 'PUT', body: next });
          const confirmed = { providers: answer?.providers ?? [], models: answer?.models ?? [] };
          setSaved(confirmed);
          setShown(confirmed);
          await loadTiers();
        } catch (cause) {
          setShown(saved);
          fail(cause);
        }
      };
      // A harness whose models are not listed still counts as one model on.
      const onCount = installed.filter((item) => !providerOff(item.id))
        .reduce((sum, item) => {
          const list = modelsOf(item);
          return sum + (list.length > 0 ? list.filter((row) => !modelOff(item.id, row.id)).length : 1);
        }, 0);

      const tierOf = (model) => tiers[model.key] ?? null;
      /** `save()`: the newest tiers go out whole; a failure brings back the last confirmed ones. */
      const rank = async (model, tier) => {
        setMenu('');
        const next = { ...tiers };
        if (tier === null) delete next[model.key];
        else next[model.key] = tier;
        setTiers(next);
        try {
          const answer = await api('/routing/tiers', { method: 'PUT', body: { tiers: next } });
          setTiers(answer?.tiers ?? next);
        } catch (cause) {
          setTiers(tiers);
          fail(cause);
        }
      };
      const clearTiers = async () => {
        setResetAsk(false);
        setTiers({});
        try {
          const answer = await api('/routing/tiers', { method: 'PUT', body: { tiers: {} } });
          setTiers(answer?.tiers ?? {});
        } catch (cause) {
          setTiers(tiers);
          fail(cause);
        }
      };
      const inTier = (tier) => rankable.filter((model) => tierOf(model) === tier);
      /** One model as a chip of its tier row, with the menu that moves it (a drag, and a menu for the keyboard). */
      const chip = (model) => h('div', { className: 'ah-tier-chip-wrap', key: model.key, 'data-held': menu === model.key ? '' : undefined },
        h('button', {
          type: 'button',
          className: 'ah-tier-chip',
          title: model.rated ? undefined : UNRATED_HELP,
          'aria-label': `${model.name}${model.rated ? '' : '（未评分）'}`,
          'aria-expanded': menu === model.key,
          onClick: (event) => { event.stopPropagation(); setMenu(menu === model.key ? '' : model.key); },
        },
        model.rated ? null : h('span', { className: 'ah-tier-unrated', 'aria-hidden': 'true' }),
        h('span', { className: 'ah-tier-name' }, model.name),
        h('span', { className: 'ah-tier-providers' },
          h('span', { className: 'ah-tier-logos' }, model.providers.map((id) => agentAvatar({ id }, 'ah-tier-logo'))))),
        h('button', {
          type: 'button',
          className: 'ah-tier-chip-menu',
          'aria-haspopup': 'menu',
          'aria-expanded': menu === model.key,
          'aria-label': `调整 ${model.name} 的分级`,
          onClick: (event) => { event.stopPropagation(); setMenu(menu === model.key ? '' : model.key); },
        }, h('span', { className: 'ah-chevron' }, icons.chevron)),
        menu === model.key
          ? h('div', { className: 'ah-tier-menu', role: 'menu', 'aria-label': `${model.name} 的分级` },
            [...ROUTING_TIERS, null].map((tier) => h('button', {
              key: tier ?? 'none',
              type: 'button',
              role: 'menuitemradio',
              'aria-checked': tierOf(model) === tier,
              className: tierOf(model) === tier ? 'is-active' : '',
              onClick: (event) => { event.stopPropagation(); void rank(model, tier); },
            }, tier ?? '未分级')))
          : null);

      return h('div', { className: 'ah-root', onClick: () => { if (menu) setMenu(''); } },
        errorBox(error),
        h('section', { className: 'ah-card' },
          h('div', { className: 'ah-row' },
            h('div', { className: 'ah-row-label' },
              h('strong', { title: ROUTING_HELP }, '模型路由'),
              h('small', null, '在本地为每个任务挑一个最可能成功的模型，不联网。'))),
          h('div', { className: 'ah-row' },
            h('div', { className: 'ah-row-label' }, h('strong', null, '本地选择 Worker 模型'),
              h('small', null, '关闭时 model:auto 用主导自己的模型，团队的 worker 也不会自动换模型。')),
            h('div', { className: 'ah-row-value' },
              h(Toggle, {
                checked: enabled,
                label: '本地选择 Worker 模型',
                // Off: nothing is routed, so an earlier preview no longer applies.
                onChange: (value) => { setEnabled(value); if (!value) setResult(null); void save({ enabled: value }); },
              }))),
          h('div', { className: 'ah-row' },
            h('div', { className: 'ah-row-label' },
              h('strong', null, '模式'),
              h('small', null, mode === 'cheapest'
                ? '最低成本优先：成功率不低于下限才入选，评审不过才往上走。'
                : mode === 'quality' ? '最佳优先：取最可能成功的模型。' : '均衡：权衡成功率与成本。')),
            h('div', { className: 'ah-row-value' },
              h('div', { className: 'ah-seg', role: 'radiogroup', 'aria-label': '路由模式', onKeyDown: onModeKey },
                ROUTING_MODE_OPTIONS.map((item) => h('button', {
                  key: item.id,
                  'data-mode': item.id,
                  type: 'button',
                  role: 'radio',
                  'aria-checked': mode === item.id,
                  tabIndex: mode === item.id ? 0 : -1,
                  className: mode === item.id ? 'is-active' : '',
                  onClick: () => chooseMode(item.id),
                }, item.label))))),
          mode === 'cheapest'
            ? h('div', { className: 'ah-row' },
              h('div', { className: 'ah-row-label' },
                h('strong', null, '最低成功率'),
                h('small', null, '只从这个成功率及以上的模型里取最便宜的一个（30–90%）。')),
              h('div', { className: 'ah-row-value' },
                h('input', {
                  className: 'ah-input ah-num',
                  type: 'number',
                  min: 30,
                  max: 90,
                  step: 1,
                  value: Math.round(minP * 100),
                  'aria-label': '最低成功率（百分比）',
                  onChange: (event) => setMinP(Number(event.target.value) / 100),
                  onBlur: (event) => setMinimum(event.target.value),
                  onKeyDown: (event) => { if (event.key === 'Enter') setMinimum(event.currentTarget.value); },
                })))
            : null,
          h('div', { className: 'ah-row' },
            h('div', { className: 'ah-row-label' },
              h('strong', null, '分析器'),
              // The plugin ships no ONNX profiler: the keyword heuristic stands in, and the page says so.
              h('small', { className: 'ah-routing-status', role: 'status' }, '关键词启发式：本插件不带 ONNX profiler，路由使用关键词启发式。')))),
        enabled ? null : h('p', { className: 'ah-note ah-routing-off' }, '路由已关闭。打开后可以试一试。'),
        h('div', { className: 'ah-heading' }, h('h3', null, '试一试')),
        h('section', { className: 'ah-card ah-routing-try' },
          h('textarea', {
            className: 'ah-textarea',
            value: text,
            rows: 3,
            disabled: !enabled,
            spellCheck: false,
            placeholder: '描述一个任务，看 Panda Router 会选哪个模型。',
            'aria-label': '要路由的任务',
            onChange: (event) => setText(event.target.value),
          }),
          h('div', { className: 'ah-routing-try-actions' },
            h('button', {
              type: 'button',
              className: 'ah-btn',
              disabled: !enabled || busy === 'route' || !text.trim(),
              onClick: () => void preview(),
            }, busy === 'route' ? h('span', { className: 'ah-spinner' }) : null, busy === 'route' ? '路由中…' : '路由')),
          result?.ok
            ? h('div', { className: 'ah-route-result', role: 'status', 'aria-live': 'polite' },
              h('p', { className: 'ah-route-summary' }, `难度 ${result.difficulty}/10 · ${result.category ?? ''} · 关键词启发式 · ${Math.round(result.latencyMs ?? 0)} ms`),
              result.pick
                ? h('ul', { className: 'ah-route-rows', 'aria-label': '路由结果' },
                  h('li', { key: 'pick' }, routeRow('选中', result.pick, agents, true, 'pick')),
                  alternatives.map((model, index) => h('li', { key: `${model.agent}-${model.model}-${index}` }, routeRow('备选', model, agents, false, `${model.agent}-${model.model}-${index}`))))
                : h('p', { className: 'ah-route-none' }, '没有评级合适的模型。由主导来选择。'))
            : null),
        unhealthy.length === 0 ? null : h('section', { className: 'ah-card ah-routing-health', role: 'group', 'aria-label': '不可用的模型' },
          h('div', { className: 'ah-row' },
            h('div', { className: 'ah-row-label' },
              h('strong', { title: HEALTH_HELP }, '不可用的模型'),
              h('small', null, '这些模型的运行失败过，冷却结束前不选。')),
            h('div', { className: 'ah-row-value' },
              h('button', { type: 'button', className: 'ah-btn', 'aria-label': '现在允许全部不可用的模型', onClick: () => void loadHealth(true) }, '全部允许'))),
          h('div', { className: 'ah-routing-health-rows' }, unhealthy.map((entry) => {
            const key = `${entry.provider}\n${entry.model}\n${entry.failures}`;
            const label = `${modelName(entry.provider, entry.model)} · ${providerName(entry.provider)}`;
            const left = entry.providerDown
              ? `${providerName(entry.provider)} 的全部模型暂停 ${minutesLeft(entry.until)} 分钟`
              : `暂停 ${minutesLeft(entry.until)} 分钟`;
            return h('div', { className: 'ah-row ah-routing-health-row', key },
              h('div', { className: 'ah-routing-health-main' },
                agentAvatar({ id: entry.provider }, 'ah-routing-logo'),
                h('strong', { title: entry.reason }, label),
                h('small', { className: 'ah-routing-health-left' }, left)),
              h('button', {
                type: 'button',
                className: 'ah-btn',
                'aria-label': `现在允许 ${label}`,
                onClick: () => void loadHealth(true, { provider: entry.provider, model: entry.model }),
              }, '立即允许'));
          }))),
        h('section', { className: 'ah-card ah-routing-pool', role: 'group', 'aria-label': '用于团队的模型', 'aria-busy': String(!poolLoaded) },
          h('div', { className: 'ah-row' },
            h('div', { className: 'ah-row-label' },
              h('strong', { title: POOL_HELP }, '用于团队的模型'),
              h('small', { className: 'ah-routing-pool-note', role: 'status', 'data-live': '' }, `${onCount} 个模型开启`))),
          onCount === 0 && poolLoaded && installed.length > 0
            ? h('p', { className: 'ah-routing-pool-warning', role: 'alert' }, '没有开启任何团队模型。工作者将使用主导的模型。')
            : null,
          h('div', { className: 'ah-routing-pool-rows' }, installed.map((item) => {
            const open = expanded === item.id;
            return h('div', { className: 'ah-routing-pool-harness', key: item.id, 'data-provider': item.id },
              h('div', { className: 'ah-row ah-routing-pool-row' },
                h('button', {
                  type: 'button',
                  className: 'ah-routing-pool-expand',
                  'aria-expanded': String(open),
                  'aria-controls': `ah-routing-pool-${item.id}`,
                  'aria-label': `${item.name} 的模型`,
                  onClick: () => setExpanded(open ? '' : item.id),
                }, h('span', { className: `ah-chevron${open ? ' is-open' : ''}` }, icons.chevron), agentAvatar(item, 'ah-routing-logo'), h('strong', null, item.name)),
                h(Toggle, {
                  checked: !providerOff(item.id),
                  label: `将 ${item.name} 用于团队`,
                  onChange: (value) => void saveExclusions(value
                    ? { ...shown, providers: shown.providers.filter((id) => id !== item.id) }
                    : { ...shown, providers: [...shown.providers, item.id] }),
                })),
              open
                ? h('div', { className: 'ah-routing-pool-models', id: `ah-routing-pool-${item.id}` },
                  modelsOf(item).length > 0
                    ? modelsOf(item).map((row) => h('label', { className: 'ah-row ah-routing-pool-model-row', key: row.id, title: row.id },
                      h('span', { className: 'ah-routing-pool-model-name' }, row.name),
                      h(Toggle, {
                        checked: !providerOff(item.id) && !modelOff(item.id, row.id),
                        disabled: providerOff(item.id),
                        label: `将 ${row.name}（${item.name}）用于团队`,
                        onChange: (value) => void saveExclusions(value
                          ? { ...shown, models: shown.models.filter((entry) => entry.provider !== item.id || entry.model !== row.id) }
                          : { ...shown, models: [...shown.models.filter((entry) => entry.provider !== item.id || entry.model !== row.id), { provider: item.id, model: row.id }] }),
                      })))
                    : h('p', { className: 'ah-routing-pool-empty' }, '没有列出模型。'))
                : null);
          }))),
        h('section', { className: 'ah-card ah-tiers', role: 'group', 'aria-label': '模型分级', 'aria-busy': String(!poolLoaded) },
          h('div', { className: 'ah-row' },
            h('div', { className: 'ah-row-label' },
              h('strong', { title: TIERS_HELP }, '模型分级'),
              h('small', { className: 'ah-tier-help' }, '分级在路由里权重最大。点模型或它旁边的箭头调整分级。')),
            h('div', { className: 'ah-tier-reset-area' },
              resetAsk
                ? h('span', { className: 'ah-tier-reset-confirm', role: 'group', 'aria-label': '清空全部分级' },
                  h('span', null, '清空全部分级？'),
                  h('button', { type: 'button', className: 'ah-btn', onClick: () => void clearTiers() }, '清空分级'),
                  h('button', { type: 'button', className: 'ah-btn', onClick: () => setResetAsk(false) }, '取消'))
                : h('button', { type: 'button', className: 'ah-btn', disabled: Object.keys(tiers).length === 0, onClick: () => setResetAsk(true) }, '重置'))),
          h('div', { className: 'ah-tier-list' }, [...ROUTING_TIERS, null].map((tier) => h('div', {
            className: `ah-tier-row${tier ? '' : ' ah-tier-unranked'}`,
            'data-tier': tier ?? '',
            key: tier ?? 'none',
          },
          h('div', { className: 'ah-tier-label', 'aria-hidden': 'true' }, tier ?? '未分级'),
          h('div', { className: 'ah-tier-body', role: 'group', 'aria-label': tier ? `${tier} 级` : '未分级' },
            inTier(tier).length > 0
              ? inTier(tier).map(chip)
              : h('p', { className: 'ah-tier-empty' }, tier ? '空' : (rankable.length === 0 ? (poolLoaded ? '没有可分级的模型' : '加载中…') : '没有未分级的模型'))))))));
    }

    function TeamModal({ overview, onClose, onSaved, onBoard, embedded = false, sessionId = null }) {
      // In session mode the lead is the conversation itself (architect.rs
      // `ModelSelection::from_session`): the row shows, and its picker changes,
      // the model this session answers with. One directory per session.
      const conversation = useMemo(() => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
        const face = hostServices.conversationFor?.(sessionId) ?? null;
        return face?.available ? face : null;
      }, [sessionId]);
      const sessionSnapshot = useExternalStore(
        (listener) => conversation?.directory?.subscribe?.(listener) ?? (() => {}),
        () => conversation?.directory?.getSnapshot?.() ?? null,
      );
      const sessionModel = useMemo(() => conversationCatalog(sessionSnapshot), [sessionSnapshot]);
      const source = useMemo(() => {
        if (!overview || !Array.isArray(overview.profiles) || overview.profiles.length === 0) return null;
        return clone(overview.profiles.find((item) => item.id === overview.activeProfileId) ?? overview.profiles[0]);
      }, [overview]);
      const [draft, setDraft] = useState(source);
      const [saveAs, setSaveAs] = useState('');
      // The inline rename of the profile line (team-profiles.ts `editName('rename')`).
      const [rename, setRename] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      // Seed for the shared ModelPicker: null means closed. Scope says whether
      // the selection goes to the architect lead or a worker row.
      const [picker, setPicker] = useState(null);
      // 子智能体 roster (GET /subagents?parent_id=): the parent is the current
      // profile or one of its drafted workers, exactly the ids the host records.
      const [subParent, setSubParent] = useState(null);
      const [subAgents, setSubAgents] = useState({ parent: null, rows: [], digest: null, loading: false, error: '' });
      const [subDraft, setSubDraft] = useState({ name: '', agent: '', providerId: null, model: 'default', effort: null, dependsOn: [] });
      const [subForm, setSubForm] = useState(false);
      const [subBusy, setSubBusy] = useState('');
      const modalRef = useRef(null);
      const saveAsRef = useRef(null);
      const renameRef = useRef(null);

      // A name field that opens gets the focus and its text selected, as the
      // reference's editor does (team-profiles.ts `editName`).
      useEffect(() => {
        if (!rename) return;
        renameRef.current?.focus?.();
        renameRef.current?.select?.();
      }, [rename !== null]);

      /**
       * Read one parent's roster. The host answers `{ ok, subagents, digest }`;
       * the digest also rides on `overview.subagents` for the polled surface, so a
       * failed read still renders counts instead of nothing.
       */
      const loadSubagents = useCallback(async (parent) => {
        if (!parent) return [];
        setSubAgents((previous) => ({ ...previous, parent, loading: true, error: '' }));
        try {
          const payload = await api(`/subagents?parent_id=${encodeURIComponent(parent)}`);
          const rows = Array.isArray(payload?.subagents)
            ? payload.subagents
            : (Array.isArray(payload?.rows) ? payload.rows : []);
          setSubAgents({ parent, rows, digest: payload?.digest ?? null, loading: false, error: '' });
          return rows;
        } catch (failure) {
          setSubAgents({ parent, rows: [], digest: null, loading: false, error: messageOf(failure) });
          return [];
        }
      }, []);

      // Capture the opening profile once. Polling refreshes `overview` every
      // few seconds; replacing the draft on each poll would erase edits.
      useEffect(() => { if (!draft && source) setDraft(source); }, [draft, source]);
      useEffect(() => {
        const parent = subParent ?? draft?.id ?? source?.id ?? null;
        if (!parent || subAgents.parent === parent) return;
        void loadSubagents(parent);
      }, [draft?.id, source?.id, subParent, subAgents.parent, loadSubagents]);
      useEffect(() => {
        const onKey = (event) => {
          // While the model picker is open it owns Escape; keep the editor mounted.
          if (event.key === 'Escape' && !picker) onClose?.();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [onClose, picker]);
      // Every hook comes before the loading return below: a component that
      // calls more hooks once its data arrives breaks React's rules (error
      // #310) and takes the whole slot down with it.
      const catalog = useMemo(() => buildModelCatalog(overview), [overview]);

      if (!draft) {
        return h('div', { className: 'ah-root' },
          h('div', {
            className: `ah-overlay${embedded ? ' ah-overlay-embedded' : ''}`,
            onMouseDown: (event) => { if (!embedded && event.target === event.currentTarget) onClose?.(); },
          },
          h('div', { className: 'ah-modal', role: embedded ? 'region' : 'dialog', 'aria-modal': embedded ? undefined : 'true', 'aria-label': '架构师与工作智能体' },
            h('div', { className: 'ah-loading' }, h('span', { className: 'ah-spinner' }), '正在读取团队配置…'))));
      }

      const agents = overview?.agents ?? [];
      const teamAgents = agents.filter((item) => item.team);
      const installedTeamAgents = teamAgents.filter((item) => item.installed);
      const selectable = installedTeamAgents.length > 0 ? installedTeamAgents : teamAgents;
      // Worker rows only offer harnesses that can really run a worker: a real
      // adapter plus team support. Detect-only rows (GLM/MiMo aliases, Kimi,
      // Antigravity) would only build an unsaveable profile; installed CLIs sort
      // first and the picker labels availability on every row.
      const workerAgents = agents
        .filter((item) => item.adapter && item.team)
        .sort((left, right) => Number(Boolean(right.installed)) - Number(Boolean(left.installed)));
      const workerPickerData = { ...(overview ?? {}), agents: workerAgents };
      const profiles = Array.isArray(overview?.profiles) ? overview.profiles : [];
      const workersDraft = Array.isArray(draft.workers) ? draft.workers : [];
      const architect = draft.architect ?? { mode: 'session', agent: null, model: null, effort: null };
      // In session mode the DSH session itself plans and reviews: the row names
      // that, never a CLI and model that nothing would run. (A pick used to be
      // stored here unused; it now switches the mode, see `applyPicker`.)
      const sessionLeads = architect.mode !== 'cli';
      const sessionView = conversationLabel(sessionModel);
      const leadAgent = sessionLeads ? null : (agents.find((item) => item.id === architect.agent) ?? null);
      const leadName = leadAgent?.name ?? (sessionLeads ? '当前会话' : (architect.agent ?? '未设置'));
      const leadModel = architect.model || 'default';
      // Display names come from the live catalog (built above, with the other
      // hooks), so a row reads `Claude Opus 5` instead of the raw id.
      const leadProviderName = providerNameOf(catalog, architect.providerId);
      const leadModelName = modelNameOf(catalog, architect.agent, leadModel, architect.providerId);
      const leadHarness = sessionLeads ? 'DSH 会话 agent 规划与审查' : (leadAgent ? `${leadAgent.name} CLI` : '外部 CLI');
      // A CLI the host registered as a session engine has a provider route in
      // this session's directory (`agent-hub:<harness>`). Chosen as architect it
      // also answers the conversation; any other CLI only leads dispatched work.
      const leadRoute = sessionLeads || !architect.agent
        ? null
        : (sessionModel.providers.find((item) => item.id === ENGINE_PROVIDER_PREFIX + architect.agent) ?? null);
      const leadCanAnswer = Boolean(leadRoute?.models.some((item) => item.id === leadModel));
      // Whether the conversation runs on the lead's route and model right now, or
      // is switching to it. The directory is read live, so the note follows a
      // later switch as well.
      const onLeadRoute = (selection) => selection?.provider === leadRoute?.id && selection.model === leadModel;
      const leadAnswers = leadCanAnswer && (onLeadRoute(sessionModel.pending) || onLeadRoute(sessionModel.current));
      const leadWord = leadAgent?.name ?? '这个 CLI';
      const leadNote = leadAnswers
        ? `${leadWord} 从下一条消息起回答当前对话，并为派发出去的工作做规划和审查。`
        : leadCanAnswer
          ? `${leadWord} 负责派发出去的工作的规划和审查，也能回答当前对话；再选一次它的模型，当前对话就会切到它。`
          : `${leadWord} 负责派发出去的工作的规划和审查，但还不能回答当前对话。`;
      // In session mode the small line is the conversation's own model and
      // effort, live from the host (the same text the composer seat shows).
      const leadSmall = sessionLeads
        ? (conversation
            ? [sessionView.waiting ? sessionView.model : (sessionView.model === '请选择模型' ? '还没有选择模型' : sessionView.model), sessionView.effort].filter(Boolean).join(' · ')
            : leadHarness)
        : [leadProviderName, leadModelName, architect.effort ? effortLabelOf(architect.effort) : '', leadHarness]
          .filter(Boolean).join(' · ');

      const update = (patch) => setDraft((previous) => ({ ...previous, ...patch }));
      const updateWorker = (index, patch) => setDraft((previous) => {
        const workers = previous.workers.map((worker, workerIndex) => (workerIndex === index ? { ...worker, ...patch } : worker));
        return { ...previous, workers };
      });
      const addWorker = () => setDraft((previous) => {
        const provider = selectable[0]?.id ?? 'codex';
        const workers = Array.isArray(previous.workers) ? previous.workers : [];
        return {
          ...previous,
          workers: workers.concat([{
            id: `worker-${Date.now().toString(36)}`,
            name: `工作智能体 ${workers.length + 1}`,
            provider,
            providerId: null,
            model: 'default',
            effort: null,
            enabled: true,
          }]),
        };
      });
      const removeWorker = (index) => setDraft((previous) => ({
        ...previous,
        workers: previous.workers.filter((_worker, workerIndex) => workerIndex !== index),
      }));

      /* ------------------------------------------------------------ 子智能体 */

      // One parent at a time: the profile itself (its architect) or one of the
      // workers this profile dispatches. Both ids are what the host records.
      const subParentOptions = [{ id: draft.id, name: `架构师 · ${draft.name ?? draft.id}` }]
        .concat(workersDraft.map((worker, index) => ({ id: worker.id ?? `worker-${index}`, name: `工作智能体 · ${worker.name || worker.id}` })));
      const currentSubParent = subParentOptions.some((item) => item.id === subParent)
        ? subParent
        : (subParentOptions[0]?.id ?? '');
      // Only rows read for this parent are shown; the polled overview digest still
      // gives the counts when the read has not answered yet.
      const subRows = subAgents.parent === currentSubParent ? subAgents.rows : [];
      const subDigest = (subAgents.parent === currentSubParent ? subAgents.digest : null) ?? overview?.subagents ?? null;
      const subDraftHarness = agents.find((item) => item.id === subDraft.agent) ?? null;

      /** Roster writes: every one reloads the list, then the shared overview. */
      const afterSubagentWrite = async () => {
        await loadSubagents(currentSubParent);
        await overview?.reload?.();
      };

      /** POST /subagents/next — start the deterministic next ready sub-worker. */
      const startNextSubagent = async () => {
        if (!currentSubParent || subBusy) return;
        setSubBusy('next');
        try {
          await api('/subagents/next', { method: 'POST', body: { parent_id: currentSubParent } });
          await afterSubagentWrite();
        } catch (failure) {
          setSubAgents((previous) => ({ ...previous, error: messageOf(failure) }));
        } finally {
          setSubBusy('');
        }
      };

      /** POST /subagents/:id/assign — start one row with its recorded task. */
      const startSubagent = async (row) => {
        if (subBusy || !row?.id) return;
        setSubBusy(row.id);
        try {
          await api(`/subagents/${encodeURIComponent(row.id)}/assign`, {
            method: 'POST',
            body: { task: row.task },
          });
          await afterSubagentWrite();
        } catch (failure) {
          setSubAgents((previous) => ({ ...previous, error: messageOf(failure) }));
        } finally {
          setSubBusy('');
        }
      };

      /** POST /subagents/:id/cancel — a cancelled row settles as failed with a reason. */
      const cancelSubagent = async (row) => {
        if (subBusy || !row?.id) return;
        setSubBusy(row.id);
        try {
          await api(`/subagents/${encodeURIComponent(row.id)}/cancel`, {
            method: 'POST',
            body: { reason: 'cancelled from the architect panel' },
          });
          await afterSubagentWrite();
        } catch (failure) {
          setSubAgents((previous) => ({ ...previous, error: messageOf(failure) }));
        } finally {
          setSubBusy('');
        }
      };

      /** POST /subagents — name + harness/model + dependsOn for this parent. */
      const addSubagent = async () => {
        const name = String(subDraft.name ?? '').trim();
        if (!currentSubParent || name.length === 0 || subBusy === 'add') return;
        const agent = subDraft.agent || (workerAgents[0]?.id ?? '');
        setSubBusy('add');
        try {
          await api('/subagents', {
            method: 'POST',
            body: {
              parent_id: currentSubParent,
              name,
              agent,
              providerId: providerIdForSend(catalog, agent, subDraft.providerId),
              model: subDraft.model || 'default',
              effort: subDraft.effort ?? null,
              dependsOn: subDraft.dependsOn,
            },
          });
          setSubDraft((previous) => ({ ...previous, name: '', dependsOn: [] }));
          setSubForm(false);
          await afterSubagentWrite();
        } catch (failure) {
          setSubAgents((previous) => ({ ...previous, error: messageOf(failure) }));
        } finally {
          setSubBusy('');
        }
      };

      // Architect row: the picker always uses the full catalog (“随意选择”), and
      // a CLI lead that cannot run falls back to session mode instead of saving
      // a profile the backend rejects. Session mode keeps the picked metadata.
      const openLeadPicker = () => {
        if (sessionLeads) {
          // In session mode the lead is the conversation, and only the models
          // the host provides for it can answer it (a CLI only through its
          // engine route). The pick is applied to the session at once, as the
          // composer seat does.
          if (!conversation) return;
          conversation.load();
          setPicker({ scope: 'lead', conversationOnly: true });
          return;
        }
        setPicker({
          scope: 'lead',
          initial: {
            agent: architect.agent ?? '',
            providerId: architect.providerId ?? null,
            model: architect.model ?? 'default',
            effort: architect.effort ?? null,
          },
        });
      };
      const openWorkerPicker = (index) => {
        const worker = workersDraft[index] ?? {};
        setPicker({
          scope: 'worker',
          index,
          initial: {
            agent: worker.provider ?? '',
            providerId: worker.providerId ?? null,
            model: worker.model ?? 'default',
            effort: worker.effort ?? null,
          },
        });
      };
      /**
       * Switch the conversation to the CLI just chosen as architect when the host
       * registered it as a session engine and its route offers the picked model:
       * the next message is answered by that CLI. The architect's own effort is a
       * flag for dispatched work and is not sent. A CLI with no route here (not
       * installed, or its output cannot be read yet) only leads, and the note
       * under the row says so. A refused switch is reported, never retried.
       */
      const followLeadRoute = (agentId, modelId) => switchToLeadRoute(conversation, sessionModel, agentId, modelId, setError);
      const applyPicker = (selection) => {
        // The provider must belong to the agent being saved; anything else is
        // stored as null, which clears the stale id.
        const nextProviderId = providerIdForSend(catalog, selection.agent, selection.providerId);
        if (picker?.scope === 'lead') {
          const runnable = Boolean(agents.find((item) => item.id === selection.agent)?.adapter);
          update({
            architect: {
              ...architect,
              agent: selection.agent || null,
              providerId: nextProviderId,
              model: selection.model,
              effort: selection.effort ?? null,
              // Choosing a CLI to plan is the "外部 CLI 规划" mode. In session
              // mode nothing runs the lead's agent or model, so a pick that
              // stayed there was stored and never used.
              mode: runnable ? 'cli' : 'session',
            },
          });
          // The CLI just chosen as architect takes the conversation over as
          // well when its engine route is in the session's directory.
          if (runnable) void followLeadRoute(selection.agent, selection.model);
        } else if (picker?.scope === 'worker') {
          // A Teams/recent row can resolve to a detect-only harness; the worker
          // row only accepts runnable ones, so ignore it instead of building a
          // profile the backend rejects.
          if (workerAgents.some((item) => item.id === selection.agent)) {
            updateWorker(picker.index, {
              provider: selection.agent,
              providerId: nextProviderId,
              model: selection.model,
              effort: selection.effort ?? null,
            });
          }
        } else if (picker?.scope === 'subagent') {
          // Same rule for a sub-worker: only a runnable harness is accepted.
          if (workerAgents.some((item) => item.id === selection.agent)) {
            setSubDraft((previous) => ({
              ...previous,
              agent: selection.agent,
              providerId: nextProviderId,
              model: selection.model,
              effort: selection.effort ?? null,
            }));
          }
        }
        setPicker(null);
      };

      /**
       * A reasoning level chosen in a row's picker is that row's at once
       * (architect.ts `choose` → `onEffortSelect`): the lead's own or the
       * worker's. The picker stays open; the level also travels with the next
       * model picked in it.
       */
      const applyEffort = (effort) => {
        if (picker?.scope === 'lead') update({ architect: { ...architect, effort: effort ?? null } });
        else if (picker?.scope === 'worker') updateWorker(picker.index, { effort: effort ?? null });
      };

      const changeProfile = (id) => {
        const profile = profiles.find((item) => item.id === id);
        if (!profile) return;
        setDraft(clone(profile));
        setRename(null);
        setError('');
      };

      const toggleMode = () => {
        const mode = architect.mode === 'cli' ? 'session' : 'cli';
        const fallback = selectable[0]?.id ?? 'codex';
        // Either way the row the user already chose (agent, model, provider)
        // is kept: switching to the CLI mode must not drop a saved provider.
        const next = mode === 'cli'
          ? { ...architect, mode, agent: architect.agent ?? fallback, model: architect.model ?? 'default', effort: architect.effort ?? null }
          : { ...architect, mode, effort: architect.effort ?? null };
        update({ architect: next });
        // The architect is whoever answers. Turning to the CLI mode with a lead
        // the row already names puts the conversation on that CLI at once, as
        // picking it does: a lead that was saved earlier needs no second pick.
        if (mode === 'cli') void followLeadRoute(next.agent, next.model);
      };

      // The profile the form is on, and whether the form still is that profile
      // (team-profiles.ts `current()` / `refresh()`): a changed form offers
      // "更新为当前配置" and says 已修改.
      const teamOn = teamEnabledOf(overview);
      const activeId = activeProfileOf(overview)?.id ?? '';
      const currentProfile = profiles.find((profile) => profile.id === draft.id) ?? null;
      const modified = Boolean(currentProfile) && !sameTeamSetup(currentProfile, draft);
      // Two team profiles may not share a name, case-insensitively (profiles.rs:190-196).
      const nameIsFree = (name, exceptId) => profiles.every((profile) => profile.id === exceptId
        || String(profile.name ?? '').trim().toLowerCase() !== name.toLowerCase());

      /** One write of the whole library; `onSaved` lets the host read it back. */
      const writeProfiles = (next, activeProfileId, teamEnabled) => api('/profiles', {
        method: 'PUT',
        body: { profiles: next, activeProfileId, teamEnabled },
      }).then((payload) => {
        onSaved?.();
        return payload;
      });

      /**
       * Apply the setup in the form (architect.ts `save()` → the reference's
       * `architect_configure`, profiles.rs `remember` 248-275): it becomes the
       * setup in use and turns the team on, whichever profile it is saved
       * under. The guidance is trimmed; blank means none (architect.ts `readSetup`).
       */
      const persist = async (nextDraft) => {
        setBusy(true);
        setError('');
        try {
          const stored = { ...nextDraft, leadGuidance: String(nextDraft.leadGuidance ?? '').trim() };
          let next = profiles.map((profile) => (profile.id === stored.id ? stored : profile));
          if (!next.some((profile) => profile.id === stored.id)) next = next.concat([stored]);
          const activeId = stored.id;
          await api('/profiles', { method: 'PUT', body: { profiles: next, activeProfileId: activeId, teamEnabled: true } });
          onSaved?.();
          return true;
        } catch (failure) {
          setError(messageOf(failure));
          return false;
        } finally {
          setBusy(false);
        }
      };

      const save = async (event) => {
        event?.preventDefault?.();
        if (busy) return;
        const saved = await persist(draft);
        if (saved) onClose?.();
      };

      /**
       * "保存为…": the form under a new name (team-profiles.ts `saveNamed` →
       * `architect_save_profile` with no id, profiles.rs `save_profile`). The
       * profile the form was opened from is not in the write at all, so it can
       * never be overwritten; nothing is applied either (`save_profile` never
       * moves the setup in use or touches the switch), so the switch is sent
       * as it is.
       */
      const saveAsProfile = async () => {
        if (busy) return;
        const name = saveAs.trim();
        setError('');
        // An empty name is refused and said, never silently ignored.
        if (!name) {
          setError('给这份团队配置起个名字。');
          saveAsRef.current?.focus?.();
          return;
        }
        if (!nameIsFree(name, null)) {
          setError('已经有同名的团队配置。');
          return;
        }
        const copy = { ...clone(draft), id: `profile-${Date.now().toString(36)}`, name, updatedAt: Date.now() };
        setBusy(true);
        try {
          await writeProfiles(profiles.concat([copy]), activeId, teamOn);
          // The form now describes the new profile (team-profiles.ts `selected`).
          setDraft(copy);
          setSaveAs('');
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };

      /** Rename the saved profile the form is on; its stored setup is not touched (team-profiles.ts `saveNamed` in rename mode). */
      const renameProfile = async () => {
        if (busy || !currentProfile) return;
        const name = rename.trim();
        setError('');
        if (!name) {
          setError('给这份团队配置起个名字。');
          renameRef.current?.focus?.();
          return;
        }
        if (!nameIsFree(name, currentProfile.id)) {
          setError('已经有同名的团队配置。');
          return;
        }
        setBusy(true);
        try {
          const renamed = { ...currentProfile, name, updatedAt: Date.now() };
          await writeProfiles(profiles.map((profile) => (profile.id === currentProfile.id ? renamed : profile)), activeId, teamOn);
          // The form keeps its edits and takes the new name.
          setDraft((previous) => ({ ...previous, name }));
          setRename(null);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };

      /** "更新为当前配置": the form as it is, stored in the selected profile under its own name (team-profiles.ts `update`). Nothing is applied. */
      const updateProfile = async () => {
        if (busy || !currentProfile) return;
        setBusy(true);
        setError('');
        try {
          // The profile keeps its own name; a rename moves the form onto the new one,
          // which is that name again once the library has reloaded.
          const updated = { ...clone(draft), name: String(draft.name ?? '').trim() || currentProfile.name, updatedAt: Date.now() };
          await writeProfiles(profiles.map((profile) => (profile.id === currentProfile.id ? updated : profile)), activeId, teamOn);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };

      /**
       * "使用单智能体" (architect.ts `save(true)` → `architect_configure` with
       * no setup, profiles.rs `remember` 271-273): only the switch changes.
       * Every saved setup is kept as it is, workers included, for the next
       * time a team is turned on; the form's own unsaved edits are not stored.
       */
      const useSingleAgent = async () => {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          await api('/profiles', { method: 'PUT', body: { profiles, activeProfileId: activeId, teamEnabled: false } });
          onSaved?.();
          onClose?.();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };

      /** Delete the profile the form is on (profiles.rs `delete_profile`): the switch is not touched, so it is sent as it is. */
      const removeProfile = async () => {
        if (profiles.length <= 1) return;
        setBusy(true);
        setError('');
        try {
          const next = profiles.filter((profile) => profile.id !== draft.id);
          await api('/profiles', { method: 'PUT', body: { profiles: next, activeProfileId: next[0].id, teamEnabled: teamOn } });
          onSaved?.();
          onClose?.();
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };

      return h('div', { className: 'ah-root' },
        h('div', {
          className: `ah-overlay${embedded ? ' ah-overlay-embedded' : ''}`,
          onMouseDown: (event) => { if (!embedded && event.target === event.currentTarget) onClose?.(); },
        },
        h('form', {
          className: 'ah-modal',
          ref: modalRef,
          role: embedded ? 'region' : 'dialog',
          'aria-modal': embedded ? undefined : 'true',
          'aria-label': '架构师与工作智能体',
          onSubmit: save,
        },
        h('div', { className: 'ah-modal-head' },
          h('h2', null, '架构师与工作智能体'),
          embedded ? null : h('button', { type: 'button', className: 'ah-icon-btn', onClick: onClose, 'aria-label': '关闭' }, icons.close)),
        h('div', { className: 'ah-profile-line' },
          h('span', { className: 'ah-profile-label' }, '团队配置'),
          h('select', {
            className: 'ah-select',
            value: draft.id,
            onChange: (event) => changeProfile(event.target.value),
            'aria-label': '团队配置',
          }, [
            // A form that is no saved profile is a custom setup (team-profiles.ts `refresh`).
            ...(profiles.some((profile) => profile.id === draft.id) ? [] : [h('option', { key: 'custom', value: draft.id }, '自定义配置')]),
            ...profiles.map((profile) => h('option', { key: profile.id, value: profile.id }, profile.name)),
          ]),
          h('button', {
            type: 'button',
            className: 'ah-btn ah-btn-ghost ah-profile-rename-btn',
            onClick: () => { setRename(currentProfile?.name ?? ''); setError(''); },
            disabled: !currentProfile || busy,
            'aria-label': '重命名团队配置',
            title: '重命名团队配置',
          }, '重命名'),
          h('button', {
            type: 'button',
            className: 'ah-icon-btn',
            onClick: removeProfile,
            disabled: profiles.length <= 1,
            'aria-label': '删除团队配置',
            title: '删除团队配置',
          }, icons.close),
          // Saved, or changed since it was opened (team-profiles.ts `status`).
          h('span', { className: 'ah-profile-state', role: 'status' }, modified ? '已修改' : (currentProfile ? '已保存' : ''))),
        // Rename: the profile's name alone; Enter saves, Escape closes the editor (team-profiles.ts `saveNamed`).
        rename !== null ? h('div', { className: 'ah-saveas ah-profile-rename' },
          h('input', {
            ref: renameRef,
            className: 'ah-input',
            value: rename,
            maxLength: 80,
            autoComplete: 'off',
            placeholder: '新的名称',
            'aria-label': '新的团队配置名称',
            onChange: (event) => setRename(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                void renameProfile();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setRename(null);
              }
            },
          }),
          h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => setRename(null) }, '取消'),
          h('button', {
            type: 'button',
            className: 'ah-btn ah-btn-primary',
            disabled: busy,
            onClick: () => void renameProfile(),
          }, busy ? h('span', { className: 'ah-spinner' }) : null, busy ? '重命名中…' : '重命名配置')) : null,
        h('div', { className: 'ah-saveas' },
          h('input', {
            ref: saveAsRef,
            className: 'ah-input',
            value: saveAs,
            maxLength: 80,
            autoComplete: 'off',
            onChange: (event) => setSaveAs(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                void saveAsProfile();
              }
            },
            placeholder: '保存为新的团队配置…',
            'aria-label': '保存为',
          }),
          h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => void saveAsProfile() }, icons.plus, '保存为…'),
          // Offered once the form differs from the profile it is on.
          modified ? h('button', {
            type: 'button',
            className: 'ah-btn ah-btn-ghost ah-profile-update',
            disabled: busy,
            title: '把当前表单存进这份团队配置，不改变正在使用的配置',
            onClick: () => void updateProfile(),
          }, '更新为当前配置') : null),
        errorBox(error),
        h('section', { className: 'ah-section' },
          h('div', { className: 'ah-section-head' }, h('h3', null, '架构师'), h('span', null, '计划与审查')),
          h('button', {
            type: 'button',
            className: `ah-architect${sessionLeads && !conversation ? ' is-static' : ''}`,
            'aria-haspopup': sessionLeads && !conversation ? undefined : 'dialog',
            'aria-label': sessionLeads ? '当前对话的模型' : '架构师模型',
            title: sessionLeads
              ? (conversation ? '架构师就是当前对话：选择它回答用的模型' : '在对话窗口里可以切换当前对话的模型')
              : '选择做规划的外部 CLI 和模型',
            disabled: sessionLeads && !conversation,
            onClick: openLeadPicker,
          },
          // In session mode the mark is what answers the conversation now: the
          // CLI of a harness route, else DSH's own agent.
          agentAvatar(sessionLeads ? (routeHarnessOf(catalog, sessionModel.current?.provider) ?? CONVERSATION_AGENT) : leadAgent, 'is-sm'),
          h('span', { className: 'ah-architect-main' },
            h('strong', null, leadName),
            h('small', null, leadSmall)),
          h('span', { className: 'ah-architect-chevron' }, icons.chevron)),
          h('div', { className: 'ah-mode-line' },
            h('span', null, architect.mode === 'cli' ? '外部 CLI 规划' : '在当前会话中运行'),
            h('button', { type: 'button', className: 'ah-link', onClick: toggleMode },
              architect.mode === 'cli' ? '使用当前会话' : '使用外部 CLI')),
          // DSH differs from PandaCode in what may lead, and the dialog says so.
          // In PandaCode the architect is the conversation's own harness turn;
          // here that is the DSH session, and what can change is its model. A
          // CLI that is a session engine route is the one exception: picked as
          // architect, it answers the conversation too.
          h('p', { className: 'ah-note ah-field-note' },
            sessionLeads
              ? '架构师就是当前对话：上面一行是它回答用的模型，点开切换，下一条消息起生效。要换成别的模型（例如 Claude），先在 DSH 的「模型」设置里接入对应提供方。'
              : leadNote),
          leadAgent && approvalNoteFor(leadAgent)
            ? h('p', { className: 'ah-note ah-field-note' }, approvalNoteFor(leadAgent))
            : null,
          h('div', { className: 'ah-field' },
            h('label', { htmlFor: 'ah-lead-guidance' }, '主导指导'),
            h('textarea', {
              id: 'ah-lead-guidance',
              className: 'ah-textarea',
              value: draft.leadGuidance ?? '',
              onChange: (event) => update({ leadGuidance: event.target.value }),
              placeholder: '在内置团队规则之外，给主导的额外说明。',
              'aria-describedby': 'ah-lead-guidance-help',
            }),
            // architect.ts `guidanceHelp`: the team's own text wins; empty
            // falls back to the Settings guidance (architect.rs:724-738).
            h('p', { className: 'ah-note ah-field-note', id: 'ah-lead-guidance-help' },
              '给主导的额外说明，追加到架构师的内置规则里一起发送。留空则使用「设置 → 智能体团队」里的主导指导；那里也没有设置时，只使用内置规则。'),
            h('div', { className: 'ah-guidance-actions' },
              h('button', {
                type: 'button',
                className: 'ah-btn ah-btn-ghost',
                title: '清空这项：团队改用「设置 → 智能体团队」里的主导指导，那里没有设置时用内置规则。',
                onClick: () => update({ leadGuidance: '' }),
              }, '重置为默认')))),
        h('section', { className: 'ah-section' },
          h('div', { className: 'ah-section-head' },
            h('h3', null, '工作智能体'),
            h('button', { type: 'button', className: 'ah-add', onClick: addWorker }, icons.plus, '添加')),
          h('div', { className: 'ah-workers' },
            workersDraft.length === 0
              ? h('p', { className: 'ah-note' }, '还没有工作智能体。添加后架构师会按这个列表派发。')
              : workersDraft.map((worker, index) => {
                const entry = agents.find((item) => item.id === worker.provider);
                const workerProviderName = providerNameOf(catalog, worker.providerId);
                return h('div', { className: 'ah-worker', key: worker.id ?? index },
                  h('div', { className: 'ah-worker-head' },
                    h('span', { className: 'ah-worker-number' }, String(index + 1)),
                    h('input', {
                      className: 'ah-worker-name',
                      value: worker.name,
                      onChange: (event) => updateWorker(index, { name: event.target.value }),
                      'aria-label': `工作智能体 ${index + 1} 名称`,
                      maxLength: 80,
                    }),
                    h('button', {
                      type: 'button',
                      className: 'ah-icon-btn',
                      onClick: () => removeWorker(index),
                      disabled: workersDraft.length <= 1,
                      'aria-label': `移除工作智能体 ${index + 1}`,
                    }, icons.close)),
                  h('button', {
                    type: 'button',
                    className: 'ah-worker-model ah-worker-model-btn',
                    'aria-haspopup': 'dialog',
                    'aria-label': `工作智能体 ${index + 1} 模型`,
                    onClick: () => openWorkerPicker(index),
                  },
                  agentAvatar(entry, 'is-sm'),
                  h('span', { className: 'ah-worker-model-name' }, entry?.name ?? worker.provider ?? 'CLI'),
                  h('span', { className: 'ah-worker-model-sep' }, '·'),
                  // The row names its effort when one is set (architect.ts `modelMarkup`).
                  h('span', { className: 'ah-worker-model-value' },
                    [workerProviderName, modelNameOf(catalog, worker.provider, worker.model, worker.providerId),
                      worker.effort ? effortLabelOf(worker.effort) : '']
                      .filter(Boolean).join(' · ')),
                  h('span', { className: 'ah-chevron' }, icons.chevron)),
                  entry && !entry.installed ? h('p', { className: 'ah-note', style: { margin: '5px 0 0 26px' } }, '这个 CLI 未安装，派发会失败。') : null);
              }))),
        h('section', { className: 'ah-section ah-subagents-section' },
          h('div', { className: 'ah-section-head' },
            h('h3', null, '子智能体'),
            h('div', { className: 'ah-subagent-actions' },
              h('button', {
                type: 'button',
                className: 'ah-btn ah-btn-ghost',
                disabled: Boolean(subBusy) || !subRows.some((row) => !row.automatic && row.status === 'idle'),
                title: '启动下一个就绪的子智能体',
                onClick: () => void startNextSubagent(),
              }, '启动'),
              h('button', {
                type: 'button',
                className: 'ah-add',
                'aria-expanded': subForm,
                onClick: () => setSubForm((value) => !value),
              }, icons.plus, '添加子智能体'))),
          subParentOptions.length > 1
            ? h('div', { className: 'ah-subagent-form-row' },
              h('span', { className: 'ah-subagent-note' }, '归属'),
              h('select', {
                className: 'ah-select',
                value: currentSubParent,
                'aria-label': '子智能体归属',
                onChange: (event) => {
                  setSubParent(event.target.value);
                  setSubDraft((previous) => ({ ...previous, dependsOn: [] }));
                },
              }, subParentOptions.map((item) => h('option', { key: item.id, value: item.id }, item.name))))
            : null,
          subDigest ? h('div', { className: 'ah-subagent-digest' },
            h('span', null, '总计 ', h('b', null, String(subDigest.total ?? 0))),
            h('span', null, '运行中 ', h('b', null, String(subDigest.running ?? 0))),
            h('span', null, '就绪 ', h('b', null, String(subDigest.ready ?? 0))),
            h('span', null, '受阻 ', h('b', null, String(subDigest.blocked ?? 0))),
            h('span', null, '已完成 ', h('b', null, String(subDigest.done ?? 0))),
            h('span', null, '失败 ', h('b', null, String(subDigest.failed ?? 0)))) : null,
          subAgents.parent === currentSubParent && subAgents.error
            ? h('p', { className: 'ah-error', role: 'alert' }, subAgents.error)
            : null,
          subRows.length > 0
            ? subRows.map((row) => {
              const subHarness = agents.find((item) => item.id === row.provider) ?? null;
              const cancelled = row.stopped || (row.status === 'failed' && /^cancelled\b/.test(String(row.reason ?? '')));
              const relatedName = (id) => clip(subRows.find((item) => item.id === id)?.name || id, 42);
              return h('div', { className: 'ah-subagent', key: row.id },
                h('div', { className: 'ah-subagent-head' },
                  h('div', { className: 'ah-subagent-main' },
                    h('strong', null, clip(row.name || row.id, 42)),
                    h('small', null, `${subHarness?.name ?? row.provider ?? 'CLI'} · ${clip(row.model || 'default', 32)}`)),
                  h('span', { className: `ah-subagent-state ${subagentStatusClass(row.abandoned ? 'idle' : row.status)}` },
                    row.abandoned ? '已替换' : subagentStatusWord(row.status))),
                Array.isArray(row.dependsOn) && row.dependsOn.length > 0
                  ? h('div', { className: 'ah-subagent-deps' }, '依赖',
                    row.dependsOn.map((id) => h('span', { className: 'ah-chip', key: id }, clip(id, 24))))
                  : null,
                row.checkpoint?.summary
                  ? h('p', { className: 'ah-subagent-checkpoint' }, clip(row.checkpoint.summary, 160))
                  : null,
                row.reason ? h('p', { className: 'ah-subagent-note' }, clip(row.reason, 120)) : null,
                row.failover ? h('p', { className: 'ah-subagent-note', title: row.failover }, clip(row.failover, 160)) : null,
                row.routingNote ? h('p', { className: 'ah-subagent-note', title: row.routingNote }, clip(row.routingNote, 160)) : null,
                row.replacedBy ? h('p', { className: 'ah-subagent-note' }, `后续任务 ${relatedName(row.replacedBy)}`) : null,
                row.replaces ? h('p', { className: 'ah-subagent-note' },
                  `替换 ${relatedName(row.replaces)}${row.replaceReason ? ` · ${clip(row.replaceReason, 100)}` : ''}`) : null,
                h('div', { className: 'ah-subagent-actions' },
                  h('button', {
                    type: 'button',
                    className: 'ah-btn',
                    disabled: Boolean(subBusy)
                      || row.automatic
                      || !String(row.task ?? '').trim()
                      || row.status === 'running'
                      || row.status === 'done'
                      || row.status === 'failed',
                    onClick: () => void startSubagent(row),
                  }, '启动'),
                  h('button', {
                    type: 'button',
                    className: 'ah-btn ah-btn-ghost',
                    disabled: Boolean(subBusy) || row.status === 'done' || row.abandoned || cancelled,
                    onClick: () => void cancelSubagent(row),
                  }, cancelled ? '已取消' : '取消')));
            })
            : h('p', { className: 'ah-note' },
              subAgents.parent === currentSubParent && !subAgents.loading ? '还没有子智能体' : '正在读取子智能体…'),
          subForm
            ? h('div', { className: 'ah-subagent-form' },
              h('div', { className: 'ah-subagent-form-row' },
                h('input', {
                  className: 'ah-input',
                  value: subDraft.name,
                  maxLength: 80,
                  placeholder: '子智能体名称',
                  'aria-label': '子智能体名称',
                  onChange: (event) => setSubDraft((previous) => ({ ...previous, name: event.target.value })),
                })),
              h('div', { className: 'ah-subagent-form-row' },
                h('button', {
                  type: 'button',
                  className: 'ah-pick ah-pick-button ah-subagent-model-pick',
                  'aria-haspopup': 'dialog',
                  'aria-label': '子智能体模型',
                  onClick: () => setPicker({
                    scope: 'subagent',
                    initial: {
                      agent: subDraft.agent || (workerAgents[0]?.id ?? ''),
                      providerId: subDraft.providerId ?? null,
                      model: subDraft.model || 'default',
                      effort: subDraft.effort ?? null,
                    },
                  }),
                },
                agentAvatar(subDraftHarness ?? workerAgents[0], 'is-sm'),
                h('span', { className: 'ah-pick-label' },
                  [subDraftHarness?.name ?? workerAgents[0]?.name ?? '默认智能体',
                    modelNameOf(catalog, subDraft.agent || workerAgents[0]?.id, subDraft.model || 'default', subDraft.providerId)]
                    .filter(Boolean).join(' · ')),
                h('span', { className: 'ah-chevron' }, icons.chevron))),
              h('div', { className: 'ah-subagent-picks', role: 'group', 'aria-label': '依赖（可多选）' },
                subRows.length === 0
                  ? h('span', { className: 'ah-subagent-note' }, '还没有可以依赖的子智能体，创建后可在下一行选择。')
                  : subRows.map((row) => h('label', { key: row.id },
                    h('input', {
                      type: 'checkbox',
                      checked: subDraft.dependsOn.includes(row.id),
                      onChange: (event) => setSubDraft((previous) => ({
                        ...previous,
                        dependsOn: event.target.checked
                          ? previous.dependsOn.concat([row.id])
                          : previous.dependsOn.filter((id) => id !== row.id),
                      })),
                    }),
                    clip(row.name || row.id, 20)))),
              h('div', { className: 'ah-subagent-form-row' },
                h('button', {
                  type: 'button',
                  className: 'ah-btn ah-btn-primary',
                  disabled: subBusy === 'add' || String(subDraft.name ?? '').trim().length === 0,
                  onClick: () => void addSubagent(),
                }, subBusy === 'add' ? '添加中…' : '创建'),
                h('button', {
                  type: 'button',
                  className: 'ah-btn ah-btn-ghost',
                  onClick: () => setSubForm(false),
                }, '取消')))
            : null),
        h('div', { className: 'ah-parallel' },
          h('div', { className: 'ah-parallel-label' }, '同时运行'),
          h('div', { className: 'ah-parallel-value' },
            h('label', { className: 'ah-check' },
              h('input', {
                type: 'checkbox',
                checked: Number(draft.maxParallel) === 0,
                onChange: (event) => update({ maxParallel: event.target.checked ? 0 : 3 }),
              }),
              '无限'),
            h('input', {
              className: 'ah-input ah-num',
              type: 'number',
              min: 1,
              max: 64,
              value: Number(draft.maxParallel) === 0 ? 3 : draft.maxParallel,
              disabled: Number(draft.maxParallel) === 0,
              onChange: (event) => update({ maxParallel: Math.max(1, Number(event.target.value) || 1) }),
              'aria-label': '同时运行的工作智能体数',
            }))),
        h('p', { className: 'ah-modal-note' },
          '共享 checkout · 重叠的写入范围会排队。范围只做协调；每个 CLI 仍按自己的权限执行。'),
        h('div', { className: 'ah-modal-footer' },
          // The button is there while a team is on (architect.ts `canDisable`);
          // while it is off the footer says what that means instead.
          teamOn
            ? h('button', {
              type: 'button',
              className: 'ah-btn ah-btn-ghost',
              disabled: busy,
              onClick: () => void useSingleAgent(),
            }, '使用单智能体')
            : h('small', { role: 'status' }, TEAM_OFF_NOTE),
          h('div', { className: 'ah-modal-actions' },
            onBoard ? h('button', { type: 'button', className: 'ah-btn', onClick: () => onBoard() }, '任务看板') : null,
            embedded ? null : h('button', { type: 'button', className: 'ah-btn', onClick: onClose }, '取消'),
            h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: busy }, busy ? h('span', { className: 'ah-spinner' }) : null, busy ? '保存中…' : '保存设置')))
        )),
        picker ? h(ModelPicker, {
          // In session mode the lead is the conversation: its picker lists only
          // the models the host provides for this session, and a pick is applied
          // to the session at once.
          ...(picker.conversationOnly ? {
            // The catalog is passed only to name the CLI behind a harness route.
            data: overview,
            conversation: { snapshot: sessionSnapshot, select: conversation.select, load: conversation.load },
            conversationOnly: true,
          } : {
            data: picker.scope === 'lead' ? overview : workerPickerData,
            initial: picker.initial,
            // The lead's and the workers' pickers set their row's level at once.
            onEffortSelect: picker.scope === 'subagent' ? null : applyEffort,
          }),
          onSelect: applyPicker,
          onClose: () => setPicker(null),
          onRefresh: () => overview.reload(),
        }) : null);
    }

    /* ---------------------------------------------------------- status card */

    function workerStatusText(worker) {
      if (worker?.status === 'running') return '工作中…';
      if (worker?.status === 'parked') return '等待子任务…';
      if (worker?.status === 'failed') return '失败';
      if (worker?.status === 'interrupted' || worker?.status === 'cancelled') return '需要关注';
      if (worker?.checkpoint?.blocker) return '需要关注';
      return '完成';
    }

    function workerStatusClass(worker) {
      if (worker?.status === 'running' || worker?.status === 'parked') return 'is-running';
      if (worker?.status === 'failed' || worker?.status === 'interrupted' || worker?.status === 'cancelled' || worker?.checkpoint?.blocker) return 'is-warn';
      return 'is-done';
    }

    /**
     * The one counting rule behind every team badge (the status card's header
     * badge and the composer 团队 badge) and its tooltip, read straight from the
     * overview payload: a unit of work is a worker with status `running` or a
     * task with stage `in_progress`. An in-progress task already counts the
     * worker that runs it (`task.workerId`), so that worker is not counted a
     * second time; a running worker with no in-progress task still counts once.
     * `breakdown` spells out the same numbers so they can be added up:
     * 进行中任务 + 运行中工作智能体 − 已在执行进行中任务的 = 团队工作中.
     */
    function teamCounts(data) {
      const workers = Array.isArray(data?.workers) ? data.workers : [];
      const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
      const inProgress = tasks.filter((task) => task.stage === 'in_progress');
      const running = workers.filter((worker) => worker.status === 'running' || worker.status === 'parked');
      const busy = new Set(inProgress
        .map((task) => task.workerId)
        .filter((id) => typeof id === 'string' && id.length > 0));
      const shared = running.filter((worker) => busy.has(worker.id)).length;
      const working = inProgress.length + (running.length - shared);
      const reviewTasks = tasks.filter((task) => task.stage === 'review').length;
      const rawPending = data?.pendingApprovals;
      const pendingApprovals = Math.max(0, Number.isFinite(rawPending) ? rawPending : Number(rawPending ?? 0) || 0);
      const breakdown = [
        `团队工作中 ${working}`,
        `进行中任务 ${inProgress.length}`,
        `运行中工作智能体 ${running.length}`,
        shared > 0 ? `已在执行进行中任务的 ${shared}` : null,
        `待审查 ${reviewTasks}`,
        `待审批 ${pendingApprovals}`,
      ].filter((part) => part !== null).join(' · ');
      return {
        workers: workers.length,
        tasks: tasks.length,
        runningWorkers: running.length,
        inProgressTasks: inProgress.length,
        sharedWorkers: shared,
        reviewTasks,
        pendingApprovals,
        working,
        breakdown,
      };
    }

    /** The badge itself: one number and one tooltip, whichever mount renders it. */
    function teamCountNode(counts, className) {
      return h('span', {
        className,
        title: counts.breakdown,
        'aria-label': counts.breakdown,
        'data-team-count': String(counts.working),
      }, String(counts.working));
    }

    // 子智能体 status vocabulary is the roster's five states (no “cancelled”: a
    // cancelled sub-worker settles as failed with a reason).
    const SUBAGENT_STATUS_WORDS = Object.freeze({
      idle: '空闲',
      running: '运行中',
      done: '已完成',
      failed: '失败',
      blocked: '受阻',
    });

    function subagentStatusWord(status) {
      return SUBAGENT_STATUS_WORDS[status] ?? '未知';
    }

    function subagentStatusClass(status) {
      if (status === 'running') return 'is-running';
      if (status === 'done') return 'is-done';
      if (status === 'failed') return 'is-failed';
      if (status === 'blocked') return 'is-blocked';
      return '';
    }

    const changeFileStatus = { added: '新增', deleted: '删除', modified: '修改', renamed: '重命名' };

    function changeCounts(row) {
      return Number.isFinite(row.additions) && Number.isFinite(row.deletions)
        ? h('small', { className: 'ah-change-counts' }, h('span', null, '+' + row.additions), ' ', h('span', null, '−' + row.deletions)) : null;
    }

    function changeFileTree(files, selectedId, select) {
      const root = { folders: new Map(), files: [] };
      for (const file of files) {
        const path = file.path.split(/[\\/]/);
        const name = path.pop();
        let folder = root;
        for (const part of path) {
          if (!folder.folders.has(part)) folder.folders.set(part, { folders: new Map(), files: [] });
          folder = folder.folders.get(part);
        }
        folder.files.push({ name, file });
      }

      function render(folder) {
        return [
          ...Array.from(folder.folders, ([name, child]) => h('details', { key: 'folder:' + name, open: true },
            h('summary', null, name), render(child))),
          ...folder.files.map(({ name, file }) => h('button', { key: file.id, type: 'button',
            className: 'ah-change-file', 'aria-pressed': file.id === selectedId, 'aria-label': '查看改动 ' + file.path,
            title: file.oldPath ? file.oldPath + ' → ' + file.path : file.path, onClick: () => select(file) }, h('span', null, name), h('small', null, changeFileStatus[file.status] || file.status), changeCounts(file))),
        ];
      }
      return render(root);
    }

    function moodRead(sessionId, action, fields = {}) {
      const query = Object.entries({ sessionId, action, ...fields }).map(([key, value]) =>
        encodeURIComponent(key) + '=' + encodeURIComponent(value)).join('&');
      return api('/moodboards?' + query);
    }
    function moodWrite(sessionId, action, fields = {}) {
      return api('/moodboards' + (action === 'add' ? '?action=add' : ''), { method: 'POST', body: { sessionId, action, ...fields } });
    }
    // Wait for captions already submitted by a closing editor before reading the same board again.
    const moodEdits = new Map();
    function saveMoodEdit(key, write, failed) {
      const pending = (moodEdits.get(key) || Promise.resolve()).then(write).catch(failed)
        .finally(() => { if (moodEdits.get(key) === pending) moodEdits.delete(key); });
      moodEdits.set(key, pending);
    }

    // Limit the number of decoded thumbnail responses in flight across visible cards.
    const thumbnailQueue = [];
    let activeThumbnails = 0;
    function loadMoodThumbnails() {
      while (activeThumbnails < 2 && thumbnailQueue.length) {
        const request = thumbnailQueue.shift();
        activeThumbnails++;
        request().finally(() => { activeThumbnails--; loadMoodThumbnails(); });
      }
    }

    function MoodImageCard({ sessionId, boardId, image, busy, preview, remove, report }) {
      const ref = useRef(null);
      const caption = useRef(image.caption || '');
      const saved = useRef(image.caption || '');
      const [thumbnail, setThumbnail] = useState('');
      useEffect(() => {
        let active = true;
        const load = () => moodRead(sessionId, 'image', { boardId, imageId: image.id, thumbnail: true })
          .then(result => { if (active) setThumbnail(result.dataUrl); }).catch(error => { if (active) report(messageOf(error)); });
        const enqueue = () => { thumbnailQueue.push(load); loadMoodThumbnails(); };
        const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); enqueue(); }
        }) : null;
        if (observer && ref.current) observer.observe(ref.current);
        else enqueue();
        return () => {
          active = false; observer?.disconnect();
          const index = thumbnailQueue.indexOf(load);
          if (index >= 0) thumbnailQueue.splice(index, 1);
        };
      }, [sessionId, boardId, image.id]);
      function save() {
        const value = caption.current;
        if (saved.current === value) return;
        saved.current = value;
        const key = JSON.stringify([sessionId, boardId, image.id]);
        saveMoodEdit(key, () => moodWrite(sessionId, 'caption', { boardId, imageId: image.id, caption: value }), error => {
          if (saved.current === value) saved.current = null;
          report(messageOf(error));
        });
      }
      useEffect(() => () => save(), [image.id]);
      return h('article', { ref, className: 'ah-mood-card' },
        h('button', { type: 'button', className: 'ah-mood-photo', 'aria-label': '预览 ' + image.name,
          onClick: event => preview({ ...image, caption: caption.current }, event.currentTarget) }, thumbnail ? h('img', { src: thumbnail, alt: image.name }) : image.name),
        h('div', { className: 'ah-mood-meta' }, h('span', { title: image.name }, image.name),
          h('button', { type: 'button', 'aria-label': '移除 ' + image.name, disabled: busy, onClick: () => remove(image.id) }, icons.close)),
        h('textarea', { className: 'ah-input', 'aria-label': image.name + ' 的说明', placeholder: '添加说明',
          defaultValue: image.caption, maxLength: 2000, onChange: e => { caption.current = e.target.value; }, onBlur: save }));
    }

    function MoodboardsAction({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [boards, setBoards] = useState([]);
      const [selected, setSelected] = useState(null);
      const [attached, setAttached] = useState([]);
      const [creating, setCreating] = useState(false);
      const [name, setName] = useState('');
      const [deleting, setDeleting] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [light, setLight] = useState(null);
      const version = useRef(0), photoVersion = useRef(0), attachmentsVersion = useRef(0);
      const locked = useRef(false), fileInput = useRef(null), trigger = useRef(null), previewTrigger = useRef(null);
      async function readAttached() {
        const ticket = ++attachmentsVersion.current;
        try {
          const result = await moodRead(sessionId, 'attachments');
          if (ticket === attachmentsVersion.current) { setAttached(result.boards); if (result.error) setError(result.error); }
        } catch (failure) { if (ticket === attachmentsVersion.current && open) setError(messageOf(failure)); }
      }
      useEffect(() => { if (sessionId) void readAttached(); return () => { version.current++; attachmentsVersion.current++; photoVersion.current++; }; }, [sessionId]);
      useEffect(() => {
        if (!attached.length) return undefined;
        const changed = event => { if (event.detail === sessionId) void readAttached(); };
        window.addEventListener('ah-session-running', changed);
        window.addEventListener('focus', readAttached);
        return () => { window.removeEventListener('ah-session-running', changed); window.removeEventListener('focus', readAttached); };
      }, [sessionId, attached.length]);

      async function load(id, updateList = false) {
        const ticket = ++version.current;
        setDeleting(false); setError(''); setLight(null); photoVersion.current++;
        try {
          await Promise.all([...moodEdits.values()]);
          if (updateList) {
            const { boards: rows } = await moodRead(sessionId, 'list');
            if (ticket !== version.current) return;
            setBoards(rows);
            id = rows.some(board => board.id === id) ? id : rows[0]?.id;
          }
          const board = id ? (await moodRead(sessionId, 'detail', { boardId: id })).board : null;
          if (ticket === version.current) setSelected(board);
        } catch (failure) { if (ticket === version.current) setError(messageOf(failure)); }
      }
      function close() {
        version.current++; photoVersion.current++;
        setOpen(false); setCreating(false); setError(''); setLight(null); setSelected(null);
        trigger.current?.focus();
      }
      async function change(action, fields, prepare) {
        if (locked.current) return;
        locked.current = true; setBusy(true); setError('');
        try {
          await Promise.all([...moodEdits.values()]);
          const result = await moodWrite(sessionId, action, prepare ? await prepare() : fields);
          if (action === 'attach' || action === 'detach') {
            attachmentsVersion.current++; setAttached(result.boards); setError(result.error || '');
          } else {
            if (action === 'create') { setCreating(false); setName(''); }
            await load(action === 'create' ? result.board.id : selected?.id, true);
            if (action === 'delete' || action === 'rename') await readAttached();
          }
        } catch (failure) { setError(messageOf(failure)); }
        finally { locked.current = false; setBusy(false); }
      }
      function rename(board, field) {
        const name = field.value.trim();
        if (!name || name === board.name) { field.value = board.name; return; }
        saveMoodEdit(JSON.stringify([sessionId, board.id]), async () => {
          await moodWrite(sessionId, 'rename', { boardId: board.id, name });
          setBoards(rows => rows.map(row => row.id === board.id ? { ...row, name } : row));
          setSelected(current => current?.id === board.id ? { ...current, name } : current);
          setAttached(rows => rows.map(row => row.id === board.id ? { ...row, name } : row));
        }, failure => { field.value = board.name; setError(messageOf(failure)); });
      }
      function add(files) {
        if (!selected || !files.length) return;
        if (files.length > 8 || files.some(file => !['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 12 * 1024 * 1024)) {
          setError('每次最多添加 8 张图片，每张限 12 MB，支持 PNG、JPEG、WebP。'); return;
        }
        const boardId = selected.id;
        void change('add', {}, async () => ({ boardId, images: await Promise.all(files.map(file => new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve({ name: file.name || '截图', dataUrl: reader.result });
          reader.onerror = () => reject(new Error('图片读取失败。')); reader.readAsDataURL(file);
        }))) }));
      }
      async function preview(image, source) {
        previewTrigger.current = source;
        const ticket = ++photoVersion.current;
        setLight({ image }); setError('');
        try {
          const { dataUrl } = await moodRead(sessionId, 'image', { boardId: selected.id, imageId: image.id, thumbnail: false });
          if (ticket === photoVersion.current) setLight({ image, dataUrl });
        } catch (failure) { if (ticket === photoVersion.current) { setLight(null); setError(messageOf(failure)); } }
      }
      const closePhoto = () => { photoVersion.current++; setLight(null); previewTrigger.current?.focus(); };
      const button = (text, onClick, props = {}) => h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick, ...props }, text);
      if (!sessionId) return null;
      return h(React.Fragment, null,
        h('button', { ref: trigger, type: 'button', className: 'ah-root ah-trigger ah-tool-trigger', title: '参考图板', 'aria-label': attached.length ? '参考图板 · ' + attached.length : '参考图板', 'aria-expanded': open,
          onClick: () => { if (open) close(); else { setOpen(true); void load(null, true); void readAttached(); } } },
          icons.gallery, h('span', { className: 'ah-tool-label' }, '参考图板'), attached.length ? h('span', { className: 'ah-trigger-count' }, attached.length) : null),
        open ? h('section', { className: 'ah-root ah-pop ah-btw ah-mood', role: 'region', 'aria-label': '项目参考图板',
          onKeyDown: e => { if (e.key === 'Escape' && !e.nativeEvent?.isComposing) { e.stopPropagation(); if (light) closePhoto(); else { e.target?.blur?.(); close(); } } } },
          h('div', { className: 'ah-pop-head' }, h('strong', null, '项目参考图板'),
            button('新建图板', () => { setCreating(true); setName(''); }), button(icons.close, close, { className: 'ah-icon-btn', 'aria-label': '关闭图板' })),
          creating ? h('form', { className: 'ah-mood-create', onSubmit: e => { e.preventDefault(); if (name.trim()) void change('create', { name: name.trim() }); } },
            h('input', { className: 'ah-input', 'aria-label': '新图板名称', autoFocus: true, maxLength: 120, value: name, onChange: e => setName(e.target.value) }),
            h('button', { className: 'ah-btn', disabled: busy || !name.trim() }, '创建'), button('取消', () => setCreating(false))) : null,
          attached.length ? h('div', { className: 'ah-mood-pending' }, '下一条消息',
            attached.map(board => button(board.name + ' ×', () => change('detach', { boardId: board.id }), { key: board.id, 'aria-label': '取消附加 ' + board.name }))) : null,
          errorBox(error),
          h('div', { className: 'ah-mood-body' }, h('nav', { className: 'ah-mood-library', 'aria-label': '图板列表' },
            boards.map(board => h('button', { type: 'button', key: board.id, 'aria-pressed': board.id === selected?.id,
              disabled: busy, onClick: () => load(board.id) }, board.name, h('small', null, board.imageCount)))),
            h('div', { className: 'ah-mood-content', tabIndex: 0, 'aria-label': '参考图片',
              onDragOver: e => e.preventDefault(), onDrop: e => { e.preventDefault(); e.stopPropagation(); add(Array.from(e.dataTransfer.files)); },
              onPaste: e => { const files = Array.from(e.clipboardData?.files || []); if (files.length) { e.preventDefault(); e.stopPropagation(); add(files); } } },
              selected ? h(React.Fragment, null,
                h('div', { className: 'ah-mood-tools' },
                  h('input', { key: selected.id + selected.name, className: 'ah-input', 'aria-label': '图板名称', defaultValue: selected.name, maxLength: 120, disabled: busy,
                    onBlur: e => rename(selected, e.target),
                    onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) e.currentTarget.blur(); } }),
                  button('添加图片', () => fileInput.current?.click()), button('删除图板', () => setDeleting(true))),
                deleting ? h('div', { className: 'ah-mood-pending' }, '删除此图板和全部图片？', button('保留图板', () => setDeleting(false)),
                  button('确认删除', () => change('delete', { boardId: selected.id }))) : null,
                h('input', { ref: fileInput, type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, hidden: true,
                  onChange: e => { const files = Array.from(e.target.files); e.target.value = ''; add(files); } }),
                selected.images.length ? h('div', { className: 'ah-mood-grid' }, selected.images.map(image => h(MoodImageCard,
                  { key: selected.id + image.id, image, boardId: selected.id, sessionId, busy, preview,
                    remove: imageId => change('remove', { boardId: selected.id, imageId }), report: setError }))) :
                  h('p', { className: 'ah-note' }, '拖入图片或在此粘贴截图。')) : h('p', { className: 'ah-note' }, '新建图板以收集项目参考图片。'))),
          selected ? h('div', { className: 'ah-mood-foot ah-mood-tools' }, h('span', null, selected.images.length + ' 张参考图片'),
            button(attached.some(board => board.id === selected.id) ? '已附加' : '附加到下一条消息', () => change('attach', { boardId: selected.id }),
              { disabled: busy || attached.some(board => board.id === selected.id) })) : null,
          light ? h('div', { className: 'ah-mood-light', role: 'dialog', 'aria-label': '图片预览', 'aria-modal': true },
            button(icons.close, closePhoto, { autoFocus: true, className: 'ah-icon-btn', 'aria-label': '关闭预览',
              onKeyDown: event => { if (event.key === 'Tab') event.preventDefault(); } }),
            light.dataUrl ? h('img', { src: light.dataUrl, alt: light.image.name }) : h('p', { role: 'status' }, '正在读取图片…'),
            h('p', null, light.image.caption || light.image.name)) : null) : null);
    }

    // Walk the original snapshots in conversation order. A deletion ends a
    // file identity even if a later turn creates another file at that path.
    function parseTurnChangePatch(patch) {
      if (typeof patch !== 'string' || !patch) return null;
      const input = patch.split(/\r?\n/);
      if (input.at(-1) === '') input.pop();
      const rows = [];
      const removed = [];
      const added = [];
      const markers = [];
      let hunk = null;
      let canMark = false;
      let hasHeader = false;
      const flush = () => {
        for (let index = 0; index < Math.max(removed.length, added.length); index++) {
          rows.push({ kind: 'lines', old: removed[index] ?? null, new: added[index] ?? null });
        }
        rows.push(...markers);
        removed.length = added.length = markers.length = 0;
      };
      const complete = () => !hunk || hunk.oldLeft === 0 && hunk.newLeft === 0;
      for (const line of input) {
        if (line.startsWith('@@')) {
          const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
          if (!range || !complete()) return null;
          const [oldNumber, oldLeft, newNumber, newLeft] = [range[1], range[2] ?? '1', range[3], range[4] ?? '1'].map(Number);
          if (![oldNumber + oldLeft, newNumber + newLeft].every(Number.isSafeInteger)
            || (!oldNumber && oldLeft) || (!newNumber && newLeft) || (!oldLeft && !newLeft)) return null;
          flush();
          hunk = { oldNumber, oldLeft, newNumber, newLeft };
          canMark = false;
          hasHeader = true;
          rows.push({ kind: 'hunk', text: line });
        } else if (line === '\\ No newline at end of file') {
          if (!canMark) return null;
          const marker = { kind: 'meta', text: line };
          if (removed.length || added.length) markers.push(marker);
          else rows.push(marker);
          canMark = false;
        } else if (hunk && !complete()) {
          const op = line[0];
          if (!line || !' -+'.includes(op)) return null;
          const text = line.slice(1);
          const old = op === '+' ? null : { number: hunk.oldNumber++, text, changed: op === '-' };
          const next = op === '-' ? null : { number: hunk.newNumber++, text, changed: op === '+' };
          if (old && --hunk.oldLeft < 0 || next && --hunk.newLeft < 0) return null;
          if (op === ' ') {
            flush();
            rows.push({ kind: 'lines', old, new: next });
          } else if (old) removed.push(old);
          else added.push(next);
          canMark = true;
        } else {
          if (line !== '' && !/^(?:diff --git |index |--- |\+\+\+ |(?:new file|deleted file|old|new) mode |(?:dis)?similarity index |(?:rename|copy) (?:from|to) )/.test(line)) return null;
          flush();
          hunk = null;
          canMark = false;
          if (line) hasHeader = true;
          rows.push({ kind: 'meta', text: line });
        }
      }
      if (!hasHeader || !complete()) return null;
      flush();
      return rows;
    }

    function groupTurnChangesByFile(turns) {
      const ordered = turns.slice().reverse();
      if (ordered.every(row => Number.isSafeInteger(row.turn))) ordered.sort((a, b) => a.turn - b.turn);
      const openPaths = new Map();
      const finished = [];
      let omitted = 0;
      const count = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? a + b : null;
      for (const turn of ordered) {
        // Every delta in a snapshot starts from the same pre-turn state.
        // Remove each previous path first so rename-and-replace and swaps
        // work regardless of how the snapshot sorted its files.
        const changes = turn.files.map(file => {
          const renamed = file.status === 'renamed' && file.oldPath;
          const origin = renamed ? file.oldPath : file.path;
          const previous = file.status === 'added' ? undefined : openPaths.get(origin);
          return { file, renamed, origin, previous };
        });
        for (const { origin, previous } of changes) if (previous) openPaths.delete(origin);
        for (const { file, renamed, origin, previous } of changes) {
          const entries = previous?.entries ?? [];
          entries.push({ turn, file });
          const originalPath = previous ? previous.originalPath : origin;
          if (file.status === 'deleted' && entries[0].file.status === 'added') {
            omitted++;
            continue;
          }

          const authors = new Map((previous?.authors ?? []).map(author => [author.workerId ?? author.sessionId ?? author.name, author]));
          for (const author of file.authors ?? []) {
            const key = author.workerId ?? author.sessionId ?? author.name;
            authors.set(key, { ...authors.get(key), ...author });
          }
          const initialStatus = entries[0].file.status;
          const status = file.status === 'deleted' ? 'deleted' : initialStatus === 'added' ? 'added' :
            previous || renamed ? originalPath === file.path ? 'modified' : 'renamed' : file.status;
          const path = status === 'deleted' ? originalPath : file.path;
          const group = {
            id: entries[0].file.id, path, originalPath, status, entries, authors: [...authors.values()],
            ...(status === 'renamed' ? { oldPath: originalPath } : {}),
            additions: count(previous ? previous.additions : 0, file.additions),
            deletions: count(previous ? previous.deletions : 0, file.deletions),
            binary: Boolean(previous?.binary || file.binary),
            truncated: Boolean(previous?.truncated || file.truncated),
          };
          if (status === 'deleted') finished.push(group);
          else {
            // Keep the old history if a later addition or rename reuses its path.
            const displaced = openPaths.get(file.path);
            if (displaced) finished.push(displaced);
            openPaths.set(file.path, group);
          }
        }
      }
      const files = [...finished, ...openPaths.values()].sort((a, b) => a.path.localeCompare(b.path));
      return { files, omitted };
    }

    const tokenSaverPacks = [
      { id: 'caveman', label: 'Caveman', description: '减少回答中的铺垫，保留技术细节。' },
      { id: 'lean-code', label: 'Lean code', description: '优先复用现有实现，控制代码改动范围。' },
      { id: 'quiet-tools', label: 'Quiet tools', description: '缩小搜索和读取范围，减少工具输出。' },
      { id: 'rtk', label: 'RTK', description: '让智能体通过 RTK 压缩支持的命令输出。' },
    ];
    const tokenSaverLevels = [
      { id: 'lite', label: '简短 · 完整句' },
      { id: 'full', label: '精简 · 短句' },
      { id: 'ultra', label: '极简 · 电报式' },
    ];
    const tokenSaverIcon = icon(h('path', { d: 'M8.8 1.8 4.2 8.6H8l-.8 5.6 4.6-6.8H8z' }));

    function tokenSaverContextFill(usage) {
      if (!Number.isFinite(usage?.usedTokens) || !Number.isFinite(usage?.contextWindow) || usage.contextWindow <= 0) return 0;
      return usage.usedTokens / usage.contextWindow;
    }

    function SessionUsage({ sessionId, settingsKey }) {
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [failed, setFailed] = useState(false);
      const [revision, setRevision] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setFailed(false);
        setData(null);
        void api('/usage/session?sessionId=' + encodeURIComponent(sessionId), { signal: controller.signal }).then(result => {
          if (!controller.signal.aborted) setData(result);
        }).catch(() => {
          if (!controller.signal.aborted) setFailed(true);
        }).finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
        return () => controller.abort();
      }, [sessionId, settingsKey, revision]);

      const number = value => activityNumber.format(value ?? 0);
      function amounts(usage, label) {
        return h('p', null, label ? h('span', null, label, ' · ') : null,
          h('strong', null, number(usage.totalTokens) + ' Token'), ' · 输入 ' + number(usage.inputTokens) +
          ' · 输出 ' + number(usage.outputTokens),
          usage.cacheReadTokens || usage.cacheWriteTokens
            ? h('span', null, usage.cacheReadTokens ? ' · 缓存读 ' + number(usage.cacheReadTokens) : '',
              usage.cacheWriteTokens ? ' · 缓存写 ' + number(usage.cacheWriteTokens) : '') : null);
      }
      return h('section', { className: 'ah-token-measured', 'aria-label': '当前会话用量' },
        h('div', { className: 'ah-token-measured-head' },
          h('strong', null, activityGlyph, '本会话 Token 用量'),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '刷新会话用量', disabled: loading,
            onClick: () => setRevision(value => value + 1) }, icons.refresh)),
        h('div', { role: 'status' },
          loading ? h('p', null, '正在读取本机会话日志…') :
            failed ? h('p', null, '会话用量暂时不可读取。') :
              data?.usage ? amounts(data.usage) : h('p', null, '本机会话暂无可读的 Token 记录。'),
          data?.measured ? amounts(data.measured, '本次设置生效后') : null,
          data?.historyLimited ? h('p', null, '早期原生会话绑定可能不完整。') : null));
    }

    function TokenSaverAction({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [loading, setLoading] = useState(false);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [saved, setSaved] = useState(null);
      const [defaults, setDefaults] = useState(null);
      const [draft, setDraft] = useState(null);
      const [rtk, setRtk] = useState(null);
      const [usage, setUsage] = useState(null);
      const [toolAction, setToolAction] = useState('');
      const trigger = useRef(null);
      const revision = useRef(0);
      const pending = useRef(null);
      const query = '?sessionId=' + encodeURIComponent(sessionId);
      const busy = saving || Boolean(toolAction);
      const dirty = Boolean(draft && saved && (draft.level !== saved.level || draft.packs.join(',') !== saved.packs.join(',')));

      const fill = tokenSaverContextFill(usage);
      const recommended = draft && fill >= 0.75 &&
        (draft.level !== 'ultra' || !draft.packs.includes('caveman') || !draft.packs.includes('quiet-tools'));
      useEffect(() => () => { revision.current++; }, [sessionId]);

      async function read() {
        const version = ++revision.current;
        setError('');
        setNotice('');
        setLoading(true);
        setDraft(null);
        setUsage(null);
        try {
          await pending.current?.catch(() => {});
          if (version !== revision.current) return;
          const answer = await api('/token-saver' + query);
          if (version !== revision.current) return;
          setSaved(answer.settings);
          setDraft(answer.settings);
          setDefaults(answer.defaults ?? null);
          setRtk(answer.rtk ?? null);
          setUsage(answer.usage ?? null);
        } catch (failure) {
          if (version === revision.current) setError(messageOf(failure));
        } finally {
          if (version === revision.current) setLoading(false);
        }
      }

      async function save(target, clear = false, settings = draft, recheckContext = false) {
        if (pending.current || !settings) return;
        const version = revision.current;
        setSaving(true);
        setError('');
        setNotice('');
        try {
          const updatingDefaults = target === 'defaults';
          const put = () => api(updatingDefaults ? '/token-saver/defaults' + query : '/token-saver', {
            method: 'PUT',
            body: updatingDefaults ? (clear ? { clear: true } : settings) : { sessionId, ...settings },
          });
          const request = recheckContext ? api('/token-saver' + query).then(current => {
            if (version !== revision.current) return null;
            setUsage(current.usage ?? null);
            return tokenSaverContextFill(current.usage) >= 0.75 ? put() : null;
          }) : put();
          pending.current = request;
          const answer = await request;
          if (!answer || version !== revision.current) return;
          setDefaults(answer.defaults ?? null);
          if (Object.hasOwn(answer, 'usage')) setUsage(answer.usage ?? null);
          if (answer.settings) {
            setSaved(answer.settings);
            if (!updatingDefaults || !dirty) setDraft(answer.settings);
          }
          setNotice(updatingDefaults ? (clear ? '已清除默认提示包' : '已设为默认提示包') : '已保存到当前会话');
        } catch (failure) {
          if (version === revision.current) setError(messageOf(failure));
        } finally {
          pending.current = null;
          setSaving(false);
        }
      }

      async function updateTools(install = false) {
        if (pending.current || (install && !rtk?.canInstall)) return;
        const version = revision.current;
        setToolAction(install ? 'install' : 'refresh');
        setError('');
        setNotice('');
        const request = install
          ? api('/token-saver/tools', { method: 'POST' })
          : api('/token-saver/tools?refresh=1');
        pending.current = request;
        try {
          const answer = await request;
          if (version === revision.current) setRtk(answer.rtk);
        } catch (failure) {
          if (version === revision.current) setError(messageOf(failure));
        } finally {
          pending.current = null;
          setToolAction('');
        }
      }

      function tighten() {
        if (!recommended || pending.current) return;
        const packs = tokenSaverPacks.filter(pack =>
          pack.id === 'caveman' || pack.id === 'quiet-tools' || draft.packs.includes(pack.id)).map(pack => pack.id);
        void save('session', false, { packs, level: 'ultra' }, true);
      }

      function toggle(pack, enabled) {
        if (pending.current || (pack === 'rtk' && enabled && !rtk?.available)) return;
        setNotice('');
        setDraft(current => ({
          ...current,
          packs: tokenSaverPacks.map(item => item.id).filter(id => id === pack ? enabled : current.packs.includes(id)),
        }));
      }

      function close() {
        revision.current++;
        setOpen(false);
        trigger.current?.focus();
      }

      if (!sessionId) return null;
      return h(React.Fragment, null,
        h('button', { ref: trigger, type: 'button', className: 'ah-root ah-trigger ah-tool-trigger',
          title: 'Token Saver', 'aria-label': 'Token Saver', 'aria-expanded': open,
          onClick: () => { if (open) close(); else { setOpen(true); void read(); } },
        }, tokenSaverIcon, h('span', { className: 'ah-tool-label' }, 'Token Saver')),
        open ? h('section', { className: 'ah-root ah-pop ah-btw ah-token-saver', role: 'region', 'aria-label': 'Token Saver 设置',
          onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } },
        },
        h('div', { className: 'ah-pop-head' },
          h('div', { className: 'ah-pop-title' }, tokenSaverIcon, h('strong', null, 'Token Saver')),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭 Token Saver', onClick: close }, icons.close)),
        errorBox(error),
        loading ? h('p', { className: 'ah-token-feedback', role: 'status' }, '正在读取会话设置…') :
          !draft ? h('button', { type: 'button', className: 'ah-btn', onClick: read }, '重新读取') :
            h(React.Fragment, null,
              h(SessionUsage, { key: sessionId, sessionId, settingsKey: (saved?.packs ?? []).join(',') + ':' + (saved?.level ?? '') }),
              recommended ? h('div', { className: 'ah-token-tighten' },
                h('span', null, '上下文已用 ', h('strong', null, Math.round(fill * 100) + '%')),
                h('button', { type: 'button', className: 'ah-btn', disabled: busy,
                  title: '添加 Caveman 与 Quiet tools，切换为极简回答', onClick: tighten }, '应用精简建议')) : null,
              h('fieldset', { className: 'ah-token-packs', 'aria-label': '会话提示包', disabled: busy },
                tokenSaverPacks.filter(pack => pack.id !== 'rtk' || rtk).map(pack => h(React.Fragment, { key: pack.id },
                  h('label', { className: 'ah-token-pack' },
                    h('input', { type: 'checkbox', checked: draft.packs.includes(pack.id),
                      disabled: busy || (pack.id === 'rtk' && !rtk.available && !draft.packs.includes(pack.id)),
                      onChange: event => toggle(pack.id, event.target.checked) }),
                    h('span', null, h('strong', null, pack.label), h('small', null, pack.description),
                      pack.id === 'rtk' ? h('small', { role: 'status' }, rtk.available
                        ? (rtk.version ? '已安装 · ' + rtk.version : '已安装') : rtk.canInstall
                          ? '未检测到 RTK，可通过 Homebrew 安装。'
                          : '未检测到 RTK。安装后将其加入 PATH，再重新检测。') : null)),
                  pack.id === 'rtk' ? h('div', { className: 'ah-token-tool-actions' },
                    h('button', { type: 'button', className: 'ah-btn', disabled: busy,
                      onClick: () => updateTools() }, toolAction === 'refresh' ? '正在检测…' : '重新检测 RTK'),
                    !rtk.available && rtk.canInstall ? h('button', { type: 'button', className: 'ah-btn', disabled: busy,
                      onClick: () => updateTools(true) }, toolAction === 'install' ? '正在安装…' : '通过 Homebrew 安装 RTK') : null) : null))),
              draft.packs.includes('caveman') ? h('label', { className: 'ah-token-level' }, '回答精简程度',
                h('select', { className: 'ah-select', value: draft.level, disabled: busy,
                  onChange: event => { if (pending.current) return; const level = event.target.value; setNotice(''); setDraft(current => ({ ...current, level })); } },
                tokenSaverLevels.map(level => h('option', { key: level.id, value: level.id }, level.label)))) : null,
              h('div', { className: 'ah-token-saver-actions' },
                h('button', { type: 'button', className: 'ah-btn', disabled: busy || !draft.packs.length,
                  onClick: () => save('defaults') }, '设为默认'),
                h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: busy || !dirty,
                  onClick: () => save('session') }, '保存到当前会话')),
              h('div', { className: 'ah-token-defaults' },
                h('span', null, defaults?.packs?.length
                  ? '默认 · ' + tokenSaverPacks.filter(pack => defaults.packs.includes(pack.id)).map(pack => pack.label).join('、')
                  : '尚未设置默认提示包'),
                defaults ? h('button', { type: 'button', className: 'ah-btn', disabled: busy,
                  onClick: () => save('defaults', true) }, '清除默认') : null),
              notice ? h('p', { className: 'ah-token-feedback', role: 'status' }, notice) : null)) : null);
    }

    const turnReviewFileLimit = 8;
    function TurnChangesAction({ sessionId, inputActions }) {
      const [open, setOpen] = useState(false);
      const [mode, setMode] = useState('turn');
      const [layout, setLayout] = useState('unified');
      const [wrap, setWrap] = useState(false);
      const [list, setList] = useState({});
      const [diff, setDiff] = useState(null);
      const [review, setReview] = useState(null);
      const [reviewSelection, setReviewSelection] = useState(null);
      const reviewAttempt = useRef(null);
      const generation = useRef(0);
      const trigger = useRef(null);
      const grouped = useMemo(() => groupTurnChangesByFile(list.turns ?? []), [list.turns]);
      const splitRows = useMemo(() => layout === 'split' && diff?.patch ? parseTurnChangePatch(diff.patch) : null, [layout, diff?.patch]);
      const query = '?sessionId=' + encodeURIComponent(sessionId);
      async function refresh() {
        const request = ++generation.current;
        setList({});
        setDiff(null);
        setReview(null);
        setReviewSelection(null);
        try {
          const { turns } = await api('/turn-changes' + query);
          if (request === generation.current) setList({ turns: turns.filter(turn => turn.files.length || turn.concurrent || turn.truncated) });
        } catch (error) {
          if (request === generation.current) setList({ error: messageOf(error) });
        }
      }
      function reviewTurn(file) {
        return list.turns?.find(turn => turn.files.some(candidate => candidate.id === file.id));
      }
      async function select(file, history = null) {
        const request = ++generation.current;
        const turnId = reviewTurn(file)?.id;
        setDiff({ file, history });
        setReview(null);
        setReviewSelection(previous => previous?.turnId === turnId ? previous : null);
        try {
          const detail = await api('/turn-changes/patch' + query + '&id=' + encodeURIComponent(file.id));
          if (request === generation.current) setDiff({ file, history, ...detail, loaded: true });
        } catch (error) {
          if (request === generation.current) setDiff({ file, history, error: messageOf(error) });
        }
      }
      function switchMode(next) {
        if (mode === next) return;
        setMode(next);
        // Keep a list request in flight. Only a patch response can be stale here.
        if (diff) { generation.current++; setDiff(null); setReview(null); setReviewSelection(null); }
      }
      function close() {
        generation.current++;
        setReview(null);
        setReviewSelection(null);
        setOpen(false);
        trigger.current?.focus();
      }
      async function prepareReview(ids) {
        const current = generation.current;
        if (!ids.length || reviewAttempt.current?.generation === current) return;
        const request = { generation: current };
        reviewAttempt.current = request;
        setReview({ pending: true });
        try {
          const { review: prepared } = await api('/turn-changes/review', {
            method: 'POST', body: { sessionId, ...(ids.length === 1 ? { id: ids[0] } : { ids }) },
          });
          if (!prepared?.draft?.trim()) throw new Error('没有可加入的审查草稿。');
          if (current === generation.current) setReview({ prepared });
        } catch (error) {
          if (current === generation.current) setReview({ error: messageOf(error) });
        } finally {
          if (reviewAttempt.current === request) reviewAttempt.current = null;
        }
      }
      function addReview() {
        if (!review?.prepared || !inputActions?.captureInsertion || !inputActions?.insertText) return;
        const span = inputActions.captureInsertion();
        // Use a collapsed span so selected text and reference chips stay intact.
        const inserted = inputActions.insertText('\n\n' + review.prepared.draft + '\n\n', { ...span, start: span.end });
        if (inserted) close();
        else setReview({ ...review, error: '输入框当前无法插入，请稍后重试。' });
      }
      function reviewPreview(file) {
        const turn = reviewTurn(file);
        const files = turn?.files.filter(candidate => !candidate.binary) ?? [];
        const selected = turn && reviewSelection?.turnId === turn.id ? reviewSelection.ids : [file.id];
        const ids = files.length ? files.filter(candidate => selected.includes(candidate.id)).map(candidate => candidate.id) : selected;
        const prepared = review?.prepared;
        const paths = prepared?.paths ?? (prepared?.path ? [prepared.path] : []);
        const omitted = prepared?.omitted ?? [];
        const canInsert = Boolean(inputActions?.captureInsertion && inputActions?.insertText);
        function toggle(candidate, checked) {
          if (reviewAttempt.current?.generation === generation.current) return;
          setReviewSelection(previous => {
            const previousIds = previous?.turnId === turn.id ? previous.ids : [file.id];
            if (checked && (previousIds.length >= turnReviewFileLimit || previousIds.includes(candidate.id))) return previous;
            const nextIds = checked ? [...previousIds, candidate.id] : previousIds.filter(id => id !== candidate.id);
            return { turnId: turn.id, ids: nextIds };
          });
          setReview(null);
        }
        return h(React.Fragment, null,
          files.length > 1 ? h('details', { key: turn.id, className: 'ah-change-review-selection' },
            h('summary', null, '选择审查文件'),
            h('span', { className: 'ah-change-review-meta', role: 'status' }, '已选 ', ids.length, ' / ', turnReviewFileLimit, ' 个文件'),
            h('div', { className: 'ah-change-review-files', role: 'group', 'aria-label': '同回合审查文件' },
              files.map(candidate => {
                const checked = ids.includes(candidate.id);
                return h('label', { key: candidate.id },
                  h('input', { type: 'checkbox', checked, disabled: Boolean(review?.pending || (!checked && ids.length >= turnReviewFileLimit)),
                    onChange: event => toggle(candidate, event.target.checked) }),
                  h('span', null, candidate.path));
              }))) : null,
          h('button', { type: 'button', className: 'ah-btn ah-change-review-trigger', disabled: Boolean(!ids.length || review?.pending || prepared),
            onClick: () => void prepareReview(ids) }, icon(h('path', { d: 'M8 2.3l1.3 4.4 4.4 1.3-4.4 1.3L8 13.7 6.7 9.3 2.3 8l4.4-1.3L8 2.3z' })), review?.pending ? '正在准备…' : '准备审查'),
          review?.error ? h('p', { role: 'alert', className: 'ah-change-review-error' }, review.error) : null,
          prepared ? h('section', { className: 'ah-change-review-preview', 'aria-label': '审查草稿预览' },
            h('div', { className: 'ah-change-review-title' }, h('strong', null, '审查草稿'),
              paths.length === 1 ? h('span', { title: paths[0] }, paths[0]) : null),
            paths.length > 1 ? h('ul', { className: 'ah-change-review-paths', 'aria-label': '审查范围' },
              paths.map(path => h('li', { key: path }, path))) : null,
            h('span', { className: 'ah-change-review-meta' }, Number.isFinite(prepared.characters) ? prepared.characters + ' 字符' : '',
              omitted.length ? ' · 已略过 ' + omitted.length + ' 个文件' : '',
              prepared.truncated ? ' · 补丁不完整' : ''),
            prepared.snapshotConcurrent || prepared.snapshotIncomplete ? h('ul', { className: 'ah-change-review-paths', 'aria-label': '回合记录提示' },
              prepared.snapshotConcurrent ? h('li', null, '回合涉及并发修改，部分改动归属不确定。') : null,
              prepared.snapshotIncomplete ? h('li', null, '回合记录不完整，可能还有未记录的改动。') : null) : null,
            omitted.length ? h('ul', { className: 'ah-change-review-paths', 'aria-label': '已略过的文件' },
              omitted.map(({ path, reason }) => h('li', { key: path }, path, reason === 'binary' ? '（二进制文件）' : '（补丁不可用）'))) : null,
            h('textarea', { className: 'ah-change-review-text', 'aria-label': '审查草稿正文', rows: 5, readOnly: true, value: prepared.draft }),
            h('div', { className: 'ah-change-review-actions' },
              h('span', null, canInsert ? '发送后开始审查' : '当前输入框暂不可用'),
              h('button', { type: 'button', className: 'ah-btn', onClick: () => setReview(null) }, '取消'),
              h('button', { type: 'button', className: 'ah-btn ah-btn-primary', disabled: !canInsert, onClick: addReview }, '加入输入框'))) : null);
      }
      function textPatch(patch) {
        const diffCell = (side, changeClass) => h('td', { className: side?.changed ? changeClass : undefined },
          side ? h('span', { className: 'ah-change-cell' },
            h('span', { className: 'ah-change-line-number' }, side.number), h('code', null, side.text || ' ')) : null);
        return h(React.Fragment, null,
          h('div', { className: 'ah-change-segments ah-change-layout', role: 'group', 'aria-label': '差异布局' },
            h('button', { type: 'button', className: 'ah-btn', 'aria-pressed': layout === 'unified', onClick: () => setLayout('unified') },
              icon(h('path', { d: 'M3 4h10M3 8h10M3 12h10' })), '统一'),
            h('button', { type: 'button', className: 'ah-btn', 'aria-pressed': layout === 'split', onClick: () => setLayout('split') },
              icon(h('path', { d: 'M2 3h12v10H2zM8 3v10' })), '并排'),
            h('button', { type: 'button', className: 'ah-btn', 'aria-pressed': wrap, onClick: () => setWrap(!wrap) },
              icon(h('path', { d: 'M2 3.5h12M2 7.5h9a2 2 0 0 1 0 4H6m2-2-2 2 2 2' })), '自动换行')),
          layout === 'split' && !splitRows ? h('p', { role: 'status' }, '这份补丁无法按行对齐，以下显示原始差异。') : null,
          h('div', { className: 'ah-change-diff-scroll' + (wrap ? ' ah-change-diff-wrap' : ''),
            role: 'region', 'aria-label': '补丁内容', tabIndex: 0 },
            layout === 'split' && splitRows
              ? h('table', { className: 'ah-change-split', 'aria-label': '并排差异' },
                  h('thead', null, h('tr', null, h('th', { scope: 'col' }, '修改前'), h('th', { scope: 'col' }, '修改后'))),
                  h('tbody', null, splitRows.map((row, i) => row.kind === 'lines'
                    ? h('tr', { key: i }, diffCell(row.old, 'ah-change-del'), diffCell(row.new, 'ah-change-add'))
                    : h('tr', { key: i, className: row.kind === 'hunk' ? 'ah-change-hunk' : 'ah-change-meta' },
                      h('td', { colSpan: 2 }, row.text || ' ')))))
              : h('pre', { className: 'ah-change-code', 'aria-label': '统一差异' }, patch.split(/\r?\n/).map((line, i) => {
                    const style = line.startsWith('@@') ? 'ah-change-hunk' : line.startsWith('+') && !line.startsWith('+++') ? 'ah-change-add' :
                      line.startsWith('-') && !line.startsWith('---') ? 'ah-change-del' : '';
                    return h('span', { key: i, className: style }, line || ' ');
                }))));
      }
      function patchView() {
        if (!diff) return h('p', { className: 'ah-change-status' },
          list.turns?.some(turn => turn.files.length) ? '选择文件查看补丁' : '本次记录没有可查看的补丁。');
        const { file, patch, error, loaded, binary, truncated } = diff;
        const authors = (file.authors || (file.worker ? [file.worker] : []))
          .map(author => typeof author === 'string' ? author : author.name || author.workerId || (author.sessionId === sessionId ? '当前会话' : author.sessionId)).filter(Boolean);
        const history = diff.history;
        return h(React.Fragment, null,
          history ? h('div', { className: 'ah-change-history' },
            h('strong', null, history.oldPath ? history.oldPath + ' → ' + history.path : history.path),
            h('div', { className: 'ah-change-segments', role: 'group', 'aria-label': '文件所在回合' },
              history.entries.map(({ turn, file: source }) => h('button', {
                key: source.id, type: 'button', className: 'ah-btn', 'aria-pressed': file.id === source.id,
                title: source.path, onClick: () => { if (file.id !== source.id) void select(source, history); },
              }, '第 ' + turn.turn + ' 轮')))) : null,
          h(history ? 'span' : 'strong', { className: history ? 'ah-change-source-path' : undefined }, file.oldPath ? file.oldPath + ' → ' + file.path : file.path), authors.length ? h('p', { className: 'ah-change-authors' }, '参与者 · ', authors.join('、')) : null,
          truncated ? h('p', { role: 'status' }, '仅显示已保存的部分补丁。') : null,
          error ? h('div', { role: 'alert' }, error, h('button', { type: 'button', className: 'ah-btn', onClick: () => select(file, history) }, '重试')) :
          !loaded ? h('p', { role: 'status' }, '正在读取补丁…') :
          binary ? h('p', null, '二进制文件没有文本补丁。') :
          !patch ? h('p', null, '此文件没有可显示的文本补丁。') :
          h(React.Fragment, null, reviewPreview(file), textPatch(patch)));
      }
      if (!sessionId) return null;
      return h(React.Fragment, null,
        h('button', { ref: trigger, type: 'button', className: 'ah-root ah-trigger ah-tool-trigger', title: '团队改动', 'aria-label': '团队改动', 'aria-expanded': open, onClick: () => {
          if (open) close();
          else { setOpen(true); void refresh(); }
        } }, icons.changes, h('span', { className: 'ah-tool-label' }, '团队改动')),
        open ? h('section', { className: 'ah-root ah-pop ah-btw ah-changes', role: 'region', 'aria-label': '逐回合团队改动',
          onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } } },
          h('div', { className: 'ah-pop-head' }, h('strong', null, icons.changes, '团队改动'),
            h('button', { type: 'button', className: 'ah-btn', onClick: refresh }, '刷新'),
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭团队改动', onClick: close }, icons.close)),
          h('div', { className: 'ah-change-toolbar' },
            h('div', { className: 'ah-change-segments', role: 'group', 'aria-label': '改动浏览方式' },
              h('button', { type: 'button', className: 'ah-btn', 'aria-pressed': mode === 'turn', onClick: () => switchMode('turn') }, '按回合'),
              h('button', { type: 'button', className: 'ah-btn', 'aria-pressed': mode === 'file', onClick: () => switchMode('file') }, '按文件'))),
          list.error ? errorBox(list.error) :
          !list.turns?.length ? h('p', { className: 'ah-change-status', role: 'status' }, list.turns ? '当前会话暂无已记录的团队改动。' : '正在读取回合…') :
          h('div', { className: 'ah-change-body' }, h('nav', { className: 'ah-change-files', 'aria-label': mode === 'file' ? '按文件浏览改动' : '按回合浏览文件' },
            mode === 'file' ? h(React.Fragment, null,
              grouped.files.map(history => h('button', { key: history.id, type: 'button', className: 'ah-change-file',
                'aria-pressed': diff?.history?.id === history.id, 'aria-label': '查看文件历史 ' + history.path,
                title: history.oldPath ? history.oldPath + ' → ' + history.path : history.path,
                onClick: () => { if (diff?.history?.id !== history.id) void select(history.entries.at(-1).file, history); },
              }, h('span', null, history.path), h('small', null, changeFileStatus[history.status]), changeCounts(history))),
              grouped.files.some(history => history.entries.length > 1) ? h('p', { className: 'ah-change-status' }, '行数为各回合累计。') : null,
              grouped.omitted ? h('p', { className: 'ah-change-status' }, grouped.omitted + ' 个文件新增后已删除，可按回合查看。') : null,
              list.turns.some(turn => turn.concurrent || turn.truncated) ? h('p', { className: 'ah-change-status' }, '部分回合存在并发或截断。') : null) :
            list.turns.map((turn, index) => h('details', { key: turn.id, open: index === 0 },
              h('summary', { title: String(turn.id) }, turn.title || ('回合 ' + (turn.turn ?? turn.id)), ' · ', turn.files.length ? turn.files.length + ' 个文件 ' : '记录不完整', turn.files.length ? changeCounts(turn) : null),
              turn.concurrent || turn.truncated ? h('p', { className: 'ah-change-status' },
                turn.concurrent ? '并行修改存在冲突，已略过归属不明的文件。' : '部分改动未完整记录。') : null,
              changeFileTree(turn.files, diff?.file.id, select)))),
            h('div', { className: 'ah-change-view', 'aria-live': 'polite' }, patchView()))) : null);
    }
    function RecipeAction({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [rows, setRows] = useState([]);
      const [draft, setDraft] = useState(null);
      const [scope, setScope] = useState('项目');
      const [selected, setSelected] = useState(null);
      const [plan, setPlan] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const button = (label, onClick, style = '') => h('button', { type: 'button', className: `ah-btn ${style}`, disabled: busy, onClick }, label);
      async function request(method, body) {
        setPlan(null);
        setBusy(true);
        setError('');
        try {
          const response = method === 'GET' ? await api(`/recipes?sessionId=${encodeURIComponent(sessionId)}`)
            : await api('/recipes', { method, body: { sessionId, ...body } });
          setRows(response.recipes);
          setDraft(null);
          setSelected(null);
        } catch (failure) { setError(messageOf(failure)); }
        finally { setBusy(false); }
      }
      async function act(row, action) {
        setBusy(true);
        setError('');
        if (action === 'check') setPlan(null);
        try {
          const result = await api('/recipes', { method: 'POST', body: {
            sessionId, action, name: row.name,
            ...(action === 'run' ? { requestId: plan.requestId, revision: plan.revision } : {}),
          } });
          setPlan({ ...result, row, requestId: action === 'check' ? crypto.randomUUID() : plan.requestId });
        } catch (failure) { setError(messageOf(failure)); }
        finally { setBusy(false); }
      }
      function edit(row) {
        setPlan(null);
        setSelected(row);
        setScope(row?.scope ?? '项目');
        setDraft(JSON.stringify(row ? { name: row.name, description: row.description, steps: row.steps }
          : { name: 'new-recipe', description: '', steps: [{ kind: 'prompt', text: '' }] }, null, 2));
        setError('');
      }
      function save() {
        try {
          const recipe = JSON.parse(draft);
          void request('PUT', { scope, name: recipe?.name, recipe });
        } catch { setError('JSON 格式无效，请检查后再保存。'); }
      }
      if (!sessionId) return null;
      return h(React.Fragment, null,
        h('button', { type: 'button', className: 'ah-root ah-trigger ah-tool-trigger', title: '任务流程', 'aria-label': '任务流程', 'aria-expanded': open, disabled: busy,
          onClick: () => { if (!open) void request('GET'); setOpen(!open); } }, icons.flow, h('span', { className: 'ah-tool-label' }, '任务流程')),
        open ? h('section', { className: 'ah-root ah-pop ah-btw ah-recipes', role: 'region', 'aria-label': '任务流程',
          onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); } } },
          h('div', { className: 'ah-pop-head' }, h('strong', null, '任务流程'),
            draft === null ? button('新建流程', () => edit(null), 'ah-recipe-new') : null,
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭流程编辑器', onClick: () => setOpen(false) }, icons.close)),
          errorBox(error),
          draft === null ? h(React.Fragment, null,
            h('div', { className: 'ah-btw-transcript' }, rows.map((row) => h('div', {
              key: row.name, className: 'ah-recipe-row',
            }, h('button', { type: 'button', className: 'ah-recipe-name', disabled: busy, onClick: () => edit(row),
              'aria-label': `编辑 ${row.name}` }, h('strong', null, row.name), h('small', null, `${row.scope} · ${row.steps.length} 步`)),
            h('button', { type: 'button', className: 'ah-btn', disabled: busy, 'aria-label': `预检 ${row.name}`,
              onClick: () => void act(row, 'check') }, '预检')))),
            plan ? h(React.Fragment, null, plan.steps ? h('div', { className: 'ah-recipe-report', 'aria-label': '预检结果' },
              h('p', { role: 'status' }, h('strong', null, plan.heading), h('small', null, plan.harness)),
              h('ol', null, plan.steps.map((step, index) => h('li', { key: index },
                h('strong', null, step.status), ' ', step.reason)))) : h('p', { role: 'status' }, plan.text),
              plan.runnable ? button(`运行 ${plan.row.name}`, () => void act(plan.row, 'run'), 'ah-btn-primary') : null) : null) : h('div', { className: 'ah-btw-form' },
            h('label', null, '保存位置 ', h('select', { value: scope, disabled: busy, onChange: (event) => setScope(event.target.value) },
              ['项目', '全局'].map((value) => h('option', { key: value, value }, value)))),
            h('textarea', { className: 'ah-input', 'aria-label': '流程 JSON', rows: 12, value: draft,
              spellCheck: false, disabled: busy, onChange: (event) => setDraft(event.target.value) }),
            h('div', { className: 'ah-btw-actions' },
              selected ? button(`删除${selected.scope}流程`, () => void request('DELETE', { scope: selected.scope, name: selected.name })) : null,
              button('取消', () => { setDraft(null); setError(''); }), button('保存流程', save)))) : null);
    }

    const threadFindTargets = new Set();

    function ThreadFindAction({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState('');
      const [result, setResult] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const trigger = useRef(null);
      const pending = useRef(null);
      const field = useRef(null);
      useEffect(() => {
        if (!sessionId) return undefined;
        const target = { sessionId, run() { setOpen(true); field.current?.focus(); } };
        threadFindTargets.add(target);
        return () => {
          threadFindTargets.delete(target);
          pending.current?.abort();
        };
      }, [sessionId]);

      function reset() {
        pending.current?.abort();
        pending.current = null;
        setBusy(false);
        setResult(null);
        setError('');
      }

      function close() {
        reset();
        setQuery('');
        setOpen(false);
        trigger.current?.focus();
      }

      async function find(cursor) {
        const term = query.trim();
        if (!term) return;
        pending.current?.abort();
        const request = new AbortController();
        pending.current = request;
        setBusy(true);
        setError('');
        if (!cursor) setResult(null);
        try {
          const found = await api('/thread-find', {
            method: 'POST', body: { sessionId, query: term, ...(cursor ? { cursor } : {}) }, signal: request.signal,
          });
          if (pending.current !== request || request.signal.aborted) return;
          setResult(previous => cursor ? { ...found, items: [...(previous?.items ?? []), ...found.items] } : found);
        } catch (failure) {
          if (pending.current === request && !request.signal.aborted) setError(messageOf(failure));
        } finally {
          if (pending.current === request && !request.signal.aborted) {
            pending.current = null;
            setBusy(false);
          }
        }
      }

      function submit(event) {
        event.preventDefault();
        if (!busy) void find();
      }

      if (!sessionId) return null;
      const items = result?.items ?? [];
      const status = busy ? '正在查找…' : result?.available === false ? '当前宿主暂时无法读取此会话。'
        : result && items.length === 0 ? '当前会话没有匹配。'
        : result ? '已显示 ' + items.length + ' 处匹配' + (result.cursor ? '，还有更多。' : '。') : '';
      return h(React.Fragment, null,
        h('button', { ref: trigger, type: 'button', className: 'ah-root ah-trigger ah-tool-trigger',
          'aria-label': '在当前会话中查找', title: '在当前会话中查找', 'aria-expanded': open,
          onClick: () => { if (open) close(); else setOpen(true); },
        }, icons.search, h('span', { className: 'ah-tool-label' }, '查找')),
        open ? h('section', { className: 'ah-root ah-pop ah-btw ah-thread-find', role: 'search', 'aria-label': '当前会话',
          onKeyDown: event => {
            if (event.key === 'Escape' && !isImeKey(event.nativeEvent ?? event)) {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          },
        },
        h('div', { className: 'ah-pop-head' },
          h('div', { className: 'ah-pop-title' }, icons.search, h('strong', null, '在会话中查找')),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭会话查找', onClick: close }, icons.close)),
        h('form', { className: 'ah-thread-find-form', onSubmit: submit },
          h('input', { ref: field, type: 'search', className: 'ah-input', 'aria-label': '查找会话消息', placeholder: '在消息正文中查找',
            autoFocus: true, autoComplete: 'off', spellCheck: false, maxLength: 200, value: query,
            onChange: event => { setQuery(event.target.value); reset(); },
            onKeyDown: event => {
              if (event.key !== 'Enter' || isImeKey(event.nativeEvent ?? event)) return;
              event.stopPropagation();
              submit(event);
            },
          }),
          h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: !query.trim() || busy }, '查找')),
        errorBox(error),
        h('p', { className: 'ah-thread-find-status', role: 'status', hidden: !status }, status),
        items.length ? h('ol', { className: 'ah-thread-find-results', 'aria-label': '匹配的消息', tabIndex: 0 },
          items.map(item => h('li', { key: item.seq + ':' + item.offset, className: 'ah-thread-find-result' },
            h('div', { className: 'ah-thread-find-byline' },
              h('strong', null, item.role === 'user' ? '你' : '智能体'),
              Number.isSafeInteger(item.turn) ? h('span', null, '第 ', item.turn, ' 轮') : null),
            h('p', null, item.prefixClipped ? '…' : '', item.before, h('mark', null, item.match), item.after, item.suffixClipped ? '…' : '')))) : null,
        result?.cursor ? h('button', { type: 'button', className: 'ah-btn ah-thread-find-more', disabled: busy,
          onClick: () => void find(result.cursor) }, '更多匹配') : null) : null);
    }

    const exportGlyph = icon(h('path', { d: 'M9.5 2H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5L9.5 2v3.5H13M8 6.5v5m-2-2 2 2 2-2' }));

    const exportActions = new Set();
    const exportSuccessText = '导出预览已准备。';
    const exportFilenameText = exportSuccessText + '建议文件名：';

    function onExportCommandExecuted(sessionId, name, result) {
      if (name !== 'export-md' || result?.kind !== 'success' || typeof result.text !== 'string') return;
      if (result.text !== exportSuccessText && !result.text.startsWith(exportFilenameText)) return;
      const filename = result.text.startsWith(exportFilenameText) ? result.text.slice(exportFilenameText.length) : null;
      const scoped = [...exportActions].filter(action => action.sessionId === sessionId);
      const action = scoped.find(candidate => candidate.visible()) ?? (scoped.length === 1 ? scoped[0] : null);
      action?.show(filename);
    }

    function SessionExportAction({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [preview, setPreview] = useState(null);
      const [error, setError] = useState('');
      const [feedback, setFeedback] = useState('');
      const [reload, setReload] = useState(0);
      const [filename, setFilename] = useState(null);
      const trigger = useRef(null);
      useEffect(() => {
        if (!sessionId) return undefined;
        const action = { sessionId, show, visible: () => Boolean(trigger.current?.getClientRects().length) };
        exportActions.add(action);
        return () => exportActions.delete(action);
      }, [sessionId]);
      useEffect(() => {
        if (!open || !sessionId) return undefined;
        const request = new AbortController();
        setPreview(null);
        setError('');
        const query = '?sessionId=' + encodeURIComponent(sessionId) + (filename ? '&filename=' + encodeURIComponent(filename) : '');
        void api('/session-export' + query, { signal: request.signal }).then(result => {
          if (!request.signal.aborted) setPreview(result);
        }).catch(failure => {
          if (!request.signal.aborted) setError(messageOf(failure));
        });
        return () => request.abort();
      }, [open, sessionId, filename, reload]);

      function show(suggestedFilename = null) {
        setPreview(null);
        setError('');
        setFeedback('');
        setFilename(suggestedFilename);
        setOpen(true);
        setReload(value => value + 1);
      }

      function close() {
        setOpen(false);
        setPreview(null);
        setError('');
        setFeedback('');
        trigger.current?.focus();
      }

      function save() {
        const url = URL.createObjectURL(new Blob([preview.markdown], { type: 'text/markdown;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = preview.filename;
        document.body.appendChild(link);
        try {
          link.click();
        } catch {
          setFeedback('无法启动下载。可以先复制 Markdown。');
        } finally {
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 30_000);
        }
      }

      async function copy() {
        try {
          await navigator.clipboard.writeText(preview.markdown);
          setFeedback('已复制 Markdown。');
        } catch {
          setFeedback('无法访问剪贴板。可以在预览中选中文字后复制。');
        }
      }

      if (!sessionId) return null;
      return h(React.Fragment, null,
        h('button', { ref: trigger, type: 'button', className: 'ah-root ah-trigger ah-tool-trigger',
          title: '导出会话', 'aria-label': '导出会话', 'aria-expanded': open,
          onClick: () => { if (open) close(); else show(); },
        }, exportGlyph, h('span', { className: 'ah-tool-label' }, '导出')),
        open ? h('section', { className: 'ah-root ah-pop ah-btw ah-export', role: 'region', 'aria-label': '导出会话',
          onKeyDown: event => {
            if (event.key === 'Escape' && !isImeKey(event.nativeEvent ?? event)) {
              event.stopPropagation();
              close();
            }
          },
        },
          h('div', { className: 'ah-pop-head' },
            h('div', { className: 'ah-pop-title' }, exportGlyph, h('strong', null, '导出会话')),
            h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭导出', onClick: close }, icons.close)),
          error ? h(React.Fragment, null, errorBox(error),
            h('button', { type: 'button', className: 'ah-btn', onClick: () => setReload(value => value + 1) }, '重试')) :
            !preview ? h('p', { className: 'ah-export-meta', role: 'status' }, '正在准备 Markdown…') :
              h(React.Fragment, null,
                h('p', { className: 'ah-export-meta' }, preview.filename, ' · ', preview.messages, ' 条消息'),
                h('textarea', { className: 'ah-export-preview', 'aria-label': '会话 Markdown', autoFocus: true, readOnly: true, spellCheck: false, value: preview.markdown }),
                h('div', { className: 'ah-btw-actions' },
                  h('button', { type: 'button', className: 'ah-btn', onClick: copy }, '复制 Markdown'),
                  h('button', { type: 'button', className: 'ah-btn ah-btn-primary', onClick: save }, '保存 Markdown')),
                feedback ? h('p', { className: 'ah-export-meta', role: 'status' }, feedback) : null)) : null);
    }

    function RewindAction({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [rows, setRows] = useState([]);
      const [before, setBefore] = useState(null);
      const [running, setRunning] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const load = async (cursor = null) => {
        setBusy(true);
        setError('');
        try {
          const result = await api(`/rewind?sessionId=${encodeURIComponent(sessionId)}${cursor === null ? '' : `&before=${cursor}`}`);
          setRows((previous) => cursor === null ? (result.prompts ?? []) : [...previous, ...(result.prompts ?? [])]);
          setBefore(result.before ?? null);
          setRunning(result.running === true);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };
      const fork = async (seq) => {
        setBusy(true);
        setError('');
        try {
          const child = await api('/rewind', { method: 'POST', body: { sessionId, seq } });
          await hostServices.openRewind(child.sessionId, child.draft);
          setOpen(false);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };
      if (!sessionId || !hostServices.openRewind) return null;
      return h(React.Fragment, null,
        h('button', {
          type: 'button', className: `ah-root ah-trigger ah-tool-trigger${open ? ' is-open' : ''}`, title: '编辑提示',
          'aria-label': '编辑已发送的提示',
          'aria-expanded': open,
          onClick: () => { if (!open) void load(); setOpen(!open); },
        }, icons.editPrompt, h('span', { className: 'ah-tool-label' }, '编辑提示')),
        open ? h('section', {
          className: 'ah-root ah-pop ah-btw', role: 'region', 'aria-label': '编辑已发送的提示',
          onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); } },
        },
        h('div', { className: 'ah-pop-head' },
          h('strong', null, '从提示发送前创建分支'),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭提示列表', onClick: () => setOpen(false) }, icons.close)),
        errorBox(error),
        running ? h('p', { role: 'status' }, '当前会话正在运行。结束后可刷新列表。') : null,
        !busy && !error && rows.length === 0 ? h('p', null, '没有可编辑的已发送提示。') : null,
        h('div', { className: 'ah-rewind-list' }, rows.map((row) => h('button', {
          key: row.seq, type: 'button', className: 'ah-btn ah-rewind-item', disabled: busy || running,
          onClick: () => void fork(row.seq),
        }, row.excerpt))),
        h('div', { className: 'ah-btw-actions' },
          running ? h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => void load() }, '刷新') : null,
          before !== null ? h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => void load(before) }, '更早的提示') : null))
          : null);
    }

    function BtwAction({ sessionId }) {
      const [open, setOpen] = useState(false);
      const [value, setValue] = useState(null);
      const [question, setQuestion] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const notice = useRef(undefined);
      const field = useRef(null);
      const bottom = useRef(null);
      const endpoint = `/btw?sessionId=${encodeURIComponent(sessionId ?? '')}`;
      useEffect(() => {
        if (!sessionId) return undefined;
        let stopped = false;
        let timer;
        const load = async () => {
          try {
            const next = await api(endpoint + (open ? '&messages=1' : ''));
            if (stopped) return;
            setValue(next);
            if (notice.current !== undefined && next.opening && next.opening !== notice.current) setOpen(true);
            notice.current = next.opening;
          } catch (failure) {
            if (!stopped && open) setError(messageOf(failure));
          } finally {
            if (!stopped) timer = setTimeout(load, open ? 500 : 1600);
          }
        };
        void load();
        return () => { stopped = true; clearTimeout(timer); };
      }, [endpoint, open, sessionId]);
      useEffect(() => { if (open) field.current?.focus(); }, [open]);
      useEffect(() => {
        const log = bottom.current?.parentElement;
        if (log && log.scrollHeight - log.scrollTop - log.clientHeight < 170) log.scrollTop = log.scrollHeight;
      }, [value?.messages?.length, value?.live, open]);
      const change = async (method) => {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          await api('/btw', { method, body: { sessionId, question } });
          if (method === 'POST') setQuestion('');
          const next = await api(endpoint + '&messages=1');
          setValue(next);
        } catch (failure) {
          setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };
      if (!sessionId || value?.available !== true) return null;
      const submit = (event) => {
        event.preventDefault();
        if (question.trim() && !busy && !value.running) void change('POST');
      };
      return h(React.Fragment, null,
        h('button', {
          type: 'button', className: `ah-root ah-trigger ah-tool-trigger${open ? ' is-open' : ''}`, title: '旁路提问', 'aria-label': '旁路提问',
          'aria-expanded': open, onClick: () => setOpen((current) => !current),
        }, icons.sideChat, h('span', { className: 'ah-tool-label' }, '旁路提问')),
        open ? h('section', {
          className: 'ah-root ah-pop ah-btw', role: 'region', 'aria-label': '旁路会话',
          onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); } },
        },
        h('div', { className: 'ah-pop-head' },
          h('strong', null, '旁路会话'),
          h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭旁路会话', onClick: () => setOpen(false) }, icons.close)),
        errorBox(error),
        h('div', { className: 'ah-btw-log', 'aria-label': '旁路消息' },
          (value.messages ?? []).map((row) => h('article', { className: 'ah-btw-entry', key: row.seq },
            h('strong', null, row.role === 'user' ? '你' : '智能体'), h('p', null, row.text))),
          value.live ? h('article', { className: 'ah-btw-entry' },
            h('strong', null, '正在回答'), h('p', null, value.live)) : null,
          h('div', { ref: bottom })),
        h('form', { className: 'ah-btw-form', onSubmit: submit },
          h('textarea', {
            ref: field, className: 'ah-textarea', 'aria-label': '旁路问题', value: question,
            placeholder: '问一个与当前会话有关的问题', onChange: (event) => setQuestion(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) submit(event); },
          }),
          h('div', { className: 'ah-btw-actions' },
            value.sideId && hostServices.openSession ? h('button', {
              type: 'button', className: 'ah-btn', onClick: () => hostServices.openSession(value.sideId),
            }, '打开完整会话') : null,
            value.sideId ? h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => void change('DELETE') }, '新建旁路') : null,
            value.running ? h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => void change('PUT') }, '停止回答') : null,
            h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: busy || value.running || !question.trim() }, '发送旁路问题'))))
          : null);
    }

    function TeamAction({ sessionId = null }) {
      const overview = useOverview();
      const [open, setOpen] = useState(false);
      const [messagesOpen, setMessagesOpen] = useState(false);
      const [teamOpen, setTeamOpen] = useState(false);
      const [boardOpen, setBoardOpen] = useState(false);
      // Fixed above the composer's right edge. This uses no third-party slot
      // or DOM contract: only the official header action owns the trigger.
      const position = { bottom: 92, right: 24 };
      const triggerRef = useRef(null);
      const popRef = useRef(null);
      const data = overview.data;
      const agents = data?.agents ?? [];
      const workers = Array.isArray(data?.workers) ? data.workers : [];
      const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
      const coordination = data?.coordination ?? {};
      const messages = Array.isArray(coordination.messages) ? coordination.messages : [];
      const rawUnread = coordination.unread;
      const unread = Number.isFinite(rawUnread) ? rawUnread : Number(rawUnread?.unread ?? 0);
      // One counting rule for the header badge and the status card heading.
      const counts = teamCounts(data);
      const heading = counts.reviewTasks > 0
        ? '待审查'
        : counts.working > 0 ? '团队工作中…' : '团队';
      const toggle = useCallback(() => setOpen((value) => !value), []);

      useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => {
          if (popRef.current?.contains(event.target)) return;
          if (triggerRef.current?.contains(event.target)) return;
          setOpen(false);
        };
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('mousedown', onDown);
          document.removeEventListener('keydown', onKey);
        };
      }, [open]);

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          ref: triggerRef,
          className: `ah-root ah-trigger${open ? ' is-open' : ''}`,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          onClick: toggle,
          title: '团队',
        },
        icons.team,
        h('span', null, '团队'),
        teamCountNode(counts, 'ah-trigger-count')),
        open ? h('div', {
          className: 'ah-pop ah-root',
          ref: popRef,
          role: 'dialog',
          'aria-label': '团队',
          style: { bottom: `${position.bottom}px`, right: `${position.right}px` },
        },
        h('div', { className: 'ah-pop-head' },
          h('div', { className: 'ah-pop-title' },
            h('strong', null, heading)),
          h('div', { className: 'ah-pop-actions' },
            h('span', null, `${tasks.length} 个任务`),
            h('button', { type: 'button', className: 'ah-icon-btn', onClick: () => setOpen(false), 'aria-label': '关闭' }, icons.close))),
        overview.error ? h('p', { className: 'ah-error', role: 'alert' }, overview.error) : null,
        workers.length === 0
          ? h('div', { className: 'ah-status-empty' },
            h('span', null, '没有活动中的工作智能体'),
            h('button', { type: 'button', className: 'ah-btn', onClick: () => { setOpen(false); setTeamOpen(true); } }, '架构师与工作智能体'))
          : h('div', { className: 'ah-status-list' },
            workers.slice(0, 6).map((worker) => {
              const entry = agents.find((item) => item.id === worker.agent) ?? null;
              return h('div', { className: 'ah-status-row', key: worker.id },
                agentAvatar(entry, 'is-sm'),
                h('div', { className: 'ah-status-main' },
                  h('strong', null, clip(worker.name || '工作智能体', 42)),
                  h('small', null, `${entry?.name ?? worker.agent ?? 'CLI'} · ${clip(worker.model || 'default', 26)}`)),
                h('span', { className: `ah-status-state ${workerStatusClass(worker)}` }, workerStatusText(worker)));
            })),
        h('button', { type: 'button', className: 'ah-msg-toggle', 'aria-expanded': messagesOpen, onClick: () => setMessagesOpen((value) => !value) },
          h('span', { className: `ah-chevron${messagesOpen ? ' is-open' : ''}` }, icons.chevron),
          '团队消息',
          h('span', { className: 'ah-msg-count' }, unread > 0 ? `${unread} 条未读 / ${messages.length}` : String(messages.length))),
        messagesOpen ? h('div', { className: 'ah-msg-list' },
          messages.length === 0
            ? h('div', { className: 'ah-empty' }, '还没有团队消息。')
            : messages.slice(0, 8).map((message) => h('div', { className: `ah-msg-line${unread > 0 ? ' is-unread' : ''}`, key: message.id },
              h('div', { className: 'ah-msg-line-head' },
                h('b', null, clip(message.from || '未知', 20)),
                h('span', null, '→'),
                h('b', null, clip(message.to || 'all', 20)),
                message.at ? h('span', { style: { marginLeft: 'auto' } }, relativeTime(message.at)) : null),
              h('p', null, clip(message.text, 240))))) : null,
        h('div', { className: 'ah-pop-footer' },
          h('button', { type: 'button', className: 'ah-btn', onClick: () => { setOpen(false); setTeamOpen(true); } }, '架构师与工作智能体'),
          h('div', { className: 'ah-pop-footer-actions' },
            h('button', { type: 'button', className: 'ah-btn', onClick: () => { setOpen(false); setBoardOpen(true); } }, icons.board, '任务看板'),
            h('button', { type: 'button', className: 'ah-btn ah-btn-ghost', onClick: () => { void overview.reload(); } }, icons.refresh, '刷新')))) : null,
        teamOpen ? h(TeamModal, {
          overview: data,
          sessionId,
          onClose: () => setTeamOpen(false),
          onSaved: () => { void overview.reload(); },
          onBoard: () => { setTeamOpen(false); setBoardOpen(true); },
        }) : null,
        boardOpen ? h(ProjectBoard, {
          overview,
          sessionId,
          onClose: () => setBoardOpen(false),
        }) : null);
    }

    /* ------------------------------------------------------ composer model seat */

    /** Save one default selection on top of the saved defaults; throws the host's error text. */
    async function postDefaults(defaults, catalog, selection) {
      await api('/defaults', {
        method: 'POST',
        body: {
          ...defaults,
          agent: selection.agent,
          providerId: providerIdForSend(catalog, selection.agent, selection.providerId),
          model: selection.model,
          effort: selection.effort ?? null,
        },
      });
    }

    /**
     * Whether this plugin owns the composer's model seat (`ComposerModelSeat`).
     * It flips once the host's session model service answered, so the team
     * control knows whether its CLI button still has to carry the default selection.
     */
    const seatStore = (() => {
      let owned = false;
      const listeners = new Set();
      return {
        getSnapshot: () => owned,
        subscribe(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        set(value) {
          if (value === owned) return;
          owned = value;
          for (const listener of [...listeners]) listener();
        },
      };
    })();

    /** A session that resolved no directory still needs a store shape; it never answers and never changes. */
    const EMPTY_DIRECTORY = Object.freeze({ subscribe: () => () => {}, getSnapshot: () => null });

    /**
     * Host services the plugin resolves once `apply` has them. `conversationFor`
     * is the session model face for a session id (the same one the composer
     * seat injects); surfaces opened inside a session use it to show and change
     * the conversation's own model. null where the host has no such service.
     */
    const hostServices = { conversationFor: null, openSession: null, openRewind: null, boardWorkspaces: null };

    /**
     * The face the composer model seat injects for one session, the same one
     * ui-model-selection gives its own occupant: the session's shared directory
     * store and its load/select verbs.
     */
    function conversationFace(models, sessions, sessionId) {
      let directory = null;
      try { directory = models.directoryFor(sessionId); } catch { directory = null; }
      // An addressed subagent session has no model entry (the host's rule).
      const addressed = sessions?.subagentAddress?.(sessionId) != null;
      const available = directory !== null && !addressed;
      return {
        available,
        addressed,
        sessionId,
        directory: directory?.store ?? EMPTY_DIRECTORY,
        load: () => { if (available) directory.load().catch(() => {}); },
        select: (selection) => (available ? directory.select(selection) : Promise.resolve(undefined)),
      };
    }

    // Older running hosts can serve a newer client bundle until the app restarts.
    async function requireDefaultPiConnection(sessionId) {
      const reload = '请完整退出并重新打开 DeepSeek Harness，以加载当前版本的 Pi 会话模型接口。';
      let state;
      try { state = await api('/connections'); }
      catch { throw new Error('无法确认当前 Pi 连接。' + reload); }
      if (!state?.tasks || typeof state.tasks !== 'object' || Array.isArray(state.tasks) || !Array.isArray(state.connections)) {
        throw new Error('无法确认当前 Pi 连接。' + reload);
      }
      if (!Object.hasOwn(state.tasks, sessionId)) return;
      const row = state.connections.find(value => value?.id === state.tasks[sessionId]);
      if (!row || typeof row.provider !== 'string' || !row.provider || row.provider === 'pi') {
        throw new Error('当前会话需要读取专属连接的 Pi 模型目录。' + reload);
      }
    }

    /**
     * The composer's model seat (`conversation.input.model`), shown in place of
     * the host's own occupant. It is the one model control of the composer and
     * shows what actually answers it: the session's saved model and reasoning
     * effort, read live from the same directory `/model` writes to.
     */
    function ComposerModelSeat({ locked, available, addressed, directory, load, select, sessionId, useSession, useInput, inputActions }) {
      // The slot may inject before Electron retains a restored session.
      // Subscribe to its lifecycle so the model directory can resolve once retained.
      const useHostSession = useSession ?? (() => null);
      const sessionState = useHostSession((current) => current);
      const useHostInput = useInput ?? (() => null);
      const hasDraft = useHostInput((current) => Boolean(current?.draft?.trim() || current?.attachmentIds?.length));
      const resolved = !available && sessionId ? hostServices.conversationFor?.(sessionId) : null;
      const modelDirectory = resolved?.available ? resolved.directory : directory;
      const loadModel = resolved?.available ? resolved.load : load;
      const selectModel = resolved?.available ? resolved.select : select;
      const snapshot = useExternalStore(
        (listener) => modelDirectory?.subscribe?.(listener) ?? (() => {}),
        () => modelDirectory?.getSnapshot?.() ?? null,
      );
      // The CLI catalog is read once when the seat mounts and again whenever the
      // panel opens: no third poll next to the two controls that already have one.
      const overview = useOverview({ poll: false });
      const [open, setOpen] = useState(false);
      const [saveError, setSaveError] = useState('');
      const triggerRef = useRef(null);
      const [piScope, setPiScope] = useState(null);
      const [connectionInventory, setConnectionInventory] = useState(null);
      const previewPi = useCallback(async (connectionId, signal) => {
        const result = await api('/models/session?sessionId=' + encodeURIComponent(sessionId) +
          '&connectionId=' + encodeURIComponent(connectionId), { signal });
        return result.pi ?? { ok: false, error: '此宿主无法读取命名连接的 Pi 模型目录。' };
      }, [sessionId]);
      async function refreshConnections() {
        try { setConnectionInventory({ sessionId, ...await api('/connections') }); }
        catch { setConnectionInventory(null); }
      }
      const piRequest = useRef(0);
      const refreshPi = async () => {
        if (!sessionId) return;
        const request = ++piRequest.current;
        setPiScope({ sessionId, entry: { ok: false, models: [] } });
        let entry;
        let legacy = false;
        try {
          const result = await api(`/models/session?sessionId=${encodeURIComponent(sessionId)}`);
          entry = result.pi ?? null;
          if (result.connectionSelection === true) void refreshConnections();
        } catch (failure) {
          entry = { ok: false, models: [], error: messageOf(failure) };
          if (failure.status === 404 && messageOf(failure) === 'unknown route /models/session') {
            try {
              await requireDefaultPiConnection(sessionId);
              const refreshed = await api('/models/discover', { method: 'POST', body: { agent_id: 'pi', force: true } });
              await requireDefaultPiConnection(sessionId);
              const result = refreshed?.result;
              if (!result?.ok || !Array.isArray(result.models)) throw new Error(result?.error || '未能读取本机 Pi 的模型目录。');
              // Old Pi RPC treats inherited relay credentials as native Anthropic auth.
              // This host cannot tell those rows from independently verified Anthropic models.
              const rows = result.models.filter(row => typeof row?.id === 'string' && !row.id.startsWith('anthropic/'));
              entry = { ...result, models: rows, ...(rows.length !== result.models.length ? {
                notice: '旧版宿主无法核验 Anthropic 的模型端点。请完整退出并重新打开 DeepSeek Harness，再查看已配置的 Anthropic 模型。',
              } : {}) };
              legacy = true;
            } catch (error) { entry.error = messageOf(error); }
          }
        }
        if (piRequest.current === request) setPiScope({ sessionId, entry, legacy });
      };
      const piEntry = piScope?.sessionId === sessionId ? piScope?.entry : null;
      const data = useMemo(() => {
        const data = overview.data;
        if (!piEntry || !data) return data;
        return { ...data, models: { ...data.models, agents: { ...data.models?.agents, pi: piEntry } } };
      }, [overview.data, piEntry]);
      const pickerSnapshot = useMemo(() => {
        if (!piEntry || !snapshot) return snapshot;
        const groups = (snapshot.groups ?? []).filter((group) => group.id !== 'agent-hub:pi');
        if (piEntry.ok) groups.push({
          id: 'agent-hub:pi', name: 'Pi',
          models: piEntry.models.map((row) => ({
            ...row, reasoning: { efforts: row.reasoningEfforts ?? [], defaultEffort: row.defaultReasoningEffort },
          })),
        });
        return { ...snapshot, groups };
      }, [snapshot, piEntry]);
      const view = useMemo(() => conversationCatalog(pickerSnapshot), [pickerSnapshot]);
      const catalog = useMemo(() => buildModelCatalog(data), [data]);
      if (!available && !resolved?.available) {
        if (addressed || resolved?.addressed || !inputActions?.setDraft) return null;
        return h('button', {
          type: 'button', className: 'ah-root ah-cli-btn ah-model-trigger',
          title: hasDraft ? '可使用 /model 切换模型' : '打开 DSH 模型命令',
          disabled: Boolean(locked || hasDraft), onClick: () => inputActions.setDraft('/model'),
        }, '选择模型');
      }

      // A named agent team in use shows as itself (main.ts `modelLabel`,
      // `effortLabel`, `triggerLogo`): its name in place of the model, no
      // effort word, and the stacked marks of its roster.
      const active = activeProfileOf(data);
      const namedTeam = teamEnabledOf(data) && active?.rosterOnly === true ? active : null;
      const rosterSize = Array.isArray(namedTeam?.workers) ? namedTeam.workers.length : 0;
      const plain = conversationLabel(view);
      const label = namedTeam ? { model: namedTeam.name, effort: null, waiting: false } : plain;
      // The mark is the harness that answers the composer: the CLI of a harness
      // route, else DSH's own agent. Never the team's default CLI.
      const answering = routeHarnessOf(catalog, view.current?.provider) ?? CONVERSATION_AGENT;
      const busy = view.status === 'selecting';
      const title = namedTeam
        ? `${namedTeam.name} · ${rosterSize} 个模型`
        : [label.model, label.effort ? `推理强度 ${label.effort}` : ''].filter(Boolean).join(' · ');
      const aria = label.waiting || (!namedTeam && view.current === null)
        ? label.model
        : (label.effort
          ? `选择模型，当前 ${label.model}，推理等级 ${label.effort}`
          : `选择模型，当前 ${label.model}`);

      const show = async () => {
        setSaveError('');
        void refreshPi();
        loadModel();
        // Wait for the first catalog so an existing CLI selection can be resolved.
        if (overview.data) void overview.reload();
        else await overview.reload();
        setOpen(true);
      };

      /**
       * A plain model leaves a named agent team, back to a single agent (main.ts
       * `onSelect` → `architect_configure` with no setup): the team turns off
       * and every setup is kept.
       */
      const leaveNamedTeam = async () => {
        await api('/profiles', {
          method: 'PUT',
          body: { profiles: profilesOf(data), activeProfileId: activeProfileOf(data)?.id ?? '', teamEnabled: false },
        });
        await overview.reload();
      };
      function checkScopedPi(selection) {
        if (selection.provider !== 'agent-hub:pi' || !piEntry) return;
        if (!piEntry.ok) throw new Error(piEntry.error || '请等候 Pi 模型目录加载。');
        if (!piEntry.models.some(row => row.id === selection.model)) throw new Error('该模型不在当前会话的 Pi 模型目录中。');
      }

      const selectConversation = async (selection) => {
        if (Object.hasOwn(selection, 'connectionId')) {
          const result = await api('/models/session', { method: 'PUT', body: { ...selection, sessionId } });
          if (result?.ok !== false) await refreshPi();
          return result;
        }
        checkScopedPi(selection);
        if (selection.provider !== 'agent-hub:pi' || !piEntry) return selectModel(selection);
        if (!piScope?.legacy) return api('/models/session', { method: 'PUT', body: { ...selection, sessionId } });
        await requireDefaultPiConnection(sessionId);
        if (selection.model?.startsWith('anthropic/')) throw new Error('请完整退出并重新打开 DeepSeek Harness，再验证 Anthropic 的模型端点。');
        return selectModel(selection);
      };

      const seatSelect = async (selection) => {
        const result = await selectConversation(selection);
        if (namedTeam && result !== undefined && result?.ok !== false) await leaveNamedTeam();
        return result;
      };

      // A lead with no session route can still lead dispatched work. When its
      // route exists, resolve it before changing the team so a refused model
      // does not replace the current team. Pi can have a session-only route.
      const activateTeam = async (team) => {
        setSaveError('');
        const lead = { provider: ENGINE_PROVIDER_PREFIX + team.agent, model: team.model };
        try {
          checkScopedPi(lead);
        } catch (failure) {
          setSaveError(messageOf(failure));
          return false;
        }

        const outcome = {};
        const previous = view.current;
        let applied = false;
        await switchToLeadRoute({
          select: async (selection) => {
            const result = await selectConversation(selection);
            applied = result !== undefined && result?.ok !== false;
            return result;
          },
        }, view, team.agent, team.model, setSaveError, outcome);
        if (outcome.refused) return false;

        try {
          await api('/profiles/activate', { method: 'POST', body: { id: team.id } });
        } catch (failure) {
          // Losing the response is ambiguous. Read back the team before
          // restoring a model so a committed activation remains consistent.
          const persisted = await api('/profiles').catch(() => null);
          if (persisted?.activeProfileId !== team.id || persisted.teamEnabled !== true) {
            let error = messageOf(failure);
            if (applied) {
              const latest = modelDirectory?.getSnapshot?.();
              const observed = selectionOf(latest?.pending) ?? selectionOf(latest?.current);
              const anotherModel = observed && JSON.stringify(observed) !== JSON.stringify(previous)
                && (observed.provider !== lead.provider || observed.model !== lead.model);
              if (persisted && previous && !anotherModel) {
                try {
                  const restored = await selectConversation(previous);
                  if (restored === undefined || restored?.ok === false) throw new Error(selectionErrorOf(restored?.error));
                } catch {
                  error += ' 未能恢复原来的会话模型。';
                }
              } else if (!anotherModel) {
                error += ' 请核对当前团队和会话模型。';
              }
            }
            setSaveError(error);
            return false;
          }
        }

        await overview.reload();
        return true;
      };

      return h('div', { className: 'ah-root ah-seat' },
        h('button', {
          type: 'button',
          ref: triggerRef,
          className: 'ah-cli-btn ah-model-trigger',
          title,
          'aria-label': aria,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-busy': busy,
          disabled: Boolean(locked),
          onClick: () => { if (open) setOpen(false); else void show(); },
        },
        agentAvatar(answering, 'ah-cli-avatar'),
        h('span', { className: 'ah-cli-label ah-model-label' }, label.model),
        label.effort ? h('span', { className: 'ah-cli-effort ah-model-effort' }, label.effort) : null,
        busy
          ? h('span', { className: 'ah-spinner', 'aria-hidden': 'true' })
          : h('span', { className: 'ah-chevron' }, icons.chevron)),
        open ? h(ModelPicker, {
          data,
          initial: {
            agent: answering.id,
            providerId: catalog.providers.find((row) => row.id === harnessRouteOf(view.current?.provider))?.id,
            model: view.current?.model ?? 'default',
            effort: harnessRouteOf(view.current?.provider) ? view.current?.reasoningEffort ?? null : null,
          },
          conversation: {
            snapshot: pickerSnapshot, select: seatSelect, load: loadModel, scopedPi: piEntry, refreshPi, previewPi,
            connectionSelection: connectionInventory?.sessionId === sessionId,
            namedConnections: connectionInventory?.sessionId === sessionId
              ? (connectionInventory?.connections ?? []).filter(row => catalog.harnesses.some(item =>
                item.id === row.provider && (item.installed || row.executable) && item.adapter)) : [],
            currentConnectionId: connectionInventory?.sessionId === sessionId ? connectionInventory?.tasks?.[sessionId] : null,
          },
          connectionControl: sessionId && answering.id !== CONVERSATION_AGENT.id
            ? h(React.Fragment, null,
              h(SessionConnection, { sessionId, harness: answering.id, onAssigned: () => {
                void refreshPi();
                void refreshConnections();
              } }),
              answering.id === 'codex' ? h(React.Fragment, null,
                h(CodexTaskSettings, { sessionId }), h(CodexTaskActivity, {
                  key: sessionId, sessionId, sessionRunning: sessionState?.running,
                })) : null)
            : null,
          anchorRef: triggerRef,
          error: saveError,
          runnableOnly: true,
          // A named agent team is applied as itself (the team turns on, the conversation takes its lead).
          onTeamSelect: activateTeam,
          // The trigger gets its focus back after Escape or a pick, never after
          // a click outside: that click chose somewhere else to be.
          onClose: (reason) => {
            setOpen(false);
            if (reason !== 'backdrop') triggerRef.current?.focus?.();
          },
          onRefresh: () => overview.reload(),
        }) : null);
    }

    /* Composer controls: the official input-right slot. 团队 (people icon +
     * count) always lives here. The CLI/model button (compact avatar +
     * `AgentName · model` + the effort chip, seeded picker) does so only while
     * the composer's model seat is not owned by `ComposerModelSeat`: once it is,
     * that seat is the composer's one model control and the default CLI is
     * picked inside it. One overview poll feeds these controls. */
    function PrivateQuestionDialog({ request, sessionId, onFinished }) {
      const dialog = useRef(null);
      const cancelRequest = useRef(null);
      const [draft, setDraft] = useState({});
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const title = request.items.some((item) => item.isSecret) ? '私密提问' : '智能体提问';
      const answerCount = (item) => (draft[item.id]?.selected?.length ?? 0) + Number(Boolean(draft[item.id]?.custom?.trim()));
      const ready = request.items.every((item) => {
        const count = answerCount(item);
        return count >= (item.multiSelect ? item.minSelections : 1)
          && count <= (item.multiSelect ? item.maxSelections : 1);
      });
      useEffect(() => {
        const node = dialog.current;
        node?.showModal?.();
        const dismiss = (event) => {
          if (event.key !== 'Escape' || !node?.open) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          cancelRequest.current?.();
        };
        window.addEventListener('keydown', dismiss, true);
        return () => {
          window.removeEventListener('keydown', dismiss, true);
          if (node?.open) node.close();
        };
      }, []);

      const submit = async (cancelled) => {
        if (busy || (!cancelled && !ready)) return;
        setBusy(true);
        setError('');
        try {
          await api('/private-questions', { method: 'POST', body: {
            sessionId, id: request.id, cancelled,
            ...(cancelled ? {} : { answers: request.items.map(({ id }) => ({ id, selected: [], ...draft[id] })) }),
          } });
          onFinished(request.id);
        } catch (failure) {
          if (failure.status === 409) onFinished(request.id);
          else setError(messageOf(failure));
        } finally {
          setBusy(false);
        }
      };

      const update = (id, edit) => setDraft((value) => ({ ...value, [id]: edit(value[id] ?? { selected: [], custom: '' }) }));
      cancelRequest.current = () => void submit(true);
      return h('dialog', {
        className: 'ah-root ah-modal ah-private-question', ref: dialog, 'aria-label': title,
        onCancel: (event) => { event.preventDefault(); void submit(true); },
      }, h('form', {
        autoComplete: 'off', onSubmit: (event) => { event.preventDefault(); void submit(false); },
      }, h('h2', null, title),
      request.items.map((item) => {
        const name = `private-question-${item.id}`;
        const options = item.options ?? [];
        const selected = draft[item.id]?.selected ?? [];
        const count = answerCount(item);
        const atMax = item.multiSelect && count >= item.maxSelections;
        const hasCustom = Boolean(draft[item.id]?.custom?.trim());
        return h('fieldset', { key: item.id, disabled: busy },
          h('legend', null, item.header || item.question),
          item.header ? h('p', null, item.question) : null,
          item.multiSelect ? h('p', { className: 'ah-note' }, item.minSelections === item.maxSelections
            ? `请选择 ${item.minSelections} 项，已选 ${count} 项。`
            : `请选择 ${item.minSelections}–${item.maxSelections} 项，已选 ${count} 项。`) : null,
          options.map((option) => h('label', { key: option.label }, h('input', {
            type: item.multiSelect ? 'checkbox' : 'radio', name, checked: selected.includes(option.label),
            disabled: atMax && !selected.includes(option.label),
            onChange: (event) => {
              const checked = event.target.checked;
              update(item.id, (old) => item.multiSelect
                ? { ...old, selected: checked ? [...old.selected, option.label] : old.selected.filter((entry) => entry !== option.label) }
                : { selected: [option.label], custom: '' });
            },
          }), h('span', null, option.label, option.description ? h('small', null, ` · ${option.description}`) : null))),
          item.isOther || !options.length ? h('label', { className: 'ah-field' },
            h('span', null, item.isSecret ? '私密答案' : options.length ? '其他答案' : '答案'),
            h('input', {
              type: item.isSecret ? 'password' : 'text', className: 'ah-input', autoComplete: 'off',
              'aria-label': item.header || item.question, spellCheck: !item.isSecret, maxLength: 4096, required: options.length === 0,
              disabled: atMax && !hasCustom,
              value: draft[item.id]?.custom ?? '', onChange: (event) => {
                const custom = event.target.value;
                update(item.id, (old) => ({ selected: item.multiSelect ? old.selected : [], custom }));
              },
            })) : null);
      }),
      errorBox(error),
      h('div', { className: 'ah-provider-actions' },
        h('button', { type: 'button', className: 'ah-btn', disabled: busy, onClick: () => void submit(true) }, '取消'),
        h('button', { type: 'submit', className: 'ah-btn ah-btn-primary', disabled: busy || !ready }, '提交答案'))));
    }

    /** Session-scoped recovery strip in the composer's full-width dock (usage-limit.ts). */
    function TaskLimitDock({ sessionId, session }) {
      if (!sessionId || session?.removed || session?.archived || (session?.sessionId && session.sessionId !== sessionId)) return null;
      return h(TaskLimitBanner, { key: sessionId, sessionId, running: session?.running === true });
    }

    function TaskLimitBanner({ sessionId, running }) {
      useEffect(() => { window.dispatchEvent?.(new CustomEvent('ah-session-running', { detail: sessionId })); }, [sessionId, running]);
      const [limit, setLimit] = useState(null);
      const [saving, setSaving] = useState(false);
      const [failure, setFailure] = useState(null);
      const pending = useRef(false);
      const revision = useRef(0);
      const endpoint = `/task-limit?sessionId=${encodeURIComponent(sessionId)}`;
      useEffect(() => {
        let live = true;
        let timer;
        const refresh = async () => {
          let delay = 3000;
          const version = revision.current;
          try {
            if (!pending.current) {
              const result = await api(endpoint);
              if (live && version === revision.current) {
                setLimit(result.limit ?? null);
                const remaining = result.limit?.limitedUntil - Date.now();
                if (remaining > 0) delay = Math.min(delay, remaining);
              }
            }
          } catch { /* A transient read failure leaves the visible recovery choices available. */ }
          if (live) timer = setTimeout(refresh, delay);
        };
        void refresh();
        return () => { live = false; revision.current += 1; clearTimeout(timer); };
      }, [endpoint]);

      if (!limit || ((running || limit.busy) && !limit.held)) return null;
      const now = Date.now();
      const until = limit.limitedUntil;
      const passed = until != null && until <= now;
      const act = async (action, extra = {}) => {
        if (pending.current) return;
        pending.current = true;
        const version = ++revision.current;
        setSaving(true);
        setFailure(null);
        try {
          const result = await api(endpoint, { method: 'POST', body: { id: limit.id, action, ...extra } });
          if (revision.current === version) setLimit(result.limit ?? null);
        } catch (error) {
          if (revision.current === version) setFailure({ id: limit.id, message: messageOf(error) });
        } finally {
          if (revision.current === version) {
            pending.current = false;
            setSaving(false);
          }
        }
      };
      let status = '已达到用量上限，重置时间未知';
      if (passed) status = '用量上限已重置';
      else if (until != null) {
        const date = new Date(until);
        const weekday = date.toDateString() === new Date(now).toDateString() ? undefined : 'short';
        status = `已达到用量上限，将于 ${date.toLocaleString('zh-CN', { weekday, hour: '2-digit', minute: '2-digit' })} 重置`;
      }
      return h('section', { className: 'ah-root ah-limit-banner', 'aria-label': '会话用量上限' },
        h('span', { role: 'status', className: 'ah-limit-status' }, status),
        until != null && !passed && !limit.held ? h('label', { className: 'ah-limit-schedule' },
          h('input', { type: 'checkbox', checked: limit.resumeAtReset === true, disabled: saving,
            onChange: (event) => void act('schedule', { enabled: event.target.checked }) }), '重置后继续') : null,
        h('button', { type: 'button', className: 'ah-btn', disabled: saving, onClick: () => void act('continue') }, '立即继续'),
        passed ? null : (limit.alternatives ?? []).map(({ id, name }) => h('button', {
          key: id ?? 'default', type: 'button', className: 'ah-btn', disabled: saving,
          onClick: () => void act('switch', { connectionId: id }),
        }, `使用「${name}」继续`)),
        h('button', { type: 'button', className: 'ah-icon-btn', 'aria-label': '关闭用量上限提示', title: '关闭用量上限提示',
          disabled: saving, onClick: () => void act('dismiss') }, icons.close),
        errorBox(failure?.id === limit.id ? failure.message : ''));
    }

    function PrivateQuestionPrompt({ sessionId }) {
      const [request, setRequest] = useState(null);
      const finished = useRef(null);
      useEffect(() => {
        let live = true;
        let timer;
        async function refresh() {
          try {
            const answer = await api(`/private-questions?sessionId=${encodeURIComponent(sessionId)}`);
            if (live && answer.request?.id !== finished.current) setRequest(answer.request);
          } catch { /* the pending form stays available until the next read */ }
          if (live) timer = setTimeout(refresh, 850);
        }
        void refresh();
        return () => { live = false; clearTimeout(timer); };
      }, [sessionId]);
      return request ? h(PrivateQuestionDialog, {
        key: request.id, request, sessionId,
        onFinished(id) { finished.current = id; setRequest(null); },
      }) : null;
    }

    function ComposerControls({ sessionId = null }) {
      const overview = useOverview();
      const seatOwned = useExternalStore(seatStore.subscribe, seatStore.getSnapshot);
      const [teamOpen, setTeamOpen] = useState(false);
      const [boardOpen, setBoardOpen] = useState(false);
      const [picker, setPicker] = useState(null);
      const [actionError, setActionError] = useState('');
      const data = overview.data;
      const defaults = data?.defaults ?? {};
      const agents = Array.isArray(data?.agents) ? data.agents : [];
      // Same rule and same tooltip as the status card's badge (teamCounts).
      const counts = teamCounts(data);

      // Same catalog the pickers use; it already carries colour, letter and adapter.
      const catalog = useMemo(() => buildModelCatalog(data), [data]);
      const currentHarness = catalog.harnesses.find((item) => item.id === defaults.agent)
        ?? catalog.harnesses.find((item) => item.installed)
        ?? catalog.harnesses[0]
        ?? agents[0]
        ?? null;
      const modelId = typeof defaults.model === 'string' && defaults.model.length > 0 ? defaults.model : 'default';
      // A saved provider reads `<Harness> · <Provider> · <model>`; without one the
      // label keeps `Harness · model`.
      const currentProvider = providerNameOf(catalog, defaults.providerId);
      const modelText = modelNameOf(catalog, currentHarness?.id, modelId, defaults.providerId);
      const effortSupported = capabilityAllows(currentHarness, 'effort');
      const effort = effortSupported && typeof defaults.effort === 'string' ? defaults.effort : null;
      const effortText = effort ? effortLabelOf(effort) : '';
      const agentText = currentHarness?.name ?? '默认智能体';
      const selectionText = currentProvider
        ? [agentText, currentProvider, modelText].filter(Boolean).join(' · ')
        : `${agentText} · ${modelText}`;

      const openPicker = () => {
        setActionError('');
        setPicker({ agent: defaults.agent ?? '', providerId: defaults.providerId ?? null, model: modelId, effort });
      };

      // Selecting posts the whole default triple on top of the saved defaults so
      // unrelated settings survive; an adapter without the flag yields null and a
      // providerId that does not belong to the agent is sent as null too.
      const applyPicker = async (selection) => {
        setActionError('');
        try {
          await postDefaults(defaults, catalog, selection);
          await overview.reload();
        } catch (error) {
          setActionError(messageOf(error));
        }
      };

      return h(React.Fragment, null,
        h('div', { className: 'ah-root ah-composer-controls' },
          seatOwned ? null : h('button', {
            type: 'button',
            className: 'ah-cli-btn',
            title: '选择 CLI 和模型',
            'aria-label': '选择 CLI 和模型',
            'aria-haspopup': 'dialog',
            onClick: openPicker,
          },
          agentAvatar(currentHarness, 'ah-cli-avatar'),
          h('span', { className: 'ah-cli-label' }, selectionText),
          effortText ? h('span', { className: 'ah-cli-effort' }, effortText) : null,
          h('span', { className: 'ah-chevron' }, icons.chevron)),
          h('button', {
            type: 'button',
            className: 'ah-team-btn',
            title: '团队',
            'aria-label': '团队',
            onClick: () => setTeamOpen(true),
          },
          icons.team,
          teamCountNode(counts, 'ah-team-count')),
          actionError ? h('span', { className: 'ah-cli-error', role: 'alert' }, actionError) : null),
        teamOpen ? h(TeamModal, {
          overview: data,
          sessionId,
          onClose: () => setTeamOpen(false),
          onSaved: () => { void overview.reload(); },
          onBoard: () => { setTeamOpen(false); setBoardOpen(true); },
        }) : null,
        boardOpen ? h(ProjectBoard, { overview, sessionId, onClose: () => setBoardOpen(false) }) : null,
        sessionId ? h(PrivateQuestionPrompt, { key: sessionId, sessionId }) : null,
        picker ? h(ModelPicker, {
          data,
          initial: picker,
          runnableOnly: true,
          onSelect: applyPicker,
          onClose: () => setPicker(null),
          onRefresh: () => overview.reload(),
        }) : null);
    }


    /* --------------------------------------------------------------- plugin */

    const inject = ['slots'];

    function apply(ctx) {
      installStyle();
      ctx.on?.('command/executed', onExportCommandExecuted);
      ctx.inject?.(['inputTriggers'], scope => {
        if (typeof scope.inputTriggers?.registerSource !== 'function') return;
        scope.effect(() => scope.inputTriggers.registerSource({
          trigger: '/', name: 'agent-hub-cli', order: 30, showGroupTitle: false,
          async candidates({ sessionId }, { query, position, signal }) {
            if (!sessionId || position !== 'leading') return [];
            try {
              const search = `?sessionId=${encodeURIComponent(sessionId)}`;
              const { commands, harness = 'codex' } = await api(`/slash-completions${search}`, { signal }).catch(error => {
                if (error.status !== 404 || messageOf(error) !== 'unknown route /slash-completions') throw error;
                return api(`/codex-completions${search}`, { signal });
              });
              const token = query.toLowerCase();
              const label = { omp: 'Oh My Pi', pi: 'Pi', claude: 'Claude Code', glm: 'GLM', mimo: 'MiMo',
                opencode: 'OpenCode', kilo: 'Kilo', kimi: 'Kimi Code', 'github-copilot': 'GitHub Copilot CLI',
                deepseek: 'DeepSeek', muse: 'Muse Code', antigravity: 'Antigravity', grok: 'Grok Build', hermes: 'Hermes Agent',
                commandcode: 'Command Code' }[harness] ?? 'Codex';
              return (commands ?? []).filter(row => row.name.toLowerCase().includes(token) || row.description.toLowerCase().includes(token))
                .map(row => ({ name: row.name, description: row.description,
                  section: row.mcpPrompt ? 'Claude Code MCP 提示' : `${label} ${row.skill ? '技能' : '命令'}` }));
            } catch (error) {
              if (signal?.aborted || error.status === 404 && messageOf(error) === 'unknown route /codex-completions') return [];
              throw error;
            }
          },
          onPick: ({ candidate }) => ({ text: `/${candidate.name} ` }),
        }), 'dsh-agent-hub: CLI slash suggestions');
      });
      ctx.inject?.(['shortcuts', 'sessions', 'layout'], scope => {
        const key = { code: 'KeyF', modifiers: ['primary'] };
        if (typeof scope.shortcuts?.register !== 'function') return;
        const dispose = scope.shortcuts.register({
          id: 'agent-hub.conversation.find', label: () => '在当前会话中查找',
          defaults: { 'desktop:windows': key, 'desktop:macos': key, 'desktop:linux': key },
          regions: ['page', 'editable'], modals: [],
          resolve: context => {
            if (context.source || scope.layout?.panelInfo?.getSnapshot()?.activePanelId !== null) return { status: 'pass' };
            const sessions = scope.sessions?.list?.getSnapshot()?.byId ?? {};
            const current = Object.values(sessions).filter(session => (session.retainedBy?.mainView ?? 0) > 0);
            if (current.length !== 1) return { status: 'pass' };
            const targets = [...threadFindTargets].filter(target => target.sessionId === current[0].id);
            return targets.length === 1 ? { status: 'handled', run: targets[0].run } : { status: 'pass' };
          },
        });
        scope.effect?.(() => dispose, 'dsh-agent-hub: search shortcut');
      });
      try {
        const dispose = ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'agent-hub',
          order: 46,
          label: '智能体',
          inject: () => ({}),
        }, SettingsPage));
        ctx.effect?.(() => dispose, 'dsh-agent-hub: settings section');
      } catch {
        // Older client shells without this slot keep the host tools working.
      }
      try {
        // Both entries are session-scoped official slots, so each is told its
        // session: the team dialog shows and changes that conversation's model.
        const dispose = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'agent-hub',
          order: -10,
          label: '团队',
          inject: (sessionId) => ({ sessionId }),
        }, TeamAction));
        ctx.effect?.(() => dispose, 'dsh-agent-hub: team status action');
      } catch {
        // A header without an actions seat is a valid composition; tools still work.
      }
      try {
        const dispose = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'agent-hub-btw',
          order: -9,
          label: '旁路提问',
          inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, BtwAction));
        ctx.effect?.(() => dispose, 'dsh-agent-hub: side conversation');
        ctx.inject?.(['uiWorkspace'], (scope) => {
          hostServices.openSession = (id) => scope.uiWorkspace.openSession(id);
        });
        ctx.inject?.(['workspaces'], (scope) => {
          const list = scope.workspaces?.list;
          if (list?.subscribe && list?.getSnapshot) hostServices.boardWorkspaces = {
            subscribe: listener => list.subscribe(listener),
            getSnapshot: () => list.getSnapshot(),
          };
        });
        ctx.inject?.(['uiWorkspace', 'sessions', 'conversation'], (scope) => {
          hostServices.openRewind = async (id, draft) => {
            const reference = scope.sessions.retain(id, { source: 'controllerOperation' });
            try {
              const binding = await reference.ready;
              scope.conversation.input.for(binding.ctx).setDraft(draft);
              scope.uiWorkspace.openSession(id);
            } finally {
              reference.release();
            }
          };
        });
        const disposeTokenSaver = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'agent-hub-token-saver', order: -4,
          label: 'Token Saver', inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, TokenSaverAction));
        ctx.effect?.(() => disposeTokenSaver, 'dsh-agent-hub: token saver');
        const disposeMoodboards = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'agent-hub-moodboards', order: -5,
          label: '参考图板', inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, MoodboardsAction));
        ctx.effect?.(() => disposeMoodboards, 'dsh-agent-hub: project moodboards');
        const disposeChanges = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'agent-hub-turn-changes', order: -6,
          label: '团队改动', inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, TurnChangesAction));
        ctx.effect?.(() => disposeChanges, 'dsh-agent-hub: turn changes');
        const disposeRecipes = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'agent-hub-recipes', order: -7,
          label: '任务流程', inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, RecipeAction));
        ctx.effect?.(() => disposeRecipes, 'dsh-agent-hub: recipe editor');
        const disposeExport = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'agent-hub-session-export', order: -2,
          label: '导出会话', inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, SessionExportAction));
        ctx.effect?.(() => disposeExport, 'dsh-agent-hub: conversation export');
        const disposeThreadFind = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'agent-hub-thread-find', order: -3,
          label: '在当前会话中查找', inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, ThreadFindAction));
        ctx.effect?.(() => disposeThreadFind, 'dsh-agent-hub: conversation search');
        const disposeRewind = ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'agent-hub-rewind',
          order: -8,
          label: '编辑已发送的提示',
          inject: (sessionId) => ({ sessionId, key: sessionId }),
        }, RewindAction));
        ctx.effect?.(() => disposeRewind, 'dsh-agent-hub: edit sent prompt');
      } catch { /* The slash command remains available without the panel. */ }
      try {
        const dispose = ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'agent-hub-composer',
          order: 100,
          label: '团队与默认 CLI',
          inject: (sessionId) => ({ sessionId }),
        }, ComposerControls));
        ctx.effect?.(() => dispose, 'dsh-agent-hub: composer CLI and team controls');
      } catch {
        // Composers without a right-side input slot simply get no button.
      }
      try {
        const dispose = ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'agent-hub-task-limit', order: 20,
          label: '会话用量上限', inject: (sessionId) => ({ sessionId }),
        }, TaskLimitDock));
        ctx.effect?.(() => dispose, 'dsh-agent-hub: session limit recovery');
      } catch { /* Older clients may lack the full-width composer dock. */ }
      // The composer's model seat. `priority: -10` shadows the host's own
      // occupant of that `single` slot (the lowest priority renders, ui-slots
      // "Shadowing"); disposing this plugin hands the seat straight back. A
      // host without the session model service never runs this scope, so its
      // composer keeps both of its own controls.
      try {
        ctx.inject?.(['slots', 'modelDirectories', 'sessions', 'remote.session'], (scope) => {
          // Surfaces opened inside a session (the team dialog) resolve the
          // conversation's model directory through the same services.
          hostServices.conversationFor = (sessionId) => conversationFace(scope.modelDirectories, scope.sessions, sessionId);
          scope.slots.inject('conversation.input.model', () => {
            const dispose = scope.slots.register({
              name: 'conversation.input.model',
              priority: -10,
              inject: (sessionId) => conversationFace(scope.modelDirectories, scope.sessions, sessionId),
            }, ComposerModelSeat);
            seatStore.set(true);
            return dispose;
          });
        });
      } catch {
        // No session model service: the composer keeps the host's model seat.
      }
    }

    return { name: PLUGIN_ID, inject, apply };
  },
});
