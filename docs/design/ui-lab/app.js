const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char]));
const tag = (text, color = "") => `<span class="tag ${color}">${text}</span>`;
const bubble = (name, color = "") => `<span class="icon-block ${color}">${icon(name)}</span>`;
const titles = { today: "Today", inbox: "Inbox", goals: "Goals", connections: "Connections", browser: "Browser" };
const initial = {
  review: "pending",
  tasks: [
    { id: 1, title: "Revise linear equations", subject: "Mathematics · Google Classroom", due: "Today", tone: "peach", done: false },
    { id: 2, title: "Finish persuasive essay outline", subject: "English · Personal task", due: "Tomorrow", tone: "", done: false },
    { id: 3, title: "Review cell structure flashcards", subject: "Biology · Study plan", due: "Friday", tone: "mint", done: false }
  ],
  events: [
    { title: "Maths quiz moved to Friday", detail: "Google Classroom · 8:15 am", icon: "calendar", tone: "" },
    { title: "Weekly revision goal checked", detail: "2 sources checked · 8:00 am", icon: "check", tone: "mint" }
  ],
  goals: [
    { id: 1, title: "School-day deadline check", source: "Classroom + Calendar", cadence: "School days at 8 am", paused: false },
    { id: 2, title: "Weekly revision plan", source: "Study planner", cadence: "Sundays at 5 pm", paused: false }
  ],
  connections: { classroom: true, calendar: true, canvas: false },
  browser: "idle",
  used: 4,
  online: true,
  answer: "",
  theme: null
};
function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem("symind-ui-lab-v1"));
    return saved ? { ...initial, ...saved } : structuredClone(initial);
  } catch {
    return structuredClone(initial);
  }
}
let state = restore();
let page = "today";
let toastTimer;
let browserTimer;
const content = document.querySelector("#content");
const dialog = document.querySelector("#dialog");
const dialogBody = document.querySelector("#dialog-body");

