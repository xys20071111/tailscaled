const MODULE_DIR = '/data/adb/modules/tailscaled';
const SERVICE_COMMAND = `${MODULE_DIR}/system/bin/tailscaled.service`;
const LOG_FILES = {
  service: '/data/adb/tailscale/run/service.log',
  tailscaled: '/data/adb/tailscale/run/tailscaled.log',
  runs: '/data/adb/tailscale/run/runs.log',
};

const state = {
  logType: 'service',
  peers: [],
  busy: false,
  refreshing: false,
  noticeTimer: null,
};

const elements = {
  unsupported: document.querySelector('#unsupported'),
  main: document.querySelector('main'),
  statusPill: document.querySelector('#status-pill'),
  statusLabel: document.querySelector('#status-label'),
  serviceIndicator: document.querySelector('#service-indicator'),
  serviceDescription: document.querySelector('#service-description'),
  deviceName: document.querySelector('#device-name'),
  deviceIp: document.querySelector('#device-ip'),
  deviceOs: document.querySelector('#device-os'),
  connectionNote: document.querySelector('#connection-note'),
  recentPeers: document.querySelector('#recent-peers'),
  allPeers: document.querySelector('#all-peers'),
  deviceCount: document.querySelector('#device-count'),
  allDeviceCount: document.querySelector('#all-device-count'),
  lastUpdated: document.querySelector('#last-updated'),
  logOutput: document.querySelector('#log-output'),
  logTitle: document.querySelector('#log-title'),
  logLineCount: document.querySelector('#log-line-count'),
  notice: document.querySelector('#notice'),
  actionButtons: [...document.querySelectorAll('.service-actions button')],
};

let callbackCounter = 0;

function runCommand(command) {
  return new Promise((resolve, reject) => {
    if (!window.ksu || typeof window.ksu.exec !== 'function') {
      reject(new Error('KernelSU WebUI API 不可用'));
      return;
    }

    const callbackName = `tailscale_webui_${Date.now()}_${callbackCounter++}`;
    window[callbackName] = (errno, stdout, stderr) => {
      delete window[callbackName];
      resolve({ errno: Number(errno), stdout: stdout || '', stderr: stderr || '' });
    };

    try {
      window.ksu.exec(command, '{}', callbackName);
    } catch (error) {
      delete window[callbackName];
      reject(error);
    }
  });
}

function showNotice(message, tone = 'success') {
  clearTimeout(state.noticeTimer);
  elements.notice.textContent = message;
  elements.notice.dataset.tone = tone;
  elements.notice.hidden = false;
  state.noticeTimer = setTimeout(() => {
    elements.notice.hidden = true;
  }, 2800);
}

function normalizeIpList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((ip) => typeof ip === 'string' && ip.length > 0);
}

function readPeerList(status) {
  if (!status || !status.Peer || typeof status.Peer !== 'object') return [];

  return Object.entries(status.Peer).map(([key, peer]) => ({
    name: peer.HostName || peer.DNSName || '未知设备',
    ips: normalizeIpList(peer.TailscaleIPs),
    os: peer.OS || '设备',
    online: Boolean(peer.Online),
  })).sort((first, second) => Number(second.online) - Number(first.online));
}

function makePeerRow(peer) {
  const row = document.createElement('div');
  row.className = 'peer-row';

  const avatar = document.createElement('span');
  avatar.className = 'peer-avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = peer.name.slice(0, 2).toUpperCase();

  const copy = document.createElement('span');
  copy.className = 'peer-copy';

  const name = document.createElement('span');
  name.className = 'peer-name';
  name.textContent = peer.name;

  const detail = document.createElement('span');
  detail.className = 'peer-detail';
  detail.textContent = peer.ips[0] || peer.os;

  const status = document.createElement('span');
  status.className = `peer-state${peer.online ? ' is-online' : ''}`;
  status.textContent = peer.online ? '在线' : '离线';

  copy.append(name, detail);
  row.append(avatar, copy, status);
  return row;
}

function renderPeers() {
  const count = state.peers.length;
  elements.deviceCount.textContent = count > 99 ? '99+' : String(count);
  elements.allDeviceCount.textContent = `${count} 台`;
  elements.recentPeers.replaceChildren();
  elements.allPeers.replaceChildren();

  if (count === 0) {
    const recentEmpty = document.createElement('div');
    recentEmpty.className = 'empty-state compact-empty';
    recentEmpty.textContent = '连接后将在这里显示 tailnet 设备';
    elements.recentPeers.append(recentEmpty);

    const allEmpty = document.createElement('div');
    allEmpty.className = 'empty-state';
    allEmpty.textContent = '暂时没有设备信息。请先登录 Tailscale 并确认服务正在运行。';
    elements.allPeers.append(allEmpty);
    return;
  }

  state.peers.slice(0, 3).forEach((peer) => elements.recentPeers.append(makePeerRow(peer)));
  state.peers.forEach((peer) => elements.allPeers.append(makePeerRow(peer)));
}

