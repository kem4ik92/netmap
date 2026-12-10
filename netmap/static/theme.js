// Тема ставится до загрузки CSS, чтобы не было вспышки не той темы.
// localStorage["netmap-theme"] = auto | light | dark (по умолчанию auto = как в системе).
(function () {
  var root = document.documentElement;
  var t = null;
  try { t = localStorage.getItem("netmap-theme"); } catch (e) { /* приватный режим */ }
  if (t === "light" || t === "dark") root.setAttribute("data-theme", t);
  else root.removeAttribute("data-theme");
})();
