'use strict';

const vscode = acquireVsCodeApi();
const chat = document.getElementById('chat');
const input = document.getElementById('input');
const send = document.getElementById('send');
const stop = document.getElementById('stop');
const state = document.getElementById('state');
const dot = document.getElementById('dot');
const activity = document.getElementById('activity');
const activityText = document.getElementById('activityText');
const activityTime = document.getElementById('activityTime');
let activityStartedAt = 0;
let activityTimer;

function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds)) return '';
  if (milliseconds < 60000) return `${(milliseconds / 1000).toFixed(1)}s`;
  const minutes = Math.floor(milliseconds / 60000);
  return `${minutes}m ${((milliseconds % 60000) / 1000).toFixed(0)}s`;
}

function setBusy(message) {
  send.disabled = message.value;
  stop.disabled = !message.value;
  clearInterval(activityTimer);
  if (!message.value) { activity.style.display = 'none'; return; }
  activityStartedAt = message.startedAt || Date.now();
  activityText.textContent = 'Preparing request…';
  aiSwitch.disabled = message.value;
  cloudButton.disabled = message.value;
  activity.style.display = 'block';
  const tick = () => { activityTime.textContent = formatDuration(Date.now() - activityStartedAt); };
  tick();
  activityTimer = setInterval(tick, 100);
}

function add(className, text, copyable = false) {
  const element = document.createElement('div');
  element.className = `msg ${className}`;
  const content = document.createElement('div');
  content.textContent = text;
  element.appendChild(content);
  if (copyable) {
    const copy = document.createElement('button');
    copy.className = 'copy-message';
    copy.textContent = 'Copy';
    copy.title = 'Copy message to clipboard';
    copy.addEventListener('click', () => {
      vscode.postMessage({ type: 'copy', text });
      copy.textContent = 'Copied';
      setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
    });
    element.appendChild(copy);
  }
  chat.appendChild(element);
  chat.scrollTop = chat.scrollHeight;
}

function addChange(change) {
  const card = document.createElement('section');
  card.className = 'change';
  const heading = document.createElement('div');
  heading.className = 'change-head';
  heading.textContent = change.kind === 'created' ? 'Created file' : change.kind === 'removed' ? 'Removed file' : 'Edited file';
  const file = document.createElement('span');
  file.className = 'change-path';
  file.textContent = change.path;
  heading.appendChild(file);

  const stats = document.createElement('div');
  stats.className = 'change-stats';
  const added = document.createElement('span');
  added.className = 'plus';
  added.textContent = `+${change.added}`;
  const removed = document.createElement('span');
  removed.className = 'minus';
  removed.textContent = ` −${change.removed}`;
  stats.append(added, removed);

  const preview = document.createElement('pre');
  preview.className = 'diff-preview';
  preview.textContent = change.preview;
  const open = document.createElement('button');
  open.textContent = 'Open full diff';
  open.addEventListener('click', () => vscode.postMessage({ type: 'openDiff', id: change.id }));
  const copy = document.createElement('button');
  copy.className = 'copy-message';
  copy.textContent = 'Copy';
  copy.title = 'Copy this complete change record';
  copy.addEventListener('click', () => {
    const text = `${heading.firstChild.textContent}\n${change.path}\n+${change.added} −${change.removed}\n${change.preview}`;
    vscode.postMessage({ type: 'copy', text });
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
  });
  card.append(heading, stats, preview, open, copy);
  chat.appendChild(card);
  chat.scrollTop = chat.scrollHeight;
}

send.addEventListener('click', () => {
  if (!input.value.trim()) return;
  vscode.postMessage({ type: 'send', text: input.value });
  input.value = '';
});
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    send.click();
  }
});
document.getElementById('clear').addEventListener('click', () => vscode.postMessage({ type: 'clear' }));
document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
document.getElementById('homepage').addEventListener('click', () => vscode.postMessage({ type: 'openHomepage' }));
document.getElementById('skills').addEventListener('click', () => vscode.postMessage({ type: 'manageSkills' }));
document.getElementById('database').addEventListener('click', () => vscode.postMessage({ type: 'loadDatabase' }));
stop.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

const aiSwitch = document.createElement('select');
aiSwitch.className = 'ai-source-select';
aiSwitch.setAttribute('aria-label', 'AI model source');
aiSwitch.title = 'Choose Local or a saved Cloud AI service';
aiSwitch.style.maxWidth = '115px';
const cloudButton = document.createElement('button');
cloudButton.className = 'header-button';
cloudButton.textContent = '⚙';
cloudButton.title = 'Configure cloud AI services';
cloudButton.setAttribute('aria-label', cloudButton.title);
const toolbar = document.querySelector('header');
toolbar.style.flexWrap = 'wrap';
document.getElementById('refresh').before(aiSwitch, cloudButton);

