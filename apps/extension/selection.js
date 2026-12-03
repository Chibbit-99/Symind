export const maxSelectionText = 4_000;
export const maxSelectionLinks = 12;

// Chrome serializes this function for the isolated main frame. Keep it
// self-contained: no extension state, network, page writes or DOM HTML output.
export function readSelection({ expectedUrl, textLimit, linkLimit }) {
  const empty = (state = 'empty') => ({ state });
  if (window.top !== window || location.href !== expectedUrl ||
      !['https:', 'http:'].includes(location.protocol) || document.contentType !== 'text/html') return empty('changed');
  // The caller passes bounded, fixed budgets; do not depend on the page for them.
  const maxText = Math.min(4_000, textLimit);
  const maxLinks = Math.min(12, linkLimit);
  const maxNodes = 400;
  const edit = 'input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"], [role="searchbox"]';
  const hidden = 'script, style, noscript, template, [hidden], [aria-hidden="true"]';
  const blocks = 'p, div, li, pre, blockquote, h1, h2, h3, h4, h5, h6, tr';
  const elementOf = node => node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  const inEditor = node => {
    const element = elementOf(node);
    return element?.isContentEditable || element?.closest(edit);
  };
  const visible = element => element && (typeof element.checkVisibility === 'function'
    ? element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    : element.getClientRects().length > 0 && !['hidden', 'collapse'].includes(getComputedStyle(element).visibility));

  const selected = window.getSelection();
  if (document.designMode?.toLowerCase() === 'on' || inEditor(document.activeElement)) return empty('editable');
  if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return empty();

  const range = selected.getRangeAt(0);
  if (inEditor(range.startContainer) || inEditor(range.endContainer)) return empty('editable');
  if (range.startContainer.getRootNode() !== document || range.endContainer.getRootNode() !== document) return empty();
  // Start close to the first selected node, not at the regular document view.
  const start = range.startContainer;
  let node = start.nodeType === Node.ELEMENT_NODE ? start.childNodes[range.startOffset] ?? start : start;
  const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_ALL);
  walker.currentNode = node;
  const pieces = [];
  const links = new Set();
  let remaining = maxText;
  let block;
  let truncated = false;
  let visited = 0;
  while (node && range.comparePoint(node, 0) <= 0) {
    if (visited++ >= maxNodes) {
      truncated = true;
      break;
    }
    if (range.intersectsNode(node)) {
      const owner = elementOf(node);
      if (inEditor(node)) return empty('editable');
      if (!owner?.closest(hidden)) {
        if (node.nodeName === 'BR' && pieces.length && remaining > 0) {
          pieces.push('\n');
          remaining--;
        }
        if (node.nodeType === Node.TEXT_NODE && visible(owner)) {
          const from = node === start ? range.startOffset : 0;
          const to = node === range.endContainer ? range.endOffset : node.length;
          if (to > from) {
            const nextBlock = owner?.closest(blocks);
            if (pieces.length && nextBlock !== block && remaining > 0 && !pieces.at(-1).endsWith('\n')) {
              pieces.push('\n');
              remaining--;
            }
            block = nextBlock;
            const count = Math.min(to - from, remaining);
            if (count === 0) {
              truncated = true;
              break;
            }
            // substringData avoids copying an entire large page text node.
            pieces.push(node.substringData(from, count));
            remaining -= count;
            const anchor = owner?.closest('a[href]');
            if (anchor) {
              const href = anchor.getAttribute('href');
              if (href && href.length <= 1_000) {
                try {
                  const url = new URL(href, document.baseURI);
                  if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
                    url.search = '';
                    url.hash = '';
                    if (url.href.length <= 1_000 && !links.has(url.href)) {
                      if (links.size < maxLinks) links.add(url.href);
                      else truncated = true;
                    }
                  }
                } catch { /* Unsupported URL; it is not part of the preview. */ }
              }
            }
            if (count < to - from) {
              truncated = true;
              break;
            }
          }
        }
      }
    }
    if (node === range.endContainer && node.nodeType === Node.TEXT_NODE) break;
    node = walker.nextNode();
  }
  const text = pieces.join('').replace(/[\uD800-\uDBFF]$/, '').trim();
  if (!text) return empty(truncated ? 'limited' : 'empty');
  return { state: 'ready', text, links: [...links], truncated };
}

function supported(tab) {
  if (!tab || !Number.isInteger(tab.id) || tab.id < 0 || tab.active !== true || tab.incognito !== false ||
      typeof tab.url !== 'string' || tab.pendingUrl) return false;
  try {
    const url = new URL(tab.url);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

export async function previewActiveSelection(api) {
  try {
    const query = { active: true, currentWindow: true };
    const [tab, ...others] = await api.tabs.query(query);
    if (others.length || !supported(tab)) return { state: 'unsupported' };
    const returned = await api.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      world: 'ISOLATED',
      func: readSelection,
      args: [{ expectedUrl: tab.url, textLimit: maxSelectionText, linkLimit: maxSelectionLinks }],
    });
    const [active, ...remaining] = await api.tabs.query(query);
    if (remaining.length || !supported(active) || active.id !== tab.id || active.url !== tab.url) return { state: 'changed' };
    if (returned?.length !== 1 || returned[0]?.frameId !== 0) return { state: 'unsupported' };
    const value = returned[0].result;
    if (value?.state !== 'ready') {
      return { state: ['empty', 'editable', 'changed', 'limited'].includes(value?.state) ? value.state : 'unsupported' };
    }
    if (typeof value.text !== 'string' || !value.text.trim() || value.text.length > maxSelectionText ||
        !Array.isArray(value.links) || value.links.length > maxSelectionLinks || typeof value.truncated !== 'boolean') {
      return { state: 'unsupported' };
    }
    for (const item of value.links) {
      if (typeof item !== 'string' || item.length > 1_000) return { state: 'unsupported' };
      const url = new URL(item);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        return { state: 'unsupported' };
      }
    }
    return { state: 'ready', text: value.text, links: value.links, truncated: value.truncated };
  } catch { return { state: 'unsupported' }; }
}
