"use strict";
// Раздел «Обзор»: здоровье сети, интернет, тест скорости, состояние роутера.
// Общие помощники ($, el, svg, api, fmt…) и state — из app.js. Тексты вставляются только как текст.

const mbit = (bits) => `${comma((bits / 1e6).toFixed(bits < 9.95e6 ? 1 : 0))} Мбит/с`;
const ms = (v) => `${Math.round(v)} мс`;
let ovRange = "1";
let pulse = null;                 // точки графиков или null — ещё не загружены
let pulseAt = 0, pulseReq = 0;
let speedRows = null, speedSeen = null;
let speedWasRunning = false;

const stat = (label, value, bad) => el("div", {}, el("div", { class: "stat-l" }, label),
  el("div", { class: `stat-v${bad ? " bad" : ""}` }, value));

function resetOverview() {        // выход: данные о сети не остаются на странице
  for (const id of ["ov-health", "ov-net", "ov-traffic", "ov-latency", "ov-speed", "ov-speed-note", "ov-speed-hist",
    "ov-router", "ov-top", "ov-alerts", "net-banner-text"]) $(id).replaceChildren();
  pulse = speedRows = speedSeen = null;
  pulseAt = 0; pulseReq++;
  speedWasRunning = false;
  $("speed-set").open = false;
}

function renderOverview() {
  renderNetBanner();
  if (state.speed.running) speedWasRunning = true;
  else if (speedWasRunning) {
    speedWasRunning = false;
    if (state.speed.error) toast("Тест скорости не удался", "err"); else toast("Тест скорости завершён");
  }
  if (view !== "overview") return;
  renderHealth();
  renderNet();
  renderSpeed();
  renderRouterInfo();
  renderTop();
  renderAlerts();
  if (Date.now() - pulseAt > 20000) loadPulse();
}

function renderNetBanner() {
  const n = state.net;
  const text = n.router_ok === false ? "Роутер не отвечает. Проверьте, что он включён и компьютер подключён к домашней сети."
    : n.online === false ? `Нет интернета с ${fmtHM(n.down_since * 1000)}. Роутер при этом работает.` : "";
  $("net-banner").hidden = !text;
  setText($("net-banner-text"), text);
}

function renderHealth() {
  const h = state.health, C = 2 * Math.PI * 50;
  const cls = h.score == null ? "wait" : h.score >= 75 ? "ok" : h.score >= 50 ? "warn" : "bad";
  let box = $("ov-health").firstChild;
  if (!box) {
    box = el("div", {}, el("div", { class: "score" },
      svg("svg", { class: "score-ring", viewBox: "0 0 112 112", role: "img" },
        svg("circle", { class: "track", cx: 56, cy: 56, r: 50 }),
        svg("circle", { class: "val", cx: 56, cy: 56, r: 50, transform: "rotate(-90 56 56)" }),
        svg("text", { x: 56, y: 57 })),
      el("div", {}, el("div", { class: "score-label" }), el("div", { class: "score-sub" }))),
      el("ul", { class: "issues" }));
    $("ov-health").replaceChildren(box);
  }
  const q = (s) => box.querySelector(s);
  q(".score").className = `score s-${cls}`;
  setAttr(q(".val"), "stroke-dasharray", `${((h.score || 0) / 100) * C} ${C}`);
  setAttr(q(".val"), "visibility", h.score ? "visible" : "hidden");
  setText(q("svg text"), h.score == null ? "…" : String(h.score));
  setAttr(q("svg"), "aria-label", h.score == null ? "Оценка ещё не готова" : `Оценка ${h.score} из 100`);
  setText(q(".score-label"), h.label);
  setText(q(".score-sub"), h.score == null ? "Нужно несколько секунд" : h.issues.length ? "Что снижает оценку:" : "Замечаний нет");
  const ul = q(".issues"), sig = JSON.stringify(h.issues);
  if (ul.dataset.sig !== sig) {
    ul.dataset.sig = sig;
    ul.hidden = !h.issues.length;
    ul.replaceChildren(...h.issues.map((i) => el("li", {}, i.text, el("b", {}, `−${i.points}`))));
  }
}

function renderNet() {
  const n = state.net;
  const on = state.devices.filter((d) => d.online);
  const sum = (k) => on.reduce((s, d) => s + d[k], 0);
  $("ov-net").replaceChildren(
    stat("Связь", n.online == null ? "…" : n.online ? "✓ есть" : "⚠ нет", n.online === false),
    stat("Задержка", n.latency_ms == null ? "—" : ms(n.latency_ms)),
    stat("Потери", n.loss == null ? "—" : `${Math.round(n.loss * 100)}%`, n.loss > 0.05),
    stat("↓ Загрузка", state.error ? "—" : fmtRate(sum("down_bps"))),
    stat("↑ Отдача", state.error ? "—" : fmtRate(sum("up_bps"))));
}

