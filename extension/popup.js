const els = {
  version: document.getElementById('version'),
  dnr: document.getElementById('dnr'),
  css: document.getElementById('css'),
  queue: document.getElementById('queue'),
  error: document.getElementById('error'),
  serverUrl: document.getElementById('serverUrl'),
  out: document.getElementById('out'),
};

function render(status) {
  els.version.textContent = status.version ?? 'нет данных';
  els.dnr.textContent = status.dnr;
  els.css.textContent = status.css;
  els.queue.textContent = status.pendingMatches;
  els.error.textContent = status.lastError ?? '';
}

async function send(what, extra = {}) {
  return chrome.runtime.sendMessage({ what, ...extra });
}

async function init() {
  render(await send('status'));
  const { serverUrl } = await chrome.storage.local.get('serverUrl');
  els.serverUrl.value = serverUrl ?? '';
}

els.serverUrl.addEventListener('change', async () => {
  await chrome.storage.local.set({ serverUrl: els.serverUrl.value.trim() });
  await send('rebuild').then(render2);
});

function render2(result) {
  if (result?.applied !== undefined) els.out.hidden = false;
  els.out.textContent = JSON.stringify(result, null, 1);
}

document.getElementById('rebuild').addEventListener('click', async () => {
  await send('rebuild').then(render2);
  render(await send('status'));
});

document.getElementById('matched').addEventListener('click', async () => {
  els.out.hidden = false;
  els.out.textContent = JSON.stringify(await send('matchedForTab'), null, 1);
});

document.getElementById('explain').addEventListener('click', async () => {
  els.out.hidden = false;
  els.out.textContent = JSON.stringify(await send('explain'), null, 1);
});

init();
