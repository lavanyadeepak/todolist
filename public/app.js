(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const listId = Number(document.body.dataset.listId);
  const collapseKey = `tdl-collapsed-${listId}`;

  let tasks = {};
  let selected = null;
  let collapsed = new Set();
  try { collapsed = new Set(JSON.parse(localStorage.getItem(collapseKey) || '[]')); } catch { /* ignore */ }
  const saveCollapsed = () => { try { localStorage.setItem(collapseKey, JSON.stringify([...collapsed])); } catch { /* ignore */ } };

  /* ---------- helpers ---------- */
  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
  }

  const notificationLabels = {
    overdue: 'Overdue', today: 'Due today', tomorrow: 'Due tomorrow',
    next7: 'Due in the next 7 days', upcoming: 'Coming up next',
  };
  const notificationDate = (date) => date ? date.split('-').reverse().join('-') : '';
  function renderNotifications(data) {
    const scope = $('#notifications-list-filter').value;
    const agenda = Object.fromEntries(Object.entries(data.agenda).map(([key, items]) => [
      key, scope === 'active' ? items.filter((task) => task.list_id === listId) : items,
    ]));
    const total = Object.values(agenda).reduce((sum, items) => sum + items.length, 0);
    const badge = $('#notifications-count');
    badge.textContent = total;
    badge.hidden = total === 0;
    $('#notifications-date').textContent = `Incomplete dated tasks ${scope === 'active' ? 'in the active list' : 'across all lists'} · ${notificationDate(data.date)}`;
    const content = $('#notifications-content');
    content.replaceChildren();
    for (const [key, label] of Object.entries(notificationLabels)) {
      const section = document.createElement('section');
      section.className = 'notification-section';
      const heading = document.createElement('h3');
      heading.textContent = `${label} (${agenda[key].length})`;
      section.append(heading);
      if (!agenda[key].length) {
        const empty = document.createElement('p');
        empty.className = 'meta'; empty.textContent = 'None'; section.append(empty);
      } else {
        const list = document.createElement('ul');
        agenda[key].forEach((task) => {
          const item = document.createElement('li');
          const link = document.createElement('a');
          link.href = `/lists/${task.list_id}#t${task.id}`;
          link.textContent = `${task.title} — ${task.list_name}`;
          item.append(link, document.createTextNode(` · ${notificationDate(task.agenda_date)}`));
          list.append(item);
        });
        section.append(list);
      }
      content.append(section);
    }
  }
  async function loadNotifications() {
    const data = await api('GET', '/api/notifications');
    renderNotifications(data);
  }

  $('#notifications-list-filter').addEventListener('change', async () => {
    try { await loadNotifications(); } catch (e) { toast(e.message); }
  });

  $('#notifications-content').addEventListener('click', (event) => {
    const link = event.target.closest('a[href^="/lists/"]');
    if (!link) return;
    event.preventDefault();
    $('#notifications-dialog').close();
    location.href = link.href;
  });

  const pendingWrites = new Set();
  async function api(method, url, body) {
    const request = fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (method !== 'GET') pendingWrites.add(request);
    try {
      const res = await request;
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        const next = location.pathname + location.search + location.hash;
        location.assign(`/login?next=${encodeURIComponent(next)}`);
      }
      if (!res.ok) throw new Error(data.error || res.statusText);
      return data;
    } finally {
      pendingWrites.delete(request);
    }
  }
  const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); await refreshTree().catch(() => {}); } };

  const rowEl = (id) => $(`#tree-body tr[data-id="${id}"]`);
  const visibleRows = () => $$('#tree-body tr.task').filter((r) => !r.classList.contains('hidden'));
  const loadData = () => { tasks = JSON.parse($('#tasks-data').textContent || '{}'); };

  /* ---------- tree refresh (keeps panel focus intact) ---------- */
  async function refreshTree() {
    const res = await fetch(location.pathname + location.search, { headers: { Accept: 'text/html' } });
    if (!res.ok) throw new Error('Could not reload tasks');
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    $('.tasks').innerHTML = $('.tasks', doc).innerHTML;
    $('#tasks-data').textContent = $('#tasks-data', doc).textContent;
    $$('datalist').forEach((dl) => { const n = $('#' + dl.id, doc); if (n) dl.innerHTML = n.innerHTML; });
    if (!$('#filters').contains(document.activeElement)) {
      $$('#filters select').forEach((sel) => {
        const n = $(`#filters select[name="${sel.name}"]`, doc);
        if (n) { const v = sel.value; sel.innerHTML = n.innerHTML; sel.value = v; }
      });
    }
    loadData();
    applyCollapse();
    select(selected, { keepFocus: true });
  }

  function applyCollapse() {
    let hideBelow = null;
    for (const tr of $$('#tree-body tr.task')) {
      const depth = Number(tr.dataset.depth);
      if (hideBelow !== null && depth > hideBelow) { tr.classList.add('hidden'); continue; }
      hideBelow = null;
      tr.classList.remove('hidden');
      const isParent = !!$('.twisty.has', tr);
      if (isParent && collapsed.has(Number(tr.dataset.id))) { tr.classList.add('collapsed'); hideBelow = depth; }
      else tr.classList.remove('collapsed');
    }
  }

  /* ---------- selection + detail panel ---------- */
  function select(id, { keepFocus = false } = {}) {
    $$('#tree-body tr.selected').forEach((r) => r.classList.remove('selected'));
    const t = id && tasks[id];
    const panel = $('#panel');
    if (!t) { selected = null; panel.hidden = true; history.replaceState(null, '', location.pathname + location.search); return; }
    selected = id;
    const tr = rowEl(id);
    if (tr) { tr.classList.add('selected'); if (!keepFocus) tr.scrollIntoView({ block: 'nearest' }); }
    history.replaceState(null, '', `${location.pathname}${location.search}#t${id}`);
    panel.hidden = false;
    fillPanel(t);
  }

  function fillPanel(t) {
    $$('[data-field]', $('#panel')).forEach((el) => {
      const f = el.dataset.field;
      el.disabled = !!t.locked && f !== 'locked';
      if (el === document.activeElement) return;
      if (el.type === 'checkbox') el.checked = !!t[f];
      else if (f === 'color') el.value = t.color || '#000000';
      else el.value = t[f] ?? '';
    });
    $('#clear-color').disabled = !!t.locked || !t.color;
    $('#meta').textContent =
      `ID ${t.uid} · created ${t.created_at.slice(0, 16).replace('T', ' ')} · modified ${t.last_mod.slice(0, 16).replace('T', ' ')}`;
  }

  const patchTask = guard(async (id, patch) => {
    const updated = await api('PATCH', `/api/tasks/${id}`, patch);
    tasks[id] = { ...tasks[id], ...updated };
    await refreshTree();
  });

  $('#panel').addEventListener('change', (e) => {
    const el = e.target.closest('[data-field]');
    if (!el || selected == null) return;
    patchTask(selected, { [el.dataset.field]: el.type === 'checkbox' ? el.checked : el.value });
  });
  $('#clear-color').addEventListener('click', () => selected != null && patchTask(selected, { color: '' }));

  /* ---------- tree interactions (delegated) ---------- */
  const tasksEl = $('.tasks');

  tasksEl.addEventListener('click', (e) => {
    const tr = e.target.closest('tr.task');
    if (!tr) return;
    const id = Number(tr.dataset.id);
    if (e.target.matches('.twisty.has')) {
      collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id);
      saveCollapsed(); applyCollapse();
      return;
    }
    if (e.target.matches('.chk')) return; // handled by change
    select(id);
  });

  tasksEl.addEventListener('change', (e) => {
    if (!e.target.matches('.chk')) return;
    const tr = e.target.closest('tr.task');
    const id = Number(tr.dataset.id);
    select(id);
    patchTask(id, { done: e.target.checked });
  });

  tasksEl.addEventListener('dblclick', (e) => {
    const tr = e.target.closest('tr.task');
    if (tr && e.target.closest('.title, .c-title')) editTitle(tr);
  });

  function editTitle(tr) {
    const id = Number(tr.dataset.id);
    const span = $('.title', tr);
    if (!span || $('.title-edit', tr)) return;
    if (tasks[id].locked) return toast('Task is locked');
    const input = document.createElement('input');
    input.className = 'title-edit';
    input.value = tasks[id].title;
    input.maxLength = 500;
    span.replaceWith(input);
    input.focus(); input.select();
    let finished = false;
    const finish = guard(async (save) => {
      if (finished) return;
      finished = true;
      const v = input.value.trim();
      if (save && v && v !== tasks[id].title) await api('PATCH', `/api/tasks/${id}`, { title: v });
      await refreshTree();
    });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  /* ---------- toolbar actions ---------- */
  const createTask = guard(async (kind, title = 'New task') => {
    const body = { list_id: listId, title };
    if (kind === 'sub' && selected) { body.parent_id = selected; collapsed.delete(selected); saveCollapsed(); }
    else if (selected) body.after_id = selected;
    const t = await api('POST', '/api/tasks', body);
    selected = t.id;
    await refreshTree();
    const tr = rowEl(t.id);
    if (tr) { select(t.id); editTitle(tr); } else toast('Task created (hidden by the current filter)');
  });

  const deleteSelected = guard(async () => {
    if (selected == null) return;
    const tr = rowEl(selected);
    const countSubs = (id) => Object.values(tasks).filter((t) => t.parent_id === id)
      .reduce((n, t) => n + 1 + countSubs(t.id), 0);
    const subs = countSubs(selected);
    const name = tasks[selected].title;
    if (!confirm(`Delete “${name}”${subs ? ` and its ${subs} subtask(s)` : ''}?`)) return;
    // pick a neighbour to select afterwards
    const rows = visibleRows();
    const i = rows.indexOf(tr);
    const next = rows[i + 1] || rows[i - 1];
    await api('DELETE', `/api/tasks/${selected}`);
    selected = next ? Number(next.dataset.id) : null;
    await refreshTree();
  });

  const moveSelected = guard(async (action) => {
    if (selected == null) return;
    await api('POST', `/api/tasks/${selected}/move`, { action });
    if (action === 'indent') { const p = tasks[selected].parent_id; if (p) collapsed.delete(p); }
    await refreshTree();
  });

  const newList = guard(async () => {
    const name = prompt('Name for the new list');
    if (name === null) return;
    const l = await api('POST', '/api/lists', { name });
    location.href = `/lists/${l.id}`;
  });
  const deleteList = guard(async () => {
    if (!confirm('Delete this entire list and all its tasks?')) return;
    await api('DELETE', `/api/lists/${listId}`);
    location.href = '/';
  });

  const renameList = guard(async () => {
    // The current list name is already rendered in the page. There is no
    // GET /api/lists/:id endpoint, so avoid making a request that returns 404.
    const listName = $('#list-name').value || '';
    const newName = prompt('Rename list to:', listName);
    if (newName === null) return;
    const l = await api('PATCH', `/api/lists/${listId}`, { name: newName });
    document.title = `${l.name} – ToDoList Web`;
    $('#list-name').value = l.name || '';
    const opt = $(`#list-switch option[value="${listId}"]`);
    if (opt) opt.textContent = l.name || '(untitled)';
  });

  /* ---------- quick notes ---------- */
  const notesPanel = $('#quick-notes');
  const notesToggle = $('#quick-notes-toggle');
  const notesList = $('#quick-notes-list');
  const notesStatus = $('#quick-notes-status');
  const notesExpand = $('#quick-notes-expand');
  const notesSaved = new Map();
  const noteTimers = new Map();
  const noteWrites = new Map();
  let quickNotes = [];
  let notesLoaded = false;
  let noteLoadId = 0;
  const noteById = (id) => quickNotes.find((note) => note.id === Number(id));

  function selectedNoteLine(textarea) {
    const value = textarea.value;
    const start = textarea.selectionStart;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = value.indexOf('\n', start);
    return value.slice(lineStart, lineEnd < 0 ? value.length : lineEnd).trim();
  }
  function updatePromoteButton(textarea) {
    const card = textarea.closest('[data-note-id]');
    $('[data-note-promote]', card).disabled = !selectedNoteLine(textarea);
  }
  function renderQuickNotes(focusId = null) {
    notesList.replaceChildren();
    if (!quickNotes.length) {
      const empty = document.createElement('p');
      empty.className = 'quick-notes-empty';
      empty.textContent = 'No notes yet. Add one below.';
      notesList.append(empty);
      return;
    }

    quickNotes.forEach((note) => {
      const card = document.createElement('article');
      card.className = 'quick-note';
      card.dataset.noteId = note.id;

      const header = document.createElement('header');
      header.className = 'quick-note-header';
      const scope = document.createElement('button');
      scope.type = 'button';
      scope.className = 'small';
      scope.dataset.noteScope = '';
      scope.textContent = note.scope === 'global' ? '🌐 Global' : '📋 This list';
      scope.setAttribute('aria-label', `Change note scope from ${note.scope === 'global' ? 'global' : 'this list'}`);
      const status = document.createElement('span');
      status.className = 'meta';
      status.dataset.noteStatus = '';
      status.setAttribute('role', 'status');
      status.textContent = notesSaved.get(note.id) === note.content ? 'Saved' : '';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'small';
      remove.dataset.noteDelete = '';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Delete note');
      header.append(scope, status, remove);

      const textarea = document.createElement('textarea');
      textarea.dataset.noteContent = '';
      textarea.setAttribute('aria-label', `${note.scope === 'global' ? 'Global' : 'This list'} note`);
      textarea.placeholder = 'Write a note…';
      textarea.rows = 5;
      textarea.value = note.content;

      const actions = document.createElement('footer');
      actions.className = 'quick-note-actions';
      const promote = document.createElement('button');
      promote.type = 'button';
      promote.dataset.notePromote = '';
      promote.textContent = '＋ Task';
      promote.disabled = !selectedNoteLine(textarea);
      actions.append(promote);

      card.append(header, textarea, actions);
      notesList.append(card);
      if (note.id === focusId) {
        card.scrollIntoView({ block: 'nearest' });
        textarea.focus({ preventScroll: true });
      }
    });
  }

  function queueNoteWrite(note, patch) {
    const previous = noteWrites.get(note.id) || Promise.resolve();
    const request = previous.catch(() => {}).then(() => api('PATCH', `/api/notes/${note.id}`, {
      list_id: listId,
      ...patch,
    }));
    noteWrites.set(note.id, request.catch(() => {}));
    return request;
  }

  function saveQuickNote(note) {
    const content = note.content;
    if (notesSaved.get(note.id) === content) return;
    const card = $(`[data-note-id="${note.id}"]`, notesList);
    const status = $('[data-note-status]', card);
    status.textContent = 'Saving…';
    queueNoteWrite(note, { content }).then((updated) => {
      notesSaved.set(note.id, content);
      note.updated_at = updated.updated_at;
      if (note.content === content) status.textContent = 'Saved';
    }).catch((error) => {
      status.textContent = 'Save failed';
      toast(error.message);
    });
  }

  function scheduleQuickNoteSave(note) {
    clearTimeout(noteTimers.get(note.id));
    const card = $(`[data-note-id="${note.id}"]`, notesList);
    $('[data-note-status]', card).textContent = 'Unsaved';
    noteTimers.set(note.id, setTimeout(() => {
      noteTimers.delete(note.id);
      saveQuickNote(note);
    }, 500));
  }

  async function loadQuickNotes() {
    const requestId = ++noteLoadId;
    notesStatus.textContent = 'Loading…';
    const addButtons = $$('#quick-notes-add-list, #quick-notes-add-global');
    addButtons.forEach((button) => { button.disabled = true; });
    try {
      const result = await api('GET', `/api/notes?list_id=${listId}`);
      if (requestId !== noteLoadId) return;
      quickNotes = result.notes;
      quickNotes.forEach((note) => notesSaved.set(note.id, note.content));
      notesLoaded = true;
      notesStatus.textContent = '';
      renderQuickNotes();
    } catch (error) {
      if (requestId !== noteLoadId) return;
      notesStatus.textContent = 'Load failed';
      toast(error.message);
    } finally {
      if (requestId === noteLoadId) addButtons.forEach((button) => { button.disabled = false; });
    }
  }

  async function addQuickNote(scope) {
    const buttons = $$('#quick-notes-add-list, #quick-notes-add-global');
    buttons.forEach((button) => { button.disabled = true; });
    try {
      const note = await api('POST', '/api/notes', { list_id: listId, scope, content: '' });
      quickNotes.push(note);
      notesSaved.set(note.id, '');
      notesLoaded = true;
      renderQuickNotes(note.id);
    } catch (error) {
      toast(error.message);
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
    }
  }

  notesToggle.addEventListener('click', () => {
    const isOpen = notesToggle.getAttribute('aria-expanded') === 'true';
    notesToggle.setAttribute('aria-expanded', String(!isOpen));
    notesPanel.classList.toggle('open', !isOpen);
    notesPanel.classList.remove('expanded');
    notesExpand.setAttribute('aria-expanded', 'false');
    notesExpand.setAttribute('aria-label', 'Expand notes grid');
    notesExpand.title = 'Expand notes grid';
    notesExpand.textContent = '⋯';
    notesPanel.setAttribute('aria-hidden', String(isOpen));
    notesPanel.inert = isOpen;
    if (!isOpen && !notesLoaded) loadQuickNotes();
  });
  notesExpand.addEventListener('click', () => {
    const expanded = notesPanel.classList.toggle('expanded');
    notesExpand.setAttribute('aria-expanded', String(expanded));
    notesExpand.setAttribute('aria-label', expanded ? 'Close expanded notes grid' : 'Expand notes grid');
    notesExpand.title = expanded ? 'Close expanded notes grid' : 'Expand notes grid';
    notesExpand.textContent = expanded ? '×' : '⋯';
  });

  $('#quick-notes-add-list').addEventListener('click', () => addQuickNote('list'));
  $('#quick-notes-add-global').addEventListener('click', () => addQuickNote('global'));

  notesList.addEventListener('input', (event) => {
    const textarea = event.target.closest('[data-note-content]');
    if (!textarea) return;
    const note = noteById(textarea.closest('[data-note-id]').dataset.noteId);
    note.content = textarea.value;
    updatePromoteButton(textarea);
    scheduleQuickNoteSave(note);
  });
  ['click', 'keyup', 'select', 'mouseup'].forEach((eventName) => {
    notesList.addEventListener(eventName, (event) => {
      const textarea = event.target.closest('[data-note-content]');
      if (textarea) updatePromoteButton(textarea);
    });
  });

  notesList.addEventListener('click', async (event) => {
    const card = event.target.closest('[data-note-id]');
    if (!card) return;
    const note = noteById(card.dataset.noteId);

    if (event.target.closest('[data-note-scope]')) {
      const button = event.target.closest('[data-note-scope]');
      const oldScope = note.scope;
      const scope = oldScope === 'global' ? 'list' : 'global';
      button.disabled = true;
      note.scope = scope;
      button.textContent = scope === 'global' ? '🌐 Global' : '📋 This list';
      button.setAttribute('aria-label', `Change note scope from ${scope === 'global' ? 'global' : 'this list'}`);
      card.querySelector('[data-note-content]').setAttribute('aria-label', `${scope === 'global' ? 'Global' : 'This list'} note`);
      const status = $('[data-note-status]', card);
      status.textContent = 'Saving…';
      try {
        const updated = await queueNoteWrite(note, { scope });
        note.updated_at = updated.updated_at;
        status.textContent = notesSaved.get(note.id) === note.content ? 'Saved' : 'Unsaved';
      } catch (error) {
        note.scope = oldScope;
        button.textContent = oldScope === 'global' ? '🌐 Global' : '📋 This list';
        button.setAttribute('aria-label', `Change note scope from ${oldScope === 'global' ? 'global' : 'this list'}`);
        card.querySelector('[data-note-content]').setAttribute('aria-label', `${oldScope === 'global' ? 'Global' : 'This list'} note`);
        status.textContent = 'Save failed';
        toast(error.message);
      } finally {
        button.disabled = false;
      }
      return;
    }

    if (event.target.closest('[data-note-delete]')) {
      if (!confirm('Delete this note?')) return;
      card.querySelectorAll('button, textarea').forEach((control) => { control.disabled = true; });
      clearTimeout(noteTimers.get(note.id));
      try {
        await noteWrites.get(note.id);
        await api('DELETE', `/api/notes/${note.id}`, { list_id: listId });
        quickNotes = quickNotes.filter((item) => item.id !== note.id);
        notesSaved.delete(note.id);
        noteWrites.delete(note.id);
        noteTimers.delete(note.id);
        renderQuickNotes();
      } catch (error) {
        card.querySelectorAll('button, textarea').forEach((control) => { control.disabled = false; });
        toast(error.message);
      }
      return;
    }

    if (!event.target.closest('[data-note-promote]')) return;
    const title = selectedNoteLine($('[data-note-content]', card));
    if (!title) return;
    createTask('task', title);
  });

  const actions = {
    new: () => createTask('task'), sub: () => createTask('sub'), delete: deleteSelected,
    up: () => moveSelected('up'), down: () => moveSelected('down'),
    indent: () => moveSelected('indent'), outdent: () => moveSelected('outdent'),
    expand: () => { collapsed.clear(); saveCollapsed(); applyCollapse(); },
    collapse: () => { $$('#tree-body tr.task').forEach((r) => { if ($('.twisty.has', r)) collapsed.add(Number(r.dataset.id)); }); saveCollapsed(); applyCollapse(); },
    newlist: newList, deletelist: deleteList, renamelist: renameList,
  };
  $('.toolbar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (b) actions[b.dataset.act]();
  });

  /* ---------- project / list header ---------- */
  $('#list-name').addEventListener('change', guard(async (e) => {
    const l = await api('PATCH', `/api/lists/${listId}`, { name: e.target.value });
    document.title = `${l.name} – ToDoList Web`;
    const opt = $(`#list-switch option[value="${listId}"]`);
    if (opt) opt.textContent = l.name || '(untitled)';
  }));
  $('#list-switch').addEventListener('change', (e) => { location.href = `/lists/${e.target.value}`; });
  $('#filters').addEventListener('change', () => $('#filters').submit());
  $('#download-backup').addEventListener('click', async (e) => {
    if (!pendingWrites.size) return;
    e.preventDefault();
    await Promise.allSettled([...pendingWrites]);
    location.href = e.currentTarget.href;
  });
  let drivePopup;
  const drivePanel = $('#drive-backup-panel');
  const driveStatus = $('#drive-backup-status');
  $('#drive-backup-close').addEventListener('click', () => {
    drivePanel.hidden = true;
    if (drivePopup && !drivePopup.closed) drivePopup.close();
  });
  $('#drive-backup').addEventListener('click', async (e) => {
    e.preventDefault();
    drivePanel.hidden = false;
    driveStatus.textContent = 'Preparing the latest database backup…';
    drivePopup = window.open('about:blank', 'todolistGoogleDrive', 'popup,width=560,height=720');
    if (!drivePopup) {
      driveStatus.textContent = 'Please allow popups for this site, then try again.';
      return;
    }
    if (pendingWrites.size) await Promise.allSettled([...pendingWrites]);
    driveStatus.textContent = 'Waiting for Google authorization and upload…';
    drivePopup.location.href = e.currentTarget.href;
  });
  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin || event.data?.type !== 'todolist-google-drive-backup') return;
    if (event.data.ok) {
      driveStatus.textContent = `Backup uploaded to Google Drive: ${event.data.file}`;
      if (drivePopup && !drivePopup.closed) drivePopup.close();
    }
  });
  $('#notifications-button').addEventListener('click', async () => {
    try {
      await loadNotifications();
      $('#notifications-dialog').showModal();
    } catch (e) { toast(e.message); }
  });
  $('#notifications-email').addEventListener('click', guard(async () => {
    const button = $('#notifications-email');
    const status = $('#notifications-email-status');
    button.disabled = true; status.textContent = 'Sending…';
    try {
      await api('POST', '/api/notifications/email');
      status.textContent = 'Email sent.';
    } catch (e) {
      status.textContent = e.message;
      throw e;
    } finally { button.disabled = false; }
  }));

  /* ---------- keyboard ---------- */
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea, select')) return;
    const rows = visibleRows();
    const i = rows.findIndex((r) => Number(r.dataset.id) === selected);

    if (e.altKey && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      actions[{ ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'outdent', ArrowRight: 'indent' }[e.key]]();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const r = rows[i === -1 ? 0 : Math.min(rows.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (r) select(Number(r.dataset.id));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const tr = rows[i];
      if (tr && $('.twisty.has', tr)) {
        e.key === 'ArrowLeft' ? collapsed.add(selected) : collapsed.delete(selected);
        saveCollapsed(); applyCollapse();
      }
    } else if (e.key === 'Insert') { e.preventDefault(); actions[e.ctrlKey ? 'sub' : 'new'](); }
    else if (e.key === 'Delete') { e.preventDefault(); deleteSelected(); }
    else if (e.key === 'F2' && rows[i]) { e.preventDefault(); editTitle(rows[i]); }
  });

  /* ---------- init ---------- */
  loadData();
  applyCollapse();
  loadNotifications().catch(() => {});
  const m = location.hash.match(/^#t(\d+)$/);
  if (m) {
    let id = Number(m[1]);
    while (tasks[id]?.parent_id) {
      collapsed.delete(id = tasks[id].parent_id);
    }
    saveCollapsed();
    applyCollapse();
    select(Number(m[1]));
  } else select(null);
})();