const cloudDialog = document.createElement('dialog');
cloudDialog.innerHTML = `<form class="form-grid">
  <h2 class="wide">Cloud AI services</h2>
  <label class="wide">Saved service <select name="id"></select></label>
  <label class="wide custom-cloud-field">Service name <input name="name" required></label>
  <label class="wide custom-cloud-field">API base URL <input name="baseUrl" type="url" required placeholder="https://provider.example/v1"></label>
  <label class="wide custom-cloud-field">Model <input name="model" required></label>
  <label class="wide pwa-cloud-model" hidden>Chat model <select name="pwaModel"></select></label>
  <label class="wide">API key <input name="apiKey" type="password" autocomplete="off"></label>
  <small class="wide pwa-cloud-help" hidden>Get an API key from <a href="https://licence.pwaapps.com/" data-external>licence.pwaapps.com</a> to buy the service.</small>
  <small class="wide custom-cloud-help">Leave the key blank to keep it for the same URL or to use a service without authentication. Cloud mode sends conversation history and relevant workspace context to the selected service.</small>
  <div class="wide form-status" role="status"></div>
  <div class="wide dialog-actions">
    <button type="button" class="secondary" data-close>Close</button>
    <button type="button" class="secondary" data-remove>Remove</button>
    <button type="submit">Save</button>
  </div>
</form>`;
document.body.append(cloudDialog);
const cloudForm = cloudDialog.querySelector('form');
const cloudList = cloudForm.elements.namedItem('id');
const cloudStatus = cloudDialog.querySelector('[role=status]');
const removeCloud = cloudDialog.querySelector('[data-remove]');
let cloudProviders = [];
let selectedAi = '';

function fillCloudForm() {
  const provider = cloudProviders.find(item => item.id === cloudList.value);
  const isPwaCloud = provider?.preset === 'pwaapps';
  for (const field of ['name', 'baseUrl', 'model']) cloudForm.elements.namedItem(field).value = provider?.[field] || '';
  const pwaModelField = cloudForm.elements.namedItem('pwaModel');
  const pwaModels = Array.isArray(provider?.models) ? provider.models : [];
  pwaModelField.replaceChildren(...pwaModels.map(model => new Option(model, model)));
  pwaModelField.value = pwaModels.includes(provider?.model) ? provider.model : (pwaModels[0] || '');
  document.querySelectorAll('.custom-cloud-field').forEach(element => { element.hidden = isPwaCloud; });
  cloudDialog.querySelector('.pwa-cloud-model').hidden = !isPwaCloud || !pwaModels.length;
  cloudDialog.querySelector('.custom-cloud-help').hidden = isPwaCloud;
  cloudDialog.querySelector('.pwa-cloud-help').hidden = !isPwaCloud;
  for (const field of ['name', 'baseUrl', 'model']) cloudForm.elements.namedItem(field).required = !isPwaCloud;
  cloudForm.elements.namedItem('apiKey').value = '';
  removeCloud.disabled = !provider || isPwaCloud;
}

cloudButton.addEventListener('click', () => vscode.postMessage({ type: 'cloudSettings' }));
aiSwitch.addEventListener('change', () => {
  if (aiSwitch.value === 'configure') {
    aiSwitch.value = selectedAi;
    vscode.postMessage({ type: 'cloudSettings' });
  } else {
    vscode.postMessage({ type: 'selectAi', id: aiSwitch.value });
  }
});
cloudList.addEventListener('change', () => { cloudStatus.textContent = ''; fillCloudForm(); });
cloudDialog.querySelector('[data-close]').addEventListener('click', () => cloudDialog.close());
cloudDialog.querySelector('[data-external]').addEventListener('click', event => {
  event.preventDefault();
  vscode.postMessage({ type: 'openExternal', url: event.currentTarget.href });
});
cloudDialog.addEventListener('close', () => { cloudForm.elements.namedItem('apiKey').value = ''; });
removeCloud.addEventListener('click', () => vscode.postMessage({ type: 'removeCloud', id: cloudList.value }));
cloudForm.addEventListener('submit', event => {
  event.preventDefault();
  cloudStatus.textContent = 'Saving…';
  const value = Object.fromEntries(new FormData(cloudForm));
  const provider = cloudProviders.find(item => item.id === value.id);
  if (provider?.preset === 'pwaapps') value.model = value.pwaModel || provider.model || '';
  vscode.postMessage({ type: 'saveCloud', ...value });
  cloudForm.elements.namedItem('apiKey').value = '';
});

