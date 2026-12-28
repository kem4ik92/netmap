"use strict";
// Все строки из сети (имена устройств, события, ошибки) вставляются ТОЛЬКО как текст
// (textContent / текстовые узлы), никогда через innerHTML.

const EMOJI = {
  pc: "🖥️", laptop: "💻", phone: "📱", tablet: "📲", tv: "📺", speaker: "🔊", console: "🎮",
  nas: "🗄️", camera: "📷", vacuum: "🧹", lamp: "💡", iot: "🔌", printer: "🖨️", unknown: "❔",
};
const ICON_NAMES = {
  pc: "Компьютер", laptop: "Ноутбук", phone: "Телефон", tablet: "Планшет", tv: "Телевизор",
  speaker: "Колонка", console: "Приставка", nas: "Хранилище", camera: "Камера", vacuum: "Пылесос",
  lamp: "Лампа", iot: "Умное устройство", printer: "Принтер", unknown: "Неизвестно",
};
const BRANCHES = ["lan", "wifi24", "wifi5"];                 // порядок по часовой стрелке
const CONN = { lan: "Кабель", wifi24: "Wi‑Fi 2.4", wifi5: "Wi‑Fi 5" };
const CONN_FULL = { lan: "Кабель", wifi24: "Wi‑Fi 2.4 ГГц", wifi5: "Wi‑Fi 5 ГГц" };
const CONN_SHORT = { lan: "🔌 Кабель", wifi24: "📶 2.4", wifi5: "📶 5" };
const DAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const DAYS_FULL = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];

let state = null;
let selected = null;        // MAC выбранного устройства
let chartHours = 24;
const $ = (id) => document.getElementById(id);
const connOf = (d) => (BRANCHES.includes(d.conn) ? d.conn : "lan");
const iconOf = (d) => d.icon || d.icon_auto || "unknown";
const emojiOf = (d) => EMOJI[iconOf(d)] || EMOJI.unknown;

const mqDesktop = matchMedia("(min-width: 1200px)");
const mqPhone = matchMedia("(max-width: 767.98px)");
const mqReduce = matchMedia("(prefers-reduced-motion: reduce)");
const reduceMotion = () => mqReduce.matches;
const onMq = (mq, fn) => (mq.addEventListener ? mq.addEventListener("change", fn) : mq.addListener(fn));

// ---------- DOM-помощники ----------
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k === "style") e.style.cssText = v;   // через CSSOM: атрибут style= запрещён CSP
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, "");
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
function svg(tag, attrs = {}, ...children) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "style") e.style.cssText = v;   // атрибут style= запрещён CSP
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
function setAttr(node, name, value) { if (node.getAttribute(name) !== value) node.setAttribute(name, value); }
function spinner() {
  return el("span", { class: "spin", "aria-hidden": "true" },
    svg("svg", { class: "spin-svg", viewBox: "0 0 24 24" },
      svg("circle", { cx: 12, cy: 12, r: 9, fill: "none", stroke: "currentColor", "stroke-width": 3, opacity: 0.25 }),
      svg("path", { d: "M21 12a9 9 0 0 0-9-9", fill: "none", stroke: "currentColor", "stroke-width": 3, "stroke-linecap": "round" })));
}
function iconX() {
  return svg("svg", { viewBox: "0 0 24 24", width: 20, height: 20, fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "aria-hidden": "true" },
    svg("path", { d: "M6 6l12 12M18 6L6 18" }));
}
function btn(text, variant, onClick, opt = {}) {
  return el("button", {
    type: "button", class: `btn btn-${variant}${opt.size ? ` btn-${opt.size}` : ""}${opt.cls ? ` ${opt.cls}` : ""}`,
    "data-k": opt.k, "aria-label": opt.label, onclick: (ev) => onClick(ev.currentTarget),
  }, text);
}
function setBusy(b, on) {
  if (!b) return;
  b.disabled = on;
  b.classList.toggle("busy", on);
  if (on) b.prepend(spinner()); else for (const s of b.querySelectorAll(".spin")) s.remove();
  if (on) b.setAttribute("aria-busy", "true"); else b.removeAttribute("aria-busy");
}
function focusables(root) {
  return [...root.querySelectorAll("a[href], button, input, select, textarea, summary, [tabindex]")]
    .filter((e) => !e.disabled && e.tabIndex >= 0 && e.getClientRects().length > 0);
}
function trapTab(container, ev) {
  const f = focusables(container);
  if (!f.length) { ev.preventDefault(); return; }
  const first = f[0], last = f[f.length - 1], a = document.activeElement;
  // фокус на самом контейнере (клик по пустому месту) — не выпускать наружу
  if (a === container) { ev.preventDefault(); (ev.shiftKey ? last : first).focus(); }
  else if (!container.contains(a)) { ev.preventDefault(); first.focus(); }
  else if (ev.shiftKey && a === first) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && a === last) { ev.preventDefault(); first.focus(); }
}
function focusSafe(e) { if (e && e.isConnected && typeof e.focus === "function") { e.focus({ preventScroll: false }); return document.activeElement === e; } return false; }

// ---------- форматирование ----------
const comma = (s) => String(s).replace(".", ",");
function fmtRate(bytesPerSec) {
  const bits = (bytesPerSec || 0) * 8;
  if (bits < 999.5) return `${bits.toFixed(0)} бит/с`;
  if (bits < 999.5e3) return `${(bits / 1e3).toFixed(0)} Кбит/с`;
  return `${comma((bits / 1e6).toFixed(1))} Мбит/с`;
}
function fmtBytes(b) {
  b = b || 0;
  if (b < 1023.5 * 1024) return `${(b / 1024).toFixed(0)} КБ`;
  if (b < 1023.95 * 1024 ** 2) return `${comma((b / 1024 ** 2).toFixed(1))} МБ`;
  return `${comma((b / 1024 ** 3).toFixed(2))} ГБ`;
}
function fmtTime(ts) {
  return new Date(ts * 1000).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
const fmtHM = (ms) => new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
// лимит для значка: от 1 Мбит/с — в Мбит/с, меньше — в кбит/с (иначе 40 кбит/с выглядели бы как «0 Мбит/с»)
const limStr = (kbps) => kbps >= 1000 ? `${comma(String(Math.round(kbps / 100) / 10))} Мбит/с` : `${kbps} кбит/с`;
function fmtDays(s) {
  const idx = [...new Set([...String(s)].map(Number).filter((i) => i >= 0 && i < 7))].sort((a, b) => a - b);
  if (idx.length === 7) return "Каждый день";
  const parts = [];
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1] === idx[j] + 1) j++;
    if (j - i >= 2) parts.push(`${DAYS[idx[i]]}–${DAYS[idx[j]]}`);
    else for (let k = i; k <= j; k++) parts.push(DAYS[idx[k]]);
    i = j + 1;
  }
  return parts.join(", ") || "—";
}
function connTag(conn, full) {
  return el("span", { class: `tag c-${conn}` }, full ? `${conn === "lan" ? "🔌" : "📶"} ${CONN_FULL[conn]}` : CONN_SHORT[conn]);
}

// ---------- API ----------
async function api(path, body) {
  const opt = body === undefined ? {} :
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  let r;
  try {
    r = await fetch(path, opt);
  } catch (e) {   // обрыв сети: вместо английского «Failed to fetch»
    throw Object.assign(new Error("Нет связи с NetMap"), { status: 0 });
  }
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && data.login && path !== "/api/login") showLogin();
  if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status });
  return data;
}

// ---------- тосты ----------
function toast(text, kind = "ok") {
  const box = $("toasts");
  const t = el("div", { class: `toast toast-${kind}` }, `${kind === "err" ? "⚠" : "✓"} ${text}`);
  box.append(t);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => {
    t.classList.add("out");
    setTimeout(() => t.remove(), reduceMotion() ? 0 : 220);
  }, 3000);
}

// ---------- тема ----------
function themeChoice() {
  try { const t = localStorage.getItem("netmap-theme"); return t === "light" || t === "dark" ? t : "auto"; }
  catch (e) { return "auto"; }
}
function applyTheme(choice) {
  try { localStorage.setItem("netmap-theme", choice); } catch (e) { /* ignore */ }
  if (choice === "light" || choice === "dark") document.documentElement.setAttribute("data-theme", choice);
  else document.documentElement.removeAttribute("data-theme");
  syncThemeControls();
}
function syncThemeControls() {
  const c = themeChoice();
  for (const b of document.querySelectorAll("[data-theme-choice]")) {
    const on = b.dataset.themeChoice === c;
    b.setAttribute("aria-checked", String(on));
    if (b.getAttribute("role") === "radio") b.tabIndex = on ? 0 : -1;
  }
}
// радиогруппа: стрелки двигают выбор (roving tabindex)
function initRadioGroup(group, onPick) {
  const radios = () => [...group.querySelectorAll('[role="radio"]')];
  group.addEventListener("click", (ev) => {
    const b = ev.target.closest('[role="radio"]');
    if (b && group.contains(b)) onPick(b);
  });
  group.addEventListener("keydown", (ev) => {
    const list = radios();
    const i = list.indexOf(document.activeElement);
    if (i < 0) return;
    let j = null;
    if (ev.key === "ArrowRight" || ev.key === "ArrowDown") j = (i + 1) % list.length;
    else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") j = (i - 1 + list.length) % list.length;
    else if (ev.key === "Home") j = 0;
    else if (ev.key === "End") j = list.length - 1;
    if (j === null) return;
    ev.preventDefault();
    list[j].focus();
    onPick(list[j]);
  });
}
function setRadio(group, attr, value) {
  for (const b of group.querySelectorAll('[role="radio"]')) {
    const on = b.dataset[attr] === value;
    b.setAttribute("aria-checked", String(on));
    b.tabIndex = on ? 0 : -1;
  }
}
initRadioGroup(document.querySelector(".theme-seg"), (b) => applyTheme(b.dataset.themeChoice));
syncThemeControls();

// ---------- меню «⋯» (телефон) ----------
const menuBtn = $("menu-btn"), menu = $("menu");
const menuItems = () => [...menu.querySelectorAll('[role^="menuitem"]')].filter((b) => !b.hidden);
function openMenu() {
  menu.hidden = false;
  menuBtn.setAttribute("aria-expanded", "true");
  const items = menuItems();
  (items.find((b) => b.getAttribute("aria-checked") === "true") || items[0]).focus();
}
function closeMenu(focusBtn) {
  if (menu.hidden) return;
  menu.hidden = true;
  menuBtn.setAttribute("aria-expanded", "false");
  if (focusBtn) menuBtn.focus();
}
menuBtn.addEventListener("click", () => (menu.hidden ? openMenu() : closeMenu(true)));
menu.addEventListener("keydown", (ev) => {
  const items = menuItems();
  const i = items.indexOf(document.activeElement);
  let j = null;
  if (ev.key === "ArrowDown") j = (i + 1) % items.length;
  else if (ev.key === "ArrowUp") j = (i - 1 + items.length) % items.length;
  else if (ev.key === "Home") j = 0;
  else if (ev.key === "End") j = items.length - 1;
  else if (ev.key === "Tab") { closeMenu(false); return; }
  if (j !== null) { ev.preventDefault(); items[j].focus(); }
});
menu.addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  if (b.dataset.themeChoice) { applyTheme(b.dataset.themeChoice); closeMenu(true); }
  else if (b.id === "menu-pin") { closeMenu(false); openPinChange(menuBtn); }
  else if (b.id === "menu-logout") { closeMenu(false); $("logout").click(); }
});
document.addEventListener("pointerdown", (ev) => {
  if (!menu.hidden && !ev.target.closest(".menu-wrap")) closeMenu(false);
});
function syncAuthButtons(auth) {
  for (const id of ["logout", "pin-open", "menu-pin", "menu-logout"]) $(id).hidden = !auth;
}

// сводка: в шапке (≥768) или во второй строке (телефон)
function placeSummary() {
  const s = $("summary");
  if (mqPhone.matches) { if (s.parentNode !== $("summary-row")) $("summary-row").append(s); }
  else if (s.parentNode !== document.querySelector(".topbar")) document.querySelector(".topbar").insertBefore(s, $("status"));
}
placeSummary();

