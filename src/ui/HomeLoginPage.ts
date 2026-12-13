import QRCode from 'qrcode';

import type {SetupBootstrapState} from '../setup/types.ts';
import {SetupApiError, SetupClient} from './setupClient.ts';

export const SESSION_EXPIRED_MSG = 'Session khatam ho gaya, dobara login kijiye';
export const SERVER_UNREACHABLE_MSG = 'Server se connect nahi ho paya — Retry';
export const TOTP_SETUP_INSTRUCTIONS =
  'Google Authenticator kholiye → + dabaiye → QR scan kijiye → app me aaya 6-digit code yahan daaliye';

const PASSWORD_RULES = [
  {key: 'len', label: 'Min 10 characters', test: (p: string) => p.length >= 10},
  {key: 'upper', label: 'Uppercase (A-Z)', test: (p: string) => /[A-Z]/.test(p)},
  {key: 'lower', label: 'Lowercase (a-z)', test: (p: string) => /[a-z]/.test(p)},
  {key: 'num', label: 'Number (0-9)', test: (p: string) => /\d/.test(p)},
  {key: 'sym', label: 'Symbol (!@#$...)', test: (p: string) => /[^A-Za-z0-9]/.test(p)},
] as const;

export interface HomeLoginPageOptions {
  client: SetupClient;
  initialState?: SetupBootstrapState;
  bannerMessage?: string;
  confirmTransitionMs?: number;
  onAuthenticated: (state: SetupBootstrapState) => void;
}

export interface HomeLoginPageController {
  renderState: (state: SetupBootstrapState, banner?: string) => void;
  showLoading: (message?: string) => void;
  showServerError: (message?: string, onRetry?: () => void) => void;
  dispose: () => void;
}

export interface AuthGateOptions {
  client: SetupClient;
  bannerMessage?: string;
  confirmTransitionMs?: number;
  onAuthenticated: (state: SetupBootstrapState, loginPage: HomeLoginPageController) => void;
}

export interface AuthGateController {
  retry: () => Promise<void>;
  showSessionExpired: (message?: string) => void;
  dispose: () => void;
}

export interface IdleMonitorOptions {
  warningAfterMs?: number;
  warningDurationMs?: number;
  mountTarget?: HTMLElement;
  onStaySignedIn?: () => void;
  onTimeout: () => void;
}

export interface IdleMonitorController {
  reset: () => void;
  dispose: () => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatSecretGroups(secret: string): string {
  const clean = secret.replace(/\s+/g, '').toUpperCase();
  return clean.replace(/(.{4})/g, '$1 ').trim();
}

function isStrongPasswordClient(pw: string): string | null {
  for (const rule of PASSWORD_RULES) {
    if (!rule.test(pw)) {
      return 'Password rules: min 10 chars, upper, lower, number, symbol.';
    }
  }
  return null;
}

function computeTotpCycleRemainingSec(nowMs = Date.now()): number {
  const sec = Math.floor(nowMs / 1000) % 30;
  return 30 - sec;
}

function canEnterDashboard(state: SetupBootstrapState | null | undefined): boolean {
  if (!state?.authenticated || !state.user) return false;
  if (state.require2fa === false) return true;
  return Boolean(state.user.totpEnabled);
}

async function copyTextSafe(value: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.('copy') ?? false;
    ta.value = '';
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

interface DigitBoxesHandle {
  root: HTMLElement;
  inputs: HTMLInputElement[];
  clear: () => void;
  setDisabled: (disabled: boolean) => void;
  focusFirst: () => void;
  getCode: () => string;
}

function createSixDigitBoxes(opts: {
  ariaGroupLabel: string;
  onComplete: (code: string) => void;
}): DigitBoxesHandle {
  const wrap = el('div', 'hl-totp-grid');
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', opts.ariaGroupLabel);

  const inputs: HTMLInputElement[] = [];
  let submittedForValue = '';

  const getCode = (): string => inputs.map((inp) => inp.value.replace(/\D/g, '').slice(0, 1)).join('');

  const clear = (): void => {
    submittedForValue = '';
    for (const inp of inputs) {
      inp.value = '';
    }
  };

  const maybeAutoSubmit = (): void => {
    const code = getCode();
    if (code.length === 6 && code !== submittedForValue) {
      submittedForValue = code;
      opts.onComplete(code);
    }
  };

  const fillFromDigits = (startIdx: number, rawDigits: string): void => {
    const digits = rawDigits.replace(/\D/g, '');
    if (!digits) return;
    const base = digits.length >= 6 ? 0 : startIdx;
    let lastFilled = base;
    for (let offset = 0; offset < digits.length && base + offset < 6; offset++) {
      const idx = base + offset;
      inputs[idx].value = digits[offset];
      lastFilled = idx;
    }
    const nextFocus = lastFilled < 5 && digits.length === 1 ? lastFilled + 1 : Math.min(lastFilled, 5);
    inputs[nextFocus]?.focus();
    maybeAutoSubmit();
  };

  for (let i = 0; i < 6; i++) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'hl-totp-box mono';
    input.inputMode = 'numeric';
    input.pattern = '[0-9]*';
    input.maxLength = i === 0 ? 6 : 1;
    input.autocomplete = i === 0 ? 'one-time-code' : 'off';
    input.setAttribute('aria-label', `Digit ${i + 1} of 6`);
    input.setAttribute('data-totp-box', String(i));

    input.addEventListener('input', () => {
      const cleaned = input.value.replace(/\D/g, '');
      if (!cleaned) {
        input.value = '';
        submittedForValue = '';
        return;
      }
      if (cleaned.length > 1) {
        input.value = '';
        fillFromDigits(i, cleaned);
        return;
      }
      input.value = cleaned;
      if (i < 5) {
        inputs[i + 1]?.focus();
      }
      maybeAutoSubmit();
    });

    input.addEventListener('paste', (e: ClipboardEvent) => {
      e.preventDefault();
      const pasted = e.clipboardData?.getData('text') ?? '';
      const digits = pasted.replace(/\D/g, '').slice(0, 6);
      if (!digits) return;
      fillFromDigits(0, digits);
    });

    input.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Backspace') {
        if (!input.value && i > 0) {
          e.preventDefault();
          inputs[i - 1].value = '';
          inputs[i - 1].focus();
        }
        submittedForValue = '';
      } else if (e.key === 'ArrowLeft' && i > 0) {
        e.preventDefault();
        inputs[i - 1].focus();
      } else if (e.key === 'ArrowRight' && i < 5) {
        e.preventDefault();
        inputs[i + 1].focus();
      } else if (e.key === 'Enter') {
        const code = getCode();
        if (code.length === 6) {
          e.preventDefault();
          opts.onComplete(code);
        }
      }
    });

    input.addEventListener('focus', () => {
      input.select?.();
    });

    inputs.push(input);
    wrap.appendChild(input);
  }

  return {
    root: wrap,
    inputs,
    clear,
    setDisabled: (disabled: boolean) => {
      for (const inp of inputs) inp.disabled = disabled;
    },
    focusFirst: () => {
      inputs[0]?.focus();
    },
    getCode,
  };
}

