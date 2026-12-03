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
  let revision = 0;
  function wipe() {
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