// ---------- PIN ----------
function setFormMsg(m, kind, text) {
  m.className = `form-msg ${kind}`;
  m.textContent = text ? `${kind === "ok" ? "✓" : kind === "warn" ? "ⓘ" : "⚠"} ${text}` : "";
}
function shake(inp) {
  inp.classList.add("invalid");
  inp.classList.remove("shake");
  void inp.getBoundingClientRect();
  inp.classList.add("shake");
}
for (const id of ["pin", "pin-cur", "pin-new", "pin-new2"]) {
  $(id).addEventListener("input", (ev) => ev.target.classList.remove("invalid"));
  $(id).addEventListener("animationend", (ev) => ev.target.classList.remove("shake"));
}

function showLogin() {
  if (!$("login").hidden) return;
  state = null;
  selected = null;
  // убрать с страницы все данные о сети, а не только закрыть их экраном входа
  for (const id of ["dev-rows", "events", "map", "summary", "detail", "month-rows", "month-sel", "month-total", "month-note", "alert-text"]) $(id).replaceChildren();
  monthLoadedAt = 0;
  mapReset();
  if (typeof resetOverview === "function") resetOverview();
  sumEls = null;
  alertSig = ""; evSig = "";
  $("detail").hidden = true;
  $("detail-scrim").hidden = true;
  $("alert").hidden = true;
  $("conn-banner").hidden = true;
  for (const id of ["main", "overview"]) $(id).classList.remove("stale");
  $("net-banner").hidden = true;
  $("map-updated").hidden = true;
  $("map-empty").hidden = true;
  $("dev-empty").hidden = true;
  $("month-empty").hidden = true;
  setStatus("wait", "Требуется вход", "Вход");
  syncAuthButtons(false);
  closeMenu(false);
  setMapFull(false);
  closePinChange(false);   // и очистить набранные PIN
  $("login").hidden = false;
  document.body.classList.remove("lock");
  $("pin").value = "";
  $("pin").focus();
}

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const b = ev.submitter || $("login-form").querySelector("button");
  setBusy(b, true);
  try {
    await api("/api/login", { pin: $("pin").value });
    $("login").hidden = true;
    setFormMsg($("login-msg"), "err", "");
    $("pin").classList.remove("invalid");
    await refresh(true);
    document.querySelector(".views [aria-current]").focus({ preventScroll: true });   // фокус не должен остаться на скрытой форме входа
  } catch (e) {
    setFormMsg($("login-msg"), "err", e.message);
    shake($("pin"));
    $("pin").select();
  } finally {
    setBusy(b, false);
  }
});

// смена PIN
let pinOpener = null;
function openPinChange(opener) {
  closePinChange(false);
  pinOpener = opener || document.activeElement;
  $("pin-change").hidden = false;
  $("pin-cur").focus();
}
function closePinChange(restore = true) {
  const wasOpen = !$("pin-change").hidden;
  $("pin-change").hidden = true;
  $("pin-form").reset();
  setFormMsg($("pin-msg"), "err", "");
  for (const id of ["pin-cur", "pin-new", "pin-new2"]) $(id).classList.remove("invalid");
  $("pin-save").hidden = false;
  $("pin-cancel").textContent = "Отмена";
  if (restore && wasOpen) {
    if (!focusSafe(pinOpener) && mqPhone.matches) menuBtn.focus();
    pinOpener = null;
  }
}
$("pin-open").addEventListener("click", (ev) => openPinChange(ev.currentTarget));
$("pin-cancel").addEventListener("click", () => closePinChange());
$("pin-change").addEventListener("mousedown", (ev) => { if (ev.target === $("pin-change")) closePinChange(); });
$("pin-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const msg = $("pin-msg");
  if ($("pin-new").value !== $("pin-new2").value) {
    setFormMsg(msg, "err", "Новый PIN не совпадает с повтором");
    shake($("pin-new2"));
    $("pin-new2").select();
    return;
  }
  setBusy($("pin-save"), true);
  try {
    const r = await api("/api/pin", { current: $("pin-cur").value, new: $("pin-new").value });
    setFormMsg(msg, r.warning ? "warn" : "ok", r.warning ? `PIN изменён. ${r.warning}` : "PIN изменён и сохранён.");
    $("pin-save").hidden = true;
    $("pin-cancel").textContent = "Готово";
    for (const id of ["pin-cur", "pin-new", "pin-new2"]) $(id).value = "";
    $("pin-cancel").focus();
  } catch (e) {
    setFormMsg(msg, "err", e.message);
    if (e.status === 403) shake($("pin-cur"));
    $("pin-cur").select();
  } finally {
    setBusy($("pin-save"), false);
  }
});

$("logout").addEventListener("click", async () => {
  await api("/api/logout", {}).catch(() => {});
  showLogin();
  buildDetail();   // selected уже сброшен — карточка закроется
});

// ---------- разделы «Обзор» / «Карта» ----------
let view = "overview";
try { if (localStorage.getItem("netmap-view") === "map") view = "map"; } catch (e) { /* ignore */ }
function setView(v) {
  view = v;
  try { localStorage.setItem("netmap-view", v); } catch (e) { /* ignore */ }
  if (v !== "map") { setMapFull(false); if (selected) closeDetail(false); }
  $("overview").hidden = v !== "overview";
  $("main").hidden = v !== "map";
  for (const b of document.querySelectorAll("[data-view]")) {
    if (b.dataset.view === v) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  }
  if (state) render();
}
for (const b of document.querySelectorAll("[data-view]")) b.addEventListener("click", () => setView(b.dataset.view));
document.querySelector(".skip-link").addEventListener("click", () => setView("map"));

// ---------- опрос ----------
let lastOkAt = 0;
let polling = false;
let stateReq = 0, stateApplied = 0;   // номер запроса: поздний ответ старого опроса не затирает новое состояние
async function refresh(force) {
  if (!$("login").hidden) return;   // пока не введён PIN — не опрашиваем
  if (polling && !force) return;
  polling = true;
  const id = ++stateReq;
  try {
    const s = await api("/api/state");
    if (!$("login").hidden) return;  // пока ждали ответ, сессия закончилась
    if (id < stateApplied) return true;   // уже показан более свежий ответ
    stateApplied = id;
    state = s;
    lastOkAt = Date.now();
    setConnLost(false);
    syncAuthButtons(state.auth);
    render();
    if (Date.now() - monthLoadedAt > 15000) loadMonth();   // итог за месяц меняется медленно
    return true;
  } catch (e) {
    if (e.status === 401) return;
    if (id < stateApplied) return true;
    setConnLost(true);
    return false;
  } finally {
    if (id === stateReq) polling = false;
  }
}

function setConnLost(lost) {
  $("conn-banner").hidden = !lost;
  for (const id of ["main", "overview"]) $(id).classList.toggle("stale", lost && lastOkAt > 0);
  const upd = $("map-updated");
  if (lost && lastOkAt) { upd.hidden = false; setText(upd, `обновлено в ${fmtHM(lastOkAt)}`); }
  else upd.hidden = true;
  if (lost) setStatus("lost", "Нет связи с NetMap", "Нет связи");
}

// ---------- отрисовка ----------
function render() {
  if (!state) return;
  renderSummary();
  renderStatus();
  renderAlert();
  renderMap();
  renderTable();
  syncMonthSelected();
  renderEvents();
  if (typeof renderOverview === "function") renderOverview();   // overview.js загружается следом
  if (selected && !device()) closeDetail(false);
  updateDetailLive();
  document.body.classList.remove("is-loading");
}

let sumEls = null;
function renderSummary() {
  const box = $("summary");
  if (!sumEls || !box.contains(sumEls.chip)) {
    sumEls = { on: el("b"), total: el("span", { class: "num" }), down: el("b"), up: el("b"), both: el("b") };
    sumEls.chip = el("span", { class: "chip chip-online" }, el("span", { class: "dot", "aria-hidden": "true" }),
      el("span", {}, "В сети ", sumEls.on, " из ", sumEls.total));
    box.replaceChildren(sumEls.chip,
      el("span", { class: "chip chip-down" }, el("span", { "aria-hidden": "true" }, "↓"), el("span", { class: "sr-only" }, "Загрузка"), sumEls.down),
      el("span", { class: "chip chip-up" }, el("span", { "aria-hidden": "true" }, "↑"), el("span", { class: "sr-only" }, "Отдача"), sumEls.up),
      el("span", { class: "chip chip-both" }, sumEls.both));
  }
  const online = state.devices.filter((d) => d.online);
  const down = online.reduce((s, d) => s + d.down_bps, 0);
  const up = online.reduce((s, d) => s + d.up_bps, 0);
  setText(sumEls.on, String(online.length));
  setText(sumEls.total, String(state.devices.length));
  setText(sumEls.down, fmtRate(down));
  setText(sumEls.up, fmtRate(up));
  setText(sumEls.both, `↓ ${fmtRate(down)} · ↑ ${fmtRate(up)}`);
}

function setStatus(kind, full, short) {
  const st = $("status");
  const sig = `${kind}|${full}`;
  if (st.dataset.sig === sig) return;
  st.dataset.sig = sig;
  st.className = `chip status st-${kind}`;
  st.title = full;
  st.setAttribute("aria-label", full);
  st.replaceChildren(...[   // replaceChildren превратил бы null в текст «null»
    el("span", { class: "dot", "aria-hidden": "true" }),
    kind === "err" || kind === "lost" ? el("span", { class: "st-icon", "aria-hidden": "true" }, "⚠") : null,
    el("span", { class: "st-full" }, full),
    el("span", { class: "st-short" }, short),
    kind === "lost" ? spinner() : null].filter(Boolean));
}
function renderStatus() {
  if (state.error) setStatus("err", `Роутер (${state.router}): ${state.error}`, "Ошибка");
  else if (state.router === "mock") setStatus("mock", "Тестовый режим", "Роутер");
  else setStatus("ok", `Роутер: ${state.router}`, "Роутер");
}

let alertSig = "";
function renderAlert() {
  const fresh = state.devices.filter((d) => !d.known);
  $("alert").hidden = fresh.length === 0;
  const sig = fresh.map((d) => `${d.mac}\u0001${d.name}`).join("\u0002");
  if (sig === alertSig) return;
  alertSig = sig;
  const box = $("alert-text");
  if (!fresh.length) { box.replaceChildren(); return; }
  const parts = [el("strong", {}, `Незнакомые устройства (${fresh.length}):`), " "];
  fresh.forEach((d, i) => {
    if (i) parts.push(", ");
    const b = el("button", { type: "button", class: "btn-link", "data-mac": d.mac, title: `Открыть: ${d.name}` }, d.name);
    b.addEventListener("click", () => select(b.dataset.mac, b, { open: true }));   // ссылка «открыть», не переключатель
    parts.push(b);
  });
  parts.push(". Проверьте, что это ваши.");
  box.replaceChildren(...parts);
}

// ---------- таблицы (строки по ключу MAC: фокус и выбор переживают опрос) ----------
function syncRows(tbody, items, fill) {
  const existing = new Map();
  for (const tr of [...tbody.children]) {
    if (tr.dataset.mac && !existing.has(tr.dataset.mac)) existing.set(tr.dataset.mac, tr); else tr.remove();
  }
  const active = document.activeElement;
  const hadFocus = active && tbody.contains(active) ? active : null;
  const keep = new Set();
  items.forEach((d, i) => {
    let tr = existing.get(d.mac);
    if (!tr || keep.has(tr)) {
      tr = el("tr", { tabindex: 0 });
      tr.dataset.mac = d.mac;
      tr.addEventListener("click", () => { if (!tr.dataset.gone) select(tr.dataset.mac, tr); });
      tr.addEventListener("keydown", (ev) => {
        if ((ev.key === "Enter" || ev.key === " ") && ev.target === tr && !tr.dataset.gone) { ev.preventDefault(); select(tr.dataset.mac, tr); }
      });
    }
    fill(tr, d);
    keep.add(tr);
    const at = tbody.children[i];
    if (at !== tr) tbody.insertBefore(tr, at || null);
  });
  for (const tr of existing.values()) if (!keep.has(tr)) tr.remove();
  if (hadFocus && hadFocus.isConnected && document.activeElement !== hadFocus) hadFocus.focus({ preventScroll: true });
}

