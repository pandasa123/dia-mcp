// Dia Live Bridge — command channel.
// The extension long-polls the local bridge for commands and executes them against a
// live Dia tab through chrome.debugger (CDP 1.3). No launch flag, no restart.
//
// Commands: status, set_status, list_tabs, attach, detach, create_tab, close_tab, activate_tab,
//           eval, cdp, navigate, snapshot, click, click_text, fill, network, body,
//           console, shot, dialog, last_dialog, reload_extension. Tab commands take cmd.tabId and
//           cmd.visible (make the tab active in its window while the command runs; skipped
//           for tabs in the shared agent tab group, which run hidden).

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
  // Keeps a hidden tab behaving as focused, so agent-group tabs work without activating.
  try { await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (e) {}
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
      refreshTitle();
    } else if (method === 'Page.javascriptDialogClosed') {
      s.dialog = null;
      refreshTitle();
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
  if (tabState.delete(tabId)) refreshTitle();
  sessions.delete(tabId);
  if (lastTabId === tabId) lastTabId = null;
});

// ---------- shared agent tab group ----------
// Every thread's new pages go into one collapsed tab group in the user's window, the
// way Muse does it, instead of a separate window. The tabs stay inactive: with the
// debugger attached and focus emulation on, Dia keeps them running while hidden.
// The group id lives in storage.session so a restarted worker finds the same group.
const GROUP_TITLE = 'Agents';
const GROUP_COLOR = 'purple';
const GROUP_RE = /^(?:\S+ )?Agents(?: · \d+)?$/u; // any title this extension sets
let agentGroupId = null;

// Dia refuses tab edits while the user drags a tab; retry briefly, like Muse does.
const BUSY = /user may be dragging a tab|tabs cannot be edited right now/i;
async function retryBusy(fn) {
  for (const ms of [100, 200, 400, 800, 1600]) {
    try { return await fn(); } catch (e) {
      if (!BUSY.test(String(e && e.message))) throw e;
      await new Promise((r) => setTimeout(r, ms));
    }
  }
  return fn();
}

async function getAgentGroup() {
  if (agentGroupId == null) {
    try { agentGroupId = (await chrome.storage.session.get('agentGroupId')).agentGroupId ?? null; } catch (e) {}
  }
  if (agentGroupId != null) {
    try { return await chrome.tabGroups.get(agentGroupId); } catch (e) { await setAgentGroup(null); }
  }
  // A reloaded extension loses storage.session; find our group again by its title.
  const ours = (await chrome.tabGroups.query({}).catch(() => [])).filter((g) => GROUP_RE.test(g.title || ''));
  const found = ours[0];
  if (!found) return null;
  await setAgentGroup(found.id);
  // More than one (an older reload): fold the rest into this one.
  for (const g of ours.slice(1)) {
    const ids = (await chrome.tabs.query({ groupId: g.id })).map((t) => t.id);
    if (ids.length) await retryBusy(() => chrome.tabs.group({ tabIds: ids, groupId: found.id })).catch(() => {});
  }
  if (ours.length > 1) refreshTitle();
  return found;
}

async function setAgentGroup(id) {
  agentGroupId = id;
  try { await chrome.storage.session.set({ agentGroupId: id }); } catch (e) {}
}

chrome.tabGroups.onRemoved.addListener((g) => { if (g.id === agentGroupId) setAgentGroup(null); });

async function isAgentTab(tab) {
  if (tab.groupId == null || tab.groupId < 0) return false;
  const g = await getAgentGroup();
  return g != null && g.id === tab.groupId;
}

// Two threads opening their first page at once must not each create a group.
let agentLock = Promise.resolve();
function createAgentTab(url) {
  const next = agentLock.then(() => createAgentTabNow(url));
  agentLock = next.catch(() => {});
  return next;
}

async function createAgentTabNow(url) {
  const group = await getAgentGroup();
  let windowId = group?.windowId;
  if (windowId == null) {
    const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    windowId = w?.id;
  }
  let tab;
  if (windowId == null) {
    // No normal window open at all: make one, unfocused, and group its tab.
    const w = await chrome.windows.create({ url, focused: false });
    tab = w.tabs[0];
  } else {
    tab = await retryBusy(() => chrome.tabs.create({ windowId, url, active: false }));
    if (tab.windowId !== windowId) {
      // Dia can ignore windowId; move the tab next to its group.
      const moved = await retryBusy(() => chrome.tabs.move(tab.id, { windowId, index: -1 }));
      tab = Array.isArray(moved) ? moved[0] : moved;
    }
  }
  const gid = group
    ? await retryBusy(() => chrome.tabs.group({ tabIds: [tab.id], groupId: group.id }))
    : await retryBusy(() => chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } }));
  const s = stateOf(tab.id);
  s.lastActive = s.changed = Date.now();
  setTimeout(refreshTitle, ACTIVE_MS + 50);
  if (!group) {
    await setAgentGroup(gid);
    await retryBusy(() => chrome.tabGroups.update(gid, {
      title: `${STATUS_EMOJI.working} ${GROUP_TITLE}`, color: GROUP_COLOR, collapsed: true,
    }));
  } else {
    refreshTitle(); // tab count changed
  }
  try { await chrome.tabs.update(tab.id, { autoDiscardable: false }); } catch (e) {}
  return { tabId: tab.id, url: tab.url || tab.pendingUrl || url, title: tab.title || '', windowId: tab.windowId, groupId: gid };
}

