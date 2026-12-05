import {escapeHtml} from './formatters.ts';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export function openConfirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const backdrop = document.createElement('div');
    backdrop.className = 'dialog-backdrop';
    backdrop.setAttribute('role', 'presentation');

    const titleId = `dlg-title-${Date.now()}`;
    const descId = `dlg-desc-${Date.now()}`;
    backdrop.innerHTML = `
      <div
        class="dialog-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="${titleId}"
        aria-describedby="${descId}"
      >
        <h2 id="${titleId}">${escapeHtml(options.title)}</h2>
        <p id="${descId}" class="panel-sub">${escapeHtml(options.message)}</p>
        <div class="dialog-actions">
          <button type="button" class="btn btn-outline" data-dlg-cancel>${escapeHtml(options.cancelLabel ?? 'Cancel')}</button>
          <button type="button" class="btn ${options.danger ? 'btn-kill' : 'btn-accent'}" data-dlg-confirm>${escapeHtml(options.confirmLabel ?? 'Confirm')}</button>
        </div>
      </div>
    `;

    const cancelBtn = backdrop.querySelector<HTMLButtonElement>('[data-dlg-cancel]')!;
    const confirmBtn = backdrop.querySelector<HTMLButtonElement>('[data-dlg-confirm]')!;

    const cleanup = (accepted: boolean) => {
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      previousFocus?.focus();
      resolve(accepted);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup(false);
      } else if (e.key === 'Tab') {
        if (document.activeElement === confirmBtn && !e.shiftKey) {
          e.preventDefault();
          cancelBtn.focus();
        } else if (document.activeElement === cancelBtn && e.shiftKey) {
          e.preventDefault();
          confirmBtn.focus();
        }
      }
    };

    cancelBtn.addEventListener('click', () => cleanup(false));
    confirmBtn.addEventListener('click', () => cleanup(true));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) cleanup(false);
    });
    document.addEventListener('keydown', onKeyDown);

    document.body.appendChild(backdrop);
    cancelBtn.focus();
  });
}