function fillDevRow(tr, d) {
  const conn = connOf(d);
  const blk = !!(d.blocked || d.sched_block);
  const sel = d.mac === selected;
  tr.className = `${d.online ? "" : "offline"}${sel ? " selected" : ""}`.trim();
  tr.setAttribute("aria-selected", String(sel));
  tr.title = `${d.name} — ${d.ip}`;
  const badges = [];
  if (!d.known) badges.push(el("span", { class: "badge badge-new" }, "новое"));
  if (d.blocked) badges.push(el("span", { class: "badge badge-danger" }, "⛔ без интернета"));
  else if (d.sched_block) badges.push(el("span", { class: "badge badge-danger" }, "⏰ по расписанию"));
  if (d.limit_down || d.limit_up) {
    badges.push(el("span", { class: "badge badge-info" },
      d.limit_down ? `⏬ ${limStr(d.limit_down)}` : `⏫ ${limStr(d.limit_up)}`));
  }
  if (!d.online) badges.push(el("span", { class: "badge badge-off" }, "офлайн"));
  tr.replaceChildren(
    el("td", { class: "c-icon" }, el("span", { class: "ico", "aria-hidden": "true" }, emojiOf(d)),
      blk ? el("span", { class: "ico-badge", "aria-hidden": "true" }, "⛔") : null),
    el("td", { class: "c-name" },
      el("div", { class: "name-line" }, el("span", { class: "nm" }, d.name), ...badges),
      el("div", { class: "sub" }, connTag(conn), el("span", { class: "mono" }, d.ip || ""))),
    el("td", { class: "c-conn" }, connTag(conn)),
    el("td", { class: "c-down" }, d.online ? `↓ ${fmtRate(d.down_bps)}` : "—",
      d.online ? el("span", { class: "v-up" }, `↑ ${fmtRate(d.up_bps)}`) : null),
    el("td", { class: "c-up" }, d.online ? fmtRate(d.up_bps) : "—"),
    el("td", { class: "c-today" }, el("span", { class: "pfx" }, "сегодня "), fmtBytes(d.today_down + d.today_up)),
  );
}

function renderTable() {
  // Сортировка по трафику за сегодня: меняется медленно, строки не прыгают под курсором
  const rows = [...state.devices].sort((a, b) => (b.online - a.online) ||
    ((b.today_down + b.today_up) - (a.today_down + a.today_up)) || a.name.localeCompare(b.name));
  $("dev-empty").hidden = rows.length > 0;
  document.querySelector(".tbl.devices").hidden = rows.length === 0;
  syncRows($("dev-rows"), rows, fillDevRow);
}

let evSig = "";
function renderEvents() {
  const list = state.events.slice(0, 40);
  const byMac = Object.fromEntries(state.devices.map((d) => [d.mac, d.name]));
  const sig = list.map((e) => `${e.id}\u0001${e.mac ? byMac[e.mac] || e.mac : ""}`).join("\u0002");
  if (sig === evSig && $("events").children.length) return;
  evSig = sig;
  const ul = $("events");
  if (!list.length) ul.replaceChildren(el("li", { class: "ev-empty" }, "Событий пока нет"));
  else ul.replaceChildren(...list.map((e) => {
    const k = String(e.kind || "");
    const icon = k === "new" ? "🆕" : k === "error" ? "⚠" : k === "alert" ? "🚨" : k === "info" ? "ⓘ" : "•";
    return el("li", { class: `ev ev-${k.replace(/[^a-z]/g, "")}` },
      el("span", { class: "ev-time" }, fmtTime(e.ts)),
      el("span", { class: "ev-icon", "aria-hidden": "true" }, icon),
      el("span", { class: "ev-text" }, e.mac ? el("b", {}, byMac[e.mac] || e.mac) : null, e.mac ? " — " : "", e.text));
  }));
  $("events-more").hidden = list.length <= 10;
}
$("events-more").addEventListener("click", (ev) => {
  const ul = $("events");
  const on = !ul.classList.contains("expanded");
  ul.classList.toggle("expanded", on);
  ev.currentTarget.textContent = on ? "Свернуть" : "Показать ещё";
  ev.currentTarget.setAttribute("aria-expanded", String(on));
});

// ---------- итог за месяц ----------
let monthLoadedAt = 0;

function monthTitle(ym) {
  const [y, m] = ym.split("-").map(Number);
  const s = new Date(y, m - 1, 1).toLocaleString("ru-RU", { month: "long" });
  return `${s[0].toUpperCase()}${s.slice(1)} ${y}`;
}

function fillMonthRow(tr, d) {
  const sel = d.mac === selected;
  // устройство могли удалить чисткой истории (90 дней без связи) — трафик остался, карточки нет
  const gone = !!state && !state.devices.some((x) => x.mac === d.mac);
  tr.className = sel ? "selected" : (gone ? "gone" : "");
  tr.setAttribute("aria-selected", String(sel));
  tr.tabIndex = gone ? -1 : 0;
  if (gone) tr.dataset.gone = "1"; else delete tr.dataset.gone;
  tr.title = gone ? `${d.name} — устройство удалено из списка (давно не появлялось)` : d.name;
  const pct = (d.share || 0) * 100;
  tr.replaceChildren(
    el("td", { class: "c-icon" }, el("span", { class: "ico", "aria-hidden": "true" }, EMOJI[d.icon] || EMOJI.unknown)),
    el("td", { class: "c-name" },
      el("div", { class: "name-line" }, el("span", { class: "nm" }, d.name)),
      el("div", { class: "sub" }, gone ? "удалено · давно не появлялось" : `↓ ${fmtBytes(d.down)} · ↑ ${fmtBytes(d.up)}`)),
    el("td", { class: "c-down" }, fmtBytes(d.down)),
    el("td", { class: "c-up" }, fmtBytes(d.up)),
    el("td", { class: "c-total" }, el("b", {}, fmtBytes(d.down + d.up))),
    el("td", { class: "c-share" }, el("span", { class: "share" },
      el("span", { class: "share-bar", "aria-hidden": "true" },
        el("i", { style: pct > 0 ? `width: max(2px, ${pct.toFixed(1)}%)` : "width: 0" })),
      el("span", { class: "share-pct" }, `${comma(pct.toFixed(d.share < 0.1 ? 1 : 0))}%`))),
  );
}
function syncMonthSelected() {
  for (const tr of $("month-rows").children) {
    if (!tr.dataset.mac) continue;
    const sel = tr.dataset.mac === selected;
    tr.classList.toggle("selected", sel);
    tr.setAttribute("aria-selected", String(sel));
  }
}

let monthReq = 0;
let monthPicked = false;   // выбрал ли пользователь прошлый месяц сам; иначе всегда показываем текущий
async function loadMonth() {
  monthLoadedAt = Date.now();
  const sel = $("month-sel");
  const req = ++monthReq;
  let m;
  try {
    // без выбора — запрос без month: 1-го числа панель сама перейдёт на новый месяц
    m = await api(`/api/month${monthPicked && sel.value ? `?month=${encodeURIComponent(sel.value)}` : ""}`);
  } catch (e) {
    return;   // 401 обработан в api(); остальное — попробуем при следующем обновлении
  }
  if (req !== monthReq) return;   // пришёл ответ на устаревший запрос — показываем только последний
  if (!$("login").hidden) return;
  // список месяцев перестраиваем, только если он изменился (чтобы не сбить выбор)
  const opts = [...sel.options].map((o) => o.value).join();
  if (opts !== m.months.join()) {
    sel.replaceChildren(...m.months.map((ym) => el("option", { value: ym, selected: ym === m.month }, monthTitle(ym))));
  }

  const total = m.total_down + m.total_up;
  $("month-total").replaceChildren(
    el("span", { class: "month-big" }, fmtBytes(total)),
    el("span", { class: "month-sub" }, `↓ ${fmtBytes(m.total_down)} · ↑ ${fmtBytes(m.total_up)}`));

  const note = $("month-note");
  const expected = m.days_so_far;
  const partial = m.days_with_data > 0 && m.days_with_data < expected;
  note.className = `month-note${partial ? " warn" : ""}`;
  note.textContent = m.days_with_data === 0
    ? ""
    : `${partial ? "ⓘ " : ""}Данные есть за ${m.days_with_data} из ${expected} ${m.current ? "прошедших дней месяца" : "дней"}.` +
      (partial ? " В остальные дни программа не работала — итог неполный." : "");

  const empty = m.devices.length === 0;
  $("month-empty").hidden = !empty;
  document.querySelector(".tbl.month").hidden = empty;
  $("month-total").hidden = empty;
  syncRows($("month-rows"), m.devices, fillMonthRow);
}

$("month-sel").addEventListener("change", () => {
  monthPicked = $("month-sel").selectedIndex > 0;   // первый в списке — текущий месяц
  loadMonth();
});

// ---------- карта сети ----------
const R_HUB = 130, R0 = 260, BLOCK_H = 92, NODE_SHIFT = 20;   // центр отпечатка ниже центра круга на 20
const M = {
  vp: null, gBranch: null, gLinks: null, gHubs: null, gNodes: null,
  nodes: new Map(), hubs: {}, key: null, world: null,
  view: { k: 1, tx: 0, ty: 0 }, W: 0, H: 0, userMoved: false,
  viewRaf: 0, posRaf: 0, dragged: false, hintShown: false,
};
const mapSvg = $("map");
const f1 = (v) => (Math.round(v * 10) / 10).toString();
const easeOut = (t) => 1 - Math.pow(1 - t, 3);
let measureCtx = null;
function measure(text, font) {
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}
const fontFamily = () => getComputedStyle(document.documentElement).getPropertyValue("--font").trim() || "sans-serif";
function truncName(s) {
  const a = Array.from(String(s));
  return a.length > 16 ? `${a.slice(0, 15).join("")}…` : String(s);
}
const lineW = (mbps) => Math.min(10, Math.max(2, 2 + 2.6 * Math.log10(1 + 4 * Math.max(0, mbps))));

function mapReset() {
  cancelAnimationFrame(M.viewRaf); cancelAnimationFrame(M.posRaf);
  M.vp = null; M.nodes.clear(); M.hubs = {}; M.key = null; M.world = null; M.userMoved = false;
}
function mapEnsure() {
  if (M.vp && M.vp.parentNode === mapSvg) return;
  mapReset();
  M.gBranch = svg("g", { class: "branches" });
  M.gLinks = svg("g", { class: "links" });
  M.gHubs = svg("g", { class: "hubs" });
  M.gNodes = svg("g", { class: "nodes" });
  const router = svg("g", { class: "router", "aria-hidden": "true" },
    svg("circle", { class: "router-circle", r: 44 }),
    svg("text", { class: "router-emoji" }, "📡"),
    svg("text", { class: "router-lbl", y: 64 }, "Роутер"));
  M.gTop = svg("g", { class: "callouts", "aria-hidden": "true" });   // крупные подписи поверх всего
  M.vp = svg("g", { class: "viewport" }, M.gBranch, M.gLinks, M.gHubs, M.gNodes, router, M.gTop);
  mapSvg.replaceChildren(M.vp);
  applyView();
}