// ---------- group title shows status ----------
// Like Muse: "<emoji> Agents · <tabs>". Dialogs and agent calls are seen here; finished,
// failed and stopped only come from the agent, through set_status (dia_set_status).
const STATUS_EMOJI = { working: '✨', waiting: '💡', completed: '✅', failed: '❕', stopped: '⏹️' };
const REPORTED = new Set(['working', 'waiting', 'completed', 'failed', 'stopped']);
const ACTIVE_MS = 60000;   // a tab counts as working this long after its last call
const TITLE_MIN_MS = 1000; // at most one title change a second, so it never flickers
const tabState = new Map(); // tabId -> { reported, busy, lastActive, changed }

function stateOf(tabId) {
  let s = tabState.get(tabId);
  if (!s) { s = { reported: null, busy: 0, lastActive: 0, changed: 0 }; tabState.set(tabId, s); }
  return s;
}

function tabStatus(tabId, now) {
  if (sessions.get(tabId)?.dialog) return 'waiting';
  const s = tabState.get(tabId);
  if (!s) return null;
  if (s.reported) return s.reported;
  if (s.busy > 0 || now - s.lastActive < ACTIVE_MS) return 'working';
  return null;
}

function beginActivity(tabId) {
  const s = stateOf(tabId);
  s.busy += 1;
  s.reported = null; // a new call means the agent is at work again
  s.lastActive = s.changed = Date.now();
  refreshTitle();
}

function endActivity(tabId) {
  const s = stateOf(tabId);
  s.busy = Math.max(0, s.busy - 1);
  s.lastActive = Date.now();
  setTimeout(refreshTitle, ACTIVE_MS + 50); // drop the working emoji once the tab goes quiet
}

function setStatus(tabIds, state) {
  if (state !== 'idle' && !REPORTED.has(state)) throw new Error('unknown status: ' + state);
  for (const id of tabIds) {
    const s = stateOf(Number(id));
    s.reported = state === 'idle' ? null : state;
    if (state === 'idle') s.lastActive = 0;
    s.changed = Date.now();
  }
  refreshTitle();
  return { tabIds, state };
}

let titleTimer = null;
let lastTitleAt = 0;
function refreshTitle() {
  if (titleTimer) return;
  const wait = Math.max(0, lastTitleAt + TITLE_MIN_MS - Date.now());
  titleTimer = setTimeout(() => {
    titleTimer = null;
    applyTitle().catch(() => {});
  }, wait);
}

async function groupTitle(group) {
  const tabs = await chrome.tabs.query({ groupId: group.id });
  const now = Date.now();
  const st = tabs.map((t) => ({ status: tabStatus(t.id, now), changed: tabState.get(t.id)?.changed || 0 }));
  let status = null;
  if (st.some((x) => x.status === 'waiting')) status = 'waiting';      // needs you wins
  else if (st.some((x) => x.status === 'working')) status = 'working';
  else status = st.filter((x) => x.status).sort((a, b) => b.changed - a.changed)[0]?.status ?? null;
  const count = tabs.length > 1 ? ` · ${tabs.length}` : '';
  return `${status ? STATUS_EMOJI[status] + ' ' : ''}${GROUP_TITLE}${count}`;
}

async function applyTitle() {
  const group = await getAgentGroup();
  if (!group) return;
  const title = await groupTitle(group);
  lastTitleAt = Date.now();
  if (title !== group.title) await retryBusy(() => chrome.tabGroups.update(group.id, { title }));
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
  // Agent-group tabs run hidden (focus emulation), so the user's tab never switches.
  if (await isAgentTab(tab)) return fn();
  return chain(windowChains, tab.windowId, async () => {
    if (!tab.active) {
      await chrome.tabs.update(tabId, { active: true });
      // Dia can drop the debugger when a tab changes state; re-take it if so.
      if (!sessions.has(tabId)) await attach(tabId);
    }
    return fn();
  });
}

const TAB_FREE = new Set(['reload_extension', 'status', 'set_status', 'list_tabs', 'create_tab', 'close_tab', 'activate_tab', 'detach', 'attach']);

function dispatch(cmd) {
  if (TAB_FREE.has(cmd.type)) return run(cmd, null);
  const tabId = tabOf(cmd);
  return chain(tabChains, tabId, async () => {
    beginActivity(tabId);
    try {
      return await (cmd.visible ? withVisibleTab(tabId, () => run(cmd, tabId)) : run(cmd, tabId));
    } finally {
      endActivity(tabId);
    }
  });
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
        agentGroupId: (await getAgentGroup())?.id ?? null,
        agentGroupTitle: (await getAgentGroup())?.title ?? null,
        agentGroupTabs: agentGroupId == null ? [] : (await chrome.tabs.query({ groupId: agentGroupId }))
          .map((t) => ({ tabId: t.id, url: (t.url || t.pendingUrl || '').slice(0, 80), status: tabStatus(t.id, Date.now()) })),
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

    case 'set_status':
      return setStatus(cmd.tabIds || [], cmd.state);

    case 'close_tab': {
      // Chrome removes the group by itself once its last tab closes.
      await retryBusy(() => chrome.tabs.remove(cmd.tabId));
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
      refreshTitle();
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
const seen = new Set();  // recent command ids, so a resend never runs twice

async function pollLoop() {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      let cmd = null;
      try {
        const res = await fetch(BRIDGE + '/cmd?ack=1', { cache: 'no-store' });
        if (res.status === 200) cmd = await res.json();
        else await new Promise((r) => setTimeout(r, 500));
      } catch (e) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (!cmd || !cmd.id) continue;
      // Confirm receipt at once: the bridge resends anything unconfirmed, because a
      // poll left open by a reloaded or suspended worker silently eats its command.
      post('/ack', { id: cmd.id });
      if (seen.has(cmd.id)) continue; // a resend of something already running here
      seen.add(cmd.id);
      if (seen.size > 500) seen.delete(seen.values().next().value);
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
refreshTitle();