function save() {
  try { localStorage.setItem("symind-ui-lab-v1", JSON.stringify(state)); } catch {}
}
function toast(message) {
  const node = document.querySelector("#toast");
  node.textContent = message;
  node.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("visible"), 3300);
}
function record(title, detail, glyph = "check", tone = "mint") {
  state.events.unshift({ title, detail, icon: glyph, tone });
  state.events = state.events.slice(0, 10);
}
function heading(title, desc, action = "", date = "") {
  return `<div class="heading"><div><h1 tabindex="-1">${title}</h1><p>${desc}${date ? ` · ${date}` : ""}</p></div>${action}</div>`;
}
function renderTasks() {
  return state.tasks.map(task => `<div class="item ${task.done ? "done" : ""}">
    <button class="check" data-action="task" data-id="${task.id}" aria-pressed="${task.done}" aria-label="${escape(task.title)}">${task.done ? icon("check") : ""}</button>
    <div class="item-text"><strong>${escape(task.title)}</strong><small>${escape(task.subject)}</small></div>
    ${tag(escape(task.due), task.tone)}
  </div>`).join("");
}
function renderEvents(limit) {
  return state.events.slice(0, limit).map(event => `<div class="item feed">
    ${bubble(event.icon, event.tone)}<div class="item-text"><strong>${escape(event.title)}</strong><small>${escape(event.detail)}</small></div>
  </div>`).join("");
}
function renderToday() {
  const pending = state.review === "pending";
  const accepted = state.review === "approved";
  const title = pending ? "Your maths deadline moved." : accepted ? "You’re set for maths." : "Your plan is up to date.";
  const detail = pending ? "Your quiz is now on Friday. I found a free 30-minute study slot tomorrow."
    : accepted ? "Thursday, 4:00–4:30 pm is set aside for quiz revision in your study plan."
    : "The quiz is now on Friday. You can still add your own study block.";
  const open = state.tasks.filter(task => !task.done).length;
  const activeGoals = state.goals.filter(goal => !goal.paused).length;
  const connectedSources = Object.values(state.connections).filter(Boolean).length;
  const workspaceCards = [
    { heading: "Goals", icon: "target", color: "", summary: `${activeGoals} active ${activeGoals === 1 ? "goal" : "goals"}`, page: "goals", action: "View goals" },
    { heading: "Connections", icon: "link", color: "mint", summary: `${connectedSources} connected ${connectedSources === 1 ? "source" : "sources"}`, page: "connections", action: "Manage sources" },
    { heading: "Browser", icon: "browser", color: "peach", summary: state.used >= 10 ? "Cloud time exhausted · Local fallback" : `${state.used} of 10 cloud minutes used today`, page: "browser", action: "Open browser lab" }
  ];
  return `${heading("Study overview", "Alex Morgan", "", "Wednesday, 2 December")}
  <section class="dashboard-section" aria-labelledby="actions-title">
    <div class="section-heading"><h2 id="actions-title">Study actions</h2><button class="btn quiet" data-page="inbox">View inbox</button></div>
    <div class="panel task-list">
      <div class="task-row">
        ${bubble("calendar", pending ? "peach" : "mint")}
        <div><h3>${title}</h3><p>${detail}</p></div>
        <button class="btn btn-mini ${pending ? "primary" : ""}" ${pending ? 'data-action="review"' : 'data-page="inbox"'}>${pending ? "Review study block" : "See activity"}</button>
      </div>
      <div class="task-row">
        ${bubble("clock")}
        <div><h3>Study queue</h3><p>${open ? `${open} open ${open === 1 ? "task" : "tasks"}` : "All tasks complete"}</p></div>
        <button class="btn btn-mini" data-action="new-task">Add task</button>
      </div>
      <div class="task-row">
        ${bubble("spark", "mint")}
        <div><h3>Ask Symind</h3><p>Plan your next session or get a hint.</p></div>
        <button class="btn btn-mini" data-action="focus-ask">Open tutor</button>
      </div>
    </div>
  </section>
  <section class="dashboard-section" aria-labelledby="workspace-title">
    <div class="section-heading"><h2 id="workspace-title">Workspace</h2></div>
    <div class="decks">${workspaceCards.map(card => `<article class="deck">
      <div class="deck-top">${bubble(card.icon, card.color)}</div>
      <div><h3>${card.heading}</h3><p>${card.summary}</p></div>
      <button class="btn quiet" data-page="${card.page}">${card.action}</button>
    </article>`).join("")}</div>
  </section>
  <section class="dashboard-section panel panel-padded" aria-labelledby="activity-title">
    <div class="section-heading"><h2 id="activity-title">Agent activity</h2><button class="btn quiet" data-page="inbox">All activity</button></div>
    ${renderEvents(3)}
  </section>
  <section class="dashboard-section panel panel-padded" aria-labelledby="queue-title">
    <div class="section-heading"><h2 id="queue-title">Your tasks</h2></div>${renderTasks()}
  </section>
  <section class="dashboard-section panel panel-padded" aria-labelledby="tutor-title">
    <div class="section-heading"><h2 id="tutor-title">Ask Symind</h2></div>
    <form class="composer" id="ask-form">${icon("spark")}<input name="prompt" aria-label="Ask Symind" placeholder="What should I study next?" required maxlength="180"><button class="btn primary icon" aria-label="Send question">${icon("send")}</button></form>
    <div class="suggestions"><button class="suggestion" data-action="ask" data-prompt="Plan my evening">Plan my evening</button><button class="suggestion" data-action="ask" data-prompt="Give me a maths hint">Give me a maths hint</button></div>
    ${state.answer ? `<div class="answer" role="status"><p><strong>Symind</strong></p><p>${escape(state.answer)}</p></div>` : ""}
  </section>`;
}
function renderInbox() {
  return `${heading("Inbox", "Review decisions and see what your agent has checked.")}<div class="stack">
    <section class="card"><div class="card-title"><h2>Approvals</h2>${tag(state.review === "pending" ? "Needs review" : "Up to date", state.review === "pending" ? "peach" : "mint")}</div>
    <div class="item">${bubble("calendar")}<div class="item-text"><strong>Schedule maths quiz revision</strong><small>${state.review === "pending" ? "Thursday · 4:00–4:30 pm · Study calendar" : state.review === "approved" ? "Approved · Added to your demo study plan" : "Dismissed"}</small></div>${state.review === "pending" ? '<button class="btn primary" data-action="review">Review</button>' : ""}</div></section>
    <section class="card"><div class="card-title"><h2>Activity</h2></div>${renderEvents(10)}</section></div>`;
}
function renderGoals() {
  return `${heading("Goals", "Give Symind recurring work and choose when it should check in.", `<button class="btn primary" data-action="new-goal">${icon("plus")} New goal</button>`)}
  <div class="list-grid">${state.goals.map(goal => `<section class="card"><div class="card-title">${bubble("target")}${tag(goal.paused ? "Paused" : "Active", goal.paused ? "gray" : "mint")}</div>
  <h2>${escape(goal.title)}</h2><p class="meta">${escape(goal.cadence)}</p><p class="details">${escape(goal.source)}</p>
  <div class="row-actions"><button class="btn soft" data-action="run-goal" data-id="${goal.id}" ${goal.paused ? "disabled" : ""}>Run now</button><button class="btn" data-action="toggle-goal" data-id="${goal.id}">${goal.paused ? "Resume" : "Pause"}</button></div></section>`).join("")}</div>`;
}
const connectionNames = { classroom: "Google Classroom", calendar: "Google Calendar", canvas: "Canvas iCalendar" };
function renderConnections() {
  const sources = { classroom: "Assignment titles, due dates, and source links.", calendar: "Study availability and approved time blocks.", canvas: "Assignment deadlines from a school calendar feed." };
  return `${heading("Connections", "Choose which sources Symind can use in its plans.")}<div class="list-grid">
  ${Object.entries(connectionNames).map(([id, name]) => `<section class="card"><div class="card-title">${bubble(id === "calendar" ? "calendar" : "link")}${tag(state.connections[id] ? "Connected" : "Disconnected", state.connections[id] ? "mint" : "gray")}</div>
  <h2>${name}</h2><p class="details">${sources[id]}</p><button class="btn ${state.connections[id] ? "" : "soft"}" data-action="connection" data-id="${id}">${state.connections[id] ? "Disconnect demo source" : "Connect demo source"}</button></section>`).join("")}
  <section class="card"><div class="card-title">${bubble("key", "peach")}${tag("Demo", "peach")}</div><h2>AI provider</h2><p class="details">In Symind, your own provider key powers chat and tutoring. Replies here are simulated.</p></section></div>`;
}
function renderBrowser() {
  const descriptions = {
    idle: "Try a read-only job that checks the maths quiz date.",
    cloud: "The cloud browser is checking a school notice.",
    cap: "Cloud time is exhausted. Continue using the paired mini browser.",
    waiting: "The job is queued. Bring the desktop companion online to continue.",
    local: "The local mini browser is checking the notice.",
    takeover: "The demo run is paused. You have control of the mock browser.",
    stopped: "The browser run has stopped.",
    complete: "The notice confirms the maths quiz is on Friday."
  };
  const active = ["cloud", "local"].includes(state.browser);
  return `${heading("Browser lab", "Try a cloud job and see how it hands off to your computer.")}
  <div class="list-grid">
  <section class="card"><div class="card-title"><h2>Cloud browser</h2>${tag(state.used >= 10 ? "Daily limit" : "Available", state.used >= 10 ? "peach" : "mint")}</div>
  <p class="meta">${state.used} of 10 minutes used today</p><div class="meter" role="meter" aria-label="Cloud browser minutes used" aria-valuemin="0" aria-valuemax="10" aria-valuenow="${state.used}"><span style="width:${state.used * 10}%"></span></div>
  <div class="row-actions"><button class="btn primary" data-action="cloud" ${active || state.used >= 10 ? "disabled" : ""}>Run demo check</button><button class="btn" data-action="${state.used >= 10 ? "reset-cloud" : "cap"}">${state.used >= 10 ? "Reset demo budget" : "Simulate quota limit"}</button></div></section>
  <section class="card"><div class="card-title"><h2>Local mini browser</h2>${tag(state.online ? "Companion online" : "Companion offline", state.online ? "mint" : "gray")}</div>
  <p class="details">The mini browser uses your computer after the cloud limit is reached.</p>
  <div class="row-actions"><button class="btn soft" data-action="local" ${active ? "disabled" : ""}>Continue on this computer</button><button class="btn" data-action="online">${state.online ? "Go offline" : "Bring online"}</button></div></section>
  <section class="card wide"><div class="card-title"><h2>Maths notice check</h2>${bubble(state.browser === "local" ? "device" : "browser")}</div>
  <div class="notice" role="status">${descriptions[state.browser]}</div>
  ${active ? '<div class="row-actions"><button class="btn soft" data-action="takeover">Take over</button><button class="btn" data-action="stop">Stop</button></div>' : ""}
  ${state.browser === "takeover" ? '<div class="proposal-data"><strong>School notices</strong><br>Mathematics quiz · Friday, 4 December</div><div class="row-actions"><button class="btn primary" data-action="finish">Finish check</button><button class="btn" data-action="stop">Stop</button></div>' : ""}
  </section></div>`;
}
const prefersDark = window.matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const dark = state.theme ? state.theme === "dark" : prefersDark.matches;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector("#theme-toggle").setAttribute("aria-checked", String(dark));
  document.querySelector('meta[name="theme-color"]').content = dark ? "#12151b" : "#f3f4f6";
}
prefersDark.addEventListener("change", applyTheme);

