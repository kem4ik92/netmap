"use strict";
// Все строки из сети (имена устройств) вставляются ТОЛЬКО как текст (textContent),
// никогда через innerHTML.

const EMOJI = {
  pc: "🖥️", laptop: "💻", phone: "📱", tablet: "📲", tv: "📺", speaker: "🔊", console: "🎮",
  nas: "🗄️", camera: "📷", vacuum: "🧹", lamp: "💡", iot: "🔌", printer: "🖨️", unknown: "❔",
};
const ICON_NAMES = {
  pc: "Компьютер", laptop: "Ноутбук", phone: "Телефон", tablet: "Планшет", tv: "Телевизор",
  speaker: "Колонка", console: "Приставка", nas: "Хранилище", camera: "Камера", vacuum: "Пылесос",
  lamp: "Лампа", iot: "Умное устройство", printer: "Принтер", unknown: "Неизвестно",
};
const CONN = { lan: "Кабель", wifi24: "Wi‑Fi 2.4", wifi5: "Wi‑Fi 5" };
const CONN_COLOR = { lan: "var(--lan)", wifi24: "var(--w24)", wifi5: "var(--w5)" };
const HUB_ANGLE = { lan: 180, wifi24: -60, wifi5: 60 };   // градусы, 0 = вправо
const DAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

let state = null;
let selected = null;        // MAC выбранного устройства
let chartHours = 24;
const $ = (id) => document.getElementById(id);

// ---------- DOM-помощники ----------
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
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
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}

// ---------- форматирование ----------
function fmtRate(bytesPerSec) {
  const bits = (bytesPerSec || 0) * 8;
  if (bits < 1e3) return `${bits.toFixed(0)} бит/с`;
  if (bits < 1e6) return `${(bits / 1e3).toFixed(0)} Кбит/с`;
  return `${(bits / 1e6).toFixed(1)} Мбит/с`;
}
function fmtBytes(b) {
  b = b || 0;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(0)} КБ`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} МБ`;
  return `${(b / 1024 ** 3).toFixed(2)} ГБ`;
}
function fmtTime(ts) {
  return new Date(ts * 1000).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
const iconOf = (d) => d.icon || d.icon_auto || "unknown";

// ---------- API ----------
async function api(path, body) {
  const opt = body === undefined ? {} :
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const r = await fetch(path, opt);
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && data.login && path !== "/api/login") showLogin();
  if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status });
  return data;
}

// ---------- PIN ----------
function showLogin() {
  if (!$("login").hidden) return;
  state = null;
  selected = null;
  // убрать с страницы все данные о сети, а не только закрыть их экраном входа
  for (const id of ["dev-rows", "events", "map", "summary", "detail", "month-rows", "month-sel", "month-total", "month-note"]) $(id).replaceChildren();
  monthLoadedAt = 0;
  $("detail").hidden = true;
  $("alert").hidden = true;
  $("logout").hidden = true;
  $("pin-open").hidden = true;
  $("pin-change").hidden = true;
  $("login").hidden = false;
  $("pin").value = "";
  $("pin").focus();
}

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = ev.submitter || $("login-form").querySelector("button");
  btn.disabled = true;
  try {
    await api("/api/login", { pin: $("pin").value });
    $("login").hidden = true;
    $("login-msg").textContent = "";
    await refresh();
  } catch (e) {
    $("login-msg").textContent = e.message;
    $("pin").select();
  } finally {
    btn.disabled = false;
  }
});

// смена PIN
function closePinChange() {
  $("pin-change").hidden = true;
  $("pin-form").reset();
  $("pin-msg").textContent = "";
  $("pin-save").hidden = false;
  $("pin-cancel").textContent = "Отмена";
}
$("pin-open").addEventListener("click", () => {
  closePinChange();
  $("pin-change").hidden = false;
  $("pin-cur").focus();
});
$("pin-cancel").addEventListener("click", closePinChange);
$("pin-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const msg = $("pin-msg");
  if ($("pin-new").value !== $("pin-new2").value) {
    msg.className = "login-msg"; msg.textContent = "Новый PIN не совпадает с повтором";
    $("pin-new2").select();
    return;
  }
  $("pin-save").disabled = true;
  try {
    const r = await api("/api/pin", { current: $("pin-cur").value, new: $("pin-new").value });
    msg.className = `login-msg ${r.warning ? "warn" : "ok"}`;
    msg.textContent = r.warning ? `PIN изменён. ${r.warning}` : "PIN изменён и сохранён.";
    $("pin-save").hidden = true;
    $("pin-cancel").textContent = "Готово";
    for (const id of ["pin-cur", "pin-new", "pin-new2"]) $(id).value = "";
  } catch (e) {
    msg.className = "login-msg";
    msg.textContent = e.message;
    $("pin-cur").select();
  } finally {
    $("pin-save").disabled = false;
  }
});

