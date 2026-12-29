// Dia Live Bridge — command channel.
// The extension long-polls the local bridge for commands and executes them against a
// live Dia tab through chrome.debugger (CDP 1.3). No launch flag, no restart.
//
// Commands: status, list_tabs, attach, detach, create_tab, close_tab, activate_tab,
//           eval, cdp, navigate, snapshot, click, click_text, fill, network, body,
//           console, shot, dialog, last_dialog, reload_extension. Tab commands take cmd.tabId and
//           cmd.visible (make the tab active in its window while the command runs).

const BRIDGE = 'http://127.0.0.1:9777';

// Several agent threads share this one browser. Each attached tab keeps its own
// debugger session and its own buffers, so one thread attaching never detaches or
// wipes another thread's tab. Commands name their tab with cmd.tabId; commands
// without one go to the most recently attached tab (CLI and selftest use that).
const sessions = new Map();  // tabId -> { net: Map, console: [], dialog }
let lastTabId = null;
const MAX_LOG = 500;
const MAX_NET = 2000;

function post(path, payload) {
  return fetch(BRIDGE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => null);
}

function newSession() {
  return { net: new Map(), console: [], dialog: null };
}

function tabOf(cmd) {
  const tabId = cmd.tabId != null ? Number(cmd.tabId) : lastTabId;
  if (tabId == null) throw new Error('not attached to a tab');
  return tabId;
}

// ---------- CDP send ----------
async function send(tabId, method, params = {}) {
  if (!sessions.has(tabId)) await attach(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function attach(tabId) {
  if (sessions.has(tabId)) { lastTabId = tabId; return { tabId, already: true }; }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error('no such tab: ' + tabId);
  if (!/^(https?|file):/i.test(tab.url || '')) throw new Error('cannot attach to ' + (tab.url || 'unknown').slice(0, 40));
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // A restarted worker forgets its sessions while Chrome keeps our debugger
    // attached. Drop that stale attachment and take the tab again.
    if (!/already attached/i.test(String(e && e.message))) throw e;
    try { await chrome.debugger.detach({ tabId }); } catch (e2) {}
    await chrome.debugger.attach({ tabId }, '1.3');
  }
  sessions.set(tabId, newSession());
  lastTabId = tabId;
  const target = { tabId };
  await chrome.debugger.sendCommand(target, 'Runtime.enable');
  await chrome.debugger.sendCommand(target, 'Network.enable', { maxTotalBufferSize: 100000000, maxResourceBufferSize: 20000000 });
  await chrome.debugger.sendCommand(target, 'Page.enable');
  await chrome.debugger.sendCommand(target, 'Log.enable');
  await chrome.debugger.sendCommand(target, 'DOM.enable');
  return { tabId, url: tab.url, title: tab.title };
}

async function detachTab(tabId) {
  sessions.delete(tabId);
  if (lastTabId === tabId) lastTabId = null;
  try { await chrome.debugger.detach({ tabId }); } catch (e) {}
}

async function detach(cmd) {
  const ids = cmd.tabIds ? cmd.tabIds.map(Number)
    : cmd.tabId != null ? [Number(cmd.tabId)]
    : [...sessions.keys()];
  for (const id of ids) await detachTab(id);
  return { detached: ids };
}

// ---------- event capture ----------
chrome.debugger.onEvent.addListener((source, method, params) => {
  const s = sessions.get(source.tabId);
  if (!s) return;
  const net = s.net;
  try {
    if (method === 'Network.requestWillBeSent') {
      const r = net.get(params.requestId) || { requestId: params.requestId };
      r.url = params.request.url;
      r.method = params.request.method;
      r.type = params.type;
      r.reqHeaders = params.request.headers;
      net.set(params.requestId, r);
      if (net.size > MAX_NET) net.delete(net.keys().next().value);
    } else if (method === 'Network.responseReceived') {
      const r = net.get(params.requestId) || { requestId: params.requestId };
      r.status = params.response.status;
      r.mimeType = params.response.mimeType;
      if (!r.url) r.url = params.response.url;
      net.set(params.requestId, r);
    } else if (method === 'Network.loadingFinished') {
      const r = net.get(params.requestId);
      if (r) { r.finished = true; r.encodedBytes = params.encodedDataLength; }
    } else if (method === 'Network.loadingFailed') {
      const r = net.get(params.requestId);
      if (r) { r.failed = params.errorText; }
    } else if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : (a.description || a.type)))
        .join(' ');
      push(s, { level: params.type, text, ts: Date.now() });
    } else if (method === 'Log.entryAdded') {
      push(s, { level: params.entry.level || 'log', text: params.entry.text, url: params.entry.url, ts: Date.now() });
    } else if (method === 'Page.javascriptDialogOpening') {
      s.dialog = {
        type: params.type,
        message: params.message,
        defaultPrompt: params.defaultPrompt || '',
        url: params.url,
      };
    }
  } catch (e) {}
});