function renderShell() {
  const inStudy = ["today", "inbox", "goals"].includes(page);
  const group = inStudy ? "Study" : "Workspace";
  const pages = inStudy ? ["today", "inbox", "goals"] : ["connections", "browser"];
  document.querySelector("#breadcrumb").innerHTML = `<span>${group}</span><span aria-hidden="true">/</span><strong>${titles[page]}</strong>`;
  document.querySelector("#view-tabs").innerHTML = pages.map(key =>
    `<button type="button" data-page="${key}"${page === key ? ' aria-current="page"' : ""}>${titles[key]}</button>`
  ).join("");
  const done = state.tasks.filter(task => task.done).length;
  document.querySelector("#daily-goal").innerHTML = `<div class="goal"><div class="goal-title">${icon("target")} Study queue</div>
    <progress class="meter" value="${done}" max="${state.tasks.length || 1}" aria-label="Completed study tasks"></progress>
    <p>${done} of ${state.tasks.length} tasks complete</p></div>`;
}
const views = { today: renderToday, inbox: renderInbox, goals: renderGoals, connections: renderConnections, browser: renderBrowser };
function render() {
  if (document.activeElement?.dataset.action) {
    const { action, id } = document.activeElement.dataset;
    content.innerHTML = views[page]();
    const matching = Array.from(content.querySelectorAll("[data-action]")).find(el => el.dataset.action === action && el.dataset.id === id);
    matching?.focus({ preventScroll: true });
  } else {
    content.innerHTML = views[page]();
  }
  renderShell();
  document.querySelector("#nav-count").hidden = state.review !== "pending";
  document.querySelectorAll("#nav [data-page]").forEach(button => {
    const current = button.dataset.page === page;
    button.classList.toggle("active", current);
    if (current) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  save();
}
function navigate(next) {
  page = next;
  render();
  window.scrollTo(0, 0);
  content.querySelector("h1")?.focus({ preventScroll: true });
}
function modal(title, inner) {
  dialogBody.innerHTML = `<div class="modal-head"><h2 id="dialog-title">${title}</h2><button class="btn icon" data-action="close" aria-label="Close dialog">${icon("x")}</button></div>${inner}`;
  dialog.setAttribute("aria-labelledby", "dialog-title");
  dialog.showModal();
}
function review() {
  modal("Review study block", `<p class="details">Your quiz moved to Friday. Symind found a free slot before the deadline.</p>
    <div class="proposal-data"><strong>Maths quiz revision</strong><br>Thursday, 3 December · 4:00–4:30 pm<br>Study calendar</div>
    <p class="meta">This approval updates the preview only.</p><div class="row-actions"><button class="btn" data-action="decline">Dismiss suggestion</button><button class="btn primary" data-action="approve">Approve study block</button></div>`);
}
function addTask() {
  modal("Add a task", `<form id="task-form"><label for="task-title">Task</label><input id="task-title" name="title" required maxlength="80" autofocus placeholder="e.g. Read chapter 4">
  <label for="task-date">When</label><select id="task-date" name="due"><option>Today</option><option>Tomorrow</option><option>Friday</option><option>Later</option></select>
  <div class="row-actions"><button class="btn primary">Add to study queue</button></div></form>`);
}
function addGoal() {
  modal("New recurring goal", `<form id="goal-form"><label for="goal-title">What should Symind check?</label><input id="goal-title" name="title" required maxlength="80" autofocus placeholder="e.g. Check upcoming assignments">
  <label for="goal-cadence">Schedule</label><select id="goal-cadence" name="cadence"><option>School days at 8 am</option><option>Daily at 5 pm</option><option>Sundays at 5 pm</option></select>
  <div class="row-actions"><button class="btn primary">Save goal</button></div></form>`);
}
function answer(prompt) {
  const text = prompt.toLowerCase();
  if (/math|equation|hint/.test(text)) state.answer = "Start with 3x + 5 = 17. Which operation would undo the +5? Try that on both sides before dividing by 3.";
  else if (/evening|next|plan|study|schedule/.test(text)) state.answer = "Start with 20 minutes of linear equations, then sketch the main argument for your English essay. Leave the flashcards for a quick review tomorrow.";
  else state.answer = "Try asking for a maths hint or a plan for this evening. Those are the two tutoring scenarios in this preview.";
  render();
}
function completeBrowser() {
  clearTimeout(browserTimer);
  state.browser = "complete";
  record("School notice checked", "Maths quiz confirmed for Friday · Browser demo", "browser");
  toast("Notice check completed.");
  render();
}
function startBrowser(type) {
  clearTimeout(browserTimer);
  if (type === "local" && !state.online) state.browser = "waiting";
  else {
    state.browser = type;
    if (type === "cloud") state.used = Math.min(10, state.used + 1);
    browserTimer = setTimeout(completeBrowser, 2400);
  }
  render();
}
if (["cloud", "local", "takeover"].includes(state.browser)) state.browser = state.used >= 10 ? "cap" : "idle";
document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const next = button.dataset.page;
  if (next) { navigate(next); return; }
  const { action, id, prompt } = button.dataset;
  switch (action) {
    case "theme":
      state.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      applyTheme();
      save();
      break;
    case "focus-ask": document.querySelector('#ask-form input')?.focus(); break;
    case "review": review(); break;
    case "close": dialog.close(); break;
    case "new-task": addTask(); break;
    case "new-goal": addGoal(); break;
    case "ask": answer(prompt); break;
    case "task": {
      const task = state.tasks.find(item => item.id === Number(id));
      task.done = !task.done;
      toast(task.done ? "Task completed." : "Task reopened.");
      render();
      break;
    }
    case "approve":
    case "decline":
      state.review = action === "approve" ? "approved" : "declined";
      record(action === "approve" ? "Revision block approved" : "Revision block dismissed", action === "approve" ? "Thursday, 4:00–4:30 pm · Demo calendar" : "Suggested Thursday study block", "calendar");
      dialog.close();
      render();
      toast(action === "approve" ? "Study block added to the demo calendar." : "Suggestion dismissed.");
      break;
    case "toggle-goal": {
      const goal = state.goals.find(item => item.id === Number(id));
      goal.paused = !goal.paused;
      render();
      toast(goal.paused ? "Goal paused." : "Goal resumed.");
      break;
    }
    case "run-goal": {
      const goal = state.goals.find(item => item.id === Number(id));
      record(goal.title + " checked", "Demo sources checked · Just now", "target");
      render();
      toast("Check complete. See activity in the inbox.");
      break;
    }
    case "connection":
      state.connections[id] = !state.connections[id];
      render();
      toast(connectionNames[id] + (state.connections[id] ? " connected in preview." : " disconnected in preview."));
      break;
    case "cloud": startBrowser("cloud"); break;
    case "local": startBrowser("local"); break;
    case "cap":
      clearTimeout(browserTimer);
      state.used = 10;
      state.browser = "cap";
      render();
      break;
    case "reset-cloud":
      clearTimeout(browserTimer);
      state.used = 4;
      state.browser = "idle";
      render();
      break;
    case "online":
      state.online = !state.online;
      if (!state.online && state.browser === "local") {
        clearTimeout(browserTimer);
        state.browser = "waiting";
      }
      if (state.online && state.browser === "waiting") startBrowser("local");
      else render();
      break;
    case "takeover": clearTimeout(browserTimer); state.browser = "takeover"; render(); break;
    case "stop": clearTimeout(browserTimer); state.browser = "stopped"; render(); break;
    case "finish": completeBrowser(); break;
  }
});
document.addEventListener("submit", (event) => {
  const form = event.target;
  event.preventDefault();
  const data = new FormData(form);
  if (form.id === "ask-form") {
    const prompt = data.get("prompt").trim();
    if (prompt) answer(prompt);
  } else if (form.id === "task-form" || form.id === "goal-form") {
    const title = data.get("title").trim();
    if (!title) return;
    if (form.id === "task-form") state.tasks.push({ id: Date.now(), title, subject: "Personal task", due: data.get("due"), tone: "", done: false });
    else state.goals.push({ id: Date.now(), title, source: "Study planner", cadence: data.get("cadence"), paused: false });
    dialog.close();
    render();
    toast(form.id === "task-form" ? "Task added." : "Goal saved.");
  }
});
applyTheme();
render();
