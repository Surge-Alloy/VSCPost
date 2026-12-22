import {estimateRender, type RenderInput, type RenderPlan} from './responseRenderer';

/** Binds one request tab's optional, scriptless preview. No frame exists before an explicit click. */
export function bindResponsePreview() {
  const panel = document.getElementById('response-render');
  const status = document.getElementById('render-status');
  const open = document.getElementById('try-render');
  const close = document.getElementById('close-render');
  if (!(panel instanceof HTMLDetailsElement) || !status || !(open instanceof HTMLButtonElement) || !(close instanceof HTMLButtonElement)) {
    throw new Error('Missing response preview controls');
  }
  const nonce = document.currentScript instanceof HTMLScriptElement ? document.currentScript.nonce : '';
  let plan: RenderPlan | undefined;
  let frame: HTMLIFrameElement | undefined;
  const clear = () => {frame?.remove(); frame = undefined; close.hidden = true; open.hidden = !plan?.allowed;};
  function documentStyle(): string {
    const theme = getComputedStyle(document.body);
    // Only serialize CSSOM font/color properties. Never incorporate a response attribute or a CSS URL.
    const style = document.createElement('span').style;
    style.color = theme.color; style.backgroundColor = theme.backgroundColor;
    style.fontFamily = theme.fontFamily; style.fontSize = theme.fontSize;
    return `body{${style.cssText.replaceAll('<', '\\3c ')};overflow-wrap:anywhere}pre{white-space:pre-wrap}`;
  }
  const updateFrame = () => {
    if (!frame || !plan?.allowed) return;
    frame.srcdoc = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'"><style nonce="${nonce}">${documentStyle()}</style><body>${plan.body}</body></html>`;
  };
  new MutationObserver(updateFrame).observe(document.body, {attributes: true, attributeFilter: ['class', 'data-vscode-theme-id']});
  open.onclick = () => {
    if (!plan?.allowed || frame) return;
    frame = document.createElement('iframe'); frame.setAttribute('sandbox', '');
    frame.title = '静态响应预览'; frame.referrerPolicy = 'no-referrer'; frame.id = 'response-render-frame';
    updateFrame(); panel.append(frame); close.hidden = false; close.focus(); open.hidden = true;
  };
  close.onclick = () => {clear(); open.focus();};
  return {
    reset(): void {plan = undefined; clear(); panel.hidden = true; status.textContent = '';},
    prepare(input: RenderInput): void {
      plan = estimateRender(input); clear(); status.textContent = plan.reason;
      panel.hidden = false; panel.open = true; open.disabled = !plan.allowed;
    },
  };
}