function push(s, entry) {
  s.console.push(entry);
  if (s.console.length > MAX_LOG) s.console.splice(0, s.console.length - MAX_LOG);
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (sessions.has(source.tabId)) {
    sessions.delete(source.tabId);
    if (lastTabId === source.tabId) lastTabId = null;
    post('/report', { stage: 'detached', tabId: source.tabId, reason });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  sessions.delete(tabId);
  if (lastTabId === tabId) lastTabId = null;
});

// ---------- shared agent window ----------
// Every thread's new pages go into one background window instead of a window each.
// The id lives in storage.session so a restarted worker finds the same window.
let agentWindowId = null;

async function getAgentWindow() {
  if (agentWindowId == null) {
    try { agentWindowId = (await chrome.storage.session.get('agentWindowId')).agentWindowId ?? null; } catch (e) {}
  }
  if (agentWindowId == null) return null;
  try {
    await chrome.windows.get(agentWindowId);
    return agentWindowId;
  } catch (e) {
    await setAgentWindow(null);
    return null;
  }
}

async function setAgentWindow(id) {
  agentWindowId = id;
  try { await chrome.storage.session.set({ agentWindowId: id }); } catch (e) {}
}

chrome.windows.onRemoved.addListener((id) => { if (id === agentWindowId) setAgentWindow(null); });

// Two threads opening their first page at once must not each create a window.
let agentLock = Promise.resolve();
function createAgentTab(url) {
  const next = agentLock.then(() => createAgentTabNow(url));
  agentLock = next.catch(() => {});
  return next;
}

// Close the shared window once the agents have closed every web tab in it.
async function closeAgentWindowIfIdle() {
  const wid = await getAgentWindow();
  if (wid == null) return;
  const tabs = await chrome.tabs.query({ windowId: wid });
  if (tabs.some((t) => /^(https?|file):/i.test(t.url || t.pendingUrl || ''))) return;
  await setAgentWindow(null);
  try { await chrome.windows.remove(wid); } catch (e) {}
}

async function createAgentTabNow(url) {
  const wid = await getAgentWindow();
  if (wid == null) {
    const w = await chrome.windows.create({ url, focused: false });
    await setAgentWindow(w.id);
    const t = w.tabs && w.tabs[0];
    return { tabId: t.id, url: t.url || url, title: t.title || '', windowId: w.id, newWindow: true };
  }
  let tab = await chrome.tabs.create({ windowId: wid, url, active: true });
  if (tab.windowId !== wid) {
    // Dia can ignore windowId and drop the tab into the user's window; move it back.
    const moved = await chrome.tabs.move(tab.id, { windowId: wid, index: -1 });
    tab = Array.isArray(moved) ? moved[0] : moved;
    await chrome.tabs.update(tab.id, { active: true });
  }
  return { tabId: tab.id, url: tab.url || url, title: tab.title || '', windowId: tab.windowId, newWindow: false };
}

// ---------- serialisation ----------
// Commands for one tab run in order; different tabs run in parallel. Commands that
// need the tab rendered (cmd.visible) also queue per window, because only one tab per
// window can be the active one: the tab is made active (window not focused) and stays
// active until that command finishes.
const tabChains = new Map();
const windowChains = new Map();

function chain(map, key, fn) {
  const prev = map.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  map.set(key, tail);
  tail.then(() => { if (map.get(key) === tail) map.delete(key); });
  return next;
}

async function withVisibleTab(tabId, fn) {
  const tab = await chrome.tabs.get(tabId);
  return chain(windowChains, tab.windowId, async () => {
    if (!tab.active) {
      await chrome.tabs.update(tabId, { active: true });
      // Dia can drop the debugger when a tab changes state; re-take it if so.
      if (!sessions.has(tabId)) await attach(tabId);
    }
    return fn();
  });
}

const TAB_FREE = new Set(['reload_extension', 'status', 'list_tabs', 'create_tab', 'close_tab', 'activate_tab', 'detach', 'attach']);

function dispatch(cmd) {
  if (TAB_FREE.has(cmd.type)) return run(cmd, null);
  const tabId = tabOf(cmd);
  return chain(tabChains, tabId, () =>
    cmd.visible ? withVisibleTab(tabId, () => run(cmd, tabId)) : run(cmd, tabId));
}

// ---------- helpers ----------
async function evaluate(tabId, expression, awaitPromise = false) {
  const r = await send(tabId, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed');
  }
  return r.result?.value;
}