/* 5.4 Раскладка без наложений. groups: {lan:[], wifi24:[], wifi5:[]} уже отсортированы. */
function computeLayout(groups) {
  const ff = fontFamily();
  const speedW = measure("↓ 888,8 Кбит/с", `400 12px ${ff}`);
  const rhoOf = (w) => 0.5 * Math.hypot(Math.max(w, 52), BLOCK_H) + 6;
  const info = {};
  let wSum = 0;
  for (const c of BRANCHES) {
    const items = groups[c].map((d) => {
      const label = truncName(d.name);
      const nameW = measure(label, `600 13px ${ff}`);
      const labelW = Math.max(nameW, speedW) + 12;
      return { d, label, nameW, labelW, rho: rhoOf(labelW) };
    });
    const rhoB = items.length ? Math.max(...items.map((i) => i.rho)) : rhoOf(speedW + 12);
    const w = Math.max(items.length, 1) * rhoB + 40;
    info[c] = { items, rhoB, w };
    wSum += w;
  }
  // шаг 2: секторы, минимум 70°, остальные перенормировать пропорционально весу
  const MIN = (70 * Math.PI) / 180, TAU = 2 * Math.PI;
  const theta = {};
  const fixed = new Set();
  for (const c of BRANCHES) theta[c] = (TAU * info[c].w) / wSum;
  for (let iter = 0; iter < BRANCHES.length; iter++) {
    let changed = false;
    for (const c of BRANCHES) if (!fixed.has(c) && theta[c] < MIN) { fixed.add(c); changed = true; }
    if (!changed) break;
    const rest = TAU - fixed.size * MIN;
    const wFree = BRANCHES.filter((c) => !fixed.has(c)).reduce((s, c) => s + info[c].w, 0);
    for (const c of BRANCHES) theta[c] = fixed.has(c) ? MIN : (rest * info[c].w) / wFree;
  }
  // середина «Кабеля» — 180°, дальше по часовой (в SVG угол растёт по часовой)
  let acc = Math.PI - theta.lan / 2;
  const phi = {};
  for (const c of BRANCHES) { phi[c] = acc + theta[c] / 2; acc += theta[c]; }

  const pos = new Map();
  const hubs = {};
  const box = { minX: -70, minY: -60, maxX: 70, maxY: 84 };   // роутер с подписью
  const grow = (x0, y0, x1, y1) => {
    box.minX = Math.min(box.minX, x0); box.minY = Math.min(box.minY, y0);
    box.maxX = Math.max(box.maxX, x1); box.maxY = Math.max(box.maxY, y1);
  };
  // Подпись хаба «Кабель · 3»: снаружи хаба, без наложения на хаб, роутер и узлы ветки.
  const placed = [[-44, -44, 44, 74]];                       // роутер с подписью
  const ew = measure("нет устройств", `400 12px ${ff}`) + 12;
  const hit = (r, list) => list.some((q) => r[0] < q[2] && q[0] < r[2] && r[1] < q[3] && q[1] < r[3]);
  function placeHubLabel(c, hx, hy) {
    const n = info[c].items.length, ph = phi[c];
    const co = Math.cos(ph), si = Math.sin(ph);
    const label = `${CONN[c]} · ${n}`;
    const lw = measure(label, `600 13px ${ff}`) + 12, lh = 22;
    const rects = BRANCHES.flatMap((b) => info[b].nodeRects || []);
    const tRad = Math.min(Math.abs(co) > 1e-6 ? (40 + lw / 2) / Math.abs(co) : Infinity,
      Math.abs(si) > 1e-6 ? (40 + lh / 2) / Math.abs(si) : Infinity);
    const vy = 32 + 8 + lh / 2, sx = 32 + 8 + lw / 2;
    const vdir = si < -0.2 ? -1 : 1;
    const cands = [];
    if (tRad <= 64) cands.push([co * Math.max(tRad, 48), si * Math.max(tRad, 48), si < 0 ? -1 : 1]);
    cands.push([0, vdir * vy, vdir], [0, -vdir * vy, -vdir], [co >= 0 ? sx : -sx, 0, 1], [co >= 0 ? -sx : sx, 0, 1]);
    const rectOf = ([lx, ly, dir]) => [
      [hx + lx - lw / 2, hy + ly - lh / 2, hx + lx + lw / 2, hy + ly + lh / 2],
      n ? null : [hx + lx - ew / 2, hy + ly + dir * 20 - 8, hx + lx + ew / 2, hy + ly + dir * 20 + 8]];
    const others = [...rects, ...placed, ...BRANCHES.map((b) => {
      const x = R_HUB * Math.cos(phi[b]), y = R_HUB * Math.sin(phi[b]);
      return [x - 34, y - 34, x + 34, y + 34];
    })];
    let pick = cands[0];
    for (const cand of cands) {
      const [r, e] = rectOf(cand);
      if (!hit(r, others) && !(e && hit(e, others))) { pick = cand; break; }
    }
    const [lx, ly, dir] = pick;
    const [r, e] = rectOf(pick);
    placed.push(r);
    if (e) placed.push(e);
    hubs[c] = { x: hx, y: hy, phi: ph, n, label, lx, ly, lw, lh, ex: lx, ey: ly + dir * 20 };
    grow(hx - 34, hy - 34, hx + 34, hy + 34);
    grow(r[0], r[1], r[2], r[3]);
    if (e) grow(e[0], e[1], e[2], e[3]);
  }
  for (const c of BRANCHES) {
    const { items, rhoB } = info[c];
    const th = theta[c], ph = phi[c], n = items.length;
    // шаг 3: хаб на R_HUB под углом φb; его подпись ставится после всех узлов (placeHubLabel)
    const nodeRects = info[c].nodeRects = [];
    if (!n) continue;

    // шаг 4: кольца вокруг роутера внутри сектора
    const delta = 2 * rhoB + 16;
    const rings = [];
    let left = n;
    for (let i = 0; left > 0; i++) {
      const R = R0 + i * delta;
      const a = th - (2 * rhoB) / R;
      const cap = Math.max(1, Math.floor((a * R) / (2 * rhoB * 1.04)));
      const cnt = Math.min(cap, left);
      rings.push({ R, a, cap, count: cnt });
      left -= cnt;
    }
    const last = rings[rings.length - 1];
    if (rings.length >= 2 && last.count < 0.4 * last.cap) {
      // выравнивание: все n по кольцам пропорционально вместимости (метод наибольшего остатка)
      const capSum = rings.reduce((s, r) => s + r.cap, 0);
      let given = 0;
      const fr = rings.map((r, i) => {
        const raw = (n * r.cap) / capSum;
        r.count = Math.min(r.cap, Math.floor(raw));
        given += r.count;
        return { i, f: raw - Math.floor(raw) };
      }).sort((a, b) => b.f - a.f);
      for (let k = 0; given < n && k < fr.length * 2; k++) {
        const r = rings[fr[k % fr.length].i];
        if (r.count < r.cap) { r.count++; given++; }
      }
    }
    let idx = 0;
    rings.forEach((rg, ri) => {
      const cnt = rg.count;
      if (!cnt) return;
      const dl = Math.min(rg.a / cnt, (2.2 * rhoB) / rg.R);
      let off = ri % 2 ? dl / 2 : 0;                              // шахматный сдвиг
      if (((cnt - 1) * dl) / 2 + off > rg.a / 2 + 1e-9) off = 0;  // не выходить за полезную дугу
      for (let j = 0; j < cnt; j++, idx++) {
        const it = items[idx];
        const ang = ph + (j - (cnt - 1) / 2) * dl + off;
        const px = rg.R * Math.cos(ang), py = rg.R * Math.sin(ang);
        pos.set(it.d.mac, { x: px, y: py - NODE_SHIFT, label: it.label, labelW: it.labelW, nameW: it.nameW });
        const bw = Math.max(it.labelW, 52);
        nodeRects.push([px - bw / 2, py - BLOCK_H / 2, px + bw / 2, py + BLOCK_H / 2]);
        grow(px - it.rho, py - it.rho, px + it.rho, py + it.rho);   // шаг 5: по отпечаткам
      }
    });
  }
  for (const c of BRANCHES) placeHubLabel(c, R_HUB * Math.cos(phi[c]), R_HUB * Math.sin(phi[c]));
  return { pos, hubs, world: box };
}

function makeHub(conn) {
  const shape = conn === "lan"
    ? svg("rect", { class: "hub-shape", x: -32, y: -32, width: 64, height: 64, rx: 16 })
    : svg("circle", { class: "hub-shape", r: 32 });
  const h = {
    conn, x: null, y: null, tx: 0, ty: 0,
    lblBg: svg("rect", { class: "hub-lbl-bg", rx: 6 }),
    lbl: svg("text", { class: "hub-lbl" }),
    empty: svg("text", { class: "hub-empty" }),
    line: svg("path", { class: `link branch c-${conn}` }),
  };
  h.g = svg("g", { class: `hub c-${conn}`, "aria-hidden": "true" },
    shape, svg("text", { class: "hub-text" }, conn === "lan" ? "🔌" : conn === "wifi24" ? "2.4" : "5"),
    h.lblBg, h.lbl, h.empty);
  M.gHubs.append(h.g);
  M.gBranch.append(h.line);
  return h;
}

function makeNode(mac) {
  const n = {
    mac, x: 0, y: 0, tx: 0, ty: 0, conn: "lan", hl: false,
    title: svg("title"),
    emoji: svg("text", { class: "emoji" }),
    bgFull: svg("rect", { class: "bg-full", rx: 6 }),
    bgName: svg("rect", { class: "bg-name", rx: 6 }),
    name: svg("text", { class: "name", y: 42 }),
    speed: svg("text", { class: "speed", y: 58 }),
    badgeC: svg("circle", { r: 10 }),
    badgeT: svg("text", {}),
    link: svg("path", { class: "link" }),
    flow: svg("path", { class: "link-flow", display: "none" }),
  };
  n.badge = svg("g", { class: "badge-g", transform: "translate(19,-19)", display: "none" }, n.badgeC, n.badgeT);
  n.g = svg("g", { class: "node entering", tabindex: 0, role: "button", "data-mac": mac },
    n.title,
    svg("circle", { class: "halo", r: 40 }),
    svg("circle", { class: "sel-ring", r: 33 }),
    svg("g", { class: "node-body" }, svg("circle", { class: "node-circle", r: 26 }), n.emoji),
    svg("g", { class: "labels" }, n.bgFull, n.bgName, n.name, n.speed),
    n.badge,
    svg("circle", { class: "focus-ring", r: 34 }));
  n.g.addEventListener("animationend", () => n.g.classList.remove("entering"), { once: true });
  n.g.addEventListener("click", () => { if (!M.dragged) select(mac, n.g); });
  const hl = (on) => { n.hl = on; n.link.classList.toggle("hl", on); };
  n.g.addEventListener("pointerenter", () => { hl(true); n.hover = true; drawCallouts(); });
  n.g.addEventListener("pointerleave", () => { hl(document.activeElement === n.g); n.hover = false; drawCallouts(); });
  n.g.addEventListener("focus", () => { hl(true); drawCallouts(); });
  n.g.addEventListener("blur", () => { hl(false); setTimeout(drawCallouts, 0); });
  M.gLinks.append(n.link, n.flow);
  return n;
}

function groupVisible() {
  const showOff = $("show-offline").checked;
  const groups = { lan: [], wifi24: [], wifi5: [] };
  for (const d of state.devices) if (d.online || showOff) groups[connOf(d)].push(d);
  for (const c of BRANCHES) {
    groups[c].sort((a, b) => a.name.localeCompare(b.name, "ru") || (a.mac < b.mac ? -1 : a.mac > b.mac ? 1 : 0));
  }
  return groups;
}

function renderMap() {
  mapEnsure();
  const groups = groupVisible();
  const key = ($("show-offline").checked ? "1" : "0") + BRANCHES.map((c) =>
    `${c}:${groups[c].map((d) => `${d.mac}\u0001${d.name}\u0001${iconOf(d)}`).join("\u0002")}`).join("\u0003");
  // своё место устройства — часть раскладки; пока узел тащат, карту не перестраиваем
  const pins = state.devices.filter((d) => d.pos).map((d) => `${d.mac}${d.pos.x},${d.pos.y}`).sort().join();
  $("map-reset").hidden = !mapEdit || !pins;
  if (key + pins !== M.key && !(gesture && gesture.type === "node")) { M.key = key + pins; relayout(groups); }
  updateMapLive(groups);
  const nVis = BRANCHES.reduce((s, c) => s + groups[c].length, 0);
  $("map-empty").hidden = nVis > 0;
  if (!nVis) {
    const none = state.devices.length === 0;
    setText($("map-empty-title"), none ? "Пока никого нет" : "Все устройства не в сети");
    setText($("map-empty-text"), none
      ? "Как только устройство подключится к роутеру, оно появится здесь."
      : "Включите «Показывать офлайн», чтобы увидеть их на карте.");
  }
}

