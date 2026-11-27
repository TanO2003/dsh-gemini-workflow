// Node `vm` Client Harness for evaluating compiled `lib/client.js` (`window.__ModuleLoader__`),
// mounting Shadow-DOM console slots, simulating React + DSH `slots`/`locale`/`uiSession`,
// wiring `fetch` and `EventSource` to `MockDshHost`, and inspecting SVG/Swimlanes/Blackboard/Settings.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..', '..', '..');

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr', 'path', 'circle',
  'rect', 'line', 'polygon', 'polyline', 'ellipse',
]);

function decodeEntities(str) {
  return String(str ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function toCamelCase(name) {
  return String(name).replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function parseAttributes(attrStr) {
  const attrs = {};
  const re = /([:@a-zA-Z0-9_-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    const key = m[1];
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function parseHtmlFragment(html, ownerDocument) {
  const rootChildren = [];
  const stack = [{ tagName: '#fragment', children: rootChildren }];
  const tagRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)((?:\s+[^<>]*?)?)(\/?)>/g;

  let lastIndex = 0;
  let match;
  while ((match = tagRe.exec(html)) !== null) {
    if (match.index > lastIndex) {
      const text = decodeEntities(html.slice(lastIndex, match.index));
      const top = stack[stack.length - 1];
      if (top.rawText !== undefined) {
        top.rawText += text;
      } else if (text.length > 0 && top.node) {
        top.node._appendText(text);
      }
    }
    lastIndex = tagRe.lastIndex;

    if (match[0].startsWith('<!--')) continue;

    if (match[1]) {
      const closeTag = match[1].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const tagName = match[2].toLowerCase();
    const attrStr = match[3] || '';
    const selfClosing = match[4] === '/' || VOID_TAGS.has(tagName);
    const attrs = parseAttributes(attrStr);
    const el = ownerDocument.createElement(tagName);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }

    const parentEntry = stack[stack.length - 1];
    if (parentEntry.node) {
      parentEntry.node.appendChild(el);
    } else {
      parentEntry.children.push(el);
    }

    if (!selfClosing) {
      stack.push({ tagName, node: el, children: el.children });
    }
  }

  if (lastIndex < html.length) {
    const tail = decodeEntities(html.slice(lastIndex));
    const top = stack[stack.length - 1];
    if (top.node) top.node._appendText(tail);
  }

  return rootChildren;
}

function matchesSimpleSelector(el, simple) {
  if (!el || !el.tagName) return false;
  let rest = simple.trim();
  if (!rest) return false;
  if (rest === '*') return true;

  // Tag name prefix
  const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) return false;
      const classes = String(el.className || '').split(/\s+/).filter(Boolean);
      if (!classes.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:(=|\*=|\^=|\$=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (!m) return false;
      const attrName = m[1];
      const op = m[2];
      const expected = m[3] ?? m[4] ?? m[5] ?? '';
      const actual = el.getAttribute(attrName);
      if (actual === null || actual === undefined) return false;
      if (op === '=' && actual !== expected) return false;
      if (op === '*=' && !actual.includes(expected)) return false;
      if (op === '^=' && !actual.startsWith(expected)) return false;
      if (op === '$=' && !actual.endsWith(expected)) return false;
      rest = rest.slice(m[0].length);
    } else {
      // Pseudo-classes like :not(...) or unknown suffix -> conservative ignore or fail
      const pseudo = rest.match(/^:[a-zA-Z0-9_-]+(?:\([^)]*\))?/);
      if (!pseudo) return false;
      rest = rest.slice(pseudo[0].length);
    }
  }
  return true;
}

function matchesSelectorChain(el, selectorPart) {
  const tokens = selectorPart.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) return false;
  let cur = el.parentNode;
  for (let i = tokens.length - 2; i >= 0; i -= 1) {
    const tok = tokens[i];
    if (tok === '>') {
      continue;
    }
    while (cur && !matchesSimpleSelector(cur, tok)) {
      cur = cur.parentNode;
    }
    if (!cur) return false;
    cur = cur.parentNode;
  }
  return true;
}

function queryTree(root, selector, firstOnly = false) {
  const parts = String(selector || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const results = [];

  const visit = (node) => {
    for (const child of node.children || []) {
      for (const part of parts) {
        if (matchesSelectorChain(child, part)) {
          results.push(child);
          if (firstOnly) return true;
          break;
        }
      }
      if (visit(child) && firstOnly) return true;
    }
    return false;
  };
  visit(root);
  return firstOnly ? results[0] || null : results;
}

function createDomFactory(docState) {
  function createMockElement(tagName) {
    let _innerHTML = '';
    let _ownText = '';
    const listeners = new Map();
    const attributes = {};
    const dataset = {};
    const style = {};

    const el = {
      tagName: String(tagName || 'div').toUpperCase(),
      id: '',
      className: '',
      value: '',
      checked: false,
      disabled: false,
      parentNode: null,
      children: [],
      attributes,
      dataset,
      style,
      get classList() {
        const split = () => String(el.className || '').split(/\s+/).filter(Boolean);
        const join = (arr) => { el.className = arr.join(' '); };
        return {
          add(...tokens) { const s = new Set(split()); for (const t of tokens) if (t) s.add(t); join([...s]); },
          remove(...tokens) { const s = new Set(split()); for (const t of tokens) s.delete(t); join([...s]); },
          contains(t) { return split().includes(t); },
          toggle(t, force) {
            const want = force === undefined ? !split().includes(t) : Boolean(force);
            if (want) this.add(t); else this.remove(t);
            return want;
          },
          get length() { return split().length; },
        };
      },
      shadowRoot: null,
      scrollTop: 0,
      scrollHeight: 0,

      _appendText(txt) {
        _ownText += txt;
      },

      get textContent() {
        if (el.children.length === 0) return _ownText;
        return _ownText + el.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        _ownText = String(v ?? '');
        el.children = [];
        _innerHTML = _ownText;
      },

      get innerHTML() {
        return _innerHTML;
      },
      set innerHTML(html) {
        _innerHTML = String(html ?? '');
        _ownText = '';
        el.children = [];
        if (_innerHTML.trim()) {
          const parsed = parseHtmlFragment(_innerHTML, doc);
          for (const child of parsed) {
            el.appendChild(child);
          }
        }
      },

      setAttribute(k, v) {
        const val = String(v ?? '');
        attributes[k] = val;
        if (k === 'id') el.id = val;
        else if (k === 'class') el.className = val;
        else if (k === 'value') el.value = val;
        else if (k === 'checked') el.checked = val !== 'false';
        else if (k === 'disabled') el.disabled = val !== 'false';
        else if (k.startsWith('data-')) {
          dataset[toCamelCase(k.slice(5))] = val;
        }
      },
      getAttribute(k) {
        if (k === 'id' && el.id) return el.id;
        if (k === 'class' && el.className) return el.className;
        if (k === 'value' && Object.hasOwn(attributes, 'value')) return el.value;
        return Object.hasOwn(attributes, k) ? attributes[k] : null;
      },
      hasAttribute(k) {
        return Object.hasOwn(attributes, k) || (k === 'id' && Boolean(el.id)) || (k === 'class' && Boolean(el.className));
      },
      removeAttribute(k) {
        delete attributes[k];
        if (k === 'id') el.id = '';
        if (k === 'class') el.className = '';
        if (k.startsWith('data-')) delete dataset[toCamelCase(k.slice(5))];
      },
      appendChild(child) {
        if (child) {
          child.parentNode = el;
          el.children.push(child);
        }
        return child;
      },
      remove() {
        if (el.parentNode && Array.isArray(el.parentNode.children)) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx !== -1) el.parentNode.children.splice(idx, 1);
        }
        el.parentNode = null;
      },
      attachShadow() {
        const shadow = createMockElement('#shadow-root');
        el.shadowRoot = shadow;
        return shadow;
      },
      querySelector(sel) {
        return queryTree(el, sel, true);
      },
      querySelectorAll(sel) {
        return queryTree(el, sel, false);
      },
      getElementById(id) {
        return queryTree(el, `#${id}`, true);
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesSelectorChain(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      focus() {
        docState.activeElement = el;
      },
      select() {},
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(evt) {
        const eventObj = {
          type: evt?.type || String(evt),
          target: evt?.target || el,
          currentTarget: el,
          key: evt?.key,
          preventDefault() {},
          stopPropagation() {},
          ...(typeof evt === 'object' ? evt : {}),
        };
        const set = listeners.get(eventObj.type);
        if (set) {
          for (const fn of [...set]) {
            fn(eventObj);
          }
        }
        return true;
      },
      click() {
        el.dispatchEvent({ type: 'click', target: el });
      },
    };
    return el;
  }

  const docListeners = new Map();
  const bodyEl = createMockElement('body');
  const doc = {
    baseURI: 'dsh-app://app/',
    visibilityState: 'visible',
    get activeElement() {
      return docState.activeElement;
    },
    set activeElement(v) {
      docState.activeElement = v;
    },
    body: bodyEl,
    createElement(tag) {
      const node = createMockElement(tag);
      docState.createdElements.push(node);
      return node;
    },
    execCommand: () => true,
    addEventListener(type, fn) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const set = docListeners.get(evt?.type);
      if (set) {
        for (const fn of [...set]) fn(evt);
      }
    },
    _listenerCount() {
      let count = 0;
      for (const s of docListeners.values()) count += s.size;
      return count;
    },
  };

  return { doc, createMockElement };
}

/**
 * Evaluates compiled `lib/client.js` in an isolated Node `vm` sandbox wired to `host`.
 */
export async function createClientVmHarness({ host, clientPath = path.join(PKG_ROOT, 'lib', 'client.js'), actor = 'owner', initialSessionId = 'sess-main', sessions = null } = {}) {
  const clientCode = await fs.readFile(clientPath, 'utf8');

  const activeTimers = new Set();
  const activeIntervals = new Set();
  const activeEventSources = new Set();
  const activeObservers = new Set();
  const loadedModules = [];
  const fetchCalls = [];
  const sseConnections = [];

  const docState = { activeElement: null, createdElements: [] };
  const { doc, createMockElement } = createDomFactory(docState);

  function normalizeRouteUrl(url) {
    const u = new URL(String(url), 'dsh-app://app/');
    return u.pathname + u.search;
  }

  const fetchImpl = async (url, init = {}) => {
    const routeUrl = normalizeRouteUrl(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = init?.headers || {};
    const body = init?.body ?? null;
    fetchCalls.push({ url: String(url), routeUrl, method, ts: Date.now() });

    if (init?.signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }

    if (!host?.dispatchHttp) {
      return {
        ok: false,
        status: 503,
        headers: new Map(),
        text: async () => JSON.stringify({ ok: false, error: { code: 'ENOHOST', message: 'No MockDshHost attached' } }),
        json: async () => ({ ok: false, error: { code: 'ENOHOST', message: 'No MockDshHost attached' } }),
      };
    }

    const res = await host.dispatchHttp({
      method,
      url: routeUrl,
      body,
      headers,
      actor,
    });

    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: {
        get: (k) => res.headers[String(k).toLowerCase()] ?? null,
      },
      text: async () => res.text,
      json: async () => res.json,
    };
  };

  class MockEventSource {
    constructor(url) {
      this.url = String(url);
      this.routeUrl = normalizeRouteUrl(url);
      this.readyState = 0; // CONNECTING
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this._listeners = new Map();
      this._closed = false;
      activeEventSources.add(this);

      if (!host?.openSseStream) {
        this.readyState = 2;
        activeEventSources.delete(this);
        queueMicrotask(() => this.onerror?.({ type: 'error', target: this }));
        return;
      }

      const stream = host.openSseStream({ url: this.routeUrl, actor });
      this._stream = stream;
      const connRecord = { url: this.routeUrl, closed: false, stream };
      this._connRecord = connRecord;
      sseConnections.push(connRecord);

      stream.onEvent((frame) => {
        if (this._closed) return;
        const evt = {
          type: frame.event || 'message',
          data: frame.rawData,
          lastEventId: frame.id || '',
          target: this,
        };
        if (evt.type === 'message') {
          this.onmessage?.(evt);
        }
        const set = this._listeners.get(evt.type);
        if (set) {
          for (const fn of [...set]) fn(evt);
        }
      });

      void stream.ready.then(() => {
        if (this._closed) return;
        const ct = String(stream.headers['content-type'] || '');
        if (stream.status >= 400 || !ct.includes('text/event-stream')) {
          this.readyState = 2;
          activeEventSources.delete(this);
          this.onerror?.({ type: 'error', status: stream.status, target: this });
          return;
        }
        this.readyState = 1; // OPEN
        this.onopen?.({ type: 'open', target: this });
        const openListeners = this._listeners.get('open');
        if (openListeners) {
          for (const fn of [...openListeners]) fn({ type: 'open', target: this });
        }
      });
    }

    addEventListener(type, fn) {
      let set = this._listeners.get(type);
      if (!set) {
        set = new Set();
        this._listeners.set(type, set);
      }
      set.add(fn);
    }

    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }

    close() {
      if (this._closed) return;
      this._closed = true;
      this.readyState = 2;
      activeEventSources.delete(this);
      if (this._connRecord) this._connRecord.closed = true;
      void this._stream?.close?.();
    }
  }

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._connected = false;
    }
    observe() {
      this._connected = true;
      activeObservers.add(this);
    }
    disconnect() {
      this._connected = false;
      activeObservers.delete(this);
    }
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loadedModules.push(entry);
        },
      },
      location: { href: 'dsh-app://app/' },
      matchMedia: () => ({ matches: false }),
    },
    document: doc,
    URL,
    AbortController,
    AbortSignal,
    EventSource: MockEventSource,
    MutationObserver: MockMutationObserver,
    fetch: fetchImpl,
    navigator: {
      clipboard: {
        writeText: async () => {},
      },
    },
    setTimeout: (fn, ms, ...args) => {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        fn(...args);
      }, ms);
      id?.unref?.();
      activeTimers.add(id);
      return id;
    },
    clearTimeout: (id) => {
      activeTimers.delete(id);
      return clearTimeout(id);
    },
    setInterval: (fn, ms, ...args) => {
      const id = setInterval(fn, ms, ...args);
      id?.unref?.();
      activeIntervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      activeIntervals.delete(id);
      return clearInterval(id);
    },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox.window;

  vm.createContext(sandbox);
  new vm.Script(clientCode, { filename: path.basename(clientPath) }).runInContext(sandbox);

  if (loadedModules.length === 0) {
    throw new Error(`No module registered via window.__ModuleLoader__.load in ${clientPath}`);
  }

  // Minimal React runtime supporting useRef, useState, useEffect, useMemo, useCallback
  let hookState = [];
  let hookIndex = 0;
  let pendingEffects = [];
  let activeCleanupEffects = [];

  const mockReact = {
    Fragment: Symbol.for('react.fragment'),
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children };
    },
    useRef(init) {
      const idx = hookIndex++;
      if (!hookState[idx]) hookState[idx] = { current: init };
      return hookState[idx];
    },
    useState(init) {
      const idx = hookIndex++;
      if (!hookState[idx]) {
        hookState[idx] = { value: typeof init === 'function' ? init() : init };
      }
      const entry = hookState[idx];
      const setState = (next) => {
        entry.value = typeof next === 'function' ? next(entry.value) : next;
      };
      return [entry.value, setState];
    },
    useMemo(factory) {
      const idx = hookIndex++;
      if (!hookState[idx]) hookState[idx] = { value: factory() };
      return hookState[idx].value;
    },
    useCallback(fn) {
      return fn;
    },
    useEffect(fn, deps) {
      const idx = hookIndex++;
      const prev = hookState[idx];
      const changed =
        !prev ||
        !Array.isArray(deps) ||
        !Array.isArray(prev.deps) ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push({ idx, fn, deps });
      }
    },
  };

  const clientExports = loadedModules[0].factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error(`Unexpected client dependency: ${id}`);
  });

  // Mock DSH client context (`uiSession`, `locale`, `sessions.list`, `slots`, `effect`)
  let uiSessionState = { sessionId: initialSessionId };
  const uiListeners = new Set();
  const listListeners = new Set();
  const localeRegistrations = [];
  const slotsRegistered = [];
  const slotDisposers = [];
  const effectDisposers = [];

  const sessionMap = {};
  const sessionList = Array.isArray(sessions) && sessions.length > 0
    ? sessions
    : host?.session
      ? [{ id: host.session.id, cwd: host.session.header.cwd }]
      : [{ id: initialSessionId, cwd: process.cwd() }];
  for (const s of sessionList) {
    sessionMap[s.id] = { id: s.id, cwd: s.cwd };
  }
  const sessionsSnap = {
    ids: sessionList.map((s) => s.id),
    byId: sessionMap,
    phase: 'ready',
  };

  const mockClientCtx = {
    get(key) {
      if (key === 'uiSession') {
        return {
          current: {
            getSnapshot: () => uiSessionState,
            subscribe: (fn) => {
              uiListeners.add(fn);
              return () => uiListeners.delete(fn);
            },
          },
        };
      }
      return undefined;
    },
    locale: {
      register(ns, lang, messages) {
        const entry = { ns, lang, messages };
        localeRegistrations.push(entry);
        return () => {
          const i = localeRegistrations.indexOf(entry);
          if (i !== -1) localeRegistrations.splice(i, 1);
        };
      },
      bind: (ns) => (k) => {
        const found = localeRegistrations.find((r) => r.ns === ns && r.lang === 'zh') || localeRegistrations[0];
        return found?.messages?.[k] ?? k;
      },
    },
    sessions: {
      list: {
        getSnapshot: () => sessionsSnap,
        subscribe: (fn) => {
          listListeners.add(fn);
          return () => listListeners.delete(fn);
        },
      },
    },
    slots: {
      inject(slotName, factory) {
        const d = factory();
        slotDisposers.push({ slotName, dispose: d });
        return d;
      },
      register(desc, renderFn) {
        slotsRegistered.push({ desc, renderFn });
        return () => {
          const i = slotsRegistered.findIndex((s) => s.desc === desc);
          if (i !== -1) slotsRegistered.splice(i, 1);
        };
      },
    },
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') effectDisposers.push(d);
      return d;
    },
  };

  clientExports.apply(mockClientCtx);

  let mountedHostEl = null;
  let activeSlotName = null;

  function runCleanupEffects() {
    while (activeCleanupEffects.length > 0) {
      const fn = activeCleanupEffects.pop();
      try {
        fn();
      } catch {
        // best effort
      }
    }
  }

  async function mountSlot(slotName = 'conversation.view', sessionArg = uiSessionState.sessionId) {
    runCleanupEffects();
    hookState = [];
    hookIndex = 0;
    pendingEffects = [];

    const slot = slotsRegistered.find((s) => s.desc.name === slotName);
    if (!slot) {
      throw new Error(`Client slot "${slotName}" not registered`);
    }
    activeSlotName = slotName;
    const injectedProps = typeof slot.desc.inject === 'function' ? slot.desc.inject(sessionArg) : {};
    const outerVdom = slot.renderFn(injectedProps);

    mountedHostEl = createMockElement('div');
    if (typeof outerVdom?.tag === 'function') {
      hookIndex = 0;
      pendingEffects = [];
      const innerVdom = outerVdom.tag(outerVdom.props || {});
      if (innerVdom?.props?.ref && typeof innerVdom.props.ref === 'object') {
        innerVdom.props.ref.current = mountedHostEl;
      }
      for (const eff of pendingEffects) {
        const prevCleanup = hookState[eff.idx]?.cleanup;
        if (typeof prevCleanup === 'function') prevCleanup();
        const cleanup = eff.fn();
        hookState[eff.idx] = { deps: eff.deps, cleanup };
        if (typeof cleanup === 'function') activeCleanupEffects.push(cleanup);
      }
    }

    await new Promise((r) => setTimeout(r, 40));
    return mountedHostEl.shadowRoot || mountedHostEl;
  }

  async function switchSession(nextSessionId) {
    uiSessionState = { sessionId: nextSessionId };
    for (const fn of [...uiListeners]) {
      fn();
    }
    if (activeSlotName) {
      await mountSlot(activeSlotName, nextSessionId);
    }
    await new Promise((r) => setTimeout(r, 30));
  }

  function getShadowRoot() {
    return mountedHostEl?.shadowRoot || null;
  }

  function getSvgSummary() {
    const shadow = getShadowRoot();
    if (!shadow) return { svgs: [], nodes: [], edges: [] };
    const svgs = shadow.querySelectorAll('svg');
    const topologySvgs = svgs.filter((svg) => {
      const cls = String(svg.className || '');
      return !cls.split(/\s+/).includes('ico');
    });
    const nodes = shadow.querySelectorAll('[data-node-id], .formation-node, .topology-node, g.node');
    const edges = shadow.querySelectorAll('[data-edge], .formation-edge, .topology-edge, line.edge, path.edge');
    return {
      totalSvgs: svgs.length,
      topologySvgs,
      nodes,
      edges,
    };
  }

  function getSwimlanes() {
    const shadow = getShadowRoot();
    if (!shadow) return [];
    return shadow.querySelectorAll('[data-lane-id], [data-swimlane], .swimlane, .swimlane-row, .agent-lane');
  }

  function getBlackboardFeed() {
    const shadow = getShadowRoot();
    if (!shadow) return [];
    return shadow.querySelectorAll('[data-blackboard-seq], [data-blackboard], .blackboard-entry, .blackboard-item');
  }

  function getSettingsControls() {
    const shadow = getShadowRoot();
    if (!shadow) return { selects: [], inputs: [], buttons: [] };
    return {
      selects: shadow.querySelectorAll('select'),
      inputs: shadow.querySelectorAll('input, textarea'),
      buttons: shadow.querySelectorAll('button'),
    };
  }

  function getResourceCounts() {
    return {
      timers: activeTimers.size,
      intervals: activeIntervals.size,
      eventSources: activeEventSources.size,
      observers: activeObservers.size,
      uiListeners: uiListeners.size,
      sessionListListeners: listListeners.size,
      documentListeners: doc._listenerCount(),
    };
  }

  function dispose() {
    runCleanupEffects();
    for (const entry of slotDisposers) {
      try {
        entry.dispose?.();
      } catch {
        // ignore
      }
    }
    for (const d of effectDisposers) {
      try {
        d?.();
      } catch {
        // ignore
      }
    }
    for (const es of [...activeEventSources]) {
      es.close();
    }
    for (const obs of [...activeObservers]) {
      obs.disconnect();
    }
    for (const id of [...activeIntervals]) {
      clearInterval(id);
    }
    for (const id of [...activeTimers]) {
      clearTimeout(id);
    }
    activeIntervals.clear();
    activeTimers.clear();
  }

  return {
    sandbox,
    loadedModules,
    clientExports,
    slotsRegistered,
    localeRegistrations,
    fetchCalls,
    sseConnections,
    mountSlot,
    switchSession,
    getShadowRoot,
    querySelector: (sel) => getShadowRoot()?.querySelector(sel) || null,
    querySelectorAll: (sel) => getShadowRoot()?.querySelectorAll(sel) || [],
    getSvgSummary,
    getSwimlanes,
    getBlackboardFeed,
    getSettingsControls,
    getResourceCounts,
    dispose,
  };
}
