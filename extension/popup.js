// Autofill uses a profile the user saves themselves (chrome.storage.local, key
// xdp.autofillProfile = {fields: [{selector, value, action}]}). Nothing is shipped.
const AUTOFILL_KEY = 'xdp.autofillProfile';
const AUTOFILL_EXAMPLE = {
  fields: [
    { selector: 'input[name="firstName"]', value: 'Ada', action: 'type' },
    { selector: 'input[type="email"]', value: 'ada@example.com', action: 'type' }
  ]
};

function loadAutofillProfile(cb) {
  chrome.storage.local.get([AUTOFILL_KEY], (r) => {
    const p = r && r[AUTOFILL_KEY];
    cb(p && Array.isArray(p.fields) && p.fields.length ? p : null);
  });
}

function openProfileEditor(current) {
  showCodeDrawer('Autofill profile (JSON). Edit, then click Save profile:', JSON.stringify(current || AUTOFILL_EXAMPLE, null, 2), true);
}

let isRecordingPlaywright = false;

function showToast(message, duration = 3000) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.style.display = 'block';
  setTimeout(() => {
    toast.style.display = 'none';
  }, duration);
}

function showCodeDrawer(title, content, editable = false) {
  const drawer = document.getElementById('codeDrawer');
  const drawerTitle = document.getElementById('drawerTitle');
  const textarea = document.getElementById('drawerText');
  const saveBtn = document.getElementById('saveProfileBtn');
  textarea.readOnly = !editable;
  if (saveBtn) saveBtn.style.display = editable ? 'inline-block' : 'none';
  drawerTitle.textContent = title;
  textarea.value = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  drawer.style.display = 'block';
}

function getActiveTab(callback) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs && tabs[0]) callback(tabs[0]);
  });
}

function updateStats() {
  chrome.runtime.sendMessage({ action: 'GET_STATS' }, (response) => {
    if (chrome.runtime.lastError || !response) return;

    const { isConnected, totalNetwork, totalConsole } = response;
    const statusIndicator = document.getElementById('statusIndicator');
    const statusText = document.getElementById('statusText');
    const reconnectBtn = document.getElementById('reconnectBtn');
    const networkCount = document.getElementById('networkCount');
    const consoleCount = document.getElementById('consoleCount');

    if (isConnected) {
      statusIndicator.style.display = 'flex';
      reconnectBtn.style.display = 'none';
      statusIndicator.className = 'status-badge';
      statusText.textContent = 'Connected';
    } else {
      statusIndicator.style.display = 'none';
      reconnectBtn.style.display = 'block';
    }

    networkCount.textContent = totalNetwork || 0;
    consoleCount.textContent = totalConsole || 0;
  });
}