function relayout(groups) {
  const L = computeLayout(groups);
  const first = !M.world;
  for (const c of BRANCHES) for (const d of groups[c]) if (d.pos) {
    const p = L.pos.get(d.mac), w = L.world, hw = p.labelW / 2 + 6;
    p.x = d.pos.x; p.y = d.pos.y;
    w.minX = Math.min(w.minX, p.x - hw); w.maxX = Math.max(w.maxX, p.x + hw);
    w.minY = Math.min(w.minY, p.y - 40); w.maxY = Math.max(w.maxY, p.y + 74);
  }
  for (const c of BRANCHES) {
    const h = M.hubs[c] || (M.hubs[c] = makeHub(c));
    const hl = L.hubs[c];
    h.tx = hl.x; h.ty = hl.y;
    if (h.x === null) { h.x = hl.x; h.y = hl.y; }
    setText(h.lbl, hl.label);
    h.lbl.setAttribute("x", f1(hl.lx)); h.lbl.setAttribute("y", f1(hl.ly));
    h.lblBg.setAttribute("x", f1(hl.lx - hl.lw / 2)); h.lblBg.setAttribute("y", f1(hl.ly - hl.lh / 2));
    h.lblBg.setAttribute("width", f1(hl.lw)); h.lblBg.setAttribute("height", f1(hl.lh));
    h.empty.setAttribute("x", f1(hl.ex)); h.empty.setAttribute("y", f1(hl.ey));
    h.empty.setAttribute("display", hl.n ? "none" : "inline");
  }
  const seen = new Set();
  const order = [];
  for (const c of BRANCHES) {
    for (const d of groups[c]) {
      const p = L.pos.get(d.mac);
      let n = M.nodes.get(d.mac);
      if (!n) { n = makeNode(d.mac); M.nodes.set(d.mac, n); n.x = p.x; n.y = p.y; }
      n.conn = c; n.tx = p.x; n.ty = p.y;
      setText(n.name, p.label);
      setText(n.emoji, emojiOf(d));
      const w = p.labelW, nw = p.nameW + 12;
      n.bgFull.setAttribute("x", f1(-w / 2)); n.bgFull.setAttribute("y", "29.5");
      n.bgFull.setAttribute("width", f1(w)); n.bgFull.setAttribute("height", "38");
      n.bgName.setAttribute("x", f1(-nw / 2)); n.bgName.setAttribute("y", "31");
      n.bgName.setAttribute("width", f1(nw)); n.bgName.setAttribute("height", "22");
      seen.add(d.mac);
      order.push(n);
    }
  }
  for (const [mac, n] of M.nodes) {
    if (!seen.has(mac)) { n.g.remove(); n.link.remove(); n.flow.remove(); M.nodes.delete(mac); }
  }
  // порядок Tab: Кабель → 2.4 → 5, внутри — как в шаге 0
  const active = document.activeElement;
  order.forEach((n, i) => {
    const at = M.gNodes.children[i];
    if (at !== n.g) M.gNodes.insertBefore(n.g, at || null);
  });
  if (active && active.isConnected && M.gNodes.contains(active) && document.activeElement !== active) {
    active.focus({ preventScroll: true });
  }
  M.world = L.world;
  animatePositions(!first);
  if (!M.userMoved) { const f = fitTarget(); if (f) animateView(f, !first); }
  else animateView(clampView(M.view), false);
}

function animatePositions(animate) {
  cancelAnimationFrame(M.posRaf);
  const items = [...M.nodes.values(), ...Object.values(M.hubs)];
  if (!animate || reduceMotion()) {
    for (const it of items) { it.x = it.tx; it.y = it.ty; }
    drawPositions();
    return;
  }
  for (const it of items) { it.fx = it.x; it.fy = it.y; }
  const t0 = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - t0) / 320);
    const e = easeOut(t);
    for (const it of items) { it.x = it.fx + (it.tx - it.fx) * e; it.y = it.fy + (it.ty - it.fy) * e; }
    drawPositions();
    if (t < 1) M.posRaf = requestAnimationFrame(step);
  };
  M.posRaf = requestAnimationFrame(step);
}

/* Крупные подписи на мелкой карте. Когда масштаб мал и обычные подписи не прочитать (или они скрыты),
   имя и скорость показываются в натуральный размер у новых, выбранного, наведённого и того,
   что в фокусе клавиатуры. Наведённый/фокус рисуется последним — поверх остальных. */
const CALLOUT_K = 0.85;   // ниже этого масштаба имя 13px на экране мельче ~11px
function drawCallouts() {
  if (!M.gTop) return;
  const k = M.view.k;
  if (k >= CALLOUT_K) { if (M.gTop.firstChild) M.gTop.replaceChildren(); return; }
  const active = document.activeElement;
  const rank = (n) => (n.hover || n.g === active ? 3 : n.sel ? 2 : n.isNew ? 1 : 0);
  const list = [...M.nodes.values()].filter((n) => rank(n) > 0).sort((a, b) => rank(a) - rank(b));
  const ff = fontFamily();
  const s = 1 / k;
  M.gTop.replaceChildren(...list.map((n) => {
    const name = n.label || "";
    const speed = n.speedText || "";
    const w = Math.max(measure(name, `600 13px ${ff}`), measure(speed, `400 12px ${ff}`)) + 16;
    // под кругом узла (радиус 26 + отступ), в экранных пикселях
    return svg("g", { class: `callout${rank(n) === 3 ? " top" : ""}`, transform: `translate(${f1(n.x)} ${f1(n.y + 30)}) scale(${s.toFixed(4)})` },
      svg("rect", { class: "callout-bg", x: f1(-w / 2), y: 0, width: f1(w), height: 38, rx: 8 }),
      svg("text", { class: "callout-name", y: 13 }, name),
      svg("text", { class: "callout-speed", y: 29 }, speed));
  }));
}

function drawPositions() {
  for (const h of Object.values(M.hubs)) {
    h.g.setAttribute("transform", `translate(${f1(h.x)} ${f1(h.y)})`);
    h.line.setAttribute("d", `M0 0L${f1(h.x)} ${f1(h.y)}`);
  }
  for (const n of M.nodes.values()) {
    n.g.setAttribute("transform", `translate(${f1(n.x)} ${f1(n.y)})`);
    const h = M.hubs[n.conn];
    const ry = n.y + NODE_SHIFT;                  // точка на кольце
    const a = Math.atan2(ry, n.x), r = Math.hypot(n.x, ry);
    const cr = (R_HUB + r) / 2;                    // контрольная точка на луче узла
    const d = `M${f1(h.x)} ${f1(h.y)}Q${f1(Math.cos(a) * cr)} ${f1(Math.sin(a) * cr)} ${f1(n.x)} ${f1(n.y)}`;
    n.link.setAttribute("d", d);
    n.flow.setAttribute("d", d);
  }
  drawCallouts();
}

function updateMapLive(groups) {
  for (const c of BRANCHES) {
    let sum = 0;
    for (const d of groups[c]) {
      const n = M.nodes.get(d.mac);
      if (!n) continue;
      const blk = !!(d.blocked || d.sched_block);
      const sel = d.mac === selected;
      const mbps = d.online ? (d.down_bps * 8) / 1e6 : 0;
      if (d.online) sum += d.down_bps;
      const cl = n.g.classList;
      for (const x of BRANCHES) cl.toggle(`c-${x}`, x === c);
      cl.toggle("offline", !d.online);
      cl.toggle("new", !d.known);
      cl.toggle("blocked", blk);
      cl.toggle("selected", sel);
      setText(n.emoji, emojiOf(d));
      const speed = d.online ? `↓ ${fmtRate(d.down_bps)}` : "офлайн";
      setText(n.speed, speed);
      n.label = d.name; n.speedText = speed; n.sel = sel; n.isNew = !d.known;
      setText(n.title, `${d.name}\n${d.ip}  ${d.mac}`);
      setAttr(n.g, "aria-label", [d.name, CONN[c], speed, d.known ? "" : "новое", d.blocked ? "без интернета" : d.sched_block ? "по расписанию без интернета" : ""].filter(Boolean).join(", "));
      setAttr(n.g, "aria-pressed", String(sel));
      if (blk) { setAttr(n.badge, "class", "badge-g b-block"); setText(n.badgeT, "⛔"); setAttr(n.badge, "display", "inline"); }
      else if (!d.known) { setAttr(n.badge, "class", "badge-g b-new"); setText(n.badgeT, "?"); setAttr(n.badge, "display", "inline"); }
      else setAttr(n.badge, "display", "none");
      const w = blk ? 2 : !d.online ? 1.5 : lineW(mbps);
      const lc = n.link.classList;
      for (const x of BRANCHES) lc.toggle(`c-${x}`, x === c);
      lc.toggle("blocked", blk);
      lc.toggle("off", !blk && !d.online);
      lc.toggle("sel", sel);
      setAttr(n.link, "stroke-width", f1(w));
      const flowing = d.online && !blk && mbps >= 0.05;
      setAttr(n.flow, "display", flowing ? "inline" : "none");
      if (flowing) setAttr(n.flow, "stroke-width", f1(Math.max(1.5, w * 0.35)));
    }
    const h = M.hubs[c];
    if (h) {
      setAttr(h.line, "stroke-width", f1(lineW((sum * 8) / 1e6) + 2));
      if (!groups[c].length) {
        const hasOff = state.devices.some((d) => connOf(d) === c);
        setText(h.empty, hasOff ? "все не в сети" : "нет устройств");
      }
    }
  }
  drawCallouts();
}

// ---------- 5.5 масштаб и перемещение ----------
function applyView() {
  if (!M.vp) return;
  const { k, tx, ty } = M.view;
  M.vp.setAttribute("transform", `translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${k.toFixed(4)})`);
  mapSvg.classList.toggle("zoom-far", k < 0.6);
  mapSvg.classList.toggle("zoom-xfar", k < 0.42);
  if (k < 0.42 && M.nodes.size && !M.hintShown) {
    M.hintShown = true;
    let seen = false;
    try { seen = !!sessionStorage.getItem("netmap-zoomhint"); sessionStorage.setItem("netmap-zoomhint", "1"); } catch (e) { /* ignore */ }
    if (!seen) { $("map-hint").hidden = false; setTimeout(() => { $("map-hint").hidden = true; }, 4000); }
  }
  drawCallouts();   // крупные подписи держат натуральный размер при любом масштабе
}
function fitTarget() {
  const w = M.world;
  if (!w || !M.W || !M.H) return null;
  const bw = w.maxX - w.minX, bh = w.maxY - w.minY;
  const k = Math.min(M.W / (bw + 64), M.H / (bh + 64), 1.25);
  return { k, tx: M.W / 2 - k * (w.minX + w.maxX) / 2, ty: M.H / 2 - k * (w.minY + w.maxY) / 2 };
}
function kLimits() {
  const f = fitTarget();
  return [Math.max(0.25, (f ? f.k : 1) * 0.5), 3];
}
function clampView(v) {
  const [kMin, kMax] = kLimits();
  const k = Math.min(kMax, Math.max(kMin, v.k));
  let { tx, ty } = v;
  const w = M.world;
  if (w && M.W && M.H) {
    // хотя бы 25% мира остаётся в кадре
    const ws = k * (w.maxX - w.minX), hs = k * (w.maxY - w.minY);
    const nx = Math.min(0.25 * ws, 0.5 * M.W), ny = Math.min(0.25 * hs, 0.5 * M.H);
    tx = Math.min(M.W - nx - k * w.minX, Math.max(nx - k * w.maxX, tx));
    ty = Math.min(M.H - ny - k * w.minY, Math.max(ny - k * w.maxY, ty));
  }
  return { k, tx, ty };
}
function animateView(to, animate) {
  cancelAnimationFrame(M.viewRaf);
  if (!animate || reduceMotion()) { M.view = to; applyView(); return; }
  const from = { ...M.view };
  const t0 = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - t0) / 320);
    const e = easeOut(t);
    M.view = { k: from.k + (to.k - from.k) * e, tx: from.tx + (to.tx - from.tx) * e, ty: from.ty + (to.ty - from.ty) * e };
    applyView();
    if (t < 1) M.viewRaf = requestAnimationFrame(step);
  };
  M.viewRaf = requestAnimationFrame(step);
}
function zoomAt(factor, px, py, animate) {
  cancelAnimationFrame(M.viewRaf);
  const v = M.view;
  const [kMin, kMax] = kLimits();
  const k = Math.min(kMax, Math.max(kMin, v.k * factor));
  const f = k / v.k;
  M.userMoved = true;
  animateView(clampView({ k, tx: px - (px - v.tx) * f, ty: py - (py - v.ty) * f }), animate);
}
function panBy(dx, dy, animate) {
  cancelAnimationFrame(M.viewRaf);
  M.userMoved = true;
  animateView(clampView({ k: M.view.k, tx: M.view.tx + dx, ty: M.view.ty + dy }), animate);
}
function fitMap(animate) {
  M.userMoved = false;
  const f = fitTarget();
  if (f) animateView(f, animate);
}
function svgPoint(ev) {
  const r = mapSvg.getBoundingClientRect();
  return { x: ev.clientX - r.left, y: ev.clientY - r.top };
}