$("logout").addEventListener("click", async () => {
  await api("/api/logout", {}).catch(() => {});
  showLogin();
  buildDetail();   // selected уже сброшен — карточка закроется
});

async function refresh() {
  if (!$("login").hidden) return;   // пока не введён PIN — не опрашиваем
  try {
    state = await api("/api/state");
    $("logout").hidden = !state.auth;
    $("pin-open").hidden = !state.auth;
    render();
    if (Date.now() - monthLoadedAt > 15000) loadMonth();   // итог за месяц меняется медленно
  } catch (e) {
    if (e.status === 401) return;
    $("status").className = "status err";
    $("status").textContent = "Нет связи с программой NetMap";
  }
}

// ---------- отрисовка ----------
function render() {
  const online = state.devices.filter((d) => d.online);
  const down = online.reduce((s, d) => s + d.down_bps, 0);
  const up = online.reduce((s, d) => s + d.up_bps, 0);
  $("summary").replaceChildren(
    el("span", {}, "В сети: ", el("b", {}, online.length), ` из ${state.devices.length}   ·   `),
    el("span", {}, "↓ ", el("b", {}, fmtRate(down)), "   ↑ ", el("b", {}, fmtRate(up))),
  );
  const st = $("status");
  if (state.error) { st.className = "status err"; st.textContent = `Роутер (${state.router}): ${state.error}`; }
  else { st.className = "status ok"; st.textContent = state.router === "mock" ? "Тестовый режим (фейковый роутер)" : `Роутер: ${state.router}`; }

  const fresh = state.devices.filter((d) => !d.known);
  $("alert").hidden = fresh.length === 0;
  $("alert-text").textContent = fresh.length
    ? `⚠ Незнакомые устройства (${fresh.length}): ${fresh.map((d) => d.name).join(", ")}. Проверьте, что это ваши.`
    : "";

  renderMap();
  renderTable();
  renderEvents();
  updateDetailLive();
}

function renderMap() {
  const map = $("map");
  const showOff = $("show-offline").checked;
  const devs = state.devices.filter((d) => d.online || showOff);
  const g = svg("g");

  // роутер и хабы
  const hubs = {};
  for (const [conn, ang] of Object.entries(HUB_ANGLE)) {
    const a = (ang * Math.PI) / 180;
    hubs[conn] = { x: Math.cos(a) * 170, y: Math.sin(a) * 170, a };
    g.append(svg("line", { x1: 0, y1: 0, x2: hubs[conn].x, y2: hubs[conn].y, stroke: CONN_COLOR[conn], "stroke-width": 4, opacity: 0.6 }));
  }

  for (const [conn, hub] of Object.entries(hubs)) {
    const list = devs.filter((d) => d.conn === conn);
    const n = list.length;
    const spread = Math.min(160, 40 * Math.max(n - 1, 0)) * (Math.PI / 180);
    list.forEach((d, i) => {
      const a = hub.a + (n > 1 ? -spread / 2 + (spread * i) / (n - 1) : 0);
      const r = n > 5 ? (i % 2 ? 210 : 130) : 155;
      const x = hub.x + Math.cos(a) * r, y = hub.y + Math.sin(a) * r;
      const kb = d.down_bps / 1024;
      const width = 1.5 + Math.log10(1 + kb) * 1.6;
      g.append(svg("line", {
        x1: hub.x, y1: hub.y, x2: x, y2: y, stroke: CONN_COLOR[conn], "stroke-width": width,
        class: `link${d.online && kb > 5 && !(d.blocked || d.sched_block) ? " active" : ""}`,
      }));
      const cls = ["node", d.online ? "" : "offline", d.mac === selected ? "selected" : "",
        d.known ? "" : "new", d.blocked || d.sched_block ? "blocked" : ""].join(" ");
      const node = svg("g", { class: cls, transform: `translate(${x.toFixed(1)},${y.toFixed(1)})`, onclick: () => select(d.mac) },
        svg("title", {}, `${d.name}\n${d.ip}  ${d.mac}`),
        svg("circle", { r: 24, stroke: CONN_COLOR[conn] }),
        svg("text", { class: "emoji" }, d.blocked || d.sched_block ? "⛔" : EMOJI[iconOf(d)]),
        svg("text", { class: "label", y: 40 }, d.name.length > 18 ? d.name.slice(0, 17) + "…" : d.name),
        svg("text", { class: "speed", y: 54 }, d.online ? `↓ ${fmtRate(d.down_bps)}` : "офлайн"),
      );
      g.append(node);
    });
  }

  for (const [conn, hub] of Object.entries(hubs)) {
    g.append(svg("g", { class: "hub", transform: `translate(${hub.x},${hub.y})` },
      svg("circle", { r: 30, stroke: CONN_COLOR[conn] }),
      svg("text", {}, CONN[conn])));
  }
  g.append(svg("g", { class: "router" },
    svg("circle", { r: 40 }),
    svg("text", { class: "emoji", "text-anchor": "middle", "dominant-baseline": "central", "font-size": 28 }, "📡"),
    svg("text", { y: 58, fill: "var(--muted)", "font-size": 12, "text-anchor": "middle" }, "Роутер")));
  map.replaceChildren(g);
}