function renderSpeed() {
  const s = state.speed, l = s.last;
  $("ov-speed").replaceChildren(...(l ? [stat("↓ Загрузка", mbit(l.down_bps), s.slow),
    l.up_bps == null ? null : stat("↑ Отдача", mbit(l.up_bps)),
    l.ping_ms == null ? null : stat("Задержка", ms(l.ping_ms))].filter(Boolean) : []));
  const b = $("speed-run");
  if (b.classList.contains("busy") !== s.running) {
    setBusy(b, s.running);
    b.lastChild.textContent = s.running ? "Идёт тест…" : "Проверить";
  }
  const note = $("ov-speed-note");
  note.className = `ov-note${s.error && !s.running ? " bad" : ""}`;
  setText(note, s.running ? "Измеряем около 20 секунд. На это время интернет у других может замедлиться."
    : s.error ? `⚠ Последний тест не удался: ${s.error}`
      : l ? `${fmtTime(l.ts)}. Это скорость компьютера с NetMap: по Wi‑Fi она бывает ниже, чем даёт провайдер.`
        : "Тест ещё не запускали.");
  if (!$("speed-set").open) {      // не затирать то, что пользователь сейчас вводит
    $("sp-every").value = String(s.settings.every);
    $("sp-plan").value = s.settings.plan ? comma(s.settings.plan) : "";
    $("sp-pct").value = s.settings.alert_pct;
  }
  const seen = l ? l.ts : 0;
  if (seen !== speedSeen) { speedSeen = seen; loadSpeedHistory(); }
}

async function loadSpeedHistory() {
  const seen = speedSeen;
  try {
    const rows = await api("/api/speedtests");
    if (seen !== speedSeen) return;
    speedRows = rows;
    drawSpeedHistory();
  } catch (e) { if (seen === speedSeen) speedSeen = null; /* повторим при следующем опросе */ }
}
function drawSpeedHistory() {
  const box = $("ov-speed-hist");
  if (!speedRows || speedRows.length < 2) { box.replaceChildren(); return; }
  lineChart(box, speedRows.map((r) => ({ ts: r.ts, down: r.down_bps, up: r.up_bps })), {
    label: "История тестов скорости", height: 110, fmt: mbit, dots: true, gap: Infinity, unit: 1e6,
    from: speedRows[0].ts, to: speedRows[speedRows.length - 1].ts,
    series: [["down", "Загрузка"], ["up", "Отдача"]] });
}

function renderRouterInfo() {
  const i = state.router_info;
  const kv = (k, v) => (v == null ? null : el("div", { class: "kv" }, k, el("b", {}, v)));
  const meter = (k, v, limit) => (v == null ? [] : [kv(k, `${v >= limit ? "⚠ " : ""}${Math.round(v)}%`),
    el("div", { class: `meter${v >= limit ? " bad" : ""}`, "aria-hidden": "true" }, el("i", { style: `width: ${Math.min(100, v)}%` }))]);
  const up = i && i.uptime_s, d = Math.floor(up / 86400), h = Math.floor((up % 86400) / 3600), m = Math.floor((up % 3600) / 60);
  const rows = i ? [kv("Модель", i.model), kv("Прошивка", i.firmware),
    kv("Работает без перезагрузки", up ? (d ? `${d} д ${h} ч` : h ? `${h} ч ${m} мин` : `${m} мин`) : null),
    ...meter("Процессор", i.cpu_pct, 85), ...meter("Память", i.mem_pct, 90),
    kv("Температура", i.temp_c == null ? null : `${i.temp_c >= 80 ? "⚠ " : ""}${Math.round(i.temp_c)} °C`)].filter(Boolean) : [];
  $("ov-router").replaceChildren(...(rows.length ? rows : [el("p", { class: "ov-note" },
    state.error ? `Нет данных от роутера: ${state.error}` : "Роутер не сообщает о своём состоянии.")]));
}