new ResizeObserver(() => {
  const r = mapSvg.getBoundingClientRect();
  if (!r.width || !r.height) return;
  const oldW = M.W, oldH = M.H;
  M.W = r.width; M.H = r.height;
  mapSvg.setAttribute("viewBox", `0 0 ${f1(M.W)} ${f1(M.H)}`);
  if (!M.world) return;
  if (!M.userMoved || !oldW) { const f = fitTarget(); if (f) animateView(f, false); }
  else animateView(clampView({ k: M.view.k, tx: M.view.tx + (M.W - oldW) / 2, ty: M.view.ty + (M.H - oldH) / 2 }), false);
}).observe(mapSvg);

mapSvg.addEventListener("wheel", (ev) => {
  const dy = ev.deltaY * (ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? M.H || 400 : 1);
  // масштаб упёрся в предел — отдать колесо странице, чтобы её можно было прокрутить
  const [kMin, kMax] = kLimits();
  if ((dy > 0 && M.view.k <= kMin + 1e-6) || (dy < 0 && M.view.k >= kMax - 1e-6)) return;
  ev.preventDefault();
  const p = svgPoint(ev);
  zoomAt(Math.exp(-dy * 0.0015), p.x, p.y, false);
}, { passive: false });

// режим «Расставить»: узлы перетаскиваются, место запоминается на сервере (общее для ПК и телефона)
let mapEdit = false;
function setMapEdit(on) {
  mapEdit = on;
  $("map-edit").setAttribute("aria-pressed", String(on));
  $("map-edit").textContent = on ? "Готово" : "Расставить";
  mapSvg.classList.toggle("editing", on);
  if (state) renderMap();
}
$("map-edit").addEventListener("click", () => {
  setMapEdit(!mapEdit);
  if (mapEdit) toast("Перетащите устройства мышью или пальцем. С клавиатуры — стрелками");
});
$("map-reset").addEventListener("click", async () => {
  if (!confirm("Вернуть автоматическую расстановку для всех устройств?")) return;
  try { await api("/api/layout/reset", {}); await refresh(true); fitMap(true); $("map-edit").focus(); }
  catch (e) { if (e.status !== 401) toast(e.message, "err"); }
});
function moveNode(n, x, y) {
  n.x = n.tx = Math.max(-2000, Math.min(2000, x));
  n.y = n.ty = Math.max(-2000, Math.min(2000, y));
  drawPositions();
}
async function saveNode(n) {
  const pos = { x: Math.round(n.tx), y: Math.round(n.ty) };
  const d = state && state.devices.find((v) => v.mac === n.mac);
  if (d) d.pos = pos;
  M.userMoved = true;   // не вписывать карту заново под рукой
  try { await api("/api/layout", { mac: n.mac, ...pos }); await refresh(true); }
  catch (e) { if (e.status !== 401) toast(`Место не сохранено: ${e.message}`, "err"); }
}

