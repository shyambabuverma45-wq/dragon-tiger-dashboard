import {escapeHtml} from './formatters.ts';

let tipCounter = 0;

export function createSettingTooltip(label: string, text: string): string {
  tipCounter += 1;
  const id = `tip-${tipCounter}`;
  return `
    <span class="tip-wrap">
      <button
        type="button"
        class="tip-btn"
        aria-label="Help for ${escapeHtml(label)}"
        aria-expanded="false"
        aria-controls="${id}"
        data-tip-trigger="${id}"
      >?</button>
      <span id="${id}" role="tooltip" class="tip-popover hidden">${escapeHtml(text)}</span>
    </span>
  `;
}

export function wireTooltips(container: HTMLElement): () => void {
  let openId: string | null = null;

  const closeAll = () => {
    openId = null;
    container.querySelectorAll<HTMLElement>('.tip-popover').forEach((pop) => {
      pop.classList.add('hidden');
    });
    container
      .querySelectorAll<HTMLButtonElement>('[data-tip-trigger]')
      .forEach((btn) => btn.setAttribute('aria-expanded', 'false'));
  };

  const openTip = (id: string) => {
    closeAll();
    const pop = container.querySelector<HTMLElement>(`#${id}`);
    const btn = container.querySelector<HTMLButtonElement>(
      `[data-tip-trigger="${id}"]`
    );
    if (!pop || !btn) return;
    pop.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    openId = id;
  };

  const onClick = (e: Event) => {
    const target = e.target as HTMLElement | null;
    const trigger = target?.closest<HTMLButtonElement>('[data-tip-trigger]');
    if (trigger) {
      e.preventDefault();
      const id = trigger.dataset.tipTrigger ?? '';
      if (openId === id) closeAll();
      else openTip(id);
      return;
    }
    if (!target?.closest('.tip-popover')) {
      closeAll();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') closeAll();
  };

  container.addEventListener('click', onClick);
  document.addEventListener('keydown', onKeyDown);

  return () => {
    container.removeEventListener('click', onClick);
    document.removeEventListener('keydown', onKeyDown);
  };
}