function createCountdownRing(): {root: HTMLElement; stop: () => void} {
  const wrap = el('div', 'hl-countdown-wrap');
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 36 36');
  svg.setAttribute('class', 'hl-countdown-svg');
  svg.setAttribute('aria-hidden', 'true');

  const track = document.createElementNS(svgNs, 'circle');
  track.setAttribute('class', 'hl-countdown-track');
  track.setAttribute('cx', '18');
  track.setAttribute('cy', '18');
  track.setAttribute('r', '15.5');

  const progress = document.createElementNS(svgNs, 'circle');
  progress.setAttribute('class', 'hl-countdown-ring');
  progress.setAttribute('cx', '18');
  progress.setAttribute('cy', '18');
  progress.setAttribute('r', '15.5');

  const circumference = 2 * Math.PI * 15.5;
  progress.style.strokeDasharray = `${circumference.toFixed(2)}`;

  svg.appendChild(track);
  svg.appendChild(progress);

  const secLabel = el('span', 'hl-countdown-sec mono', '30');
  const ringHolder = el('div', 'hl-countdown-ring-holder');
  ringHolder.appendChild(svg);
  ringHolder.appendChild(secLabel);

  const text = el('span', 'hl-countdown-text', 'Authenticator code refreshes in 30s');
  wrap.appendChild(ringHolder);
  wrap.appendChild(text);

  const tick = () => {
    const remain = computeTotpCycleRemainingSec();
    const ratio = remain / 30;
    const offset = circumference * (1 - ratio);
    progress.style.strokeDashoffset = `${offset.toFixed(2)}`;
    secLabel.textContent = String(remain);
    text.textContent = `Authenticator code refreshes in ${remain}s`;
    wrap.classList.toggle('is-expiring', remain <= 5);
  };

  tick();
  const intervalId = window.setInterval(tick, 250);

  return {
    root: wrap,
    stop: () => window.clearInterval(intervalId),
  };
}