const ptrs = new Map();
let gesture = null;
let lastTap = null;
let lastPtrType = "mouse";
mapSvg.addEventListener("pointerdown", (ev) => {
  lastPtrType = ev.pointerType;
  if (ev.pointerType === "mouse" && ev.button !== 0) return;
  if (ptrs.size === 0) M.dragged = false;
  ptrs.set(ev.pointerId, svgPoint(ev));
  const grab = mapEdit && ptrs.size === 1 && ev.target.closest(".node");
  const grabbed = grab && M.nodes.get(grab.dataset.mac);
  if (grabbed) {
    cancelAnimationFrame(M.posRaf);
    const p = ptrs.get(ev.pointerId);
    gesture = { type: "node", id: ev.pointerId, n: grabbed, sx: p.x, sy: p.y, x0: grabbed.x, y0: grabbed.y };
  } else if (ptrs.size === 1) {
    gesture = { type: "maybe", id: ev.pointerId, sx: ptrs.get(ev.pointerId).x, sy: ptrs.get(ev.pointerId).y, v0: { ...M.view }, ptype: ev.pointerType };
  } else if (ptrs.size === 2 && gesture && gesture.type !== "node") {
    const [a, b] = [...ptrs.values()];
    cancelAnimationFrame(M.viewRaf);
    gesture = { type: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, v0: { ...M.view } };
    for (const id of ptrs.keys()) { try { mapSvg.setPointerCapture(id); } catch (e) { /* ignore */ } }
    M.dragged = true;
  }
});
mapSvg.addEventListener("pointermove", (ev) => {
  if (!ptrs.has(ev.pointerId) || !gesture) return;
  ptrs.set(ev.pointerId, svgPoint(ev));
  if (gesture.type === "node") {
    const p = ptrs.get(gesture.id);
    if (!p) return;
    const dx = p.x - gesture.sx, dy = p.y - gesture.sy;
    if (!M.dragged) {
      if (Math.hypot(dx, dy) < 4) return;
      M.dragged = true;
      try { mapSvg.setPointerCapture(gesture.id); } catch (e) { /* ignore */ }
      mapSvg.classList.add("grabbing");
    }
    moveNode(gesture.n, gesture.x0 + dx / M.view.k, gesture.y0 + dy / M.view.k);
  } else if (gesture.type === "maybe" || gesture.type === "pan") {
    const p = ptrs.get(gesture.id);
    if (!p) return;
    const dx = p.x - gesture.sx, dy = p.y - gesture.sy;
    if (gesture.type === "maybe") {
      if (Math.hypot(dx, dy) < 4) return;
      gesture.type = "pan";
      M.dragged = true;
      cancelAnimationFrame(M.viewRaf);
      try { mapSvg.setPointerCapture(gesture.id); } catch (e) { /* ignore */ }
      mapSvg.classList.add("grabbing");
    }
    M.userMoved = true;
    M.view = clampView({ k: gesture.v0.k, tx: gesture.v0.tx + dx, ty: gesture.v0.ty + dy });
    applyView();
  } else if (gesture.type === "pinch" && ptrs.size >= 2) {
    const [a, b] = [...ptrs.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const [kMin, kMax] = kLimits();
    const v0 = gesture.v0;
    const k = Math.min(kMax, Math.max(kMin, (v0.k * d) / gesture.d0));
    const f = k / v0.k;
    M.userMoved = true;
    M.view = clampView({ k, tx: m.x - (gesture.m0.x - v0.tx) * f, ty: m.y - (gesture.m0.y - v0.ty) * f });
    applyView();
  }
});
function endPointer(ev) {
  if (!ptrs.has(ev.pointerId)) return;
  const g = gesture;
  ptrs.delete(ev.pointerId);
  if (g && g.type === "pinch" && ptrs.size === 1) {
    const [id, p] = [...ptrs.entries()][0];
    gesture = { type: "pan", id, sx: p.x, sy: p.y, v0: { ...M.view } };
    return;
  }
  if (g && g.type === "node" && (ev.pointerId === g.id || !ptrs.size)) {
    gesture = null;
    mapSvg.classList.remove("grabbing");
    if (M.dragged) saveNode(g.n);
  }
  if (ptrs.size) return;
  mapSvg.classList.remove("grabbing");
  // двойной тап по пустому месту
  if (g && g.type === "maybe" && g.ptype === "touch" && ev.type === "pointerup" && !ev.target.closest(".node")) {
    const p = svgPoint(ev);
    const now = performance.now();
    if (lastTap && now - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
      zoomAt(1.6, p.x, p.y, true);
      lastTap = null;
    } else lastTap = { t: now, x: p.x, y: p.y };
  }
  gesture = null;
}
mapSvg.addEventListener("pointerup", endPointer);
mapSvg.addEventListener("pointercancel", endPointer);
mapSvg.addEventListener("click", (ev) => {
  if (M.dragged) { ev.stopPropagation(); ev.preventDefault(); }
}, true);
mapSvg.addEventListener("dblclick", (ev) => {
  if (ev.target.closest(".node")) return;
  if (gesture || lastPtrType === "touch" || (ev.sourceCapabilities && ev.sourceCapabilities.firesTouchEvents)) return;
  const p = svgPoint(ev);
  zoomAt(ev.shiftKey ? 1 / 1.6 : 1.6, p.x, p.y, true);
});
mapSvg.addEventListener("keydown", (ev) => {
  const node = ev.target.closest && ev.target.closest(".node");
  if (node && (ev.key === "Enter" || ev.key === " ")) {
    ev.preventDefault();
    select(node.dataset.mac, node);
    return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const step = ev.shiftKey ? 160 : 48;
  const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key];
  const moved = mapEdit && node && arrow && M.nodes.get(node.dataset.mac);
  if (moved) {
    ev.preventDefault();
    const s = ev.shiftKey ? 40 : 10;
    moveNode(moved, moved.tx + arrow[0] * s, moved.ty + arrow[1] * s);
    clearTimeout(M.saveT);
    M.saveT = setTimeout(() => saveNode(moved), 500);
    return;
  }
  const cx = M.W / 2, cy = M.H / 2;
  switch (ev.key) {
    case "+": case "=": zoomAt(1.4, cx, cy, true); break;
    case "-": case "_": zoomAt(1 / 1.4, cx, cy, true); break;
    case "0": fitMap(true); break;
    case "ArrowLeft": panBy(step, 0, true); break;
    case "ArrowRight": panBy(-step, 0, true); break;
    case "ArrowUp": panBy(0, step, true); break;
    case "ArrowDown": panBy(0, -step, true); break;
    default: return;
  }
  ev.preventDefault();
});
// фокус на узле вне кадра — подвинуть карту к нему
mapSvg.addEventListener("focusin", (ev) => {
  const g = ev.target.closest && ev.target.closest(".node");
  if (!g) return;
  // только для фокуса с клавиатуры: при клике мышью узел уехал бы из-под курсора и клик не дошёл бы
  if (!g.matches(":focus-visible")) return;
  const n = M.nodes.get(g.dataset.mac);
  if (!n) return;
  const { k, tx, ty } = M.view;
  const sx = tx + k * n.tx, sy = ty + k * (n.ty + NODE_SHIFT);
  if (sx < 48 || sx > M.W - 48 || sy < 48 || sy > M.H - 72) {
    animateView(clampView({ k, tx: M.W / 2 - k * n.tx, ty: M.H / 2 - k * (n.ty + NODE_SHIFT) }), true);
  }
});
$("zoom-in").addEventListener("click", () => zoomAt(1.4, M.W / 2, M.H / 2, true));
$("zoom-out").addEventListener("click", () => zoomAt(1 / 1.4, M.W / 2, M.H / 2, true));
$("zoom-fit").addEventListener("click", () => fitMap(true));
$("show-offline").addEventListener("change", render);

// легенда (сворачивается на телефоне)
function toggleLegend(on) {
  $("map-legend").classList.toggle("open", on);
  $("legend-btn").setAttribute("aria-expanded", String(on));
}
$("legend-btn").addEventListener("click", () => toggleLegend(!$("map-legend").classList.contains("open")));

// полноэкранная карта (телефон); «Назад» сворачивает
let mapFull = false, mapFullPushed = false;
function setMapFull(on) {
  if (on === mapFull) return;
  mapFull = on;
  if (on) {
    try { history.pushState({ nmFull: true }, ""); mapFullPushed = true; } catch (e) { mapFullPushed = false; }
  } else if (mapFullPushed) {
    mapFullPushed = false;
    if (history.state && history.state.nmFull) history.back();
  }
  $("map-card").classList.toggle("fullscreen", on);
  const b = $("map-full");
  b.setAttribute("aria-pressed", String(on));
  b.setAttribute("aria-label", on ? "Свернуть карту" : "Развернуть карту");
  syncDetailMode();
}
$("map-full").addEventListener("click", () => setMapFull(!mapFull));
// «Назад»: сначала закрывает лист устройства (телефон), потом полноэкранную карту
window.addEventListener("popstate", () => {
  if (detailPushed) { detailPushed = false; if (selected) closeDetail(); return; }
  if (history.state && history.state.nmFull) return;   // вернулись на запись карты — она остаётся
  if (mapFull) { mapFullPushed = false; setMapFull(false); }
});

// ---------- панель устройства ----------
let detailOpener = null;
let detailPushed = false;   // для листа на телефоне добавлена запись в историю

function select(mac, opener, opts = {}) {
  if (selected === mac) {
    if (opts.open) { focusSafe($("detail").querySelector(".detail-close")); return; }   // уже открыто
    closeDetail(); return;
  }
  if (view !== "map") setView("map");
  const first = !selected;
  if (first || opener) detailOpener = opener || document.activeElement;
  selected = mac;
  if (first && mqPhone.matches && !detailPushed) {
    try { history.pushState({ nmDetail: true }, ""); detailPushed = true; } catch (e) { detailPushed = false; }
  }
  buildDetail();
  if (!$("detail").hidden && first) {
    const c = $("detail").querySelector(".detail-close");
    if (c) c.focus({ preventScroll: true });
  }
  render();
}

function closeDetail(restore = true) {
  const box = $("detail");
  const wasOpen = !box.hidden;
  selected = null;
  if (detailPushed) {
    detailPushed = false;
    if (history.state && history.state.nmDetail) history.back();
  }
  box.hidden = true;
  box.replaceChildren();
  syncDetailMode();
  if (state) render();
  if (restore && wasOpen) {
    const o = detailOpener;
    if (!focusSafe(o) && o && o.dataset && o.dataset.mac) {
      const same = [...document.querySelectorAll("[data-mac]")].find((e) => e.dataset.mac === o.dataset.mac && e.tabIndex >= 0);
      focusSafe(same);
    }
  }
  if (!selected) detailOpener = null;
}

function syncDetailMode() {
  const box = $("detail");
  const open = !box.hidden;
  const sheet = !mqDesktop.matches;
  if (open && sheet) box.setAttribute("aria-modal", "true"); else box.removeAttribute("aria-modal");
  $("detail-scrim").hidden = !(open && sheet);
  // на ПК панель лежит поверх колонки — закрытое ею содержимое не должно получать фокус
  const side = document.querySelector(".side");
  if (side) side.inert = open && !sheet;
  document.body.classList.toggle("lock", (open && mqPhone.matches) || mapFull);
}
$("detail-scrim").addEventListener("click", () => closeDetail());

function device() { return state && state.devices.find((d) => d.mac === selected); }

function vendorText(d) {
  if (d.random_mac) return "скрыт: устройство использует случайный (личный) MAC — так делают телефоны для защиты приватности";
  if (d.vendor) return d.vendor;
  return state.oui ? "неизвестен" : "неизвестен (база производителей не загружена: python -m netmap.oui --update)";
}

function msg(text, ok) {
  const m = document.querySelector("#detail .msg");
  if (m) { m.className = `msg ${ok ? "ok" : "err"}`; m.textContent = `${ok ? "✓" : "⚠"} ${text}`; }
}

// Поля, которые сбрасывает каждое действие; остальной несохранённый ввод переживает перестройку панели.
const ACT_FIELDS = {
  save: ["alias", "icon"],
  "lim-apply": ["lim-down", "lim-up"], "lim-clear": ["lim-down", "lim-up"],
  "sched-add": ["s-start", "s-end", ...[0, 1, 2, 3, 4, 5, 6].map((i) => `day-${i}`)],
};
const SWAP_FOCUS = { block: "unblock", unblock: "block" };   // кнопка меняется на противоположную

// Перестроить карточку, сохранив несохранённый ввод (кроме полей reset) и фокус.
function rebuildDetail(reset = new Set(), focusKey) {
  const drafts = [...$("detail").querySelectorAll("input[data-k], select[data-k]")]
    .filter((e) => !reset.has(e.dataset.k))
    .map((e) => [e.dataset.k, e.type === "checkbox" ? e.checked : e.value]);
  buildDetail({ keepScroll: true, focusKey });
  for (const [k, v] of drafts) {
    const e = [...$("detail").querySelectorAll("[data-k]")].find((x) => x.dataset.k === k);
    if (!e) continue;
    if (e.type === "checkbox") e.checked = v; else e.value = v;
  }
}
// Поля, от которых зависит содержимое карточки (а не только живые цифры)
const detailSig = (d) => [d.name, d.icon, d.alias, d.known, d.blocked, d.sched_block, d.limit_down, d.limit_up, d.conn, d.ip].join("|");

async function act(path, body, okText, button) {
  const key = button && button.dataset ? button.dataset.k : null;
  setBusy(button, true);
  try {
    await api(path, body);
    const fresh = await refresh(true);
    rebuildDetail(new Set(ACT_FIELDS[key] || []), SWAP_FOCUS[key] || key);
    if (fresh === false) okText += " (данные на экране ещё не обновились)";
    msg(okText, true);
    toast(okText);
  } catch (e) {
    if (e.status !== 401) { msg(e.message, false); toast(e.message, "err"); }
  } finally {
    setBusy(button, false);
  }
}

function field(id, label, input) {
  return el("div", { class: "field" }, el("label", { for: id }, label), input);
}
const sec = (title, ...kids) => el("section", { class: "dsec" }, title ? el("h3", { class: "dsec-title" }, title) : null, ...kids);

function buildDetail(opts = {}) {
  const box = $("detail");
  const d = device();
  if (!d) {
    box.hidden = true;
    box.replaceChildren();
    syncDetailMode();
    return;
  }
  const active = document.activeElement;
  const focusKey = opts.focusKey || (active && box.contains(active) ? active.getAttribute("data-k") : null);
  const hadFocus = !!opts.focusKey || (active && box.contains(active));
  const scroll = opts.keepScroll ? box.scrollTop : 0;
  box.dataset.dsig = detailSig(d);
  const conn = connOf(d);
  const blocked = !!d.blocked;
  const mac = d.mac;

  // 1. шапка
  const head = el("div", { class: "detail-head" },
    el("div", { class: "detail-handle", "aria-hidden": "true" }),
    el("div", { class: `detail-emoji c-${conn}`, "aria-hidden": "true" }, emojiOf(d)),
    el("div", { class: "detail-titles" },
      el("h2", { id: "detail-title", class: "detail-title", title: d.name }, d.name),
      el("div", { class: "detail-sub" }, connTag(conn, true), el("span", { id: "detail-status", class: "dstatus" }))),
    el("button", { type: "button", class: "btn btn-icon detail-close", "aria-label": "Закрыть", title: "Закрыть", "data-k": "close", onclick: () => closeDetail() }, iconX()));

  // 2. новое устройство
  const fresh = d.known ? null : el("div", { class: "plate plate-warn" },
    el("span", {}, "⚠ Новое устройство. Если это ваше — отметьте."),
    btn("Это моё", "primary", (b) => act("/api/device", { mac, known: true }, "Отмечено как знакомое", b), { k: "known" }));

  // 3. живые цифры
  const tiles = el("div", { class: "tiles" },
    el("div", { class: "tile" }, el("div", { class: "tile-label" }, "Сейчас"), el("div", { id: "live", class: "tile-val" })),
    el("div", { class: "tile" }, el("div", { class: "tile-label" }, "Сегодня"), el("div", { id: "today", class: "tile-val" })));

  // 4. сведения
  // раскрытие «Сведений» переживает перестройку карточки после действия
  const prevInfo = box.querySelector("details.dinfo");
  const info = el("details", { class: "dinfo", open: prevInfo && opts.keepScroll ? prevInfo.open : !mqPhone.matches },
    el("summary", { "data-k": "info" }, "Сведения об устройстве"),
    el("dl", {},
      el("dt", {}, "IP"), el("dd", { class: "mono" }, d.ip || "—"),
      el("dt", {}, "MAC"), el("dd", { class: "mono" }, d.mac),
      el("dt", {}, "Производитель"), el("dd", {}, vendorText(d)),
      el("dt", {}, "Имя в сети"), el("dd", {}, d.hostname || "—"),
      el("dt", {}, "Впервые"), el("dd", {}, fmtTime(d.first_seen)),
      el("dt", {}, "Последний раз"), el("dd", {}, fmtTime(d.last_seen))));

  // 5. имя и иконка
  const alias = el("input", { id: "d-alias", type: "text", value: d.alias || "", placeholder: d.hostname || "имя", maxlength: 60, autocomplete: "off", "data-k": "alias" });
  const icon = el("select", { id: "d-icon", "data-k": "icon" },
    el("option", { value: "" }, `Авто (${ICON_NAMES[d.icon_auto] || ICON_NAMES.unknown})`),
    ...state.icons.map((k) => el("option", { value: k, selected: d.icon === k }, `${EMOJI[k] || ""} ${ICON_NAMES[k] || k}`)));
  const save = btn("Сохранить", "secondary", (b) => act("/api/device", { mac, alias: alias.value, icon: icon.value }, "Сохранено", b), { k: "save" });
  alias.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); save.click(); } });
  const nameSec = sec("Имя и иконка", field("d-alias", "Имя", alias), field("d-icon", "Иконка", icon), el("div", { class: "actions end" }, save));

  // 6. лимит скорости (Мбит/с в поле ↔ кбит/с в API, ×1000)
  const mbit = (k) => (k ? comma(String(k / 1000)) : "");
  const limDown = el("input", { id: "d-lim-down", type: "text", inputmode: "decimal", class: "in-num", value: mbit(d.limit_down), placeholder: "∞", "aria-label": "Лимит загрузки ↓, Мбит/с", "data-k": "lim-down" });
  const limUp = el("input", { id: "d-lim-up", type: "text", inputmode: "decimal", class: "in-num", value: mbit(d.limit_up), placeholder: "∞", "aria-label": "Лимит отдачи ↑, Мбит/с", "data-k": "lim-up" });
  const toKbps = (inp) => {
    const v = inp.value.trim().replace(",", ".");
    if (!v) return null;
    const n = Number(v);
    // 0 не принимаем: без лимита — пустое поле, а «0» выглядел бы как лимит, которого нет
    // после округления до кбит/с слишком малое значение стало бы 0 — а 0 сервер понимает как «без лимита»
    if (!Number.isFinite(n) || n <= 0 || Math.round(n * 1000) < 1) { inp.classList.add("invalid"); throw new Error("Лимит — число Мбит/с не меньше 0,001, например 5 или 2,5. Без лимита — оставьте поле пустым"); }
    return Math.round(n * 1000);
  };
  for (const inp of [limDown, limUp]) inp.addEventListener("input", () => inp.classList.remove("invalid"));
  const applyLim = btn("Применить", "secondary", (b) => {
    let body;
    try { body = { mac, down_kbps: toKbps(limDown), up_kbps: toKbps(limUp) }; }
    catch (e) { msg(e.message, false); return; }
    act("/api/limit", body, "Лимит применён", b);
  }, { k: "lim-apply" });
  const limSec = sec("Лимит скорости",
    el("div", { class: "lim-row" },
      el("label", { for: "d-lim-down" }, "↓"), limDown,
      el("label", { for: "d-lim-up" }, "↑"), limUp,
      el("span", { class: "muted" }, "Мбит/с")),
    el("div", { class: "actions" }, applyLim,
      d.limit_down || d.limit_up
        ? btn("Снять", "ghost", (b) => act("/api/limit", { mac, down_kbps: null, up_kbps: null }, "Лимит снят", b), { k: "lim-clear" })
        : null));

  // 7. доступ
  const accSec = sec("Доступ",
    blocked
      ? el("div", { class: "plate plate-danger" }, el("span", {}, "⛔ Устройство без интернета"),
        btn("Разблокировать", "primary", (b) => act("/api/block", { mac, blocked: false }, "Разблокировано", b), { k: "unblock" }))
      : btn("⛔ Заблокировать", "danger-soft", (b) => {
        if (confirm(`Отключить «${d.name}» от интернета?`)) act("/api/block", { mac, blocked: true }, "Заблокировано", b);
      }, { k: "block", size: "l", cls: "btn-block" }),
    d.sched_block ? el("div", {}, el("span", { class: "badge badge-danger" }, "⏰ сейчас действует расписание")) : null);

  // 8. расписание «без интернета»
  const schedList = el("ul", { class: "sched-list" }, el("li", { class: "muted" }, "Загрузка…"));
  const dayBoxes = DAYS.map((n, i) => el("input", { type: "checkbox", class: "sr-only", value: i, checked: true, "aria-label": DAYS_FULL[i], "data-k": `day-${i}` }));
  const sStart = el("input", { id: "d-s-start", type: "time", class: "in-time", value: "23:00", "data-k": "s-start" });
  const sEnd = el("input", { id: "d-s-end", type: "time", class: "in-time", value: "07:00", "data-k": "s-end" });
  const schedSec = sec("Расписание «без интернета»", schedList,
    el("div", { class: "sched-form" },
      el("div", { class: "days", role: "group", "aria-label": "Дни недели" },
        ...DAYS.map((n, i) => el("label", { class: "day" }, dayBoxes[i], el("span", { "aria-hidden": "true" }, n)))),
      el("div", { class: "sched-times" },
        el("label", { for: "d-s-start" }, "с"), sStart, el("label", { for: "d-s-end" }, "до"), sEnd,
        btn("Добавить", "secondary", (b) => {
          const days = dayBoxes.filter((x) => x.checked).map((x) => x.value).join("");
          if (!days) { msg("Отметьте хотя бы один день", false); return; }
          act("/api/schedules", { mac, days, start: sStart.value, end: sEnd.value }, "Расписание добавлено", b);
        }, { k: "sched-add" }))));

  // 9. трафик
  const chartWrap = el("div", { class: "chart-wrap" });
  const seg = el("div", { class: "seg seg-chart", role: "radiogroup", "aria-label": "Период графика" },
    el("button", { type: "button", role: "radio", "data-hours": "24", "data-k": "h24" }, "24 часа"),
    el("button", { type: "button", role: "radio", "data-hours": "168", "data-k": "h168" }, "7 дней"));
  setRadio(seg, "hours", String(chartHours));
  initRadioGroup(seg, (b) => {
    const h = Number(b.dataset.hours);
    if (h === chartHours) return;
    chartHours = h;
    setRadio(seg, "hours", String(h));
    loadChart(mac, chartWrap);
  });
  const trafficSec = el("section", { class: "dsec" },
    el("div", { class: "dsec-head" }, el("h3", { class: "dsec-title" }, "Трафик"), seg),
    el("div", { class: "legend-row", "aria-hidden": "true" },
      el("span", {}, el("i", { class: "lg-down" }), "↓ загрузка"), el("span", {}, el("i", { class: "lg-up" }), "↑ отдача")),
    chartWrap);

  box.replaceChildren(head, el("div", { class: "detail-body" },
    fresh, tiles, info, nameSec, limSec, accSec, schedSec, trafficSec,
    el("div", { class: "msg", role: "status" })));
  box.hidden = false;
  syncDetailMode();
  box.scrollTop = scroll;
  updateDetailLive();
  loadSchedules(mac, schedList);
  loadChart(mac, chartWrap);
  if (hadFocus) {
    const t = focusKey && [...box.querySelectorAll("[data-k]")].find((e) => e.dataset.k === focusKey);
    if (t && t.tabIndex >= 0 && !t.disabled) t.focus({ preventScroll: true });
    else box.querySelector(".detail-close").focus({ preventScroll: true });
  }
}

