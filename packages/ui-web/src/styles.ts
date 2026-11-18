/**
 * All colours, radii and sizes are CSS variables, so theming is a few lines of CSS:
 *   .my-call { --lc-accent: #6d28d9; --lc-radius: 8px; }
 * The stylesheet is injected once (see <CallStyles />); pass `injectStyles={false}` to CallUI to supply your own.
 */
export const CALL_CSS = `
.lc-root{
  --lc-bg:#0b0d12;--lc-surface:#161a22;--lc-text:#f5f7fa;--lc-muted:#9aa3b2;
  --lc-accept:#22c55e;--lc-danger:#ef4444;--lc-accent:#3b82f6;--lc-warning:#f59e0b;--lc-error:#f87171;
  --lc-control:#2a303c;--lc-control-active:#f5f7fa;--lc-control-active-text:#0b0d12;
  --lc-radius:16px;--lc-button-size:56px;
  position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;align-items:center;justify-content:center;
  background:var(--lc-bg);color:var(--lc-text);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
}
.lc-root[data-inline="true"]{position:relative;inset:auto;z-index:auto;min-height:420px;border-radius:var(--lc-radius)}
.lc-stage{position:absolute;inset:0;overflow:hidden;border-radius:inherit}
.lc-remote{width:100%;height:100%;object-fit:cover;background:#000}
.lc-center[data-over-video="true"]{position:absolute;top:16px;left:0;right:0;z-index:1;text-shadow:0 1px 6px rgba(0,0,0,.7)}
.lc-local{position:absolute;right:16px;bottom:112px;width:112px;height:150px;border-radius:12px;object-fit:cover;
  background:#000;box-shadow:0 4px 18px rgba(0,0,0,.5);border:1px solid rgba(255,255,255,.15)}
.lc-center{position:relative;display:flex;flex-direction:column;align-items:center;gap:8px;padding:24px;text-align:center}
.lc-avatar{width:112px;height:112px;border-radius:50%;background:var(--lc-surface);display:grid;place-items:center;
  font-size:44px;font-weight:600;overflow:hidden}
.lc-avatar img{width:100%;height:100%;object-fit:cover}
.lc-title{font-size:26px;font-weight:600;margin:8px 0 0}
.lc-status{font-size:15px;color:var(--lc-muted);margin:0;min-height:1.4em}
.lc-detail{font-size:14px;color:var(--lc-muted);margin:4px 0 0;max-width:320px}
.lc-root[data-tone="error"] .lc-status{color:var(--lc-error)}
.lc-root[data-tone="warning"] .lc-status{color:var(--lc-warning)}
.lc-root[data-tone="success"] .lc-status{color:var(--lc-accept)}
.lc-timer{font-variant-numeric:tabular-nums;font-size:15px;color:var(--lc-text)}
.lc-banner{position:absolute;top:16px;left:50%;transform:translateX(-50%);padding:8px 14px;border-radius:999px;
  background:var(--lc-surface);font-size:14px;display:flex;gap:8px;align-items:center;z-index:2}
.lc-banner[data-tone="warning"]{color:var(--lc-warning)}
.lc-banner button{all:unset;cursor:pointer;text-decoration:underline}
.lc-actions{position:absolute;left:0;right:0;bottom:32px;display:flex;gap:20px;justify-content:center;align-items:center;z-index:2}
.lc-actions-inline{display:flex;gap:28px;margin-top:32px}
.lc-btn{all:unset;box-sizing:border-box;width:var(--lc-button-size);height:var(--lc-button-size);border-radius:50%;
  display:grid;place-items:center;cursor:pointer;background:var(--lc-control);color:var(--lc-text);
  transition:transform .12s ease,background-color .12s ease}
.lc-btn:active{transform:scale(.94)}
.lc-btn:focus-visible{outline:3px solid var(--lc-accent);outline-offset:3px}
.lc-btn[aria-pressed="true"]{background:var(--lc-control-active);color:var(--lc-control-active-text)}
.lc-btn[data-variant="accept"]{background:var(--lc-accept);color:#04130a}
.lc-btn[data-variant="danger"]{background:var(--lc-danger);color:#fff}
.lc-btn[disabled]{opacity:.5;cursor:not-allowed}
.lc-btn svg{width:26px;height:26px}
.lc-label{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:13px;color:var(--lc-muted)}
.lc-alert{margin-top:12px;font-size:14px;color:var(--lc-error);max-width:320px}
.lc-pill{padding:4px 10px;border-radius:999px;background:var(--lc-surface);font-size:12px;color:var(--lc-warning)}
.lc-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@media (prefers-reduced-motion:reduce){.lc-btn{transition:none}}
`;