function renderStatus(serviceRunning, tailscaleStatus, statusError) {
  const self = tailscaleStatus?.Self;
  const backendState = tailscaleStatus?.BackendState || '';
  const loggedIn = Boolean(self && self.UserID);
  const connected = serviceRunning && backendState === 'Running' && loggedIn;

  elements.statusPill.dataset.state = connected ? 'running' : !serviceRunning ? 'stopped' : loggedIn ? 'loading' : 'logged-out';
  elements.statusLabel.textContent = connected ? '已连接' : !serviceRunning ? '服务已停止' : loggedIn ? '正在连接' : '需要登录';
  elements.serviceIndicator.dataset.state = serviceRunning ? 'running' : 'stopped';
  elements.serviceDescription.textContent = serviceRunning
    ? `tailscaled 正在运行${backendState && backendState !== 'Running' ? ` · ${backendState}` : ''}`
    : 'tailscaled 当前未运行';

  elements.deviceName.textContent = self?.HostName || self?.DNSName?.replace(/\.$/, '') || (loggedIn ? '本机' : '等待连接');
  elements.deviceIp.textContent = normalizeIpList(self?.TailscaleIPs)[0] || '—';
  elements.deviceOs.textContent = self?.OS || 'Android';
  elements.connectionNote.textContent = connected
    ? '设备已加入 tailnet，可以访问已授权的网络资源。'
    : statusError || (!serviceRunning ? '启动服务后，连接信息会显示在这里。' : loggedIn ? '正在等待 tailnet 建立连接。' : '尚未登录。可在终端运行 tailscale up 完成登录。');

  state.peers = readPeerList(tailscaleStatus);
  renderPeers();
}

async function refreshStatus() {
  if (state.refreshing) return;
  state.refreshing = true;
  elements.statusPill.dataset.state = 'loading';
  elements.statusLabel.textContent = '正在检查';

  try {
    const [serviceResult, tailscaleResult] = await Promise.all([
      runCommand('if busybox pidof /data/adb/tailscale/bin/tailscaled >/dev/null 2>&1; then printf running; else printf stopped; fi'),
      runCommand(`${MODULE_DIR}/system/bin/tailscale status --json`),
    ]);
    const serviceRunning = serviceResult.errno === 0 && serviceResult.stdout.trim() === 'running';

    let tailscaleStatus = null;
    let statusError = '';
    if (tailscaleResult.errno === 0) {
      try {
        tailscaleStatus = JSON.parse(tailscaleResult.stdout);
      } catch {
        statusError = '无法解析 Tailscale 状态数据。';
      }
    } else if (serviceRunning) {
      statusError = tailscaleResult.stderr.trim() || '暂时无法读取 Tailscale 连接状态。';
    }

    renderStatus(serviceRunning, tailscaleStatus, statusError);
    elements.lastUpdated.textContent = new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date());
  } catch (error) {
    elements.statusPill.dataset.state = 'stopped';
    elements.statusLabel.textContent = '无法读取状态';
    elements.connectionNote.textContent = error.message || 'KernelSU 命令执行失败。';
  } finally {
    state.refreshing = false;
  }
}

function setView(viewName) {
  document.querySelectorAll('.tab-button').forEach((button) => {
    const active = button.dataset.view === viewName;
    button.classList.toggle('is-active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.querySelectorAll('.view').forEach((view) => {
    const active = view.id === `${viewName}-view`;
    view.classList.toggle('is-active', active);
    view.hidden = !active;
  });
  if (viewName === 'logs') loadLog(state.logType);
}

async function loadLog(logType) {
  state.logType = logType;
  document.querySelectorAll('.log-tab').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.log === logType);
  });
  const labels = { service: '服务日志', tailscaled: 'tailscaled 日志', runs: '启动记录' };
  elements.logTitle.textContent = labels[logType];
  elements.logOutput.textContent = '正在读取…';
  elements.logLineCount.textContent = '加载中';

  try {
    const result = await runCommand(`tail -n 120 ${LOG_FILES[logType]} 2>&1`);
    const text = result.stdout.trimEnd();
    elements.logOutput.textContent = text || (result.errno === 0 ? '日志文件为空。' : result.stderr || '无法读取日志文件。');
    elements.logLineCount.textContent = `${text ? text.split('\n').length : 0} 行`;
    elements.logOutput.scrollTop = elements.logOutput.scrollHeight;
  } catch (error) {
    elements.logOutput.textContent = error.message || 'KernelSU 命令执行失败。';
    elements.logLineCount.textContent = '读取失败';
  }
}

async function controlService(action) {
  if (state.busy) return;
  if (action === 'stop' && !window.confirm('停止 tailscaled 后，此设备将暂时断开 tailnet。确定继续吗？')) return;

  state.busy = true;
  elements.actionButtons.forEach((button) => { button.disabled = true; });
  const labels = { start: '正在启动服务…', stop: '正在停止服务…', restart: '正在重启服务…' };
  showNotice(labels[action]);

  try {
    const result = await runCommand(`${SERVICE_COMMAND} ${action}`);
    if (result.errno !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `服务${action}失败。`);
    showNotice(action === 'start' ? '启动命令已执行' : action === 'stop' ? '停止命令已执行' : '重启命令已执行');
    await new Promise((resolve) => setTimeout(resolve, action === 'stop' ? 400 : 1200));
    await refreshStatus();
  } catch (error) {
    showNotice(error.message || '服务操作失败。', 'error');
  } finally {
    state.busy = false;
    elements.actionButtons.forEach((button) => { button.disabled = false; });
  }
}

function initialize() {
  if (!window.ksu || typeof window.ksu.exec !== 'function') {
    elements.main.hidden = true;
    elements.unsupported.hidden = false;
    return;
  }

  document.querySelectorAll('.tab-button').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.view));
  });
  document.querySelectorAll('[data-open-view]').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.openView));
  });
  document.querySelectorAll('.log-tab').forEach((button) => {
    button.addEventListener('click', () => loadLog(button.dataset.log));
  });
  document.querySelector('#refresh-button').addEventListener('click', refreshStatus);
  document.querySelector('#log-refresh-button').addEventListener('click', () => loadLog(state.logType));
  document.querySelector('#start-button').addEventListener('click', () => controlService('start'));
  document.querySelector('#stop-button').addEventListener('click', () => controlService('stop'));
  document.querySelector('#restart-button').addEventListener('click', () => controlService('restart'));

  refreshStatus();
  window.setInterval(refreshStatus, 10000);
}

initialize();