document.addEventListener('DOMContentLoaded', () => {
  updateStats();
  setInterval(updateStats, 1000);

  // Check Playwright recording status on active tab
  getActiveTab((tab) => {
    chrome.tabs.sendMessage(tab.id, { action: 'RECORD_FLOW', subAction: 'status' }, (res) => {
      if (res && res.result && res.result.recording) {
        isRecordingPlaywright = true;
        updateRecordingBtnUI();
      }
    });
  });

  function updateRecordingBtnUI() {
    const btn = document.getElementById('recordPlaywrightBtn');
    const text = document.getElementById('recordBtnText');
    const badge = document.getElementById('recordBadge');

    if (isRecordingPlaywright) {
      btn.classList.add('recording');
      text.textContent = '⏹️ Stop & Copy Test';
      badge.textContent = 'Recording';
    } else {
      btn.classList.remove('recording');
      text.textContent = '⏺️ Record Playwright Test';
      badge.textContent = 'Start';
    }
  }

  // 0. Stop Browser Automation Button
  const stopAllBtn = document.getElementById('stopAllBtn');
  if (stopAllBtn) {
    // Stop/resume go to the background, which holds the real flag and tells every tab.
    const label = document.getElementById('stopBtnText');
    const render = (state) => {
      stopAllBtn.dataset.stopped = state && state.stopped ? '1' : '';
      if (label) label.textContent = state && state.stopped ? 'Resume Browser Automation' : 'Stop Browser Automation';
    };
    chrome.runtime.sendMessage({ type: 'XDP_GET_STATE' }, (state) => {
      void chrome.runtime.lastError;
      render(state);
      const ps = document.getElementById('policyState');
      if (ps && state && state.policy) {
        ps.textContent = state.policy.error ? 'policy error' : state.policy.managed ? 'Managed by your organization' : state.policy.layers ? 'Policy on' : '';
        if (state.policy.error) ps.title = state.policy.error;
      }
      if (label && state && state.stopped && state.agentCanResume === false) label.title = 'Your organization requires you to resume automation here.';
      const dnd = document.getElementById('dndToggle');
      const lbl = document.getElementById('dndState');
      if (dnd && state && typeof state.doNotDisturb === 'boolean') {
        dnd.checked = state.doNotDisturb;
        dnd.disabled = false;
        if (lbl) lbl.textContent = dnd.checked ? 'ON' : 'OFF';
      } else if (lbl) {
        lbl.textContent = 'unknown (reload the extension)';
      }
    });
    const usBtn = document.getElementById('userScriptsBtn');
    const usState = document.getElementById('userScriptsState');
    const renderUs = () => chrome.permissions.contains({ permissions: ['userScripts'] }, (has) => {
      void chrome.runtime.lastError;
      chrome.runtime.sendMessage({ type: 'XDP_GET_STATE' }, (st) => {
        void chrome.runtime.lastError;
        if (!usState) return;
        if (st && st.userScripts) usState.textContent = 'ON';
        else usState.textContent = has ? 'Turn on "Allow user scripts"' : 'Enable';
      });
    });
    renderUs();
    if (usBtn) {
      usBtn.addEventListener('click', () => {
        // The permission is in the manifest; Chrome still needs the per-extension
        // "Allow user scripts" switch, which only the user can turn on.
        showToast('Switch on "Allow user scripts" on the page that opens.');
        chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
      });
    }
    const dndToggle = document.getElementById('dndToggle');
    if (dndToggle) {
      dndToggle.addEventListener('change', () => {
        const lbl = document.getElementById('dndState');
        if (lbl) lbl.textContent = dndToggle.checked ? 'ON' : 'OFF';
        chrome.runtime.sendMessage({ type: 'XDP_SET_DND', value: dndToggle.checked }, () => {
          void chrome.runtime.lastError;
          showToast(dndToggle.checked ? 'Do not disturb is on: agents stay out of your tab and never take focus.' : 'Do not disturb is off: agents may bring tabs to front (focusTab).');
        });
      });
    }
    stopAllBtn.addEventListener('click', () => {
      const resume = stopAllBtn.dataset.stopped === '1';
      chrome.runtime.sendMessage({ type: resume ? 'XDP_RESUME' : 'XDP_STOP' }, (res) => {
        if (chrome.runtime.lastError || !res) {
          showToast('Could not reach the extension background. Reload the extension.');
          return;
        }
        render({ stopped: !resume });
        showToast(resume ? 'Automation resumed.' : 'Automation stopped in every tab. Agents get AUTOMATION_STOPPED until you resume.');
      });
    });
  }

  // 1. 1-Click Profile Autofill
  document.getElementById('autofillBtn').addEventListener('click', () => {
    loadAutofillProfile((profile) => {
      if (!profile) {
        showToast('No autofill profile saved yet. Add yours, then click Save profile.');
        openProfileEditor(null);
        return;
      }
      getActiveTab((tab) => {
      chrome.tabs.sendMessage(tab.id, { action: 'BATCH_FILL_FORM', actions: profile.fields }, (response) => {
        if (chrome.runtime.lastError) {
          showToast('Error: Make sure page is fully loaded.');
          return;
        }
        if (response && response.result) {
          const { succeeded, total } = response.result;
          showToast(`✔ Autofilled ${succeeded} of ${total} fields`);
        } else if (response && response.error) {
          showToast(`Error: ${response.error}`);
        }
      });
      });
    });
  });

  const editProfileBtn = document.getElementById('editProfileBtn');
  if (editProfileBtn) {
    editProfileBtn.addEventListener('click', () => loadAutofillProfile((p) => openProfileEditor(p)));
  }
  const saveProfileBtn = document.getElementById('saveProfileBtn');
  if (saveProfileBtn) {
    saveProfileBtn.addEventListener('click', () => {
      let parsed;
      try { parsed = JSON.parse(document.getElementById('drawerText').value); } catch (e) {
        showToast('Profile is not valid JSON.');
        return;
      }
      const fields = parsed && Array.isArray(parsed.fields) ? parsed.fields.filter((f) => f && typeof f.selector === 'string') : null;
      if (!fields || !fields.length) {
        showToast('Profile needs {"fields": [{"selector", "value", "action"}]}.');
        return;
      }
      chrome.storage.local.set({ [AUTOFILL_KEY]: { fields } }, () => showToast(`✔ Saved ${fields.length} autofill fields`));
    });
  }

  // 2. Playwright Test Recording Toggle
  document.getElementById('recordPlaywrightBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      if (!isRecordingPlaywright) {
        // Start recording
        chrome.tabs.sendMessage(tab.id, { action: 'RECORD_FLOW', subAction: 'start' }, (res) => {
          isRecordingPlaywright = true;
          updateRecordingBtnUI();
          showToast('⏺️ Recording started! Click around in your tab.');
        });
      } else {
        // Stop recording and compile test
        chrome.tabs.sendMessage(tab.id, { action: 'RECORD_FLOW', subAction: 'stop' }, (res) => {
          isRecordingPlaywright = false;
          updateRecordingBtnUI();
          if (res && res.result) {
            const script = res.result.testScript || res.result;
            navigator.clipboard.writeText(script).then(() => {
              showToast('✔ Playwright test copied to clipboard!');
            });
            showCodeDrawer('Playwright Test Script (.spec.ts):', script);
          }
        });
      }
    });
  });

  // 3. Scrape Table / Grid to JSON
  document.getElementById('scrapeTableBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      chrome.tabs.sendMessage(tab.id, { action: 'EXTRACT_STRUCTURED_DATA', type: 'auto' }, (res) => {
        if (chrome.runtime.lastError || !res) {
          showToast('No table or structured data found on page.');
          return;
        }
        if (res.result && res.result.data) {
          const jsonStr = JSON.stringify(res.result.data, null, 2);
          navigator.clipboard.writeText(jsonStr).then(() => {
            showToast(`✔ Scraped ${res.result.count} rows & copied to clipboard!`);
          });
          showCodeDrawer(`Scraped Structured Data (${res.result.count} items):`, jsonStr);
        } else {
          showToast('Could not find structured table or card list.');
        }
      });
    });
  });

  // 4. Toggle Layout Debugger
  document.getElementById('toggleLayoutBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      chrome.tabs.sendMessage(tab.id, { action: 'TOGGLE_LAYOUT_DEBUG' }, (res) => {
        if (res && res.result) {
          showToast('✔ ' + res.result);
        }
      });
    });
  });

  // 5. Inspect Element for AI
  document.getElementById('selectElementBtn').addEventListener('click', () => {
    getActiveTab((tab) => {
      chrome.runtime.sendMessage({ action: 'START_SELECTION', tabId: tab.id }, () => {
        window.close();
      });
    });
  });

  // Drawer Actions
  document.getElementById('copyDrawerBtn').addEventListener('click', () => {
    const text = document.getElementById('drawerText').value;
    navigator.clipboard.writeText(text).then(() => {
      showToast('✔ Copied to clipboard!');
    });
  });

  document.getElementById('closeDrawerBtn').addEventListener('click', () => {
    document.getElementById('codeDrawer').style.display = 'none';
  });

  // Utilities
  document.getElementById('refreshBtn').addEventListener('click', (e) => {
    e.preventDefault();
    updateStats();
    showToast('Stats refreshed.');
  });

  document.getElementById('reconnectBtn').addEventListener('click', () => {
    const btn = document.getElementById('reconnectBtn');
    btn.textContent = 'Connecting...';
    chrome.runtime.sendMessage({ action: 'RECONNECT' }, () => {
      setTimeout(() => {
        btn.textContent = 'Connect Again';
        updateStats();
      }, 500);
    });
  });

  document.getElementById('manageExtensionBtn').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
  });

  // Audit export: saved from the popup page itself, so no downloads permission is needed.
  const exportAuditBtn = document.getElementById('exportAuditBtn');
  if (exportAuditBtn) {
    exportAuditBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'XDP_EXPORT_AUDIT' }, (res) => {
        void chrome.runtime.lastError;
        if (!res || res.error || !res.jsonl) { showToast(res && res.error ? 'Export failed: ' + res.error : 'No audit records yet'); return; }
        const blob = new Blob([res.jsonl], { type: 'application/x-ndjson' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `xtradevpilot-audit-${new Date().toISOString().slice(0, 10)}.jsonl`;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        showToast(`Exported ${res.lastSeq} audit records`);
      });
    });
  }
});