const databaseDialog = document.getElementById('databaseDialog');
const databaseForm = document.getElementById('databaseForm');
const databaseType = document.getElementById('databaseType');
const databaseAuth = document.getElementById('databaseAuth');
const databaseStatus = document.getElementById('databaseStatus');

function updateDatabaseFields() {
  const sqlite = databaseType.value === 'sqlite';
  document.querySelectorAll('.server-field').forEach(element => { element.hidden = sqlite; });
  document.getElementById('sqliteField').hidden = !sqlite;
  const integrated = databaseType.value === 'mssql';
  [...databaseAuth.options].forEach(option => { option.hidden = option.value === 'integrated' && !integrated; });
  if (!integrated && databaseAuth.value === 'integrated') databaseAuth.value = 'password';
  document.getElementById('credentials').hidden = sqlite || databaseAuth.value === 'integrated';
  document.getElementById('databasePort').placeholder = ({ mariadb: '3306', mysql: '3306', mssql: '1433', postgresql: '5432' })[databaseType.value] || '';
}

databaseType.addEventListener('change', updateDatabaseFields);
databaseAuth.addEventListener('change', updateDatabaseFields);
document.getElementById('databaseCancel').addEventListener('click', () => databaseDialog.close());
document.getElementById('databaseTest').addEventListener('click', () => submitDatabase(true));
databaseForm.addEventListener('submit', event => { event.preventDefault(); submitDatabase(false); });

function submitDatabase(test) {
  databaseStatus.textContent = test ? 'Testing connection…' : 'Saving…';
  vscode.postMessage({ type: test ? 'testDatabase' : 'saveDatabase', value: Object.fromEntries(new FormData(databaseForm).entries()) });
}

function renderMessage(message) {
  if (message.type === 'cloudSettings') {
    cloudProviders = message.providers;
    selectedAi = message.active;
    aiSwitch.replaceChildren(new Option('Local', ''), ...cloudProviders.map(item => new Option(`Cloud: ${item.name}`, item.id)), new Option('Configure Cloud…', 'configure'));
    aiSwitch.value = selectedAi;
    const editing = message.open ? selectedAi : cloudList.value;
    cloudList.replaceChildren(new Option('Add a service', ''), ...cloudProviders.map(item => new Option(item.name, item.id)));
    cloudList.value = cloudProviders.some(item => item.id === editing) ? editing : '';
    fillCloudForm();
    if (message.open && !cloudDialog.open) {
      cloudStatus.textContent = '';
      cloudDialog.showModal();
    }
  }
  if (message.type === 'cloudResult') cloudStatus.textContent = message.text;
  if (message.type === 'user') add('user', message.text);
  if (message.type === 'assistant') {
    const sources = message.sources?.length ? `\n\nSources: ${message.sources.map(source => source.source).join(', ')}` : '';
    const duration = message.durationMs ? `\n\nCompleted in ${formatDuration(message.durationMs)}` : '';
    add('assistant', message.text + sources + duration, true);
  }
  if (message.type === 'tool') add('tool', `Tool: ${message.text}`);
  if (message.type === 'change') addChange(message.change);
  if (message.type === 'error') add('error', message.text);
  if (message.type === 'cleared') chat.innerHTML = '';
  if (message.type === 'busy') setBusy(message);
  if (message.type === 'phase') activityText.textContent = message.text;
  if (message.type === 'databaseConfig') {
    databaseForm.reset();
    for (const [key, value] of Object.entries(message.value || {})) {
      const field = databaseForm.elements.namedItem(key);
      if (field && value != null) field.value = value;
    }
    databaseStatus.textContent = '';
    databaseStatus.className = 'form-status';
    updateDatabaseFields();
    databaseDialog.showModal();
  }
  if (message.type === 'databaseResult') {
    databaseStatus.textContent = message.text;
    databaseStatus.className = message.ok ? 'form-status success' : 'form-status error';
    if (message.saved && message.ok) setTimeout(() => databaseDialog.close(), 700);
  }
  if (message.type === 'status') {
    const ready = message.value.ready;
    dot.className = `dot ${ready ? 'ok' : ''}`;
    state.textContent = message.value.label || (message.value.starting
      ? 'Starting local model…'
      : ready
        ? 'Model ready'
        : (message.value.error || 'Model loading…'));
  }
}

window.addEventListener('message', ({ data: message }) => {
  if (message.type === 'restore') {
    chat.innerHTML = '';
    for (const event of message.events || []) renderMessage(event);
    return;
  }
  renderMessage(message);
});

vscode.postMessage({ type: 'ready' });