let topSig = "";
function renderTop() {
  const list = state.devices.filter((d) => d.online && d.down_bps + d.up_bps > 1000)
    .sort((a, b) => b.down_bps + b.up_bps - a.down_bps - a.up_bps).slice(0, 5);
  const ul = $("ov-top");
  const sig = list.map((d) => `${d.mac}${d.name}${iconOf(d)}`).join("\u0002");
  if (sig !== topSig || !ul.children.length) {
    topSig = sig;
    const had = ul.contains(document.activeElement) && document.activeElement.dataset.mac;
    ul.replaceChildren(...(list.length ? list.map((d) => el("li", {},
      el("button", { type: "button", "data-mac": d.mac, onclick: (ev) => select(d.mac, ev.currentTarget, { open: true }) },
        el("span", { "aria-hidden": "true" }, emojiOf(d)), el("span", { class: "nm" }, d.name), el("span", { class: "num" }))))
      : [el("li", { class: "muted" }, "Сейчас никто ничего не качает")]));
    if (had) focusSafe([...ul.querySelectorAll("button")].find((b) => b.dataset.mac === had));
  }
  list.forEach((d, i) => setText(ul.children[i].querySelector(".num"), `↓ ${fmtRate(d.down_bps)}`));
}

function renderAlerts() {
  const list = state.events.filter((e) => ["alert", "new", "error"].includes(e.kind)).slice(0, 6);
  $("ov-alerts").replaceChildren(...(list.length ? list.map((e) => el("li", { class: `ev ev-${e.kind}` },
    el("span", { class: "ev-time" }, fmtTime(e.ts)),
    el("span", { class: "ev-icon", "aria-hidden": "true" }, e.kind === "new" ? "🆕" : e.kind === "alert" ? "🚨" : "⚠"),
    el("span", { class: "ev-text" }, e.text))) : [el("li", { class: "ev-empty" }, "Тревог не было")]));
}

// ---------- графики ----------
async function loadPulse() {
  pulseAt = Date.now();
  const req = ++pulseReq;
  try {
    const rows = await api(`/api/pulse?hours=${ovRange}`);
    if (req !== pulseReq || !$("login").hidden) return;
    pulse = rows;
    drawPulse();
  } catch (e) { /* 401 обработан в api(); остальное — при следующем обновлении */ }
}
function drawPulse() {
  if (!pulse) return;
  const to = Date.now() / 1000, hours = Number(ovRange);
  const common = { from: to - hours * 3600, to, gap: Math.max(90, (hours * 3600 / 120) * 2.5) };
  lineChart($("ov-traffic"), pulse, { ...common, label: "Трафик всей сети", height: 170, fmt: fmtRate, unit: 1e6 / 8,
    series: [["down", "Загрузка"], ["up", "Отдача"]] });
  lineChart($("ov-latency"), pulse, { ...common, label: "Задержка", height: 110, fmt: ms, unit: 1, lost: true,
    series: [["latency", "Задержка", "down"]] });
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 4, 5, 10].map((k) => k * p).find((x) => x >= v * 0.999);
}

/* Линии по времени, одна ось. rows: [{ts, …}], series: [[ключ, название, класс цвета]].
   Пропуски (ПК выключен, роутер не ответил) — разрыв линии, а не ноль. */
