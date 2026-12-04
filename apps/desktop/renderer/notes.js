(() => {
  const bridge = globalThis.symindNotesPreview;
  if (typeof bridge?.run !== 'function') return;
  const panel = document.querySelector('#notes-preview');
  const title = document.querySelector('#note-title');
  const body = document.querySelector('#note-body');
  const query = document.querySelector('#note-query');
  const searchInDay = document.querySelector('#note-search-in-day');
  const dayForm = document.querySelector('#note-day-form');
  const noteDay = document.querySelector('#note-day');
  const clearDay = document.querySelector('#note-day-clear');
  const status = document.querySelector('#notes-status');
  const results = document.querySelector('#notes-results');
  const pages = document.querySelector('#notes-pages');
  const previous = document.querySelector('#notes-previous');
  const next = document.querySelector('#notes-next');
  const restart = document.querySelector('#notes-restart');
  const detail = document.querySelector('#note-detail');
  const detailTitle = document.querySelector('#note-detail-title');
  const detailBody = document.querySelector('#note-detail-body');
  const searchSteps = document.querySelector('#note-search-steps');
  const searchPrevious = document.querySelector('#note-search-previous');
  const searchNext = document.querySelector('#note-search-next');
  const searchPosition = document.querySelector('#note-search-position');
  const findOpen = document.querySelector('#note-find-open');
  const findForm = document.querySelector('#note-find-form');
  const findInput = document.querySelector('#note-find-input');
  const findStatus = document.querySelector('#note-find-status');
  const findPrevious = document.querySelector('#note-find-previous');
  const findNext = document.querySelector('#note-find-next');
  const findClose = document.querySelector('#note-find-close');
  const close = document.querySelector('#note-close');
  const edit = document.querySelector('#note-edit');
  const remove = document.querySelector('#note-remove');
  const removeReview = document.querySelector('#note-remove-review');
  const removeTitle = document.querySelector('#note-remove-title');
  const removeCancel = document.querySelector('#note-remove-cancel');
  const removeConfirm = document.querySelector('#note-remove-confirm');
  const recent = document.querySelector('#note-list');
  const editForm = document.querySelector('#note-edit-form');
  const editTitle = document.querySelector('#note-edit-title');
  const editBody = document.querySelector('#note-edit-body');
  const editSave = document.querySelector('#note-edit-save');
  const conflict = document.querySelector('#note-conflict');
  const review = document.querySelector('#note-review');
  const latest = document.querySelector('#note-latest');
  const latestTitle = document.querySelector('#note-latest-title');
  const latestBody = document.querySelector('#note-latest-body');
  const useLatest = document.querySelector('#note-use-latest');
  let pending = false;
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
  const maxMatches = 256;
  let findStops = [];
  let findIndex = 0;
  let findText = '';
  let findCapped = false;
  const readingNote = () => !!selected && !detail.hidden && !panel.hidden;

  function resetFind(restoreFocus = false) {
    findStops = [];
    findIndex = 0;
    findText = '';
    findCapped = false;
    findInput.value = '';
    findStatus.textContent = '';
    findPrevious.disabled = true;
    findNext.disabled = true;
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
    findStops = [];
    findIndex = 0;
    findText = findInput.value;
    findCapped = false;
    findPrevious.disabled = true;
    findNext.disabled = true;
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
  function clearRemovedDetail() {
    clearReader();
    results.replaceChildren();
    clearPages();
  }
  function finishEditing() {
    editForm.reset();
    editForm.hidden = true;
    edit.hidden = false;
    remove.hidden = false;
    close.hidden = false;
    clearConflict();
    drawSearchSteps();
  }

  const dayStillCurrent = scope => activeDay === scope && noteDay.value === scope.date &&
    (!scope.search || searchInDay.checked);
  const searchStillCurrent = view => !!view && lastFilter === view.filter && activeDay === view.scope &&
    view.filter.query === query.value && searchInDay.checked === Boolean(view.scope) &&
    (!view.scope || dayStillCurrent(view.scope));

  function currentSearchIndex(view = searchView) {
    if (!searchStillCurrent(view) || !readingNote() || editing() || removal || !findForm.hidden) return -1;
    return view.entries.findIndex(entry => entry.id === selected.id && entry.button === noteOpener &&
      results.contains(entry.button));
  }

  function drawSearchSteps() {
    const index = currentSearchIndex();
    searchSteps.hidden = index < 0;
    searchPosition.textContent = index < 0 ? '' : `Result ${index + 1} of ${searchView.entries.length} in this search.`;
    searchPrevious.disabled = index <= 0;
    searchNext.disabled = index < 0 || index + 1 >= searchView.entries.length;
    for (const button of [searchPrevious, searchNext]) {
      if (pending) button.setAttribute('aria-disabled', 'true');
      else button.removeAttribute('aria-disabled');
    }
  }

  function invalidateSearchView() {
    if (!searchView) return;
    searchView = undefined;
    drawSearchSteps();
    if (status.textContent === openingSearchResult) {
      status.textContent = 'Search changed. Run Search again to move between results.';
    }
  }

  async function moveSearchResult(direction, button) {
    if (pending) return;
    const view = searchView;
    const index = currentSearchIndex(view);
    const target = index < 0 ? undefined : view.entries[index + direction];
    if (!target || !results.contains(target.button)) { drawSearchSteps(); return; }
    const wasReading = selected;
    const heldFocus = document.activeElement === button;
    await act(openingSearchResult, async () => {
      let reply;
      try { reply = await bridge.run({ operation: 'read', id: target.id }); }
      catch { /* Report only if this search and reader are still current. */ }
      if (searchView !== view || selected !== wasReading || currentSearchIndex(view) !== index ||
          !results.contains(target.button)) return;
      if (reply?.status !== 'complete' || reply.note?.id !== target.id) {
        status.textContent = reply?.status === 'not_found' ? 'This note was not found.' :
          'The preview could not load this search result. Please try again.';
        return;
      }
      showNote(reply.note, heldFocus && document.activeElement === button, target.button);
      status.textContent = 'Note opened.';
    });
  }

  searchPrevious.addEventListener('click', () => void moveSearchResult(-1, searchPrevious));
  searchNext.addEventListener('click', () => void moveSearchResult(1, searchNext));

  function dayRangeFor(date) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    if (year < 1970) return null;
    const midnight = new Date(year, month, day);
    // A midnight offset change can move the time within this calendar
    // date. Reject invalid or entirely skipped dates by round trip.
    if (midnight.getFullYear() !== year || midnight.getMonth() !== month || midnight.getDate() !== day) return null;
    const start = midnight.getTime();
    const end = new Date(year, month, day + 1).getTime();
    if (start < 0 || end > 253_402_300_800_000 || end - start < 43_200_000 || end - start >= 172_800_000) return null;
    return { start, end };
  }
  function invalidateDay() {
    if (!activeDay) return;
    const refocus = results.contains(document.activeElement) || pages.contains(document.activeElement);
    const searchedDay = activeDay.search;
    activeDay = undefined;
    lastFilter = undefined;
    searchView = undefined;
    results.replaceChildren();
    drawSearchSteps();
    clearPages();
    status.textContent = searchedDay ? 'Date search scope changed. Search again.' : 'Date selection changed. Find notes by date again.';
    if (refocus) (searchedDay && !searchInDay.checked ? query : noteDay).focus();
  }

  async function request(input) {
    const result = await bridge.run(input);
    if (result?.status === 'complete' || result?.status === 'conflict') return result;
    switch (result?.status) {
      case 'invalid':
        status.textContent = input.operation === 'search'
          ? 'Search using up to 12 words.'
          : input.operation === 'browse' && input.range ? 'Choose a valid last-edited date and start again.'
            : 'Use a non-empty title of up to 160 characters and note text of up to 64 KiB.';
        break;
      case 'not_found': status.textContent = 'This note was not found.'; break;
      default: status.textContent = 'The preview could not load or save notes. Please try again.';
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

  function showResults(notes, search, scope) {
    const entries = [];
    const items = notes.map(note => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = note.title;
      button.addEventListener('click', () => {
        if (!results.contains(button)) return;
        if (scope && !dayStillCurrent(scope)) { invalidateDay(); return; }
        void act('Opening note…', async () => {
          if (editing()) {
            status.textContent = 'Save or discard this draft before opening another note.';
            return;
          }
          const result = await request({ operation: 'read', id: note.id });
          if (scope && !dayStillCurrent(scope)) { invalidateDay(); return; }
          if (!result) return;
          showNote(result.note, true, button);
          status.textContent = 'Note opened.';
        });
      });
      entries.push({ id: note.id, button });
      item.append(button);
      return item;
    });
    results.replaceChildren(...items);
    searchView = search ? { entries, filter: lastFilter, scope } : undefined;
    drawSearchSteps();
    const noteLabel = notes.length === 1 ? 'note' : 'notes';
    if (scope && search) {
      status.textContent = notes.length ? `Showing ${notes.length} matching ${noteLabel} last edited on ${scope.date}.` :
        `No matching notes last edited on ${scope.date}.`;
    } else if (scope) {
      status.textContent = notes.length ? `Showing ${notes.length} ${noteLabel} last edited on ${scope.date}.` :
        `No notes last edited on ${scope.date}.`;
    } else {
      status.textContent = notes.length ? `Showing ${notes.length} ${noteLabel}.` :
        search ? 'No matching notes.' : 'No trial notes yet.';
    }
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
    if (!input || (!searchAlso && input.operation !== 'browse')) return;
    if (scope && !dayStillCurrent(scope)) { invalidateDay(); return; }
    if (input.operation === 'browse') {
      clearPages();
      results.replaceChildren();
    }
    try {
      const listing = await bridge.run(input);
      if (listing?.status === 'complete' && input === lastFilter && (!scope || dayStillCurrent(scope))) {
        showListing(listing, input, scope);
      }
    } catch { /* Committed notes changes stay committed if a refresh fails. */ }
  }

  async function act(message, callback) {
    if (pending) return;
    pending = true;
    panel.setAttribute('aria-busy', 'true');
    drawSearchSteps();
    status.textContent = message;
    try { await callback(); }
    catch { status.textContent = 'The preview could not load or save notes. Please try again.'; }
    finally {
      panel.removeAttribute('aria-busy');
      pending = false;
      drawSearchSteps();
    }
  }

  document.querySelector('#note-create').addEventListener('submit', event => {
    event.preventDefault();
    const draft = { operation: 'create', title: title.value, body: body.value };
    void act('Saving note…', async () => {
      const result = await request(draft);
      if (!result) return;
      // Do not discard changes typed while the save was in progress.
      if (title.value === draft.title && body.value === draft.body) event.target.reset();
      if (!editing()) showNote(result.note, false);
      await refreshListing(false);
      status.textContent = 'Trial note saved.';
    });
  });

  close.addEventListener('click', () => {
    if (pending || editing() || close.hidden || !readingNote()) return;
    const returnFocus = noteOpener?.isConnected && results.contains(noteOpener) && !noteOpener.disabled ? noteOpener : recent;
    clearReader();
    status.textContent = 'Trial note closed.';
    returnFocus.focus();
  });

  edit.addEventListener('click', () => {
    if (pending || !selected || detail.hidden) return;
    clearRemoval();
    revision = selected.revision;
    editTitle.value = selected.title;
    editBody.value = selected.body;
    edit.hidden = true;
    remove.hidden = true;
    close.hidden = true;
    editForm.hidden = false;
    drawSearchSteps();
    editTitle.focus();
  });

  remove.addEventListener('click', () => {
    if (pending || !selected || detail.hidden || editing()) return;
    removal = { id: selected.id, revision: selected.revision };
    removeTitle.textContent = selected.title;
    removeReview.hidden = false;
    drawSearchSteps();
    status.textContent = 'Review the saved trial note before removing it.';
    removeCancel.focus();
  });

  removeCancel.addEventListener('click', () => {
    if (pending || !removal || removeReview.hidden) return;
    clearRemoval();
    status.textContent = 'Removal canceled. No note was removed.';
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
      if (result?.status === 'conflict') {
        clearRemovedDetail();
        status.textContent = 'The trial note changed or is no longer available. Nothing was removed. Open it before reviewing removal again.';
        return;
      }
      if (result?.status !== 'complete') {
        status.textContent = 'The preview did not confirm removal. Reopen the trial note to check.';
        return;
      }
      clearRemovedDetail();
      await refreshListing(true);
      status.textContent = 'Reviewed trial note removed.';
    });
  });

  document.querySelector('#note-edit-cancel').addEventListener('click', () => {
    if (pending) return;
    if (reviewed) showNote(reviewed, false);
    finishEditing();
    edit.focus();
    status.textContent = 'Draft discarded.';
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
          status.textContent = 'Could not save: review the latest version first.';
          review.focus();
          return;
        }
        showNote(result.note, false);
        finishEditing();
        edit.focus();
        await refreshListing(true);
        status.textContent = 'Changes saved.';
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
    status.textContent = 'Latest saved version shown below your draft. Your draft is unchanged.';
    useLatest.focus();
  }));

  useLatest.addEventListener('click', () => {
    if (pending || !reviewed) return;
    revision = reviewed.revision;
    showNote(reviewed, false);
    clearConflict();
    status.textContent = 'Latest revision selected. Your draft is unchanged. Save when ready.';
    editTitle.focus();
  });

  function load(input, scope) {
    void act('Loading notes…', async () => {
      if (activeDay !== scope) {
        activeDay = scope;
        lastFilter = undefined;
        searchView = undefined;
        clearPages();
        results.replaceChildren();
        drawSearchSteps();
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
  document.querySelector('#note-search').addEventListener('submit', event => {
    event.preventDefault();
    if (pending) return;
    if (!searchInDay.checked) { load({ operation: 'search', query: query.value }); return; }
    const date = noteDay.value;
    const range = dayRangeFor(date);
    if (!range) {
      invalidateDay();
      status.textContent = 'Choose a valid last-edited date to limit text search.';
      noteDay.focus();
      return;
    }
    load({ operation: 'search', query: query.value, range }, { date, range, search: true });
  });
  query.addEventListener('input', () => {
    if (searchView && !searchStillCurrent(searchView)) invalidateSearchView();
  });
  searchInDay.addEventListener('change', () => {
    if (activeDay?.search && !dayStillCurrent(activeDay)) invalidateDay();
    else if (searchView && !searchStillCurrent(searchView)) invalidateSearchView();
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
      status.textContent = 'Choose a valid last-edited date.';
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