function renderTable() {
  // Сортировка по трафику за сегодня: меняется медленно, строки не прыгают под курсором
  const rows = [...state.devices].sort((a, b) => (b.online - a.online) ||
    ((b.today_down + b.today_up) - (a.today_down + a.today_up)) || a.name.localeCompare(b.name));
  $("dev-rows").replaceChildren(...rows.map((d) => el("tr",
    { class: `${d.online ? "" : "offline"} ${d.mac === selected ? "selected" : ""}`, onclick: () => select(d.mac) },
    el("td", {}, d.blocked || d.sched_block ? "⛔" : EMOJI[iconOf(d)]),
    el("td", { class: "name", title: `${d.name} — ${d.ip}` }, d.name, d.known ? null : el("span", { class: "badge-new" }, "новое")),
    el("td", {}, el("span", { class: `tag ${d.conn}` }, CONN[d.conn] || d.conn)),
    el("td", {}, d.online ? fmtRate(d.down_bps) : "—"),
    el("td", {}, d.online ? fmtRate(d.up_bps) : "—"),
    el("td", {}, fmtBytes(d.today_down + d.today_up)),
  )));
}

function renderEvents() {
  const byMac = Object.fromEntries(state.devices.map((d) => [d.mac, d.name]));
  $("events").replaceChildren(...state.events.slice(0, 40).map((e) => el("li", { class: e.kind },
    `${fmtTime(e.ts)}  `, e.mac ? el("b", {}, byMac[e.mac] || e.mac) : null, e.mac ? " — " : "", e.text)));
}

// ---------- итог за месяц ----------
let monthLoadedAt = 0;

function monthTitle(ym) {
  const [y, m] = ym.split("-").map(Number);
  const s = new Date(y, m - 1, 1).toLocaleString("ru-RU", { month: "long" });
  return `${s[0].toUpperCase()}${s.slice(1)} ${y}`;
}

async function loadMonth() {
  monthLoadedAt = Date.now();
  const sel = $("month-sel");
  let m;
  try {
    m = await api(`/api/month${sel.value ? `?month=${encodeURIComponent(sel.value)}` : ""}`);
  } catch (e) {
    return;   // 401 обработан в api(); остальное — попробуем при следующем обновлении
  }
  // список месяцев перестраиваем, только если он изменился (чтобы не сбить выбор)
  const opts = [...sel.options].map((o) => o.value).join();
  if (opts !== m.months.join()) {
    sel.replaceChildren(...m.months.map((ym) => el("option", { value: ym, selected: ym === m.month }, monthTitle(ym))));
  }

  const total = m.total_down + m.total_up;
  $("month-total").replaceChildren("Всего ", el("b", {}, fmtBytes(total)),
    `  (↓ ${fmtBytes(m.total_down)}, ↑ ${fmtBytes(m.total_up)})`);

  const note = $("month-note");
  const expected = m.days_so_far;
  note.className = `month-note${m.days_with_data < expected ? " warn" : ""}`;
  note.textContent = m.days_with_data === 0
    ? "За этот месяц данных нет."
    : `Данные есть за ${m.days_with_data} из ${expected} ${m.current ? "прошедших дней месяца" : "дней"}.` +
      (m.days_with_data < expected ? " В остальные дни программа не работала — итог неполный." : "");

  $("month-rows").replaceChildren(...m.devices.map((d) => el("tr", { onclick: () => select(d.mac) },
    el("td", {}, EMOJI[d.icon] || EMOJI.unknown),
    el("td", { class: "name", title: d.name }, d.name),
    el("td", {}, fmtBytes(d.down)),
    el("td", {}, fmtBytes(d.up)),
    el("td", {}, el("b", {}, fmtBytes(d.down + d.up))),
    el("td", {}, el("span", { class: "share" },
      el("span", { class: "bar" }, el("i", { style: `width:${(d.share * 100).toFixed(1)}%` })),
      `${(d.share * 100).toFixed(d.share < 0.1 ? 1 : 0)}%`)),
  )));
}

