import {normalizeOrigin} from '../engine/DragonTigerEngine.ts';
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

export function createMobileUserscriptCard(container: HTMLElement): void {
  const usableOrigin = normalizeOrigin(window.location.origin);
  const originLabel = usableOrigin || 'No usable http(s) origin in this preview';

  container.innerHTML = `
    <div class="panel-head">
      <div class="control-cluster">
        <h3>Mobile Userscript</h3>
        ${createSettingTooltip('Mobile Userscript', 'Install hbb-mobile.user.js in Violentmonkey or Tampermonkey on mobile or desktop to read totals from your own page and sync with this dashboard.')}
      </div>
      <span class="badge ${usableOrigin ? 'badge-conn-ok' : 'badge-conn-stale'}">${usableOrigin ? 'Origin Ready' : 'Preview Origin Unavailable'}</span>
    </div>
    <div class="field">
      <div class="field-label-row">
        <span>Dashboard URL (this app&rsquo;s origin, read-only)</span>
      </div>
      <input type="text" class="text-input mono" readonly aria-label="Dashboard URL origin" value="${escapeHtml(originLabel)}" />
    </div>
    <ol class="embed-steps">
      <li>Install <strong>Violentmonkey</strong> or <strong>Tampermonkey</strong>.</li>
      <li>Paste the userscript below (or open the downloaded <code>hbb-mobile.user.js</code> file).</li>
      <li>Change the <code>@match</code> line to your own site.</li>
      <li>Set <strong>Dashboard URL</strong> in the userscript to this app&rsquo;s deployed <code>https</code> address above.</li>
      <li>Lock <strong>your site&rsquo;s</strong> origin in Feed A above and keep <strong>Dry-Run: ON</strong>.</li>
    </ol>
    <div class="control-cluster">
      <button type="button" class="btn btn-accent" data-mu="copyBtn">Copy userscript</button>
      ${createSettingTooltip('Copy userscript', 'Fetches /hbb-mobile.user.js locally and copies it to your clipboard.')}
      <a class="btn btn-outline" href="/hbb-mobile.user.js" download="hbb-mobile.user.js" aria-label="Download hbb-mobile.user.js">Download</a>
      ${createSettingTooltip('Download userscript', 'Downloads hbb-mobile.user.js directly for Violentmonkey or Tampermonkey.')}
    </div>
    <div class="state-box hidden" data-mu="statusMsg" role="status"></div>
  `;

  const q = <T extends HTMLElement>(k: string): T =>
    container.querySelector(`[data-mu="${k}"]`) as T;

  const copyBtn = q<HTMLButtonElement>('copyBtn');
  const statusMsg = q('statusMsg');

  copyBtn.addEventListener('click', () => {
    void (async () => {
      copyBtn.disabled = true;
      statusMsg.className = 'state-box';
      statusMsg.textContent = 'Fetching userscript…';
      try {
        const res = await fetch('/hbb-mobile.user.js');
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const scriptText = await res.text();
        const copied = await copyTextWithFallback(scriptText);
        if (copied) {
          statusMsg.className = 'state-box';
          statusMsg.textContent = 'Copied userscript to clipboard.';
        } else {
          statusMsg.className = 'state-box state-error';
          statusMsg.textContent =
            'Clipboard unavailable. Use the Download link instead.';
        }
      } catch (err) {
        statusMsg.className = 'state-box state-error';
        statusMsg.textContent = `Could not fetch /hbb-mobile.user.js (${
          err instanceof Error ? err.message : 'unknown error'
        }).`;
      } finally {
        copyBtn.disabled = false;
      }
    })();
  });
}
