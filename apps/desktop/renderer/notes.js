(() => {
  const bridge = globalThis.symindNotesPreview;
  if (typeof bridge?.run !== 'function') return;
  const get = id => document.getElementById(id);
  const controls = (prefix, ids) => ids.split(' ').map(id => get(prefix + '-' + id));
  const [panel, status, results, pages, previous, next, restart] =
    controls('notes', 'preview status results pages previous next restart');
  const [title, body, query, searchInDay, dayForm, noteDay, clearDay, recent] =
    controls('note', 'title body query search-in-day day-form day day-clear list');
  const [detail, detailTitle, detailBody, close, edit, remove] =
    controls('note', 'detail detail-title detail-body close edit remove');
  const [searchSteps, searchPrevious, searchNext, searchPosition] =
    controls('note-search', 'steps previous next position');
  const [findOpen, findForm, findInput, findStatus, findPrevious, findNext, findClose] =
    controls('note-find', 'open form input status previous next close');
  const [removeReview, removeTitle, removeCancel, removeConfirm] =
    controls('note-remove', 'review title cancel confirm');
  const [editForm, editTitle, editBody, editSave] = controls('note-edit', 'form title body save');
  const [conflict, review, latest, latestTitle, latestBody, useLatest] =
    controls('note', 'conflict review latest latest-title latest-body use-latest');
  const [content, hide, show, privacy] = controls('notes', 'content hide show privacy-status');
  const say = text => { if (!concealed) status.textContent = text; };

  let pending = false;
  let concealed = false;
  let presentation = 0;
  let selected;
  let noteOpener;
  let revision;
  let reviewed;
  let lastFilter;
  let searchView;
  let activeDay;
  let removal;
  let previousPage;
  let nextPage;

  const openingSearchResult = 'Opening another search result…';
  const loadError = 'The preview could not load or save notes. Please try again.';
  const maxMatches = 256;
  let findStops = [];
  let findIndex = 0;
  let findText = '';
  let findCapped = false;
  const readingNote = () => selected && !detail.hidden && !panel.hidden;

  function startFind(text) {
    findStops = [];
    findIndex = 0;
    findText = text;
    findCapped = false;
    findPrevious.disabled = true;
    findNext.disabled = true;
  }

  function resetFind(restoreFocus = false) {
    startFind('');
    findInput.value = '';
    findStatus.textContent = '';
    findForm.hidden = true;
    findOpen.setAttribute('aria-expanded', 'false');
    detailBody.textContent = readingNote() ? selected.body : '';
    drawSearchSteps();
    if (restoreFocus && readingNote()) findOpen.focus();
  }

  function markFind(scroll) {
    const body = selected.body;
    const from = findStops[findIndex];
    const through = from + findText.length;
    const match = document.createElement('mark');
    match.textContent = body.slice(from, through);
    detailBody.replaceChildren(document.createTextNode(body.slice(0, from)), match,
      document.createTextNode(body.slice(through)));
    const scope = findCapped ? `the first ${maxMatches} listed matches (more exist)` : `${findStops.length}`;
    findStatus.textContent = `Match ${findIndex + 1} of ${scope}.`;
    if (scroll) match.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function collectMatches() {
    if (!readingNote() || findForm.hidden) return;
    startFind(findInput.value);
    detailBody.textContent = selected.body;
    if (!findText) { findStatus.textContent = ''; return; }
    if (findText.length > 160) { findStatus.textContent = 'Use up to 160 characters.'; return; }

    const body = selected.body;
    let at = body.indexOf(findText);
    while (at !== -1 && findStops.length < maxMatches) {
      findStops.push(at);
      at = body.indexOf(findText, at + findText.length);
    }
    findCapped = at !== -1;
    if (!findStops.length) { findStatus.textContent = 'No exact matches.'; return; }
    findPrevious.disabled = findStops.length === 1;
    findNext.disabled = findStops.length === 1;
    markFind(false);
  }

  function moveFind(direction) {
    if (!readingNote() || findForm.hidden) return;
    if (findText !== findInput.value) collectMatches();
    if (!findStops.length) return;
    findIndex = (findIndex + direction + findStops.length) % findStops.length;
    markFind(true);
  }

  findOpen.addEventListener('click', () => {
    if (!readingNote()) return;
    findForm.hidden = false;
    findOpen.setAttribute('aria-expanded', 'true');
    drawSearchSteps();
    findInput.focus();
  });
  findInput.addEventListener('input', collectMatches);
  findInput.addEventListener('keydown', event => {
    if (findForm.hidden || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      resetFind(true);
    } else if (event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      moveFind(event.shiftKey ? -1 : 1);
    }
  });
  findForm.addEventListener('submit', event => { event.preventDefault(); });
  findClose.addEventListener('click', () => { resetFind(true); });
  findPrevious.addEventListener('click', () => { moveFind(-1); });
  findNext.addEventListener('click', () => { moveFind(1); });
  window.addEventListener('pagehide', () => {
    searchView = undefined;
    resetFind();
  });

  const editing = () => !editForm.hidden;
  const clearConflict = () => {
    conflict.hidden = true;
    latest.hidden = true;
    latestTitle.textContent = '';
    latestBody.textContent = '';
    editSave.disabled = false;
    reviewed = undefined;
  };
  function clearRemoval() {
    removal = undefined;
    removeTitle.textContent = '';
    removeReview.hidden = true;
    drawSearchSteps();
  }
  function clearReader() {
    selected = undefined;
    noteOpener = undefined;
    revision = undefined;
    clearRemoval();
    clearConflict();
    detailTitle.textContent = '';
    detail.hidden = true;
    resetFind();
  }
  function clearResults() {
    searchView = undefined;
    results.replaceChildren();
    clearPages();
    drawSearchSteps();
  }

  function clearRemovedDetail() {
    clearReader();
    clearResults();
  }
  function showEditor(open) {
    editForm.hidden = !open;
    for (const button of [edit, remove, close]) button.hidden = open;
    drawSearchSteps();
  }

  function finishEditing() {
    editForm.reset();
    clearConflict();
    showEditor(false);
  }

  const dayStillCurrent = scope => activeDay === scope && noteDay.value === scope.date &&
    (!scope.search || searchInDay.checked);
  const searchChanged = () => searchView.query !== query.value || searchInDay.checked !== !!activeDay;

  function searchIndex() {
    if (!searchView || searchChanged() || (activeDay && !dayStillCurrent(activeDay)) ||
        !readingNote() || editing() || removal || !findForm.hidden || !results.contains(noteOpener)) return -1;
    return searchView.entries.findIndex(({ button }) => button === noteOpener);
  }

  function drawSearchSteps() {
    const index = searchIndex();
    searchSteps.hidden = index < 0;
    searchPosition.textContent = index < 0 ? '' : `Result ${index + 1} of ${searchView.entries.length} in this search.`;
    searchPrevious.disabled = index <= 0;
    searchNext.disabled = index < 0 || index + 1 >= searchView.entries.length;
    for (const button of [searchPrevious, searchNext]) {
      if (pending) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    }
  }

  function stepSearch(direction, control) {
    const view = searchView;
    const index = searchIndex();
    const target = index < 0 ? null : view.entries[index + direction];
    if (pending || !target) return;
    const note = selected;
    const focused = document.activeElement === control;
    const current = () => searchView === view && selected === note && searchIndex() === index &&
      results.contains(target.button);
    openResult(target.id, target.button, activeDay, current, () => focused && document.activeElement === control);
  }

  for (const [button, direction] of [[searchPrevious, -1], [searchNext, 1]]) {
    button.addEventListener('click', () => stepSearch(direction, button));
  }

  function dayRangeFor(date) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    if (year < 1970) return null;
    const midnight = new Date(year, month, day);
    // Reject invalid or skipped civil dates by round trip.
    if (midnight.getFullYear() !== year || midnight.getMonth() !== month || midnight.getDate() !== day) return null;
    const start = midnight.getTime();
    const end = new Date(year, month, day + 1).getTime();
    if (start < 0 || end > 253_402_300_800_000 || end - start < 43_200_000 || end - start >= 172_800_000) return null;
    return { start, end };
  }
  function invalidateDay() {
    if (!activeDay) return;
    const focused = document.activeElement;
    const refocus = results.contains(focused) || pages.contains(focused);
    const { search } = activeDay;
    activeDay = undefined;
    lastFilter = undefined;
    clearResults();
    say(search ? 'Date search scope changed. Search again.' : 'Date selection changed. Find notes by date again.');
    if (refocus) (search && !searchInDay.checked ? query : noteDay).focus();
  }

  async function request(input, current = () => true) {
    const attempt = presentation;
    const canShow = () => !concealed && attempt === presentation && current();
    let result;
    try { result = await bridge.run(input); }
    catch (error) { if (canShow()) throw error; }
    if (!canShow()) return null;
    if (result?.status === 'complete' || result?.status === 'conflict') return result;
    switch (result?.status) {
      case 'invalid':
        status.textContent = input.operation === 'search'
          ? 'Search using up to 12 words.'
          : input.operation === 'browse' && input.range ? 'Choose a valid last-edited date and start again.'
            : 'Use a non-empty title of up to 160 characters and note text of up to 64 KiB.';
        break;
      case 'not_found': say('This note was not found.'); break;
      default: say(loadError);
    }
    return null;
  }

  function showNote(note, focus, opener) {
    if (opener || selected?.id !== note.id) noteOpener = opener;
    clearRemoval();
    selected = note;
    detailTitle.textContent = note.title;
    detail.hidden = false;
    resetFind();
    if (focus) detail.focus();
  }

  function openResult(id, button, scope, stillCurrent, focus = () => true) {
    if (!results.contains(button) || (stillCurrent && !stillCurrent())) return;
    if (scope && !dayStillCurrent(scope)) { invalidateDay(); return; }
    void act(stillCurrent ? openingSearchResult : 'Opening note…', async () => {
      if (editing()) {
        say('Save or discard this draft before opening another note.');
        return;
      }
      const result = await request({ operation: 'read', id }, stillCurrent);
      if (stillCurrent && !stillCurrent()) return;
      if (scope && !dayStillCurrent(scope)) { invalidateDay(); return; }
      if (result?.note?.id !== id) return;
      showNote(result.note, focus(), button);
      say('Note opened.');
    });
  }

  function showResults(notes, search, scope) {
    const entries = [];
    const items = notes.map(note => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = note.title;
      button.addEventListener('click', () => openResult(note.id, button, scope));
      entries.push({ id: note.id, button });
      item.append(button);
      return item;
    });
    results.replaceChildren(...items);
    searchView = search ? { entries, query: lastFilter.query } : undefined;
    drawSearchSteps();
    const count = notes.length;
    const noun = count === 1 ? 'note' : 'notes';
    const date = scope ? ` last edited on ${scope.date}` : '';
    const matching = scope && search ? 'matching ' : '';
    if (count) say(`Showing ${count} ${matching}${noun}${date}.`);
    else if (search || scope) say(`No ${search ? 'matching ' : ''}notes${date}.`);
    else say('No trial notes yet.');
  }

  function clearPages() {
    previousPage = null;
    nextPage = null;
    pages.hidden = true;
  }

  function showListing(result, input, scope) {
    showResults(result.notes, input.operation === 'search', scope);
    if (input.operation !== 'browse') {
      clearPages();
      return;
    }
    previousPage = result.previous;
    nextPage = result.next;
    pages.hidden = false;
    const focused = document.activeElement;
    previous.disabled = previousPage === null;
    next.disabled = nextPage === null;
    if ((focused === previous && previous.disabled) || (focused === next && next.disabled)) restart.focus();
    if (input.cursor && result.notes.length === 0) {
      status.textContent = scope ?
        `No notes on this page for ${scope.date}. Start from newest to refresh this date.` :
        'No notes on this page. Start from newest to refresh.';
    }
  }

  async function refreshListing(searchAlso) {
    const input = lastFilter;
    const scope = activeDay;
    const attempt = presentation;
    if (concealed || !input || (!searchAlso && input.operation !== 'browse')) return;
    if (scope && !dayStillCurrent(scope)) { invalidateDay(); return; }
    if (input.operation === 'browse') clearResults();
    try {
      const listing = await bridge.run(input);
      if (!concealed && attempt === presentation && listing?.status === 'complete' &&
          input === lastFilter && (!scope || dayStillCurrent(scope))) {
        showListing(listing, input, scope);
      }
    } catch { /* Committed notes changes stay committed if a refresh fails. */ }
  }

  async function act(message, callback) {
    if (pending || concealed) return;
    pending = true;
    panel.setAttribute('aria-busy', 'true');
    drawSearchSteps();
    say(message);
    try { await callback(); }
    catch { say(loadError); }
    finally {
      panel.removeAttribute('aria-busy');
      pending = false;
      drawSearchSteps();
      if (concealed) {
        show.disabled = false;
        if (document.activeElement === privacy) show.focus();
      }
    }
  }

  hide.addEventListener('click', () => {
    if (concealed) return;
    concealed = true;
    presentation++;
    lastFilter = undefined;
    activeDay = undefined;
    clearReader();
    clearResults();
    finishEditing();
    get('note-create').reset();
    get('note-search').reset();
    dayForm.reset();
    status.textContent = '';
    content.inert = true;
    content.hidden = true;
    hide.hidden = true;
    show.hidden = false;
    show.disabled = pending;
    privacy.textContent = 'Note preview cleared and hidden. Saved notes are unchanged by hiding.';
    privacy.hidden = false;
    (pending ? privacy : show).focus();
  });

  show.addEventListener('click', () => {
    if (!concealed || pending) return;
    concealed = false;
    privacy.hidden = true;
    privacy.textContent = '';
    show.hidden = true;
    hide.hidden = false;
    content.hidden = false;
    content.inert = false;
    recent.focus();
  });

  get('note-create').addEventListener('submit', event => {
    event.preventDefault();
    const draft = { operation: 'create', title: title.value, body: body.value };
    void act('Saving note…', async () => {
      const result = await request(draft);
      if (!result) return;
      // Do not discard changes typed while the save was in progress.
      if (title.value === draft.title && body.value === draft.body) event.target.reset();
      if (!editing()) showNote(result.note, false);
      await refreshListing(false);
      say('Trial note saved.');
    });
  });

  const closeReader = () => {
    if (pending || editing() || close.hidden || !readingNote()) return;
    const returnFocus = noteOpener?.isConnected && results.contains(noteOpener) && !noteOpener.disabled ? noteOpener : recent;
    clearReader();
    say('Trial note closed.');
    returnFocus.focus();
  };
  close.addEventListener('click', closeReader);
  detail.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !detail.contains(document.activeElement) ||
      pending || editing() || removal || !findForm.hidden || close.hidden || !readingNote()) return;
    event.preventDefault();
    closeReader();
  });

  edit.addEventListener('click', () => {
    if (pending || !selected || detail.hidden) return;
    clearRemoval();
    revision = selected.revision;
    editTitle.value = selected.title;
    editBody.value = selected.body;
    showEditor(true);
    editTitle.focus();
  });

  remove.addEventListener('click', () => {
    if (pending || !selected || detail.hidden || editing()) return;
    removal = { id: selected.id, revision: selected.revision };
    removeTitle.textContent = selected.title;
    removeReview.hidden = false;
    drawSearchSteps();
    say('Review the saved trial note before removing it.');
    removeCancel.focus();
  });

  removeCancel.addEventListener('click', () => {
    if (pending || !removal || removeReview.hidden) return;
    clearRemoval();
    say('Removal canceled. No note was removed.');
    remove.focus();
  });

  removeConfirm.addEventListener('click', () => {
    if (pending || editing() || !selected || detail.hidden || !removal || removeReview.hidden ||
        selected.id !== removal.id || selected.revision !== removal.revision) return;
    const expected = removal;
    clearRemoval();
    recent.focus();
    void act('Removing the reviewed trial note…', async () => {
      const result = await bridge.run({ operation: 'remove', id: expected.id, revision: expected.revision });
      if (concealed) return;
      if (result?.status === 'conflict') {
        clearRemovedDetail();
        say('The trial note changed or is no longer available. Nothing was removed. Open it before reviewing removal again.');
        return;
      }
      if (result?.status !== 'complete') {
        say('The preview did not confirm removal. Reopen the trial note to check.');
        return;
      }
      clearRemovedDetail();
      await refreshListing(true);
      say('Reviewed trial note removed.');
    });
  });

  get('note-edit-cancel').addEventListener('click', () => {
    if (pending) return;
    if (reviewed) showNote(reviewed, false);
    finishEditing();
    edit.focus();
    say('Draft discarded.');
  });

  editForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!selected || !editing() || editSave.disabled) return;
    void act('Saving changes…', async () => {
      editTitle.readOnly = true;
      editBody.readOnly = true;
      try {
        const result = await request({
          operation: 'update', id: selected.id, revision, title: editTitle.value, body: editBody.value,
        });
        if (!result) return;
        if (result.status === 'conflict') {
          clearConflict();
          conflict.hidden = false;
          editSave.disabled = true;
          say('Could not save: review the latest version first.');
          review.focus();
          return;
        }
        showNote(result.note, false);
        finishEditing();
        edit.focus();
        await refreshListing(true);
        say('Changes saved.');
      } finally {
        editTitle.readOnly = false;
        editBody.readOnly = false;
      }
    });
  });

  review.addEventListener('click', () => void act('Loading latest version…', async () => {
    const result = await request({ operation: 'read', id: selected.id });
    if (!result) return;
    reviewed = result.note;
    latestTitle.textContent = reviewed.title;
    latestBody.textContent = reviewed.body;
    latest.hidden = false;
    say('Latest saved version shown below your draft. Your draft is unchanged.');
    useLatest.focus();
  }));

  useLatest.addEventListener('click', () => {
    if (pending || !reviewed) return;
    revision = reviewed.revision;
    showNote(reviewed, false);
    clearConflict();
    say('Latest revision selected. Your draft is unchanged. Save when ready.');
    editTitle.focus();
  });

  function load(input, scope) {
    void act('Loading notes…', async () => {
      if (activeDay !== scope) {
        activeDay = scope;
        lastFilter = undefined;
        clearResults();
      }
      const result = await request(input);
      if (scope && !dayStillCurrent(scope)) { invalidateDay(); return; }
      if (!result) return;
      if (editing()) clearRemoval();
      else clearReader();
      lastFilter = input.operation === 'browse' ? { ...input, cursor: null } : input;
      showListing(result, input, scope);
    });
  }
  get('note-search').addEventListener('submit', event => {
    event.preventDefault();
    if (pending) return;
    if (!searchInDay.checked) { load({ operation: 'search', query: query.value }); return; }
    const date = noteDay.value;
    const range = dayRangeFor(date);
    if (!range) {
      invalidateDay();
      say('Choose a valid last-edited date to limit text search.');
      noteDay.focus();
      return;
    }
    load({ operation: 'search', query: query.value, range }, { date, range, search: true });
  });
  const checkSearchInput = () => {
    if (!searchView || !searchChanged()) return;
    searchView = undefined;
    drawSearchSteps();
    if (status.textContent === openingSearchResult) say('Search changed. Run Search again to move between results.');
  };
  query.addEventListener('input', checkSearchInput);
  searchInDay.addEventListener('change', () => {
    if (activeDay?.search && !dayStillCurrent(activeDay)) invalidateDay();
    else checkSearchInput();
  });
  const browse = (cursor, scope) => {
    if (scope) {
      if (!dayStillCurrent(scope)) { invalidateDay(); return; }
      load({ operation: 'browse', cursor, range: scope.range }, scope);
    } else load({ operation: 'browse', cursor });
  };
  dayForm.addEventListener('submit', event => {
    event.preventDefault();
    if (pending) return;
    const date = noteDay.value;
    const range = dayRangeFor(date);
    if (!range) {
      invalidateDay();
      say('Choose a valid last-edited date.');
      noteDay.focus();
      return;
    }
    const scope = { date, range };
    load({ operation: 'browse', cursor: null, range }, scope);
  });
  noteDay.addEventListener('input', () => {
    if (activeDay && !dayStillCurrent(activeDay)) invalidateDay();
  });
  clearDay.addEventListener('click', () => {
    if (pending) return;
    noteDay.value = '';
    searchInDay.checked = false;
    browse(null);
  });
  recent.addEventListener('click', () => browse(null));
  restart.addEventListener('click', () => browse(null, activeDay));
  previous.addEventListener('click', () => { if (previousPage) browse(previousPage, activeDay); });
  next.addEventListener('click', () => { if (nextPage) browse(nextPage, activeDay); });
  panel.hidden = false;
})();
