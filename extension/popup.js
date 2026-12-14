// Autofill uses a profile the user saves themselves (chrome.storage.local, key
// xdp.autofillProfile = {fields: [{selector, value, action}]}). Nothing is shipped.
const AUTOFILL_KEY = 'xdp.autofillProfile';
const TAB_KEY = 'xdp.popupTab';
const AUTOFILL_EXAMPLE = {
  fields: [
    { selector: 'input[name="firstName"]', value: 'Ada', action: 'type' },
    { selector: 'input[type="email"]', value: 'ada@example.com', action: 'type' }
  ]
};

const $ = (id) => document.getElementById(id);
let isRecordingPlaywright = false;
let toastTimer = null;
let drawerOpener = null;

function loadAutofillProfile(cb) {
  chrome.storage.local.get([AUTOFILL_KEY], (r) => {
    const p = r && r[AUTOFILL_KEY];
    cb(p && Array.isArray(p.fields) && p.fields.length ? p : null);
  });
}

function openProfileEditor(current) {
  showCodeDrawer('Autofill profile (JSON)', JSON.stringify(current || AUTOFILL_EXAMPLE, null, 2), true);
}

function showToast(message, duration = 3000) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), duration);
}

function showCodeDrawer(title, content, editable = false) {
  const textarea = $('drawerText');
  textarea.readOnly = !editable;
  $('saveProfileBtn').classList.toggle('hidden', !editable);
  $('drawerTitle').textContent = title;
  textarea.value = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  if (!$('codeDrawer').classList.contains('open')) drawerOpener = document.activeElement;
  $('codeDrawer').classList.add('open');
  textarea.focus();
  textarea.setSelectionRange(0, 0);
  textarea.scrollTop = 0;
}

function closeCodeDrawer() {
  $('codeDrawer').classList.remove('open');
  if (drawerOpener && document.body.contains(drawerOpener)) drawerOpener.focus();
  drawerOpener = null;
}

// Keeps Tab inside the open sheet (it is a modal dialog).
function trapDrawerFocus(e) {
  if (e.key !== 'Tab' || !$('codeDrawer').classList.contains('open')) return;
  const items = [...$('codeDrawer').querySelectorAll('button, textarea')].filter((el) => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  else if (!$('codeDrawer').contains(document.activeElement)) { e.preventDefault(); first.focus(); }
}

function copyText(text, message) {
  navigator.clipboard.writeText(text).then(() => showToast(message), () => showToast('Copy failed. Select the text and copy it yourself.'));
}

function getActiveTab(callback) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs && tabs[0]) callback(tabs[0]);
  });
}

function selectTab(name) {
  for (const t of ['control', 'tools']) {
    const on = t === name;
    $('tab-' + t).setAttribute('aria-selected', on ? 'true' : 'false');
    $('tab-' + t).tabIndex = on ? 0 : -1;
    $('panel-' + t).classList.toggle('active', on);
  }
  try { localStorage.setItem(TAB_KEY, name); } catch (e) {}
}

function updateStats() {
  chrome.runtime.sendMessage({ action: 'GET_STATS' }, (response) => {
    if (chrome.runtime.lastError || !response) return;
    const { isConnected, totalNetwork, totalConsole } = response;
    $('statusIndicator').className = isConnected ? 'pill ok' : 'pill';
    $('statusText').textContent = isConnected ? 'Connected' : 'Offline';
    $('statusIndicator').title = isConnected ? 'Connected to the local bridge' : 'No bridge running. Start your MCP client or run: npx xtradevpilot';
    $('reconnectBtn').classList.toggle('hidden', !!isConnected);
    $('networkCount').textContent = totalNetwork || 0;
    $('consoleCount').textContent = totalConsole || 0;
  });
}