async function summarizeA11y(tabId) {
  // Compact, agent-friendly element map: role + name + backendNodeId, no layout noise.
  const { nodes } = await send(tabId, 'Accessibility.getFullAXTree');
  return nodes
    .filter((n) => !n.ignored && n.role && n.name && n.name.value && n.backendDOMNodeId)
    .map((n) => ({ role: n.role.value, name: String(n.name.value).slice(0, 120), backendNodeId: n.backendDOMNodeId }))
    .slice(0, 400);
}

// ---------- command dispatch ----------
async function run(cmd, tabId) {
  switch (cmd.type) {
    case 'status':
      return {
        // Fallback for commands that name no tab (CLI, selftest). Not any agent's tab:
        // each agent's own tab is in its dia_status attached_tab.
        defaultTabId: lastTabId,
        attachedTabs: [...sessions.keys()],
        agentWindowId: await getAgentWindow(),
        agentWindowTabs: agentWindowId == null ? 0 : (await chrome.tabs.query({ windowId: agentWindowId })).length,
        network: lastTabId != null && sessions.has(lastTabId) ? sessions.get(lastTabId).net.size : 0,
        console: lastTabId != null && sessions.has(lastTabId) ? sessions.get(lastTabId).console.length : 0,
      };

    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return tabs
        .filter((t) => /^(https?|file):/i.test(t.url || ''))
        .map((t) => ({ tabId: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId }));
    }

    case 'attach': {
      let tabId = cmd.tabId;
      if (!tabId) {
        const tabs = (await chrome.tabs.query({})).filter((t) => /^(https?|file):/i.test(t.url || ''));
        tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        if (!tabs[0]) throw new Error('no web tab open');
        tabId = tabs[0].id;
      }
      // Attaching an attached tab is a no-op, so every thread can call it freely.
      // cmd.reset starts that tab's buffers fresh; other tabs always keep theirs.
      const out = await attach(tabId);
      if (cmd.reset && out.already) sessions.set(tabId, newSession());
      return out;
    }

    case 'create_tab': {
      if (cmd.background) return createAgentTab(cmd.url);
      const tab = await chrome.tabs.create({ url: cmd.url, active: cmd.active !== false });
      return { tabId: tab.id, url: tab.url || cmd.url, title: tab.title || '' };
    }

    case 'close_tab': {
      // Closing the agent window's last tab with tabs.remove leaves Dia free to pull
      // some other tab into the emptied window; seen once with a user tab. Close the
      // whole window instead, so no window is ever left empty.
      const closing = await chrome.tabs.get(cmd.tabId).catch(() => null);
      const wid = await getAgentWindow();
      const last = closing && wid != null && closing.windowId === wid &&
        (await chrome.tabs.query({ windowId: wid })).every((t) => t.id === cmd.tabId);
      if (last) {
        await setAgentWindow(null);
        await chrome.windows.remove(wid);
      } else {
        await chrome.tabs.remove(cmd.tabId);
        agentLock = agentLock.then(closeAgentWindowIfIdle).catch(() => {});
      }
      sessions.delete(cmd.tabId);
      if (lastTabId === cmd.tabId) lastTabId = null;
      return { closed: cmd.tabId };
    }

    case 'activate_tab': {
      const tab = await chrome.tabs.get(cmd.tabId);
      await chrome.tabs.update(cmd.tabId, { active: true });
      if (cmd.focus !== false && tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
      return { tabId: cmd.tabId, url: tab.url, title: tab.title };
    }

    case 'dialog': {
      await send(tabId, 'Page.handleJavaScriptDialog', {
        accept: cmd.accept !== false,
        ...(cmd.promptText != null ? { promptText: cmd.promptText } : {}),
      });
      sessions.get(tabId).dialog = null;
      return { handled: true };
    }

    case 'last_dialog':
      return { dialog: sessions.has(tabId) ? sessions.get(tabId).dialog : null };

    case 'detach':
      return detach(cmd);

    case 'eval':
      return { value: await evaluate(tabId, cmd.expression, !!cmd.awaitPromise) };

    case 'cdp':
      return { result: await send(tabId, cmd.method, cmd.params || {}) };

    case 'navigate': {
      const r = await send(tabId, 'Page.navigate', { url: cmd.url });
      return { frameId: r.frameId, errorText: r.errorText || null };
    }

    case 'snapshot':
      return { elements: await summarizeA11y(tabId) };

    case 'click': {
      const sel = cmd.selector;
      const expr = `(function(){var el=document.querySelector(${JSON.stringify(sel)});if(!el)throw new Error('not found: '+${JSON.stringify(sel)});el.scrollIntoView({block:'center'});el.click();return {tag:el.tagName,text:(el.innerText||'').slice(0,80)};})()`;
      return { clicked: await evaluate(tabId, expr) };
    }

    case 'click_text': {
      const t = cmd.text;
      const expr = `(function(){var t=${JSON.stringify(t)};var all=[...document.querySelectorAll('button,[role=button],a,input[type=submit],li,span,div')];var el=all.find(e=>((e.innerText||e.value||'').trim()===t)&&e.offsetParent!==null)||all.find(e=>((e.innerText||'').trim().toLowerCase()===t.toLowerCase())&&e.offsetParent!==null);if(!el)throw new Error('no visible element with text: '+t);el.scrollIntoView({block:'center'});el.click();return {tag:el.tagName,text:(el.innerText||'').slice(0,80)};})()`;
      return { clicked: await evaluate(tabId, expr) };
    }

    case 'fill': {
      const sel = cmd.selector, val = cmd.value;
      const expr = `(function(){var el=document.querySelector(${JSON.stringify(sel)});if(!el)throw new Error('not found: '+${JSON.stringify(sel)});el.focus();var proto=el.tagName==='TEXTAREA'?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;var setter=Object.getOwnPropertyDescriptor(proto,'value').set;setter.call(el,${JSON.stringify(val)});el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return el.value;})()`;
      return { value: await evaluate(tabId, expr) };
    }

    case 'network': {
      const limit = cmd.limit || 50;
      const rows = [...(sessions.get(tabId)?.net.values() || [])]
        .filter((r) => (cmd.filter ? (r.url || '').includes(cmd.filter) : true))
        .slice(-limit)
        .map((r) => ({
          requestId: r.requestId, method: r.method, status: r.status, type: r.type,
          mimeType: r.mimeType, bytes: r.encodedBytes, failed: r.failed || null,
          url: (r.url || '').slice(0, 300),
        }));
      return { count: rows.length, requests: rows };
    }

    case 'body': {
      const r = await send(tabId, 'Network.getResponseBody', { requestId: cmd.requestId });
      const raw = r.base64Encoded ? atob(r.body) : r.body;
      const max = cmd.max || 4000;
      return { base64Encoded: !!r.base64Encoded, length: raw.length, body: raw.slice(0, max) };
    }

    case 'console':
      return { entries: (sessions.get(tabId)?.console || []).slice(-(cmd.limit || 100)) };

    case 'shot': {
      const r = await send(tabId, 'Page.captureScreenshot', { format: cmd.format || 'png' });
      return { format: cmd.format || 'png', base64: r.data };
    }

    case 'reload_extension':
      // Pick up edits to this folder without a trip to chrome://extensions. The
      // reply goes out first; debugger sessions drop and reattach on next use.
      setTimeout(() => chrome.runtime.reload(), 300);
      return { reloading: true };

    default:
      throw new Error('unknown command: ' + cmd.type);
  }
}

