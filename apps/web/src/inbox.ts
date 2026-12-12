import type { InboxEntry, InboxPage } from '../../../packages/shared/src/contracts.ts';

const endpoint = '/api/owner/inbox';
const maxSearchLength = 120;
const comparableTitle = (text: string) => text.normalize('NFC').toLowerCase().normalize('NFC');
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function wireInbox(findVisibleDeadline: (sourceHref: string) => boolean,
  findVisibleCheck: (scheduledAt: number) => boolean) {
  const panel = document.getElementById('inbox');
  const nav = document.getElementById('desk-nav');
  const list = document.getElementById('inbox-items');
  const status = document.getElementById('inbox-status');
  const refresh = document.querySelector<HTMLButtonElement>('#inbox-refresh');
  const more = document.querySelector<HTMLButtonElement>('#inbox-more');
  if (!panel || !list || !status || !refresh || !more) {
    return { show: (_signedIn: boolean) => {}, findVisibleUpdate: (_sourceHref: string) => false,
      findVisibleCheckUpdate: (_scheduledAt: number) => false };
  }
  return mountInbox(panel, nav, list, status, refresh, more, findVisibleDeadline, findVisibleCheck);
}

function mountInbox(panel: HTMLElement, nav: HTMLElement | null, list: HTMLElement,
  status: HTMLElement, refresh: HTMLButtonElement, more: HTMLButtonElement,
  findVisibleDeadline: (sourceHref: string) => boolean, findVisibleCheck: (scheduledAt: number) => boolean) {

  const unreadFilter = document.createElement('button');
  unreadFilter.type = 'button';
  unreadFilter.id = 'inbox-unread-only';
  unreadFilter.textContent = 'Unread only';
  unreadFilter.setAttribute('aria-controls', list.id);
  const filterStatus = document.createElement('p');
  filterStatus.id = 'inbox-unread-status';
  filterStatus.setAttribute('role', 'status');
  unreadFilter.setAttribute('aria-describedby', filterStatus.id);
  const searchTools = document.createElement('div');
  const searchLabel = document.createElement('label');
  const search = document.createElement('input');
  search.type = 'search';
  search.id = 'inbox-search';
  searchLabel.htmlFor = search.id;
  searchLabel.textContent = 'Find in loaded Inbox updates';
  search.maxLength = maxSearchLength;
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.setAttribute('aria-controls', list.id);
  search.setAttribute('aria-describedby', filterStatus.id);
  const clearSearch = document.createElement('button');
  clearSearch.type = 'button';
  clearSearch.textContent = 'Clear Inbox search';
  searchTools.append(searchLabel, search, ' ', clearSearch);
  status.before(unreadFilter, searchTools, filterStatus);

  let session: AbortController | null = null;
  let next: string | null = null;
  let locked = false;
  let loaded = false;
  let rows: HTMLLIElement[] = [];
  const sourceHrefByRow = new WeakMap<HTMLLIElement, string>();
  const scheduledCheckByRow = new WeakMap<HTMLLIElement, number>();
  let unreadOnly = false;
  let query = '';
  let badgeCurrent = false;
  const badgeLink = nav?.querySelector('#desk-nav-inbox');
  const badge = nav?.querySelector<HTMLElement>('#desk-nav-inbox-unread');
  const badgeDescription = document.getElementById('desk-nav-inbox-description');

  function reflectBadge() {
    if (!badgeLink || !badge || !badgeDescription) return;
    // Count all loaded rows, not just the visible filter. A cursor means
    // there may be older unread items, so this is never a server total.
    const count = badgeCurrent && !panel.hidden ? rows.filter(row => row.dataset.unread === 'true').length : 0;
    const message = count ?
      `${count} unread in loaded updates.` + (next ? ' Older updates are not included.' : '') : '';
    badge.textContent = count ? (count > 99 ? '99+' : String(count)) : '';
    badge.hidden = !count;
    badgeDescription.textContent = message;
    if (message) badgeLink.setAttribute('aria-describedby', badgeDescription.id);
    else badgeLink.removeAttribute('aria-describedby');
  }

  function matches(row: HTMLLIElement) {
    return (!unreadOnly || row.dataset.unread === 'true') &&
      (!query || comparableTitle(row.querySelector('h3')?.textContent ?? '').includes(query));
  }

  function reflectFilter() {
    unreadFilter.setAttribute('aria-pressed', String(unreadOnly));
    searchTools.hidden = !loaded;
    clearSearch.disabled = locked || !loaded || search.value === '';
    filterStatus.hidden = !unreadOnly && !query;
    const total = list.childElementCount;
    const searchResult = total ?
      `Showing ${total} matching ${unreadOnly ? 'unread ' : ''}of ${rows.length} loaded updates.` :
      `No matching ${unreadOnly ? 'unread ' : ''}loaded updates.`;
    filterStatus.textContent = filterStatus.hidden ? '' :
      (query ? searchResult : `Showing ${total} unread of ${rows.length} loaded updates.`) +
      (next ? ' Older updates are not included until loaded.' : '');
  }

  function clearLoaded() {
    rows = [];
    loaded = false;
    badgeCurrent = false;
    unreadOnly = false;
    search.value = query = '';
    next = null;
    more.hidden = true;
    list.replaceChildren();
    reflectFilter();
    reflectBadge();
  }

  const canFilter = () => Boolean(session && !panel.hidden && !locked && loaded);
  const focusMatchingUpdate = (matchesRow: (row: HTMLLIElement) => boolean) => {
    if (!canFilter() || !badgeCurrent || document.hidden) return false;
    // Even a second match excluded by the current filter makes the target ambiguous.
    const linked = rows.filter(matchesRow);
    const row = linked.length === 1 ? linked[0] : undefined;
    if (!row || !list.contains(row)) return false;
    const heading = row.querySelector('h3');
    if (!heading || heading.closest('[hidden], [inert]') || !heading.getClientRects().length) return false;
    location.hash = panel.id;
    heading.tabIndex = -1;
    heading.focus();
    return true;
  };
  // An exact source link identifies a source, not a run. A check timestamp
  // instead identifies only the already-loaded notices linked by the Worker.
  const findVisibleUpdate = (sourceHref: string) => focusMatchingUpdate(row => sourceHrefByRow.get(row) === sourceHref);
  const findVisibleCheckUpdate = (scheduledAt: number) => focusMatchingUpdate(row =>
    scheduledCheckByRow.get(row) === scheduledAt);
  const applyFilters = () => {
    list.replaceChildren(...rows.filter(matches));
    reflectFilter();
  };
  unreadFilter.addEventListener('click', () => {
    if (!canFilter()) return;
    unreadOnly = !unreadOnly;
    applyFilters();
  });
  search.addEventListener('input', () => {
    if (!canFilter()) return;
    query = comparableTitle(search.value.slice(0, maxSearchLength).trim());
    applyFilters();
  });
  clearSearch.addEventListener('click', () => {
    if (!canFilter() || clearSearch.disabled) return;
    search.value = query = '';
    applyFilters();
    search.focus();
  });

  function controls(busy: boolean, retainMoreFocus = false) {
    locked = busy;
    refresh.disabled = busy;
    more.disabled = busy && !retainMoreFocus;
    if (busy && retainMoreFocus) more.setAttribute('aria-disabled', 'true');
    else more.removeAttribute('aria-disabled');
    unreadFilter.disabled = busy || !loaded;
    search.disabled = busy || !loaded;
    clearSearch.disabled = search.disabled || search.value === '';
    for (const row of rows) {
      for (const button of row.querySelectorAll('button')) button.disabled = busy;
    }
  }

  function isCurrent(task: AbortController) { return session === task && !task.signal.aborted; }

  function forbidden() {
    clearLoaded();
    status.textContent = 'Your session has ended. Reload and sign in to see updates.';
  }

  function card(entry: InboxEntry) {
    const item = document.createElement('li');
    const title = document.createElement('h3');
    title.textContent = entry.title;
    const meta = document.createElement('div');
    meta.className = 'inbox-meta';
    const tag = document.createElement('span');
    const time = document.createElement('time');
    const date = new Date(entry.createdAt);
    time.dateTime = date.toISOString();
    time.textContent = 'Update recorded: ' + dateTime.format(date);
    meta.append(tag, time);
    const scheduledAt = entry.canvasCheckScheduledAt;
    const actions = document.createElement('div');
    actions.className = 'inbox-actions';
    let checkNavigation: { button: HTMLButtonElement; feedback: HTMLElement } | undefined;
    if (typeof scheduledAt === 'number' && Number.isSafeInteger(scheduledAt) && scheduledAt > 0 && scheduledAt <= 8.64e15) {
      scheduledCheckByRow.set(item, scheduledAt);
      const check = document.createElement('time');
      check.dataset.inboxCanvasCheck = '';
      check.dateTime = new Date(scheduledAt).toISOString();
      check.textContent = 'Scheduled Canvas check: ' + dateTime.format(scheduledAt);
      meta.append(check);
      const find = document.createElement('button');
      find.type = 'button';
      find.textContent = 'Find check in Activity';
      find.setAttribute('aria-label', 'Find scheduled Canvas check in Activity: ' + entry.title);
      const feedback = document.createElement('p');
      feedback.setAttribute('role', 'status');
      feedback.hidden = true;
      find.addEventListener('click', event => {
        if (!event.isTrusted || !canFilter() || !badgeCurrent || document.hidden || find.disabled ||
            !list.contains(item) || find.closest('[hidden], [inert]')) return;
        const found = findVisibleCheck(scheduledAt);
        feedback.hidden = found;
        feedback.textContent = found ? '' :
          'This check is not uniquely visible in loaded Activity. Activity filters were not changed.';
      });
      checkNavigation = { button: find, feedback };
    }
    if (entry.sourceUrl) {
      const url = new URL(entry.sourceUrl);
      if (url.protocol === 'https:') {
        const link = document.createElement('a');
        link.href = url.href;
        sourceHrefByRow.set(item, link.href);
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Open in Canvas';
        actions.append(link);
      }
    }
    const button = document.createElement('button');
    button.type = 'button';
    const paint = () => {
      const unread = entry.readAt === null;
      item.dataset.unread = String(unread);
      tag.textContent = unread ? 'Unread' : 'Read';
      tag.className = unread ? 'inbox-unread' : '';
      button.textContent = unread ? 'Mark read' : 'Mark unread';
    };
    paint();
    button.addEventListener('click', async () => {
      const task = session;
      if (!task || locked || panel.hidden || !list.contains(item)) return;
      const shouldRestoreFocus = document.activeElement === button;
      controls(true);
      try {
        const response = await fetch(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: entry.id, read: entry.readAt === null }),
          signal: task.signal,
        });
        if (!isCurrent(task)) return;
        if (response.status === 401) return forbidden();
        if (!response.ok) throw new Error('Inbox update failed');
        const value: Pick<InboxEntry, 'id' | 'readAt'> = await response.json();
        if (!isCurrent(task)) return;
        entry.readAt = value.readAt;
        paint();
        if (!matches(item)) item.remove();
        reflectFilter();
        reflectBadge();
        status.textContent = value.readAt === null ? 'Update marked unread.' : 'Update marked read.';
      } catch {
        if (isCurrent(task)) {
          badgeCurrent = false;
          reflectBadge();
          status.textContent = 'Could not change the update. Refresh and try again.';
        }
      } finally {
        if (isCurrent(task)) {
          controls(false);
          if (shouldRestoreFocus && rows.includes(item) && document.activeElement === document.body) {
            (list.contains(item) ? button : unreadFilter).focus();
          }
        }
      }
    });
    actions.append(button);
    item.append(title, meta, actions);
    const sourceHref = sourceHrefByRow.get(item);
    if (sourceHref) {
      const find = document.createElement('button');
      find.type = 'button';
      find.textContent = 'Find deadline';
      find.setAttribute('aria-label', 'Find current Canvas deadline: ' + entry.title);
      const feedback = document.createElement('p');
      feedback.setAttribute('role', 'status');
      feedback.hidden = true;
      find.addEventListener('click', event => {
        if (!event.isTrusted || !canFilter() || document.hidden || find.disabled ||
            !list.contains(item) || find.closest('[hidden], [inert]')) return;
        const found = findVisibleDeadline(sourceHref);
        feedback.hidden = found;
        feedback.textContent = found ? '' :
          'No unique current Canvas deadline for this exact source link. This update was not changed.';
      });
      actions.append(find);
      item.append(feedback);
    }
    if (checkNavigation) {
      actions.append(checkNavigation.button);
      item.append(checkNavigation.feedback);
    }
    return item;
  }

  async function load(older = false) {
    const task = session;
    // Keep the loading page trigger focusable, but block repeat activation.
    if (!task || locked || (older && (more.hidden || !next))) return;
    const heldMore = older && document.activeElement === more;
    const startHash = location.hash;
    let nextFocus: HTMLElement | null = null;
    controls(true, older);
    badgeCurrent = false;
    reflectBadge();
    status.textContent = 'Loading updates…';
    try {
      const url = older && next ? `${endpoint}?before=${encodeURIComponent(next)}` : endpoint;
      const response = await fetch(url, { cache: 'no-store', signal: task.signal });
      if (!isCurrent(task)) return;
      if (response.status === 401) return forbidden();
      if (!response.ok) throw new Error('Inbox load failed');
      const page: InboxPage = await response.json();
      if (!isCurrent(task)) return;
      const cards = page.entries.map(card);
      const visible = cards.filter(matches);
      loaded = true;
      if (older) {
        rows.push(...cards);
        list.append(...visible);
      } else {
        rows = cards;
        list.replaceChildren(...visible);
      }
      // Other owner views remain mounted. Don't send focus back to Inbox
      // after the user moves away or navigates to another destination.
      const canHandoff = heldMore && document.activeElement === more && !panel.hidden &&
        location.hash === startHash && document.visibilityState === 'visible';
      next = page.nextBefore;
      badgeCurrent = true;
      more.hidden = !next;
      reflectFilter();
      reflectBadge();
      status.textContent = rows.length ? '' : 'No updates yet.';
      if (canHandoff) {
        const heading = visible[0]?.querySelector('h3');
        if (heading) {
          heading.tabIndex = -1;
          nextFocus = heading;
        } else if (!next) nextFocus = query ? search : unreadOnly ? unreadFilter : refresh;
      }
    } catch {
      if (isCurrent(task)) status.textContent = 'Could not load updates. Try Refresh inbox.';
    } finally {
      if (isCurrent(task)) {
        controls(false);
        nextFocus?.focus();
      }
    }
  }

  reflectFilter();
  controls(false);
  refresh.addEventListener('click', () => void load());
  more.addEventListener('click', () => void load(true));
  const show = (signedIn: boolean) => {
    session?.abort();
    session = signedIn ? new AbortController() : null;
    panel.hidden = !signedIn;
    if (nav) nav.hidden = !signedIn;
    clearLoaded();
    status.textContent = '';
    controls(false);
    if (signedIn) void load();
  };
  return { show, findVisibleUpdate, findVisibleCheckUpdate };
}