function updateDetailLive() {
  const d = device();
  if (!d || !$("live")) return;
  // «Все знакомые», расписание, действие с другого устройства — карточка устарела
  if ($("detail").dataset.dsig !== detailSig(d)) { rebuildDetail(); return; }
  const lines = (box, arr) => {
    const sig = arr.join("\n");
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    box.replaceChildren(...arr.map((t) => el("div", {}, t)));
  };
  lines($("live"), d.online ? [`↓ ${fmtRate(d.down_bps)}`, `↑ ${fmtRate(d.up_bps)}`] : ["офлайн"]);
  lines($("today"), [`↓ ${fmtBytes(d.today_down)}`, `↑ ${fmtBytes(d.today_up)}`]);
  const st = $("detail-status");
  st.className = `dstatus ${d.online ? "on" : "off"}`;
  setText(st, d.online ? "● в сети" : "○ офлайн");
}

async function loadSchedules(mac, ul) {
  let list;
  try { list = await api(`/api/schedules?mac=${encodeURIComponent(mac)}`); }
  catch (e) { ul.replaceChildren(el("li", { class: "muted" }, "Не удалось загрузить расписание")); return; }
  ul.replaceChildren(...(list.length ? list.map((s) => {
    const text = `${fmtDays(s.days)} · ${s.start}–${s.end}`;
    return el("li", { class: "sched-item" },
      el("span", { class: "num" }, text),
      btn("Удалить", "ghost", (b) => act("/api/schedules/delete", { id: s.id }, "Расписание удалено", b),
        { size: "s", label: `Удалить правило: ${text}` }));
  }) : [el("li", { class: "muted" }, "Правил нет")]));
}

let chartReq = 0;
async function loadChart(mac, wrap) {
  const req = String(++chartReq);
  wrap.dataset.req = req;
  wrap.setAttribute("aria-busy", "true");
  wrap.replaceChildren(el("div", { class: "sk chart-sk", "aria-hidden": "true" }));
  const hours = chartHours;
  let rows;
  try { rows = await api(`/api/usage?mac=${encodeURIComponent(mac)}&hours=${hours}`); }
  catch (e) {
    if (wrap.dataset.req === req) { wrap.removeAttribute("aria-busy"); wrap.replaceChildren(el("div", { class: "chart-empty" }, "Не удалось загрузить график")); }
    return;
  }
  if (wrap.dataset.req !== req) return;
  wrap.removeAttribute("aria-busy");
  // по часам (24ч) или по дням (7 дней)
  const step = hours === 24 ? 3600 : 86400;
  const now = Date.now() / 1000;
  const n = hours === 24 ? 24 : 7;
  const start = hours === 24
    ? Math.floor(now / 3600) * 3600 - 23 * 3600
    : new Date(new Date().setHours(0, 0, 0, 0)).getTime() / 1000 - 6 * 86400;
  const buckets = Array.from({ length: n }, (_, i) => ({ t: start + i * step, d: 0, u: 0 }));
  for (const r of rows) {
    const i = Math.floor((r.hour - start) / step);
    if (i >= 0 && i < n) { buckets[i].d += r.down_bytes; buckets[i].u += r.up_bytes; }
  }
  const total = buckets.reduce((s, b) => s + b.d + b.u, 0);
  if (!total) { wrap.replaceChildren(el("div", { class: "chart-empty" }, "Нет данных за этот период")); return; }
  const max = Math.max(1, ...buckets.map((b) => b.d + b.u));
  const TOP = 18, BOT = 118, H = BOT - TOP;
  const slot = 400 / n, bw = slot * 0.75;
  const chart = svg("svg", { class: "chart", viewBox: "0 0 400 140", role: "group", tabindex: 0,
    "aria-label": `График трафика за ${hours === 24 ? "24 часа" : "7 дней"}, максимум ${fmtBytes(max)}. Стрелки — по столбцам.` });
  for (const y of [TOP, TOP + H / 2, BOT]) chart.append(svg("line", { class: "grid", x1: 0, x2: 400, y1: y, y2: y }));
  const bars = [];
  buckets.forEach((b, i) => {
    const hd = (b.d / max) * H, hu = (b.u / max) * H;
    const x = i * slot + slot * 0.125;
    const date = new Date(b.t * 1000);
    const label = hours === 24 ? String(date.getHours()) : DAYS[(date.getDay() + 6) % 7];
    const tip = `${hours === 24 ? `${label}:00` : label}: ↓ ${fmtBytes(b.d)}, ↑ ${fmtBytes(b.u)}`;
    const g = svg("g", { class: "bar", tabindex: -1, role: "img", "aria-label": tip },
      svg("title", {}, tip),
      svg("rect", { class: "hit", x: f1(i * slot), y: TOP, width: f1(slot), height: H }),
      svg("rect", { class: "d", x: f1(x), y: f1(BOT - hd), width: f1(bw), height: f1(hd), rx: hu > 0.5 ? 0 : Math.min(2, hd / 2) }),
      hu > 0 ? svg("rect", { class: "u", x: f1(x), y: f1(BOT - hd - hu), width: f1(bw), height: f1(hu), rx: Math.min(2, hu / 2) }) : null);
    bars.push(g);
    chart.append(g);
    if (hours !== 24 || i % 3 === 0) chart.append(svg("text", { class: "axis", x: f1(x + bw / 2), y: 133, "text-anchor": "middle" }, label));
  });
  chart.append(svg("text", { class: "axis", x: 398, y: 11, "text-anchor": "end" }, `макс. ${fmtBytes(max)}`));
  chart.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight" && ev.key !== "Home" && ev.key !== "End") return;
    ev.preventDefault();
    let i = bars.indexOf(document.activeElement);
    if (ev.key === "Home") i = 0;
    else if (ev.key === "End") i = bars.length - 1;
    else if (i < 0) i = ev.key === "ArrowLeft" ? bars.length - 1 : 0;
    else i = Math.max(0, Math.min(bars.length - 1, i + (ev.key === "ArrowLeft" ? -1 : 1)));
    bars[i].focus();
  });
  wrap.replaceChildren(chart);
}

// ---------- клавиатура: Esc и ловушка фокуса ----------
document.addEventListener("keydown", (ev) => {
  if (ev.key === "Tab") {
    let trap = null;
    if (!$("login").hidden) trap = $("login-form");
    else if (!$("pin-change").hidden) trap = $("pin-form");
    else if (!$("detail").hidden && !mqDesktop.matches) trap = $("detail");
    if (trap) trapTab(trap, ev);
    return;
  }
  if (ev.key !== "Escape") return;
  if (!menu.hidden) { closeMenu(true); return; }
  if (!$("login").hidden) return;
  if (!$("pin-change").hidden) { closePinChange(); return; }
  if (!$("detail").hidden) { closeDetail(); return; }
  if ($("map-legend").classList.contains("open")) { toggleLegend(false); $("legend-btn").focus(); return; }
  if (mapFull) { setMapFull(false); $("map-full").focus(); }
});

onMq(mqPhone, () => {
  placeSummary();
  if (!mqPhone.matches) { if (mapFull) setMapFull(false); toggleLegend(false); }
  syncDetailMode();
});
onMq(mqDesktop, syncDetailMode);

// ---------- запуск ----------
$("alert-ok").addEventListener("click", async (ev) => {
  const b = ev.currentTarget;
  if (!confirm("Отметить все новые устройства как знакомые?")) return;
  setBusy(b, true);
  try {
    await api("/api/known_all", {});
    toast("Все устройства отмечены как знакомые");
    await refresh(true);
    // баннер вместе с кнопкой скрылся — перевести фокус на список, а не потерять его
    if ($("alert").hidden) { const s = $("sec-devices"); if (!s.hasAttribute("tabindex")) s.setAttribute("tabindex", "-1"); (view === "map" ? s : document.querySelector(".views [aria-current]")).focus(); }
  } catch (e) {
    if (e.status !== 401) toast(e.message, "err");
  } finally {
    setBusy(b, false);
  }
});
setView(view);
refresh();
setInterval(refresh, 3000);
