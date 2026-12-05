import {normalizeOrigin} from '../engine/DragonTigerEngine.ts';
import {EMITTER_SCRIPT, INTEGRATION_SNIPPET} from './embedKitText.ts';
import {escapeHtml} from './formatters.ts';
import {createSettingTooltip} from './Tooltip.ts';

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.className = 'sr-only';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function createEmbedKitCard(container: HTMLElement): void {
  const rawOrigin = window.location.origin;
  const usableOrigin = normalizeOrigin(rawOrigin);
  const originLabel = usableOrigin || 'No usable http(s) origin in this preview';

  container.innerHTML = `
    <div class="panel-head">
      <div class="control-cluster">
        <h3>Connect Your Website (Embed Kit)</h3>
        ${createSettingTooltip('Embed kit', 'Copy the standalone emitter script and snippet into your own Dragon Tiger page to stream real table totals over origin-verified postMessage.')}
      </div>
      <span class="badge ${usableOrigin ? 'badge-conn-ok' : 'badge-conn-stale'}">${usableOrigin ? 'HTTPS / Host Ready' : 'Preview Origin Unavailable'}</span>
    </div>
    <div class="field">
      <div class="field-label-row">
        <span>Current Dashboard Origin (read-only)</span>
      </div>
      <input type="text" class="text-input mono" readonly aria-label="Current dashboard origin" value="${escapeHtml(originLabel)}" />
    </div>
    <ol class="embed-steps">
      <li>Put the emitter script on your site.</li>
      <li>Embed this dashboard in an iframe on your page (or <code>window.open</code> it).</li>
      <li>Pass the dashboard origin above as <code>dashboardOrigin</code>.</li>
      <li>Lock <strong>YOUR SITE&rsquo;s</strong> origin in the Feed A field above.</li>
      <li>Keep Dry-Run ON while verifying your server-side hedging checks.</li>
    </ol>
    <div class="control-cluster">
      <button type="button" class="btn btn-outline" data-ek="copyScript">Copy emitter script</button>
      ${createSettingTooltip('Copy emitter script', 'Copies the standalone window.HBBEmitter script (zero dependencies, zero API keys).')}
      <button type="button" class="btn btn-outline" data-ek="copySnippet">Copy integration snippet</button>
      ${createSettingTooltip('Copy integration snippet', 'Copies the HBBEmitter.start({...}) example call for your page.')}
    </div>
    <div class="state-box hidden" data-ek="copyMsg" role="status"></div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-ek="${k}"]`) as T;

  const copyScriptBtn = q<HTMLButtonElement>('copyScript');
  const copySnippetBtn = q<HTMLButtonElement>('copySnippet');
  const copyMsg = q('copyMsg');

  const handleCopy = async (label: string, payload: string) => {
    copyMsg.className = 'state-box';
    copyMsg.textContent = `Copying ${label}…`;
    const ok = await copyTextWithFallback(payload);
    if (ok) {
      copyMsg.className = 'state-box';
      copyMsg.textContent = `Copied ${label}.`;
    } else {
      copyMsg.className = 'state-box state-error';
      copyMsg.textContent = `Clipboard unavailable. Could not copy ${label}.`;
    }
  };

  copyScriptBtn.addEventListener('click', () => {
    void handleCopy('emitter script', EMITTER_SCRIPT);
  });
  copySnippetBtn.addEventListener('click', () => {
    void handleCopy('integration snippet', INTEGRATION_SNIPPET);
  });
}