function renderStop(state) {
  if (!state) {
    $('statusCard').classList.remove('stopped');
    $('automationTitle').textContent = 'State unknown';
    $('automationSub').textContent = 'Could not reach the extension background. Reload the extension.';
    return;
  }
  const stopped = !!(state && state.stopped);
  const btn = $('stopAllBtn');
  btn.dataset.stopped = stopped ? '1' : '';
  btn.classList.toggle('resume', stopped);
  $('statusCard').classList.toggle('stopped', stopped);
  $('stopShape').classList.toggle('hidden', stopped);
  $('playShape').classList.toggle('hidden', !stopped);
  $('stopBtnText').textContent = stopped ? 'Resume browser automation' : 'Stop browser automation';
  $('automationTitle').textContent = stopped ? 'Automation stopped' : 'Agents can run';
  let sub = 'Stop halts every agent action in every tab.';
  if (stopped) {
    sub = state.stopReason ? 'Reason: ' + state.stopReason : 'Agents get AUTOMATION_STOPPED until you resume.';
    if (state.agentCanResume === false) sub += ' Only you can resume.';
  }
  $('automationSub').textContent = sub;
}

function renderPolicy(policy) {
  const ps = $('policyState');
  if (!policy) return;
  ps.className = 'chip';
  ps.title = '';
  if (policy.error) {
    ps.textContent = 'Policy error';
    ps.className = 'chip danger';
    ps.title = policy.error;
  } else if (policy.managed) {
    ps.textContent = 'Managed';
    ps.className = 'chip ok';
    ps.title = 'Managed by your organization';
  } else if (policy.layers) {
    ps.textContent = 'Policy on';
    ps.className = 'chip ok';
  } else {
    ps.textContent = 'No policy';
  }
}

function renderDnd(state) {
  const dnd = $('dndToggle');
  const lbl = $('dndState');
  if (state && typeof state.doNotDisturb === 'boolean') {
    dnd.checked = state.doNotDisturb;
    dnd.disabled = false;
    lbl.textContent = dnd.checked ? 'On: agents stay out of my tab' : 'Off: agents may bring tabs to front';
  } else {
    lbl.textContent = 'Unknown: reload the extension';
  }
}

function renderUserScripts(state) {
  chrome.permissions.contains({ permissions: ['userScripts'] }, (has) => {
    void chrome.runtime.lastError;
    const chip = $('userScriptsState');
    if (state && state.userScripts) {
      chip.textContent = 'On';
      chip.className = 'chip ok';
    } else {
      chip.textContent = has ? 'Allow user scripts' : 'Set up';
      chip.className = 'chip warn';
    }
  });
}

// The bridge and this extension should run the same version.
function renderVersion(state) {
  const el = $('versionWarn');
  if (!el) return;
  let mine = '';
  try { mine = chrome.runtime.getManifest().version; } catch (e) {}
  const theirs = state && state.bridgeVersion;
  const num = (v) => (/^(\d+)\.(\d+)\.(\d+)/.exec(String(v || '')) || []).slice(1).map(Number);
  const a = num(mine), b = num(theirs);
  let cmp = 0;
  if (a.length && b.length) for (let i = 0; i < 3 && !cmp; i++) cmp = a[i] === b[i] ? 0 : (a[i] < b[i] ? -1 : 1);
  if (!cmp) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.textContent = cmp < 0
    ? `The bridge is ${theirs}, this extension is ${mine}. Reload or update the extension.`
    : `This extension is ${mine}, the bridge is ${theirs}. Update the bridge (npm install -g xtradevpilot@latest) and restart your AI app.`;
  el.classList.remove('hidden');
}

function refreshState() {
  chrome.runtime.sendMessage({ type: 'XDP_GET_STATE' }, (state) => {
    if (chrome.runtime.lastError) state = null;
    renderVersion(state);
    renderStop(state);
    renderPolicy(state && state.policy);
    renderDnd(state);
    renderUserScripts(state);
  });
}

function updateRecordingUI() {
  $('recordPlaywrightBtn').classList.toggle('recording', isRecordingPlaywright);
  $('recordBtnText').textContent = isRecordingPlaywright ? 'Stop and copy' : 'Record test';
  $('recordBadge').textContent = isRecordingPlaywright ? 'Recording…' : 'Playwright script';
}

