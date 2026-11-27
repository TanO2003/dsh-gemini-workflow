// Session-scoped Formation Console with isolated styling.

import React from 'react';
import { CONSOLE_CSS } from './console-css-inline.mjs';
import { mountFormationConsole } from './console-app.mjs';

const { createElement, useEffect, useRef } = React;

export const name = 'dsh-gemini-workflow';
export const inject = ['slots', 'locale'];

const LOCALE_NS = 'dshGeminiWorkflow';

const zh = {
  panel: 'Formation Console',
  tab: '编队控制台',
  settings: '编队工作流',
};

const en = {
  panel: 'Formation Console',
  tab: 'Formation',
  settings: 'Formation',
};

function currentHostTheme() {
  if (typeof document === 'undefined') return 'light';
  if (document.body?.hasAttribute('data-ds-dark-theme')) return 'dark';
  if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark';
  return 'light';
}

function hostHttpUrl(relPath) {
  const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : window.location.href;
  return new URL(relPath.replace(/^\/+/, ''), base).href;
}

function createHttpBridge(sessionId, openSessionHandler) {
  return {
    sessionBound: true,
    async getContext() {
      const sid = sessionId;
      const q = sid ? `?sessionId=${encodeURIComponent(sid)}` : '';
      const res = await fetch(hostHttpUrl(`formation/api/context${q}`), {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      return data;
    },
    async callTool(toolName, args = {}, opts = {}) {
      const timerCtrl = opts.timeout ? new AbortController() : null;
      const timer = opts.timeout ? setTimeout(() => timerCtrl.abort(), opts.timeout) : null;
      const signal =
        opts.signal && timerCtrl
          ? AbortSignal.any?.([opts.signal, timerCtrl.signal]) || opts.signal
          : opts.signal || timerCtrl?.signal;
      try {
        const res = await fetch(hostHttpUrl('formation/api/tool'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: toolName, arguments: args, sessionId }),
          signal,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          return data && data.error ? { ok: false, error: data.error } : { ok: false, error: { message: `HTTP ${res.status}` } };
        }
        return data?.result ?? data ?? { ok: false, error: { message: 'Empty response' } };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    async copyText(text) {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    },
    eventsUrl(runId = '', afterSeq = 0) {
      const parts = [];
      if (sessionId) parts.push(`sessionId=${encodeURIComponent(sessionId)}`);
      if (runId) parts.push(`runId=${encodeURIComponent(runId)}`);
      if (afterSeq > 0) parts.push(`after=${encodeURIComponent(String(afterSeq))}`);
      const q = parts.join('&');
      return hostHttpUrl(`formation/api/events${q ? `?${q}` : ''}`);
    },
    openSession(target) {
      return typeof openSessionHandler === 'function' ? openSessionHandler(target) : false;
    },
  };
}

function FormationConsoleIcon(props) {
  const size = typeof props?.size === 'number' ? props.size : 18;
  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    createElement('path', { d: 'M12 2 2 7l10 5 10-5-10-5Z' }),
    createElement('path', { d: 'm2 17 10 5 10-5' }),
    createElement('path', { d: 'm2 12 10 5 10-5' })
  );
}

function createFormationConsoleComponent(openSession) {
  return function FormationConsoleView(props) {
    const hostRef = useRef(null);
    const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : '';
    const initialTab = props?.initialTab === 'settings' ? 'settings' : 'dashboard';

    useEffect(() => {
      const host = hostRef.current;
      if (!host) return undefined;

      const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '';

      const styleEl = document.createElement('style');
      styleEl.textContent = CONSOLE_CSS;
      const appEl = document.createElement('div');
      appEl.className = 'console-host';

      shadow.appendChild(styleEl);
      shadow.appendChild(appEl);

      const syncTheme = () => {
        host.setAttribute('data-theme', currentHostTheme());
      };
      syncTheme();

      const observer =
        typeof MutationObserver === 'function' && document.body
          ? new MutationObserver(syncTheme)
          : null;
      observer?.observe(document.body, {
        attributes: true,
        attributeFilter: ['data-ds-dark-theme', 'class'],
      });

      const bridge = createHttpBridge(sessionId, openSession);
      const disposeApp = mountFormationConsole(appEl, bridge, { initialTab, sessionId });

      return () => {
        observer?.disconnect();
        disposeApp();
      };
    }, [sessionId, initialTab]);

    return createElement('div', {
      ref: hostRef,
      style: {
        width: '100%',
        height: '100%',
        minHeight: 0,
        flex: '1 1 auto',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      },
    });
  };
}

export function apply(ctx) {
  ctx.effect(() => {
    const offZh = ctx.locale.register(LOCALE_NS, 'zh', zh);
    const offEn = ctx.locale.register(LOCALE_NS, 'en', en);
    return () => {
      offZh?.();
      offEn?.();
    };
  }, 'dsh-gemini-workflow: locales');

  const t = ctx.locale.bind(LOCALE_NS);
  const openSession = (target) => {
    const uiWorkspace = ctx.get?.('uiWorkspace') || ctx.uiWorkspace;
    if (!target || !uiWorkspace || typeof uiWorkspace.openSession !== 'function') return false;
    try {
      uiWorkspace.openSession(target);
      return true;
    } catch {
      return false;
    }
  };
  const ConsoleView = createFormationConsoleComponent(openSession);

  const registerSlotSafe = (slotName, descriptor, renderFn, label) => {
    ctx.effect(
      () =>
        ctx.slots.inject(slotName, () =>
          ctx.slots.register(descriptor, renderFn)
        ),
      label
    );
  };

  registerSlotSafe(
    'conversation.view',
    {
      name: 'conversation.view',
      id: name,
      order: 25,
      label: () => t('tab'),
      locale: LOCALE_NS,
      inject: (session) => ({ sessionId: typeof session === 'string' ? session : session?.sessionId }),
    },
    (props) => createElement(ConsoleView, props),
    'dsh-gemini-workflow: conversation-tab'
  );

  registerSlotSafe(
    'settings.section.icon',
    {
      name: 'settings.section.icon',
      id: name,
      order: 70,
      label: () => t('settings'),
      locale: LOCALE_NS,
    },
    (props) => createElement(FormationConsoleIcon, props),
    'dsh-gemini-workflow: settings-icon'
  );

  registerSlotSafe(
    'settings.section',
    {
      name: 'settings.section',
      id: name,
      order: 70,
      label: () => t('settings'),
      locale: LOCALE_NS,
      inject: () => ({ initialTab: 'settings' }),
    },
    (props) => createElement(ConsoleView, props),
    'dsh-gemini-workflow: settings-section'
  );
}
