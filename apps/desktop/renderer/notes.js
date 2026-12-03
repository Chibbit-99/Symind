(() => {
  const bridge = globalThis.symindNotesPreview;
  if (typeof bridge?.run !== 'function') return;
  const panel = document.querySelector('#notes-preview');
  const title = document.querySelector('#note-title');
  const body = document.querySelector('#note-body');
  const query = document.querySelector('#note-query');
  const status = document.querySelector('#notes-status');
  const results = document.querySelector('#notes-results');
  const detail = document.querySelector('#note-detail');
  const detailTitle = document.querySelector('#note-detail-title');
  const detailBody = document.querySelector('#note-detail-body');
  let pending = false;

  async function request(input) {
    const result = await bridge.run(input);
    if (result?.status === 'complete') return result;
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
      showNote(result.note, false);
      status.textContent = 'Trial note saved.';
    });
  });

  function load(input) {
    void act('Loading notes…', async () => {
      const result = await request(input);
      if (!result) return;
      detail.hidden = true;
      showResults(result.notes, input.operation === 'search');
    });
  }
  document.querySelector('#note-search').addEventListener('submit', event => {
    event.preventDefault();
    load({ operation: 'search', query: query.value });
  });
  document.querySelector('#note-list').addEventListener('click', () => load({ operation: 'list' }));
  panel.hidden = false;
})();