function lineChart(box, rows, o) {
  if (box.dataset.hover) return;                    // не дёргать график под курсором
  const W = box.clientWidth;
  if (!W) return;
  const series = o.series.map(([k, name, cls]) => ({ k, name, cls: cls || k })).filter((s) => rows.some((r) => r[s.k] != null));
  if (rows.length < 2 || !series.length) {
    box.replaceChildren(el("div", { class: "lc-empty" }, "Данные копятся: график появится через минуту"));
    return;
  }
  const H = o.height, L = 78, R = 10, T = 8, B = 22;
  const top = niceMax(Math.max(o.unit, ...rows.flatMap((r) => series.map((s) => r[s.k] || 0))) / o.unit) * o.unit;
  const span = Math.max(1, o.to - o.from);
  const X = (ts) => L + (Math.min(1, Math.max(0, (ts - o.from) / span))) * (W - L - R);
  const Y = (v) => T + (1 - v / top) * (H - T - B);
  const s = svg("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", tabindex: 0,
    "aria-label": `${o.label}. Стрелки влево и вправо — значения по времени` });
  for (const f of [0, 0.5, 1]) {
    s.append(svg("line", { class: "grid", x1: L, x2: W - R, y1: Y(top * f), y2: Y(top * f) }),
      svg("text", { class: "axis", x: L - 8, y: Y(top * f) + 4, "text-anchor": "end" }, f ? o.fmt(top * f).replace(",0 ", " ") : "0"));
  }
  const long = span > 30 * 3600;
  const when = (ts) => (long ? new Date(ts * 1000).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }) : fmtHM(ts * 1000));
  const n = W < 420 ? 2 : 4;
  for (let i = 0; i <= n; i++) {
    const ts = o.from + (span * i) / n;
    s.append(svg("text", { class: "axis", x: X(ts), y: H - 5, "text-anchor": i === 0 ? "start" : i === n ? "end" : "middle" }, when(ts)));
  }
  if (o.lost) for (const r of rows) if (r.loss > 0) s.append(svg("rect", { class: "lost", x: X(r.ts) - 2, y: T, width: 4, height: H - T - B }));
  for (const q of series) {
    let d = "", prev = null;
    for (const r of rows) {
      if (r[q.k] == null) { prev = null; continue; }
      d += `${prev != null && r.ts - prev <= o.gap ? "L" : "M"}${f1(X(r.ts))} ${f1(Y(r[q.k]))}`;
      prev = r.ts;
    }
    s.append(svg("path", { class: `ln ${q.cls}`, d }));
    if (o.dots) for (const r of rows) if (r[q.k] != null) s.append(svg("circle", { class: `dt ${q.cls}`, cx: X(r.ts), cy: Y(r[q.k]), r: 4 }));
  }
  const cross = svg("g", { visibility: "hidden" });
  s.append(cross);
  const tip = el("div", { class: "lc-tip", role: "status", hidden: true });
  let cur = rows.length - 1;
  const show = (i) => {
    cur = i;
    const r = rows[i], x = X(r.ts);
    box.dataset.hover = "1";
    cross.setAttribute("visibility", "visible");
    cross.replaceChildren(svg("line", { class: "cross", x1: x, x2: x, y1: T, y2: H - B }),
      ...series.filter((q) => r[q.k] != null).map((q) => svg("circle", { class: `dt ${q.cls}`, cx: x, cy: Y(r[q.k]), r: 5 })));
    tip.replaceChildren(el("b", {}, fmtTime(r.ts)), ...series.map((q) => el("div", {},
      el("i", { class: q.cls === "up" ? "lg-up" : "lg-down" }), `${q.name}: ${r[q.k] == null ? "нет ответа" : o.fmt(r[q.k])}`)));
    if (o.lost && r.loss > 0) tip.append(el("div", {}, `⚠ Не было связи: ${Math.max(1, Math.round(r.loss * 100))}% проверок`));
    tip.hidden = false;
    tip.style.left = `${x + 12 + tip.offsetWidth > W ? Math.max(0, x - 12 - tip.offsetWidth) : x + 12}px`;
  };
  const hide = () => { delete box.dataset.hover; tip.hidden = true; cross.setAttribute("visibility", "hidden"); };
  const near = (ev) => {
    const px = ev.clientX - s.getBoundingClientRect().left;
    show(rows.reduce((b, r, i) => (Math.abs(X(r.ts) - px) < Math.abs(X(rows[b].ts) - px) ? i : b), 0));
  };
  s.addEventListener("pointermove", near);
  s.addEventListener("pointerdown", near);
  s.addEventListener("pointerleave", hide);
  s.addEventListener("blur", hide);
  s.addEventListener("keydown", (ev) => {
    const to = { ArrowLeft: cur - 1, ArrowRight: cur + 1, Home: 0, End: rows.length - 1 }[ev.key];
    if (to == null) return;
    ev.preventDefault();
    show(Math.max(0, Math.min(rows.length - 1, to)));
  });
  box.replaceChildren(s, tip);
}

// ---------- действия ----------
initRadioGroup($("ov-range"), (b) => {
  if (b.dataset.range === ovRange) return;
  ovRange = b.dataset.range;
  setRadio($("ov-range"), "range", ovRange);
  loadPulse();
});
setRadio($("ov-range"), "range", ovRange);

$("speed-run").addEventListener("click", async () => {
  try { await api("/api/speedtest", {}); await refresh(true); }
  catch (e) { if (e.status !== 401) toast(e.message, "err"); }
});
$("speed-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const b = ev.target.querySelector("button");
  setBusy(b, true);
  try {
    await api("/api/speedtest/settings", { every: $("sp-every").value, plan: $("sp-plan").value.trim().replace(",", "."), alert_pct: $("sp-pct").value.trim() });
    toast("Настройки теста сохранены");
    await refresh(true);
    $("speed-set").open = false;
  } catch (e) { if (e.status !== 401) toast(e.message, "err"); } finally { setBusy(b, false); }
});

let ovW = 0;
new ResizeObserver(() => {
  const w = $("overview").clientWidth;
  if (!w || w === ovW) return;
  ovW = w;
  drawPulse();
  drawSpeedHistory();
}).observe($("overview"));

if (state) render();   // первый ответ мог прийти раньше, чем загрузился этот файл