export function createHomeLoginPage(
  container: HTMLElement,
  opts: HomeLoginPageOptions
): HomeLoginPageController {
  const {client} = opts;
  const confirmTransitionMs = opts.confirmTransitionMs ?? 650;

  let currentState: SetupBootstrapState | null = opts.initialState ?? null;
  let banner: {kind: 'err' | 'ok' | 'info'; text: string} | null = opts.bannerMessage
    ? {kind: 'info', text: opts.bannerMessage}
    : null;

  let loginStep: 'credentials' | 'totp' = 'credentials';
  let pendingUsername = '';
  let pendingPassword = '';
  let busy = false;
  let disposed = false;

  // Screen C transient state (cleared immediately on confirm/logout/dispose)
  let pendingTotpSecret = '';
  let pendingTotpUri = '';
  let pendingQrDataUrl = '';
  let setup2faLoading = false;
  let setup2faError = '';
  let setup2faSuccessMsg = '';

  let activeCountdownStop: (() => void) | null = null;
  let transitionTimerId: number | null = null;
  let beginSeq = 0;

  const backdrop = el('div', 'home-login-backdrop');
  backdrop.setAttribute('data-home-login', 'true');

  const card = el('section', 'home-login-card');
  card.setAttribute('aria-label', 'Authentication Gate');
  backdrop.appendChild(card);

  container.replaceChildren(backdrop);

  function clearSecretsFromMemory(): void {
    pendingPassword = '';
    pendingTotpSecret = '';
    pendingTotpUri = '';
    pendingQrDataUrl = '';
    setup2faError = '';
  }

  function stopTransientTimers(): void {
    if (activeCountdownStop) {
      activeCountdownStop();
      activeCountdownStop = null;
    }
    if (transitionTimerId !== null) {
      window.clearTimeout(transitionTimerId);
      transitionTimerId = null;
    }
  }

  function createBrandHeader(titleText: string, subtitleText: string): HTMLElement {
    const header = el('header', 'hl-header');
    const brandRow = el('div', 'hl-brand-row');
    const shield = el('span', 'hl-brand-badge', '2FA GATE');
    const brandTitle = el('span', 'hl-brand-name', 'Dragon Tiger · Exposure Desk');
    brandRow.appendChild(shield);
    brandRow.appendChild(brandTitle);

    const h1 = el('h1', 'hl-title', titleText);
    const sub = el('p', 'hl-subtitle', subtitleText);
    header.appendChild(brandRow);
    header.appendChild(h1);
    header.appendChild(sub);
    return header;
  }

  function appendBanner(target: HTMLElement): void {
    if (!banner) return;
    const box = el('div', `hl-banner is-${banner.kind}`);
    box.setAttribute('role', banner.kind === 'err' ? 'alert' : 'status');
    box.textContent = banner.text;
    target.appendChild(box);
  }

  function makePasswordField(optsField: {
    label: string;
    name: string;
    autocomplete: string;
    placeholder?: string;
    showToggle?: boolean;
  }): {wrap: HTMLElement; input: HTMLInputElement} {
    const field = el('div', 'hl-field');
    const labelEl = el('label', 'hl-label', optsField.label);
    const inputRow = el('div', 'hl-input-row');
    const input = document.createElement('input');
    input.type = 'password';
    input.className = 'text-input hl-input';
    input.name = optsField.name;
    input.autocomplete = optsField.autocomplete as AutoFill;
    input.required = true;
    if (optsField.placeholder) input.placeholder = optsField.placeholder;
    input.setAttribute('data-hl', optsField.name);

    const id = `hl-${optsField.name}-${Math.random().toString(36).slice(2, 7)}`;
    input.id = id;
    labelEl.htmlFor = id;

    inputRow.appendChild(input);

    if (optsField.showToggle) {
      const toggle = el('button', 'btn btn-outline btn-xs hl-pw-toggle', 'Show password');
      toggle.type = 'button';
      toggle.setAttribute('data-hl', 'togglePassword');
      toggle.setAttribute('aria-pressed', 'false');
      toggle.addEventListener('click', () => {
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        toggle.textContent = showing ? 'Show password' : 'Hide password';
        toggle.setAttribute('aria-pressed', String(!showing));
      });
      inputRow.appendChild(toggle);
    }

    field.appendChild(labelEl);
    field.appendChild(inputRow);
    return {wrap: field, input};
  }

  async function startMandatory2FASetup(): Promise<void> {
    if (disposed || setup2faLoading) return;
    const seq = ++beginSeq;
    setup2faLoading = true;
    setup2faError = '';
    pendingTotpSecret = '';
    pendingTotpUri = '';
    pendingQrDataUrl = '';
    renderCurrentScreen();

    try {
      const res = await client.begin2FA();
      if (disposed || seq !== beginSeq) return;
      const qrDataUrl = await QRCode.toDataURL(res.otpauthUri, {
        width: 200,
        margin: 2,
        color: {dark: '#070a10', light: '#f8fafc'},
      });
      if (disposed || seq !== beginSeq) return;
      pendingTotpSecret = res.secret;
      pendingTotpUri = res.otpauthUri;
      pendingQrDataUrl = qrDataUrl;
    } catch (err) {
      if (disposed || seq !== beginSeq) return;
      setup2faError = err instanceof Error ? err.message : 'Could not initialize 2FA QR code.';
    } finally {
      if (!disposed && seq === beginSeq) {
        setup2faLoading = false;
        renderCurrentScreen();
      }
    }
  }

  function renderScreenA(): void {
    card.replaceChildren();
    card.setAttribute('data-screen', 'create-master-admin');
    card.appendChild(
      createBrandHeader(
        'Create Master Admin',
        currentState?.require2fa === false
          ? 'First-time setup: create the Master Admin account.'
          : 'First-time setup: create the Master Admin account. Mandatory 2FA setup follows next.'
      )
    );
    appendBanner(card);

    const form = el('form', 'hl-form');
    form.setAttribute('data-form', 'hl-bootstrap-admin');

    const userField = el('div', 'hl-field');
    const userLabel = el('label', 'hl-label', 'Username');
    const userInput = document.createElement('input');
    userInput.type = 'text';
    userInput.className = 'text-input hl-input';
    userInput.name = 'username';
    userInput.autocomplete = 'username';
    userInput.minLength = 3;
    userInput.required = true;
    userInput.placeholder = 'e.g. master_admin';
    userInput.value = pendingUsername;
    userInput.setAttribute('data-hl', 'username');
    userInput.id = 'hl-admin-username';
    userLabel.htmlFor = userInput.id;
    userField.appendChild(userLabel);
    userField.appendChild(userInput);

    const pwField = makePasswordField({
      label: 'Password',
      name: 'password',
      autocomplete: 'new-password',
      placeholder: 'Min 10 chars, upper, lower, number, symbol',
      showToggle: true,
    });
    pwField.input.minLength = 10;

    const confirmField = makePasswordField({
      label: 'Confirm Password',
      name: 'confirmPassword',
      autocomplete: 'new-password',
      placeholder: 'Re-enter password',
    });
    confirmField.input.minLength = 10;

    const tokenField = currentState?.setupTokenRequired
      ? makePasswordField({
          label: 'Setup Token',
          name: 'setupToken',
          autocomplete: 'off',
          placeholder: 'Server MASTER_ADMIN_SETUP_TOKEN',
        })
      : null;

    const rulesBox = el('div', 'hl-rules');
    const rulesTitle = el(
      'p',
      'hl-rules-title',
      'Password rules: min 10 chars, upper, lower, number, symbol'
    );
    const rulesList = el('ul', 'hl-rules-list');
    const ruleItems = PASSWORD_RULES.map((rule) => {
      const li = el('li', 'hl-rule-item', rule.label);
      li.setAttribute('data-rule', rule.key);
      rulesList.appendChild(li);
      return {rule, li};
    });
    const matchItem = el('li', 'hl-rule-item', 'Passwords match');
    matchItem.setAttribute('data-rule', 'match');
    rulesList.appendChild(matchItem);
    rulesBox.appendChild(rulesTitle);
    rulesBox.appendChild(rulesList);

    const updateRulesUI = () => {
      const p = pwField.input.value;
      const c = confirmField.input.value;
      for (const {rule, li} of ruleItems) {
        li.classList.toggle('is-met', rule.test(p));
      }
      matchItem.classList.toggle('is-met', Boolean(p) && p === c);
    };
    pwField.input.addEventListener('input', updateRulesUI);
    confirmField.input.addEventListener('input', updateRulesUI);

    const submitBtn = el('button', 'btn btn-accent hl-submit-btn', busy ? 'Creating…' : 'Create Master Admin');
    submitBtn.type = 'submit';
    submitBtn.disabled = busy;
    submitBtn.setAttribute('data-hl', 'submitBtn');

    form.appendChild(userField);
    form.appendChild(pwField.wrap);
    form.appendChild(confirmField.wrap);
    if (tokenField) {
      form.appendChild(tokenField.wrap);
    }
    form.appendChild(rulesBox);
    form.appendChild(submitBtn);

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (busy) return;
      const u = userInput.value.trim();
      let pw = pwField.input.value;
      let confirmPw = confirmField.input.value;
      let setupToken = tokenField ? tokenField.input.value.trim() : '';

      // Clear password & setup token inputs from DOM immediately on attempt
      pwField.input.value = '';
      confirmField.input.value = '';
      if (tokenField) tokenField.input.value = '';
      updateRulesUI();

      pendingUsername = u;

      if (u.length < 3) {
        pw = '';
        confirmPw = '';
        setupToken = '';
        banner = {kind: 'err', text: 'Username must be at least 3 characters.'};
        renderCurrentScreen();
        return;
      }
      const pwErr = isStrongPasswordClient(pw);
      if (pwErr) {
        pw = '';
        confirmPw = '';
        setupToken = '';
        banner = {kind: 'err', text: pwErr};
        renderCurrentScreen();
        return;
      }
      if (pw !== confirmPw) {
        pw = '';
        confirmPw = '';
        setupToken = '';
        banner = {kind: 'err', text: 'Passwords do not match.'};
        renderCurrentScreen();
        return;
      }
      if (tokenField && !setupToken) {
        pw = '';
        confirmPw = '';
        setupToken = '';
        banner = {kind: 'err', text: 'Setup Token is required.'};
        renderCurrentScreen();
        return;
      }

      busy = true;
      banner = null;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Creating…';

      void (async () => {
        try {
          const nextState = await client.createMasterAdmin(
            u,
            pw,
            setupToken ? {setupToken} : undefined
          );
          if (disposed) return;
          currentState = nextState;
          banner = null;
          if (canEnterDashboard(nextState)) {
            opts.onAuthenticated(nextState);
          } else {
            void startMandatory2FASetup();
          }
        } catch (err) {
          if (disposed) return;
          if (err instanceof SetupApiError && err.state) {
            currentState = err.state;
          }
          banner = {
            kind: 'err',
            text: err instanceof Error ? err.message : 'Failed to create Master Admin.',
          };
        } finally {
          pw = '';
          confirmPw = '';
          setupToken = '';
          busy = false;
          if (!disposed && !canEnterDashboard(currentState)) {
            renderCurrentScreen();
          }
        }
      })();
    });

    card.appendChild(form);
  }

  function renderScreenB(): void {
    card.replaceChildren();

    if (loginStep === 'credentials') {
      card.setAttribute('data-screen', 'sign-in');
      card.appendChild(
        createBrandHeader(
          'Sign in',
          'Authenticate to open Dragon Tiger Exposure Desk.'
        )
      );
      appendBanner(card);

      const form = el('form', 'hl-form');
      form.setAttribute('data-form', 'hl-login');

      const userField = el('div', 'hl-field');
      const userLabel = el('label', 'hl-label', 'Username');
      const userInput = document.createElement('input');
      userInput.type = 'text';
      userInput.className = 'text-input hl-input';
      userInput.name = 'username';
      userInput.autocomplete = 'username';
      userInput.required = true;
      userInput.placeholder = 'Enter username';
      userInput.value = pendingUsername;
      userInput.setAttribute('data-hl', 'username');
      userInput.id = 'hl-login-username';
      userLabel.htmlFor = userInput.id;
      userField.appendChild(userLabel);
      userField.appendChild(userInput);

      const pwField = makePasswordField({
        label: 'Password',
        name: 'password',
        autocomplete: 'current-password',
        placeholder: 'Enter password',
        showToggle: true,
      });

      const submitBtn = el('button', 'btn btn-accent hl-submit-btn', busy ? 'Signing in…' : 'Sign in');
      submitBtn.type = 'submit';
      submitBtn.disabled = busy;
      submitBtn.setAttribute('data-hl', 'submitBtn');

      form.appendChild(userField);
      form.appendChild(pwField.wrap);
      form.appendChild(submitBtn);

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (busy) return;
        const u = userInput.value.trim();
        let pw = pwField.input.value;
        pwField.input.value = '';
        pendingUsername = u;

        busy = true;
        banner = null;
        submitBtn.disabled = true;
        submitBtn.textContent = 'Signing in…';

        void (async () => {
          try {
            const nextState = await client.login(u, pw);
            if (disposed) return;
            pw = '';
            pendingPassword = '';
            currentState = nextState;
            if (canEnterDashboard(nextState)) {
              opts.onAuthenticated(nextState);
              return;
            }
            void startMandatory2FASetup();
          } catch (err) {
            if (disposed) return;
            if (err instanceof SetupApiError && err.requiresTotp) {
              pendingPassword = pw;
              pw = '';
              loginStep = 'totp';
              banner = {kind: 'info', text: 'Enter the 6-digit code from your authenticator app.'};
            } else {
              pw = '';
              pendingPassword = '';
              banner = {
                kind: 'err',
                text: err instanceof Error ? err.message : 'Sign in failed.',
              };
            }
          } finally {
            pw = '';
            busy = false;
            if (!disposed && !canEnterDashboard(currentState)) {
              renderCurrentScreen();
            }
          }
        })();
      });

      card.appendChild(form);
      return;
    }

    // Screen B step 2: 6-digit TOTP code verification
    card.setAttribute('data-screen', 'sign-in-totp');
    card.appendChild(
      createBrandHeader(
        'Sign in · 2FA Code',
        `Enter the 6-digit authenticator code for ${pendingUsername || 'your account'}.`
      )
    );
    appendBanner(card);

    const countdown = createCountdownRing();
    activeCountdownStop = countdown.stop;
    card.appendChild(countdown.root);

    const form = el('form', 'hl-form');
    form.setAttribute('data-form', 'hl-login-totp');

    let digitBoxes!: DigitBoxesHandle;
    const submitBtn = el('button', 'btn btn-accent hl-submit-btn', busy ? 'Verifying…' : 'Verify Code');
    submitBtn.type = 'submit';
    submitBtn.disabled = busy;
    submitBtn.setAttribute('data-hl', 'verifyBtn');

    const submitTotpCode = (rawCode: string) => {
      if (busy) return;
      let code = rawCode.replace(/\D/g, '').slice(0, 6);
      if (code.length !== 6) {
        digitBoxes.clear();
        banner = {kind: 'err', text: 'Please enter all 6 digits.'};
        renderCurrentScreen();
        return;
      }

      busy = true;
      banner = null;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Verifying…';
      digitBoxes.setDisabled(true);

      void (async () => {
        try {
          const nextState = await client.login(pendingUsername, pendingPassword, code);
          if (disposed) return;
          code = '';
          pendingPassword = '';
          digitBoxes.clear();
          loginStep = 'credentials';
          currentState = nextState;
          if (canEnterDashboard(nextState)) {
            opts.onAuthenticated(nextState);
            return;
          }
          void startMandatory2FASetup();
        } catch (err) {
          if (disposed) return;
          code = '';
          digitBoxes.clear();
          if (err instanceof SetupApiError && err.status === 423) {
            pendingPassword = '';
            loginStep = 'credentials';
          }
          banner = {
            kind: 'err',
            text: err instanceof Error ? err.message : 'Invalid 2FA verification code.',
          };
        } finally {
          code = '';
          digitBoxes.clear();
          busy = false;
          if (!disposed && !canEnterDashboard(currentState)) {
            renderCurrentScreen();
          }
        }
      })();
    };

    digitBoxes = createSixDigitBoxes({
      ariaGroupLabel: '6-digit 2FA verification code',
      onComplete: (code) => submitTotpCode(code),
    });
    digitBoxes.setDisabled(busy);

    const actionsRow = el('div', 'hl-totp-actions');
    const backBtn = el('button', 'hl-back-link', '← Back to username & password');
    backBtn.type = 'button';
    backBtn.disabled = busy;
    backBtn.setAttribute('data-hl', 'backBtn');
    backBtn.addEventListener('click', () => {
      if (busy) return;
      pendingPassword = '';
      digitBoxes.clear();
      loginStep = 'credentials';
      banner = null;
      renderCurrentScreen();
    });

    actionsRow.appendChild(submitBtn);
    actionsRow.appendChild(backBtn);

    form.appendChild(digitBoxes.root);
    form.appendChild(actionsRow);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submitTotpCode(digitBoxes.getCode());
    });

    card.appendChild(form);
    if (!busy) {
      queueMicrotask(() => digitBoxes.focusFirst());
    }
  }

  function renderScreenC(): void {
    card.replaceChildren();
    card.setAttribute('data-screen', 'setup-2fa');

    card.appendChild(
      createBrandHeader(
        'Set up 2-Factor Authentication',
        'Mandatory security step before entering the dashboard.'
      )
    );
    appendBanner(card);

    if (setup2faSuccessMsg) {
      const okBox = el('div', 'hl-banner is-ok', setup2faSuccessMsg);
      okBox.setAttribute('role', 'status');
      card.appendChild(okBox);
      return;
    }

    if (setup2faLoading) {
      const spinRow = el('div', 'hl-loading-box');
      spinRow.appendChild(el('div', 'hl-spinner'));
      spinRow.appendChild(el('p', 'hl-subtitle', 'Generating 2FA QR code…'));
      card.appendChild(spinRow);
      return;
    }

    if (setup2faError || !pendingQrDataUrl || !pendingTotpSecret) {
      const errBox = el(
        'div',
        'hl-banner is-err',
        setup2faError || '2FA setup session unavailable.'
      );
      errBox.setAttribute('role', 'alert');
      card.appendChild(errBox);

      const retryRow = el('div', 'hl-totp-actions');
      const retryBtn = el('button', 'btn btn-accent hl-submit-btn', 'Generate 2FA QR');
      retryBtn.type = 'button';
      retryBtn.setAttribute('data-hl', 'retry2faBtn');
      retryBtn.addEventListener('click', () => void startMandatory2FASetup());
      retryRow.appendChild(retryBtn);
      card.appendChild(retryRow);
      return;
    }

    const step1 = el('div', 'hl-2fa-step');
    step1.appendChild(el('p', 'hl-step-tag', 'Step 1 · Scan QR or copy secret'));

    const qrBox = el('div', 'hl-qr-box');
    const qrImg = document.createElement('img');
    qrImg.src = pendingQrDataUrl;
    qrImg.alt = '2FA Authenticator QR Code';
    qrImg.width = 200;
    qrImg.height = 200;
    qrImg.className = 'hl-qr-img';
    qrImg.setAttribute('data-hl', 'qrImg');
    qrBox.appendChild(qrImg);
    step1.appendChild(qrBox);

    const secretRow = el('div', 'hl-secret-row');
    const secretLabel = el('span', 'hl-secret-label', 'Manual entry key:');
    const secretCode = el('code', 'hl-secret-code mono', formatSecretGroups(pendingTotpSecret));
    secretCode.setAttribute('data-hl', 'secretCode');
    const copyBtn = el('button', 'btn btn-outline btn-xs hl-copy-btn', 'Copy');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-hl', 'copySecretBtn');
    copyBtn.addEventListener('click', () => {
      const raw = pendingTotpSecret;
      if (!raw) return;
      void copyTextSafe(raw).then((copied) => {
        copyBtn.textContent = copied ? 'Copied' : 'Copy';
        window.setTimeout(() => {
          if (!disposed) copyBtn.textContent = 'Copy';
        }, 1500);
      });
    });

    secretRow.appendChild(secretLabel);
    secretRow.appendChild(secretCode);
    secretRow.appendChild(copyBtn);
    step1.appendChild(secretRow);
    card.appendChild(step1);

    const step2 = el('div', 'hl-2fa-instructions');
    step2.appendChild(el('p', 'hl-step-tag', 'Step 2 · Instructions'));
    step2.appendChild(el('p', 'hl-hinglish-note', TOTP_SETUP_INSTRUCTIONS));
    card.appendChild(step2);

    const step3 = el('form', 'hl-form hl-2fa-step');
    step3.setAttribute('data-form', 'hl-confirm-2fa');
    step3.appendChild(el('p', 'hl-step-tag', 'Step 3 · Enter 6-digit code'));

    let digitBoxes!: DigitBoxesHandle;
    const confirmBtn = el(
      'button',
      'btn btn-accent hl-submit-btn',
      busy ? 'Verifying…' : 'Verify & Enable 2FA'
    );
    confirmBtn.type = 'submit';
    confirmBtn.disabled = busy;
    confirmBtn.setAttribute('data-hl', 'confirm2faBtn');

    const submitConfirm = (rawCode: string) => {
      if (busy) return;
      let code = rawCode.replace(/\D/g, '').slice(0, 6);
      if (code.length !== 6) {
        digitBoxes.clear();
        banner = {kind: 'err', text: 'Enter all 6 digits from your authenticator app.'};
        renderCurrentScreen();
        return;
      }

      busy = true;
      banner = null;
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Verifying…';
      digitBoxes.setDisabled(true);

      void (async () => {
        try {
          const nextState = await client.confirm2FA(code);
          if (disposed) return;
          code = '';
          digitBoxes.clear();

          // Remove QR and secret from memory and DOM immediately after confirmation
          qrImg.src = '';
          secretCode.textContent = '';
          clearSecretsFromMemory();
          currentState = nextState;
          setup2faSuccessMsg = '2FA ON ho gaya';
          banner = null;
          renderScreenC();

          if (confirmTransitionMs <= 0) {
            opts.onAuthenticated(nextState);
          } else {
            transitionTimerId = window.setTimeout(() => {
              transitionTimerId = null;
              if (!disposed) {
                opts.onAuthenticated(nextState);
              }
            }, confirmTransitionMs);
          }
        } catch (err) {
          if (disposed) return;
          code = '';
          digitBoxes.clear();
          banner = {
            kind: 'err',
            text: err instanceof Error ? err.message : 'Invalid 2FA verification code.',
          };
        } finally {
          code = '';
          digitBoxes.clear();
          busy = false;
          if (!disposed && !setup2faSuccessMsg) {
            renderCurrentScreen();
          }
        }
      })();
    };

    digitBoxes = createSixDigitBoxes({
      ariaGroupLabel: '6-digit 2FA setup confirmation code',
      onComplete: (code) => submitConfirm(code),
    });
    digitBoxes.setDisabled(busy);

    const logoutSwitchBtn = el('button', 'hl-back-link', 'Sign out & use a different account');
    logoutSwitchBtn.type = 'button';
    logoutSwitchBtn.disabled = busy;
    logoutSwitchBtn.setAttribute('data-hl', 'switchAccountBtn');
    logoutSwitchBtn.addEventListener('click', () => {
      if (busy) return;
      busy = true;
      clearSecretsFromMemory();
      void client
        .logout()
        .catch(() => null)
        .then((next) => {
          if (disposed) return;
          busy = false;
          loginStep = 'credentials';
          pendingUsername = '';
          setup2faSuccessMsg = '';
          if (next) {
            currentState = next;
          } else if (currentState) {
            currentState = {...currentState, authenticated: false, user: null};
          }
          renderCurrentScreen();
        });
    });

    step3.appendChild(digitBoxes.root);
    step3.appendChild(confirmBtn);
    step3.appendChild(logoutSwitchBtn);
    step3.addEventListener('submit', (e) => {
      e.preventDefault();
      submitConfirm(digitBoxes.getCode());
    });
    card.appendChild(step3);

    if (!busy) {
      queueMicrotask(() => digitBoxes.focusFirst());
    }
  }

  function renderCurrentScreen(): void {
    if (disposed) return;
    stopTransientTimers();

    if (!currentState) {
      showLoading();
      return;
    }

    if (currentState.needsMasterAdmin) {
      clearSecretsFromMemory();
      loginStep = 'credentials';
      renderScreenA();
      return;
    }

    if (!currentState.authenticated || !currentState.user) {
      renderScreenB();
      return;
    }

    if (currentState.require2fa !== false && !currentState.user.totpEnabled) {
      loginStep = 'credentials';
      pendingPassword = '';
      if (!pendingTotpSecret && !setup2faLoading && !setup2faError && !setup2faSuccessMsg) {
        void startMandatory2FASetup();
        return;
      }
      renderScreenC();
      return;
    }

    clearSecretsFromMemory();
    opts.onAuthenticated(currentState);
  }

  function showLoading(message = 'Checking session & security status…'): void {
    if (disposed) return;
    stopTransientTimers();
    card.replaceChildren();
    card.setAttribute('data-screen', 'loading');
    card.appendChild(createBrandHeader('Dragon Tiger · Exposure Desk', message));
    const box = el('div', 'hl-loading-box');
    const spinner = el('div', 'hl-spinner');
    spinner.setAttribute('role', 'status');
    spinner.setAttribute('aria-label', 'Loading');
    box.appendChild(spinner);
    card.appendChild(box);
  }

  function showServerError(
    message = SERVER_UNREACHABLE_MSG,
    onRetry?: () => void
  ): void {
    if (disposed) return;
    stopTransientTimers();
    clearSecretsFromMemory();
    card.replaceChildren();
    card.setAttribute('data-screen', 'server-error');
    card.appendChild(
      createBrandHeader(
        'Connection Required',
        'Dashboard access requires verified authentication with the server.'
      )
    );
    const errBox = el('div', 'hl-banner is-err', message);
    errBox.setAttribute('role', 'alert');
    card.appendChild(errBox);

    if (onRetry) {
      const retryBtn = el('button', 'btn btn-accent hl-submit-btn', 'Retry');
      retryBtn.type = 'button';
      retryBtn.setAttribute('data-hl', 'retryBootstrapBtn');
      retryBtn.addEventListener('click', () => onRetry());
      card.appendChild(retryBtn);
    }
  }

  if (currentState) {
    renderCurrentScreen();
  }

  return {
    renderState(state: SetupBootstrapState, nextBanner?: string) {
      currentState = state;
      loginStep = 'credentials';
      setup2faSuccessMsg = '';
      clearSecretsFromMemory();
      banner = nextBanner ? {kind: 'info', text: nextBanner} : null;
      renderCurrentScreen();
    },
    showLoading,
    showServerError,
    dispose() {
      disposed = true;
      stopTransientTimers();
      clearSecretsFromMemory();
      card.replaceChildren();
      backdrop.remove();
    },
  };
}

