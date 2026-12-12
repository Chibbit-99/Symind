import { previewActiveSelection } from './selection.js';

const messages = {
  empty: 'Select visible text in a regular web page first.',
  editable: 'For privacy, text from fields and editable areas is not included.',
  changed: 'The active page changed. Select text there and try again.',
  limited: 'Select a smaller passage to preview it.',
  unsupported: 'This tab is not available for preview. Use a regular web page in a normal window.',
};

export function bindPreview(root, api) {
  const preview = root.querySelector('#preview');
  const clear = root.querySelector('#clear');
  const panel = root.querySelector('#result');
  const text = root.querySelector('#text');
  const section = root.querySelector('#links-section');
  const links = root.querySelector('#links');
  const status = root.querySelector('#status');
  const prepare = root.querySelector('#capture-prepare');
  const download = root.querySelector('#capture-download');
  const captureStatus = root.querySelector('#capture-status');
  let revision = 0;
  let rendered = -1;
  let prepared = null;
  function clearDownload() {
    if (prepared) URL.revokeObjectURL(prepared.url);
    prepared = null;
    download.removeAttribute('href');
    download.hidden = true;
    captureStatus.textContent = '';
  }
  function wipe() {
    rendered = -1;
    clearDownload();
    prepare.disabled = true;
    status.textContent = '';
    text.textContent = '';
    links.replaceChildren();
    panel.hidden = true;
    section.hidden = true;
    clear.disabled = true;
  }
  clear.addEventListener('click', () => {
    revision++;
    preview.disabled = false;
    wipe();
    preview.focus();
  });
  prepare.addEventListener('click', event => {
    if (!event.isTrusted || prepare.disabled || panel.hidden || rendered !== revision || !text.textContent) return;
    clearDownload();
    try {
      const url = URL.createObjectURL(new Blob([text.textContent], { type: 'text/plain;charset=utf-8' }));
      prepared = { url, revision };
      download.href = url;
      download.hidden = false;
      captureStatus.textContent = 'Text file ready. Nothing has been downloaded.';
      download.focus();
    } catch {
      clearDownload();
      captureStatus.textContent = 'Could not prepare the text file. Nothing was downloaded.';
    }
  });
  download.addEventListener('click', event => {
    if (!event.isTrusted || !prepared || prepared.revision !== revision || rendered !== revision ||
        panel.hidden || download.hidden || download.getAttribute('href') !== prepared.url) {
      event.preventDefault();
    }
  });
  root.defaultView?.addEventListener('pagehide', () => {
    revision++;
    wipe();
  });
  preview.addEventListener('click', async () => {
    if (preview.disabled) return;
    const request = ++revision;
    wipe();
    preview.disabled = true;
    clear.disabled = false;
    status.textContent = 'Reading the selection…';
    const item = await previewActiveSelection(api);
    if (request !== revision) return;
    preview.disabled = false;
    if (item.state !== 'ready') {
      status.textContent = messages[item.state] ?? messages.unsupported;
      return;
    }
    text.textContent = item.text;
    rendered = request;
    prepare.disabled = false;
    for (const value of item.links) {
      const link = root.createElement('li');
      link.textContent = value;
      links.append(link);
    }
    panel.hidden = false;
    section.hidden = item.links.length === 0;
    status.textContent = item.truncated ? 'Showing a limited preview. Nothing was saved or sent.' : 'Preview ready. Nothing was saved or sent.';
  });
}

if (typeof document !== 'undefined') bindPreview(document, globalThis.chrome);