$("month-sel").addEventListener("change", loadMonth);

// ---------- карточка устройства ----------
function select(mac) {
  selected = selected === mac ? null : mac;
  buildDetail();
  render();
}

function device() { return state && state.devices.find((d) => d.mac === selected); }

function msg(text, ok) {
  const m = document.querySelector("#detail .msg");
  if (m) { m.className = `msg ${ok ? "ok" : "err"}`; m.textContent = text; }
}

async function act(path, body, okText) {
  try { await api(path, body); await refresh(); buildDetail(); msg(okText, true); }
  catch (e) { msg(e.message, false); }
}

function buildDetail() {
  const box = $("detail");
  const d = device();
  if (!d) { box.hidden = true; box.replaceChildren(); return; }
  box.hidden = false;

  const alias = el("input", { value: d.alias || "", placeholder: d.hostname || "имя", maxlength: 60 });
  const icon = el("select", {},
    el("option", { value: "" }, `Авто (${ICON_NAMES[d.icon_auto]})`),
    ...state.icons.map((k) => el("option", { value: k, selected: d.icon === k }, `${EMOJI[k]} ${ICON_NAMES[k]}`)));
  const mbit = (k) => (k ? String(k / 1000) : "");
  const limDown = el("input", { type: "number", min: 0, step: 0.5, value: mbit(d.limit_down), placeholder: "∞" });
  const limUp = el("input", { type: "number", min: 0, step: 0.5, value: mbit(d.limit_up), placeholder: "∞" });
  const toKbps = (v) => (v.value ? Math.round(parseFloat(v.value) * 1000) : null);

  const dayBoxes = DAYS.map((name, i) => el("input", { type: "checkbox", value: i, checked: true }));
  const sStart = el("input", { type: "time", value: "23:00" });
  const sEnd = el("input", { type: "time", value: "07:00" });
  const schedList = el("ul", { class: "sched" });
  const chart = svg("svg", { class: "chart", viewBox: "0 0 400 120", preserveAspectRatio: "none" });
  const tabs = el("span", { class: "tabs" },
    el("button", { type: "button", class: chartHours === 24 ? "on" : "", onclick: () => { chartHours = 24; buildDetail(); } }, "24 часа"),
    " ",
    el("button", { type: "button", class: chartHours === 168 ? "on" : "", onclick: () => { chartHours = 168; buildDetail(); } }, "7 дней"));

  const blocked = !!d.blocked;
  box.replaceChildren(
    el("div", { class: "head" },
      el("span", { class: "emoji" }, EMOJI[iconOf(d)]),
      el("span", { class: "title" }, d.name),
      el("button", { type: "button", class: "close", onclick: () => select(d.mac), title: "Закрыть" }, "✕")),
    el("div", { class: "meta" },
      "IP", el("span", {}, d.ip), "MAC", el("span", {}, d.mac),
      "Имя в сети", el("span", {}, d.hostname || "—"),
      "Связь", el("span", {}, CONN[d.conn] || d.conn),
      "Сейчас", el("span", { id: "live" }),
      "Сегодня", el("span", { id: "today" }),
      "Впервые", el("span", {}, fmtTime(d.first_seen)),
      "Последний раз", el("span", {}, fmtTime(d.last_seen))),
    d.known ? null : el("div", { class: "row" },
      el("span", {}, "⚠ Новое устройство."),
      el("button", { type: "button", class: "primary", onclick: () => act("/api/device", { mac: d.mac, known: true }, "Отмечено как знакомое") }, "Это моё")),
    el("div", { class: "row" }, el("label", {}, "Имя"), alias, icon,
      el("button", { type: "button", onclick: () => act("/api/device", { mac: d.mac, alias: alias.value, icon: icon.value }, "Сохранено") }, "Сохранить")),
    el("div", { class: "row" }, el("label", {}, "Лимит, Мбит/с"), "↓", limDown, "↑", limUp,
      el("button", { type: "button", onclick: () => act("/api/limit", { mac: d.mac, down_kbps: toKbps(limDown), up_kbps: toKbps(limUp) }, "Лимит применён") }, "Применить"),
      d.limit_down || d.limit_up ? el("button", { type: "button", onclick: () => act("/api/limit", { mac: d.mac, down_kbps: null, up_kbps: null }, "Лимит снят") }, "Снять") : null),
    el("div", { class: "row" }, el("label", {}, "Доступ"),
      blocked
        ? el("button", { type: "button", class: "primary", onclick: () => act("/api/block", { mac: d.mac, blocked: false }, "Разблокировано") }, "Разблокировать")
        : el("button", { type: "button", class: "danger", onclick: () => {
            if (confirm(`Отключить «${d.name}» от интернета?`)) act("/api/block", { mac: d.mac, blocked: true }, "Заблокировано");
          } }, "Заблокировать"),
      d.sched_block ? el("span", {}, "⏰ сейчас действует расписание") : null),
    el("div", {}, el("label", { class: "muted" }, "Расписание — без интернета:"), schedList),
    el("div", { class: "row days" }, ...DAYS.map((n, i) => el("label", {}, dayBoxes[i], n))),
    el("div", { class: "row" }, "с", sStart, "до", sEnd,
      el("button", { type: "button", onclick: () => act("/api/schedules", {
        mac: d.mac, days: dayBoxes.filter((b) => b.checked).map((b) => b.value).join(""), start: sStart.value, end: sEnd.value,
      }, "Расписание добавлено") }, "Добавить")),
    el("div", { class: "row" }, el("label", {}, "Трафик"), tabs),
    chart,
    el("div", { class: "msg" }),
  );
  updateDetailLive();
  loadSchedules(d.mac, schedList);
  loadChart(d.mac, chart);
}