export async function mountAuthGate(
  container: HTMLElement,
  opts: AuthGateOptions
): Promise<AuthGateController> {
  let disposed = false;
  const loginPage = createHomeLoginPage(container, {
    client: opts.client,
    bannerMessage: opts.bannerMessage,
    confirmTransitionMs: opts.confirmTransitionMs,
    onAuthenticated: (state) => {
      if (disposed) return;
      opts.onAuthenticated(state, loginPage);
    },
  });

  const runBootstrapCheck = async (): Promise<void> => {
    if (disposed) return;
    loginPage.showLoading();
    try {
      const state = await opts.client.bootstrap();
      if (disposed) return;
      if (canEnterDashboard(state)) {
        opts.onAuthenticated(state, loginPage);
        return;
      }
      loginPage.renderState(state, opts.bannerMessage);
    } catch {
      if (disposed) return;
      loginPage.showServerError(SERVER_UNREACHABLE_MSG, () => {
        void runBootstrapCheck();
      });
    }
  };

  await runBootstrapCheck();

  return {
    retry: () => runBootstrapCheck(),
    showSessionExpired(message = SESSION_EXPIRED_MSG) {
      if (disposed) return;
      loginPage.showLoading('Session expired. Redirecting to login…');
      void opts.client
        .bootstrap()
        .then((state) => {
          if (disposed) return;
          loginPage.renderState(state, message);
        })
        .catch(() => {
          if (disposed) return;
          loginPage.showServerError(SERVER_UNREACHABLE_MSG, () => {
            void runBootstrapCheck();
          });
        });
    },
    dispose() {
      disposed = true;
      loginPage.dispose();
    },
  };
}

