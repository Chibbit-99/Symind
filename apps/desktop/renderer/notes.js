(() => {
  const bridge = globalThis.symindNotesPreview;
  if (typeof bridge?.run !== 'function') return;
  const panel = document.querySelector('#notes-preview');
  const title = document.querySelector('#note-title');
  const body = document.querySelector('#note-body');
  const query = document.querySelector('#note-query');
  const status = document.querySelector('#notes-status');
  const results = document.querySelector('#notes-results');
  const pages = document.querySelector('#notes-pages');
  const previous = document.querySelector('#notes-previous');
  const next = document.querySelector('#notes-next');
  const restart = document.querySelector('#notes-restart');
  const detail = document.querySelector('#note-detail');
  const detailTitle = document.querySelector('#note-detail-title');
  const detailBody = document.querySelector('#note-detail-body');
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
  const useLatest = document.querySelector('#note-use-latest');
  let pending = false;
  let selected;
  let revision;
  let reviewed;
  let lastFilter;
  let removal;
  let previousPage;
  let nextPage;

  const editing = () => !editForm.hidden;
  const clearConflict = () => {
    conflict.hidden = true;
    latest.hidden = true;
    editSave.disabled = false;
    reviewed = undefined;
  };
  function clearRemoval() {
    removal = undefined;
    removeTitle.textContent = '';
    removeReview.hidden = true;
  }
  function clearRemovedDetail() {
    selected = undefined;
    revision = undefined;
    clearConflict();
    detailTitle.textContent = '';
    detailBody.textContent = '';
    document.querySelector('#note-latest-title').textContent = '';
    document.querySelector('#note-latest-body').textContent = '';
    detail.hidden = true;
    results.replaceChildren();
    clearPages();
  }
  function finishEditing() {
    editForm.reset();
    editForm.hidden = true;
    edit.hidden = false;
    remove.hidden = false;
    clearConflict();
  }

  async function request(input) {
    const result = await bridge.run(input);
    if (result?.status === 'complete' || result?.status === 'conflict') return result;
    switch (result?.status) {
      case 'invalid':
        status.textContent = input.operation === 'search'
          ? 'Search using up to 12 words.'
          : 'Use a non-empty title of up to 160 characters and note text of up to 64 KiB.';
        break;
      case 'not_found': status.textContent = 'This note was not found.'; break;
      default: status.textContent = 'The preview could not load or save notes. Please try again.';
    }
    return null;
  }

  function showNote(note, focus) {
    clearRemoval();
    selected = note;
    detailTitle.textContent = note.title;
    detailBody.textContent = note.body;
    detail.hidden = false;
    if (focus) detail.focus();
  }

  function showResults(notes, search) {
    const items = notes.map(note => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = note.title;
      button.addEventListener('click', () => act('Opening note…', async () => {
        if (editing()) {
          status.textContent = 'Save or discard this draft before opening another note.';
          return;
        }
        const result = await request({ operation: 'read', id: note.id });
        if (!result) return;
        showNote(result.note, true);
        status.textContent = 'Note opened.';
      }));
      item.append(button);
      return item;
    });
    results.replaceChildren(...items);
    status.textContent = notes.length === 0
      ? (search ? 'No matching notes.' : 'No trial notes yet.')
      : `Showing ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}.`;
  }

  function clearPages() {
    previousPage = null;
    nextPage = null;
    pages.hidden = true;
  }

  function showListing(result, input) {
    showResults(result.notes, input.operation === 'search');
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
      status.textContent = 'No notes on this page. Start from newest to refresh.';
    }
  }

  async function refreshListing(searchAlso) {
    if (!lastFilter || (!searchAlso && lastFilter.operation !== 'browse')) return;
    if (lastFilter.operation === 'browse') {
      clearPages();
      results.replaceChildren();
    }
    try {
      const listing = await bridge.run(lastFilter);
      if (listing?.status === 'complete') showListing(listing, lastFilter);
    } catch { /* Committed notes changes stay committed if a refresh fails. */ }
  }

  async function act(message, callback) {
    if (pending) return;
    pending = true;
    panel.setAttribute('aria-busy', 'true');
    status.textContent = message;
    try { await callback(); }
    catch { status.textContent = 'The preview could not load or save notes. Please try again.'; }
    finally {
      panel.removeAttribute('aria-busy');
      pending = false;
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

  edit.addEventListener('click', () => {
    if (pending || !selected || detail.hidden) return;
    clearRemoval();
    revision = selected.revision;
    editTitle.value = selected.title;
    editBody.value = selected.body;
    edit.hidden = true;
    remove.hidden = true;
    editForm.hidden = false;
    editTitle.focus();
  });

  remove.addEventListener('click', () => {
    if (pending || !selected || detail.hidden || editing()) return;
    removal = { id: selected.id, revision: selected.revision };
    removeTitle.textContent = selected.title;
    removeReview.hidden = false;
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
    document.querySelector('#note-latest-title').textContent = reviewed.title;
    document.querySelector('#note-latest-body').textContent = reviewed.body;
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

  function load(input) {
    void act('Loading notes…', async () => {
      const result = await request(input);
      if (!result) return;
      clearRemoval();
      if (!editing()) detail.hidden = true;
      lastFilter = input.operation === 'browse' ? { operation: 'browse', cursor: null } : input;
      showListing(result, input);
    });
  }
  document.querySelector('#note-search').addEventListener('submit', event => {
    event.preventDefault();
    load({ operation: 'search', query: query.value });
  });
  const browse = cursor => load({ operation: 'browse', cursor });
  recent.addEventListener('click', () => browse(null));
  restart.addEventListener('click', () => browse(null));
  previous.addEventListener('click', () => { if (previousPage) browse(previousPage); });
  next.addEventListener('click', () => { if (nextPage) browse(nextPage); });
  panel.hidden = false;
})();