// ---------- long-poll loop ----------
async function handle(cmd) {
  let out;
  try {
    out = { id: cmd.id, ok: true, result: await dispatch(cmd) };
  } catch (e) {
    out = { id: cmd.id, ok: false, error: String(e && e.message ? e.message : e) };
  }
  await post('/result', out);  // post() swallows a bridge restart
}

// Exactly one loop may run. The alarm and the wake events below can fire at any
// time, and two concurrent loops split commands between them: one holds a long
// poll the other never sees, so calls look random and time out.
let polling = false;

async function pollLoop() {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      let cmd = null;
      try {
        const res = await fetch(BRIDGE + '/cmd', { cache: 'no-store' });
        if (res.status === 200) cmd = await res.json();
        else await new Promise((r) => setTimeout(r, 500));
      } catch (e) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (!cmd || !cmd.id) continue;
      // Do not wait for the command: the next long-poll starts at once, so a slow
      // call from one thread never holds up another thread's calls.
      handle(cmd);
    }
  } finally {
    polling = false;
  }
}

// Manifest V3 kills the worker after ~30s without a chrome.* call or event, and a
// pending fetch does not count. This heartbeat is the only thing keeping it alive
// while the bridge has nothing to send.
let heartbeat = null;
function startHeartbeat() {
  if (heartbeat) return;
  heartbeat = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => void 0);
    } catch (e) {
      heartbeat = null;
    }
  }, 20000);
}

function wake() {
  startHeartbeat();
  pollLoop();
}

// MV3 suspends the worker after a short idle period; these events bring it back.
// 0.5 minutes is below Chromium's floor, so create() throws and nothing ever wakes the
// worker once Dia suspends it. One minute is the minimum that actually fires.
chrome.alarms.create('keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'keepalive') wake(); });
if (chrome.action && chrome.action.onClicked) chrome.action.onClicked.addListener(() => wake());
chrome.runtime.onMessage.addListener((m, s, reply) => { wake(); reply({ ok: true }); return true; });
chrome.tabs.onActivated.addListener(() => wake());
chrome.tabs.onUpdated.addListener(() => wake());
chrome.windows.onFocusChanged.addListener(() => wake());
chrome.runtime.onStartup.addListener(() => wake());
chrome.runtime.onInstalled.addListener(() => wake());

wake();