export function createIdleMonitor(opts: IdleMonitorOptions): IdleMonitorController {
  const warningAfterMs = opts.warningAfterMs ?? 29 * 60 * 1000;
  const warningDurationMs = opts.warningDurationMs ?? 60 * 1000;
  const mountTarget = opts.mountTarget ?? document.body;

  let disposed = false;
  let warningOpen = false;
  let idleTimerId: number | null = null;
  let countdownTimerId: number | null = null;
  let modalBackdrop: HTMLElement | null = null;

  const clearTimers = () => {
    if (idleTimerId !== null) {
      window.clearTimeout(idleTimerId);
      idleTimerId = null;
    }
    if (countdownTimerId !== null) {
      window.clearInterval(countdownTimerId);
      countdownTimerId = null;
    }
  };

  const closeModal = () => {
    warningOpen = false;
    if (modalBackdrop) {
      modalBackdrop.remove();
      modalBackdrop = null;
    }
  };

  const openWarningModal = () => {
    if (disposed || warningOpen) return;
    warningOpen = true;
    let remainingSec = Math.max(1, Math.ceil(warningDurationMs / 1000));

    const backdrop = el('div', 'idle-warning-backdrop');
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', 'Inactivity warning');
    backdrop.setAttribute('data-idle-warning', 'true');

    const dialog = el('div', 'idle-warning-card');
    const title = el('h2', 'idle-warning-title', 'Inactivity Warning');
    const msg = el(
      'p',
      'idle-warning-msg',
      `No activity detected for 29 minutes. Logging out in ${remainingSec}s for security.`
    );
    const stayBtn = el('button', 'btn btn-accent', 'Stay signed in');
    stayBtn.type = 'button';
    stayBtn.setAttribute('data-idle-action', 'stay');
    stayBtn.addEventListener('click', () => {
      reset();
      opts.onStaySignedIn?.();
    });

    dialog.appendChild(title);
    dialog.appendChild(msg);
    dialog.appendChild(stayBtn);
    backdrop.appendChild(dialog);
    mountTarget.appendChild(backdrop);
    modalBackdrop = backdrop;
    stayBtn.focus();

    countdownTimerId = window.setInterval(() => {
      if (disposed) return;
      remainingSec -= 1;
      if (remainingSec <= 0) {
        clearTimers();
        closeModal();
        opts.onTimeout();
        return;
      }
      msg.textContent = `No activity detected for 29 minutes. Logging out in ${remainingSec}s for security.`;
    }, 1000);
  };

  const scheduleIdleTimer = () => {
    clearTimers();
    if (disposed) return;
    idleTimerId = window.setTimeout(() => {
      idleTimerId = null;
      openWarningModal();
    }, warningAfterMs);
  };

  const onActivity = () => {
    if (disposed || warningOpen) return;
    scheduleIdleTimer();
  };

  const reset = () => {
    if (disposed) return;
    closeModal();
    scheduleIdleTimer();
  };

  const events = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll', 'pointerdown'] as const;
  for (const ev of events) {
    window.addEventListener(ev, onActivity, {passive: true});
  }

  scheduleIdleTimer();

  return {
    reset,
    dispose() {
      disposed = true;
      clearTimers();
      closeModal();
      for (const ev of events) {
        window.removeEventListener(ev, onActivity);
      }
    },
  };
}