function updateDetailLive() {
  const d = device();
  if (!d || !$("live")) return;
  $("live").textContent = d.online ? `↓ ${fmtRate(d.down_bps)}   ↑ ${fmtRate(d.up_bps)}` : "офлайн";
  $("today").textContent = `↓ ${fmtBytes(d.today_down)}   ↑ ${fmtBytes(d.today_up)}`;
}

async function loadSchedules(mac, ul) {
  const list = await api(`/api/schedules?mac=${encodeURIComponent(mac)}`);
  ul.replaceChildren(...(list.length ? list.map((s) => el("li", {},
    el("span", {}, `${[...s.days].map((i) => DAYS[i]).join(", ")}: ${s.start}–${s.end}`),
    el("button", { type: "button", onclick: () => act("/api/schedules/delete", { id: s.id }, "Расписание удалено") }, "Удалить")))
    : [el("li", { class: "muted" }, "нет")]));
}

async function loadChart(mac, chart) {
  const rows = await api(`/api/usage?mac=${encodeURIComponent(mac)}&hours=${chartHours}`);
  // по часам (24ч) или по дням (7 дней)
  const step = chartHours === 24 ? 3600 : 86400;
  const now = Date.now() / 1000;
  const n = chartHours === 24 ? 24 : 7;
  const start = chartHours === 24
    ? Math.floor(now / 3600) * 3600 - 23 * 3600
    : new Date(new Date().setHours(0, 0, 0, 0)).getTime() / 1000 - 6 * 86400;
  const buckets = Array.from({ length: n }, (_, i) => ({ t: start + i * step, d: 0, u: 0 }));
  for (const r of rows) {
    const i = Math.floor((r.hour - start) / step);
    if (i >= 0 && i < n) { buckets[i].d += r.down_bytes; buckets[i].u += r.up_bytes; }
  }
  const max = Math.max(1, ...buckets.map((b) => b.d + b.u));
  const w = 400 / n;
  const items = [];
  buckets.forEach((b, i) => {
    const hd = (b.d / max) * 95, hu = (b.u / max) * 95;
    const x = i * w + 1;
    const label = chartHours === 24 ? new Date(b.t * 1000).getHours() : DAYS[(new Date(b.t * 1000).getDay() + 6) % 7];
    items.push(svg("rect", { class: "d", x, y: 105 - hd, width: w - 2, height: hd },
      svg("title", {}, `${label}: ↓ ${fmtBytes(b.d)}, ↑ ${fmtBytes(b.u)}`)));
    items.push(svg("rect", { class: "u", x, y: 105 - hd - hu, width: w - 2, height: hu }));
    if (chartHours !== 24 || i % 3 === 0) items.push(svg("text", { x: x + (w - 2) / 2, y: 117, "text-anchor": "middle" }, label));
  });
  items.push(svg("text", { x: 398, y: 9, "text-anchor": "end" }, `макс. ${fmtBytes(max)}`));
  chart.replaceChildren(...items);
}

// ---------- запуск ----------
$("show-offline").addEventListener("change", render);
$("alert-ok").addEventListener("click", async () => {
  if (confirm("Отметить все новые устройства как знакомые?")) { await api("/api/known_all", {}); refresh(); }
});
refresh();
setInterval(refresh, 3000);