document.addEventListener('DOMContentLoaded', () => {
  try { $('versionText').textContent = 'v' + chrome.runtime.getManifest().version; } catch (e) {}

  let saved = 'control';
  try { saved = localStorage.getItem(TAB_KEY) === 'tools' ? 'tools' : 'control'; } catch (e) {}
  selectTab(saved);
  $('tab-control').addEventListener('click', () => selectTab('control'));
  $('tab-tools').addEventListener('click', () => selectTab('tools'));
  document.querySelector('.tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const next = $('tab-control').getAttribute('aria-selected') === 'true' ? 'tools' : 'control';
    selectTab(next);
    $('tab-' + next).focus();
  });

  updateStats();
  setInterval(updateStats, 1000);
  refreshState();
  // Stop or Do not disturb can change from elsewhere (an agent, another window).
  setInterval(refreshState, 2000);

  getActiveTab((tab) => {
    chrome.tabs.sendMessage(tab.id, { action: 'RECORD_FLOW', subAction: 'status' }, (res) => {
      void chrome.runtime.lastError;
      if (res && res.result && res.result.recording) {
        isRecordingPlaywright = true;
        updateRecordingUI();
      }
    });
  });

  // Stop / resume go to the background, which holds the real flag and tells every tab.
  $('stopAllBtn').addEventListener('click', () => {
    const resume = $('stopAllBtn').dataset.stopped === '1';
    chrome.runtime.sendMessage({ type: resume ? 'XDP_RESUME' : 'XDP_STOP' }, (res) => {
      if (chrome.runtime.lastError || !res) {
        showToast('Could not reach the extension background. Reload the extension.');
        return;
      }
      renderStop({ stopped: !resume });
      refreshState();
      showToast(resume ? 'Automation resumed.' : 'Automation stopped in every tab.');
    });
  });

  $('dndToggle').addEventListener('change', () => {
    const on = $('dndToggle').checked;
    renderDnd({ doNotDisturb: on });
    chrome.runtime.sendMessage({ type: 'XDP_SET_DND', value: on }, () => {
      if (chrome.runtime.lastError) {
        renderDnd({ doNotDisturb: !on });
        showToast('Could not reach the extension background. Reload the extension.');
        return;
      }
      showToast(on ? 'Do not disturb is on: agents never take your focus.' : 'Do not disturb is off: agents may bring tabs to front.');
    });
  });

  // The permission is in the manifest; Chrome still needs the per-extension
  // "Allow user scripts" switch, which only the user can turn on.
  $('userScriptsBtn').addEventListener('click', () => {
    showToast('Switch on "Allow user scripts" on the page that opens.');
    chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
  });

  // Audit export: saved from the popup page itself, so no downloads permission is needed.
  $('exportAuditBtn').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'XDP_EXPORT_AUDIT' }, (res) => {
      void chrome.runtime.lastError;
      if (!res || res.error || !res.jsonl) { showToast(res && res.error ? 'Export failed: ' + res.error : 'No audit records yet.'); return; }
      const blob = new Blob([res.jsonl], { type: 'application/x-ndjson' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `xtradevpilot-audit-${new Date().toISOString().slice(0, 10)}.jsonl`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      showToast(`Exported ${res.lastSeq} audit records.`);
    });
  });

  $('autofillBtn').addEventListener('click', () => {
    loadAutofillProfile((profile) => {
      if (!profile) {
        showToast('No autofill profile yet. Add yours, then click Save profile.');
        openProfileEditor(null);
        return;
      }
      getActiveTab((tab) => {
        chrome.tabs.sendMessage(tab.id, { action: 'BATCH_FILL_FORM', actions: profile.fields }, (response) => {
          if (chrome.runtime.lastError) { showToast('Could not reach the page. Reload it and try again.'); return; }
          if (response && response.result) showToast(`Filled ${response.result.succeeded} of ${response.result.total} fields.`);
          else if (response && response.error) showToast('Error: ' + response.error);
        });
      });
    });
  });

  $('editProfileBtn').addEventListener('click', () => loadAutofillProfile((p) => openProfileEditor(p)));

  $('saveProfileBtn').addEventListener('click', () => {
    let parsed;
    try { parsed = JSON.parse($('drawerText').value); } catch (e) {
      showToast('Profile is not valid JSON.');
      return;
    }
    const fields = parsed && Array.isArray(parsed.fields) ? parsed.fields.filter((f) => f && typeof f.selector === 'string') : null;
    if (!fields || !fields.length) {
      showToast('Profile needs {"fields": [{"selector", "value", "action"}]}.');
      return;
    }
    chrome.storage.local.set({ [AUTOFILL_KEY]: { fields } }, () => showToast(`Saved ${fields.length} autofill fields.`));
  });

  $('recordPlaywrightBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      const subAction = isRecordingPlaywright ? 'stop' : 'start';
      chrome.tabs.sendMessage(tab.id, { action: 'RECORD_FLOW', subAction }, (res) => {
        if (chrome.runtime.lastError) { showToast('Could not reach the page. Reload it and try again.'); return; }
        isRecordingPlaywright = subAction === 'start';
        updateRecordingUI();
        if (subAction === 'start') { showToast('Recording. Click around in your tab, then open this popup to stop.'); return; }
        if (res && res.result) {
          const script = res.result.testScript || res.result;
          const text = typeof script === 'string' ? script : JSON.stringify(script, null, 2);
          copyText(text, 'Playwright test copied to the clipboard.');
          showCodeDrawer('Playwright test (.spec.ts)', text);
        }
      });
    });
  });

  $('scrapeTableBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      chrome.tabs.sendMessage(tab.id, { action: 'EXTRACT_STRUCTURED_DATA', type: 'auto' }, (res) => {
        if (chrome.runtime.lastError || !res) { showToast('No table or structured data found on this page.'); return; }
        if (res.result && res.result.data) {
          const jsonStr = JSON.stringify(res.result.data, null, 2);
          copyText(jsonStr, `Scraped ${res.result.count} rows and copied them.`);
          showCodeDrawer(`Scraped data (${res.result.count} items)`, jsonStr);
        } else {
          showToast('Could not find a table or card list.');
        }
      });
    });
  });

  $('toggleLayoutBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      chrome.tabs.sendMessage(tab.id, { action: 'TOGGLE_LAYOUT_DEBUG' }, (res) => {
        if (chrome.runtime.lastError) { showToast('Could not reach the page. Reload it and try again.'); return; }
        if (res && res.result) showToast(String(res.result));
      });
    });
  });

  $('selectElementBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      chrome.runtime.sendMessage({ action: 'START_SELECTION', tabId: tab.id }, () => {
        void chrome.runtime.lastError;
        window.close();
      });
    });
  });

  $('copyDrawerBtn').addEventListener('click', () => copyText($('drawerText').value, 'Copied to the clipboard.'));
  $('closeDrawerBtn').addEventListener('click', closeCodeDrawer);
  $('codeDrawer').addEventListener('click', (e) => { if (e.target === $('codeDrawer')) closeCodeDrawer(); });
  document.addEventListener('keydown', trapDrawerFocus);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('codeDrawer').classList.contains('open')) { e.preventDefault(); closeCodeDrawer(); } });

  $('refreshBtn').addEventListener('click', () => {
    updateStats();
    refreshState();
    showToast('Refreshed.');
  });

  $('reconnectBtn').addEventListener('click', () => {
    const btn = $('reconnectBtn');
    btn.textContent = 'Connecting…';
    chrome.runtime.sendMessage({ action: 'RECONNECT' }, () => {
      void chrome.runtime.lastError;
      setTimeout(() => { btn.textContent = 'Reconnect'; updateStats(); }, 500);
    });
  });

  $('manageExtensionBtn').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
  });
});
