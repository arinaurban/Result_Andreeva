"use strict";

const byId = (id) => document.getElementById(id);
const canvas = byId("canvas");
const context = canvas.getContext("2d");
const mapBox = byId("mapbox");
const tip = byId("tip");
const form = byId("coverageForm");
const controls = byId("coverageControls");
const requestStatus = byId("requestStatus");
const reload = byId("reloadData");
const phaseNames = ["Сейчас", "Пилот", "Весь план"];
const radii = [100, 150, 200];
const flowColors = { metro: "#447ca3", local: "#228a78", between: "#925b8f", campus: "#b16837" };
const zoneColors = {
  no_ride: ["#cc789b55", "#983252"],
  no_parking: ["#eaac6855", "#9b5a2a"],
  speed_limit: ["#9bb2de45", "#6b7f9d"],
};

let report;
let applied;
let bounds;
let projectPoint;
let selectedSite;
let drag;
let suppressClick = false;
let width = 0;
let height = 0;
let view = { scale: 1, dx: 0, dy: 0 };

const number = (value, digits = 0) => new Intl.NumberFormat("ru-RU", {
  minimumFractionDigits: digits,
  maximumFractionDigits: digits,
}).format(value);
const percent = (value) => `${number(value, 1)}%`;

function updateMessage(message = "", kind = "") {
  requestStatus.textContent = message;
  requestStatus.classList.toggle("error", kind === "error");
}

async function request(path, options) {
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.json();
}

function renderReport() {
  const { houses, population, housing, scenarios, highlights } = report;
  byId("homeCount").textContent = number(houses.length);
  byId("population").textContent = number(population);
  byId("scenario").replaceChildren(
    ...scenarios.map(({ label, key }) => new Option(label, key, false, key === "mixed")),
  );
  byId("mainFinding").textContent =
    `При пешем подходе до 150 м десять новых парковок увеличивают среднюю долю покрытых поездок в трёх сценариях с ${percent(highlights.baselinePercent)} до ${percent(highlights.planPercent)}. Расчётный доступ от дома появляется ещё у ${number(highlights.additionalResidents)} жителей.`;
  byId("housingMethod").textContent =
    `В модели ${number(houses.length)} жилых контуров OSM. Удалось сопоставить ${number(housing.matched_registry)} адреса из ${number(housing.registry_total)} записей справочника. Прежде всего использовано число квартир из справочника и OSM. При пропуске число квартир оценено по площади и этажности с медианой ${number(housing.area_per_unit, 1)} м² общей поэтажной площади на квартиру. Жители распределены пропорционально с калибровкой на ${number(population)} человек на 1 января 2025 года.`;
  byId("scenarioRows").replaceChildren(...scenarios.map((scenario) => {
    const metroShare = scenario.metroShare / 100 * (1 - scenario.campusShare);
    const values = [
      50000 * metroShare, 30000 * metroShare, ...scenario.groups.slice(1), scenario.total,
    ];
    return tableRow([scenario.label, ...values.map((value) => number(value)), number(scenario.distanceKm, 2)]);
  }));

  const outline = report.outline.flat(2);
  const xs = outline.map(([x]) => x);
  const ys = outline.map(([, y]) => y);
  bounds = {
    minX: Math.min(...xs) - 240,
    maxX: Math.max(...xs) + 240,
    minY: Math.min(...ys) - 275,
    maxY: Math.max(...ys) + 260,
  };
}

function tableRow(values) {
  const row = document.createElement("tr");
  values.forEach((value, index) => {
    const cell = row.insertCell();
    if (index > 0) cell.className = "n";
    if (value instanceof Node) cell.append(value);
    else cell.textContent = value;
  });
  return row;
}

function chartBar(label, value, maximum, text, color = "") {
  const row = document.createElement("div");
  row.className = "flowbar";
  const caption = document.createElement("span");
  caption.textContent = label;
  const track = document.createElement("span");
  track.className = "bar";
  track.setAttribute("aria-hidden", "true");
  const fill = document.createElement("i");
  fill.className = color;
  fill.style.width = `${100 * value / maximum}%`;
  track.append(fill);
  const amount = document.createElement("span");
  amount.className = "n";
  amount.textContent = text;
  row.append(caption, track, amount);
  return row;
}

function activeScenarioIndex() {
  return report.scenarios.findIndex(({ key }) => key === applied.scenario);
}

function renderCoverage({ result, comparison, sensitivity }) {
  const index = activeScenarioIndex();
  const scenario = report.scenarios[index];
  byId("appliedLabel").textContent = `${scenario.label} · ${phaseNames[applied.phase]} · ${applied.radius} м`;
  byId("mapRate").textContent = percent(result.percent);
  byId("mapText").textContent = `${number(result.covered)} из ${number(scenario.total)} поездок покрыты. ${number(result.residents)} жителей в пределах выбранного подхода.`;
  byId("coverageResult").hidden = false;
  byId("coverageTitle").textContent = `Покрытие поездок при подходе ${applied.radius} м`;

  byId("coverageBars").replaceChildren(...report.scenarios.map(({ key, label }) => {
    const group = document.createElement("div");
    group.className = "scenario-bar";
    const title = document.createElement("b");
    title.textContent = label;
    group.append(title, ...comparison.filter(({ scenario }) => scenario === key).map(({ phase, percent: value }) =>
      chartBar(phaseNames[phase], value, 100, percent(value), ["old", "", "next"][phase]),
    ));
    return group;
  }));

  const destinations = report.top_pois[index];
  const maximum = Math.max(...destinations.map(([, value]) => value));
  byId("poiBars").replaceChildren(...destinations.map(([label, value]) =>
    chartBar(label, value, maximum, number(value)),
  ));
  byId("sensitivity").replaceChildren(...radii.map((radius) => {
    const phases = sensitivity.filter((item) => item.radius === radius);
    return tableRow([
      `${radius} м`,
      ...phases.map(({ residents }) => number(residents)),
      ...phases.map((item) => percent(item.percent)),
    ]);
  }));
  renderSiteRows(index);
}

function renderSiteRows(index) {
  byId("siteRows").replaceChildren(...report.sites.map((site) => {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "site-link";
    link.dataset.site = site.rank;
    link.textContent = site.label;
    const tag = document.createElement("span");
    tag.className = site.phase === 1 ? "tag" : "tag two";
    tag.textContent = site.phase === 1 ? "Пилот" : "Расширение";
    const row = tableRow([
      site.rank, link, tag, `${site.lat.toFixed(6)}, ${site.lon.toFixed(6)}`,
      number(site.nearest_existing), number(site.new_residents), number(site.gain[index], 1),
    ]);
    row.cells[1].className = "";
    row.cells[2].className = "";
    row.cells[3].className = "nowrap";
    return row;
  }));
}

function formSelection() {
  return {
    scenario: byId("scenario").value,
    phase: Number(byId("phase").value),
    radius: Number(byId("radius").value),
  };
}

async function applyCoverage(selection) {
  controls.disabled = true;
  updateMessage("Загружаем оценку покрытия…");
  try {
    const payload = await request("/api/coverage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(selection),
    });
    applied = payload.selection;
    renderCoverage(payload);
    if (selectedSite?.phase > applied.phase) closeSite();
    else if (selectedSite) showSite(selectedSite);
    draw();
    updateMessage();
    return true;
  } catch {
    updateMessage("Не удалось получить оценку. Нажмите «Сравнить покрытие», чтобы повторить запрос.", "error");
    return false;
  } finally {
    controls.disabled = false;
  }
}

async function load() {
  reload.hidden = true;
  updateMessage("Загружаем данные карты…");
  try {
    report = await request("/api/map-data");
    renderReport();
    draw();
    await applyCoverage(formSelection());
  } catch {
    updateMessage("Не удалось загрузить карту. Повторите загрузку.", "error");
    reload.hidden = false;
  }
}

function ringPath(polygons) {
  context.beginPath();
  for (const polygon of polygons) {
    for (const ring of polygon) {
      context.moveTo(...projectPoint(ring[0]));
      for (const point of ring.slice(1)) context.lineTo(...projectPoint(point));
      context.closePath();
    }
  }
}

function paintPolygons(polygons, fill, stroke, lineWidth) {
  ringPath(polygons);
  context.fillStyle = fill;
  context.fill("evenodd");
  context.strokeStyle = stroke;
  context.lineWidth = lineWidth;
  context.stroke();
}

function paintCircle(point, radius, fill, lineWidth = 1) {
  const [x, y] = projectPoint(point);
  context.beginPath();
  context.arc(x, y, radius, 0, 2 * Math.PI);
  context.fillStyle = fill;
  context.fill();
  context.strokeStyle = "#fff";
  context.lineWidth = lineWidth;
  context.stroke();
  return [x, y];
}

function drawFlows(index) {
  for (const [origin, destination, family, intensity] of [...report.flows[index]].sort((a, b) => a[3] - b[3])) {
    const [x, y] = projectPoint(report.flow_xy[origin]);
    const [endX, endY] = projectPoint(report.flow_xy[destination]);
    if (Math.hypot(endX - x, endY - y) < 5) continue;
    const controlX = (x + endX) / 2 + (endY - y) * .115;
    const controlY = (y + endY) / 2 - (endX - x) * .115;
    context.beginPath();
    context.moveTo(x, y);
    context.quadraticCurveTo(controlX, controlY, endX, endY);
    context.globalAlpha = .46;
    context.lineWidth = .7 + .25 * Math.sqrt(intensity);
    context.strokeStyle = flowColors[family];
    context.stroke();
    if (family === "campus") drawArrow(x, y, controlX, controlY, endX, endY);
    context.globalAlpha = 1;
  }
}

function drawArrow(x, y, controlX, controlY, endX, endY) {
  const t = .72;
  const u = 1 - t;
  const tipX = u * u * x + 2 * u * t * controlX + t * t * endX;
  const tipY = u * u * y + 2 * u * t * controlY + t * t * endY;
  const angle = Math.atan2(
    u * (controlY - y) + t * (endY - controlY),
    u * (controlX - x) + t * (endX - controlX),
  );
  context.globalAlpha = .8;
  context.fillStyle = flowColors.campus;
  context.beginPath();
  context.moveTo(tipX, tipY);
  context.lineTo(tipX - 7 * Math.cos(angle - .45), tipY - 7 * Math.sin(angle - .45));
  context.lineTo(tipX - 7 * Math.cos(angle + .45), tipY - 7 * Math.sin(angle + .45));
  context.closePath();
  context.fill();
}

function draw() {
  if (!bounds) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  width = rect.width;
  height = rect.height;
  const dpi = window.devicePixelRatio || 1;
  const pixelsWide = Math.round(width * dpi);
  const pixelsHigh = Math.round(height * dpi);
  if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
    canvas.width = pixelsWide;
    canvas.height = pixelsHigh;
  }

  const { minX, maxX, minY, maxY } = bounds;
  const base = Math.min((width - 48) / (maxX - minX), (height - 47) / (maxY - minY));
  const scale = base * view.scale;
  projectPoint = ([x, y]) => [
    width / 2 + (x - (minX + maxX) / 2) * scale + view.dx,
    height / 2 - (y - (minY + maxY) / 2) * scale + view.dy,
  ];
  context.setTransform(dpi, 0, 0, dpi, 0, 0);
  context.fillStyle = "#eef4f2";
  context.fillRect(0, 0, width, height);
  context.setLineDash([6, 4]);
  paintPolygons(report.outline, "#fff", "#5b7279", 1.3);
  context.setLineDash([]);

  if (byId("showZones").checked) {
    for (const [rule, polygons] of report.restrictions) {
      paintPolygons(polygons, ...zoneColors[rule], 1);
    }
  }
  if (byId("showHomes").checked) {
    for (const [, residents, , polygons] of report.houses) {
      const fill = residents > 500 ? "#3b9a8d" : residents > 240 ? "#76bcaf" : residents > 110 ? "#aacdc5" : "#d6e7e3";
      paintPolygons(polygons, fill, "#4e8377", .45);
    }
  }
  if (applied && byId("showFlows").checked) drawFlows(activeScenarioIndex());
  if (byId("showPark").checked) {
    for (const point of report.parking) paintCircle(point, 2.5, "#456d81", .65);
  }

  context.textAlign = "center";
  context.textBaseline = "middle";
  for (const [id, , kind, point] of report.pois) {
    const metro = kind === "Метро";
    const [x, y] = paintCircle(point, metro ? 6 : 4, metro ? "#a62956" : "#414d83");
    if (metro) {
      context.fillStyle = "#fff";
      context.font = "700 8px system-ui";
      context.fillText(id.slice(-1), x, y);
    }
  }
  for (const site of visibleSites()) {
    const isSelected = site === selectedSite;
    const [x, y] = paintCircle(site.point, isSelected ? 12 : 9, site.phase === 1 ? "#087e73" : "#ae5028", isSelected ? 3 : 1.3);
    context.fillStyle = "#fff";
    context.font = "700 10px system-ui";
    context.fillText(site.rank, x, y);
  }

  const scaleMetres = 500 * scale < 42 ? 1000 : 500;
  context.fillStyle = "#304c54";
  context.strokeStyle = "#304c54";
  context.lineWidth = 1.3;
  context.beginPath();
  context.moveTo(15, height - 21);
  context.lineTo(15 + scaleMetres * scale, height - 21);
  context.stroke();
  context.font = "11px system-ui";
  context.textAlign = "left";
  context.fillText(`${scaleMetres} м`, 15, height - 29);
  context.font = "700 12px system-ui";
  context.textAlign = "right";
  context.fillText("↑ С", width - 13, 19);
}

function visibleSites() {
  return applied ? report.sites.filter(({ phase }) => phase <= applied.phase) : [];
}

function closestSite([x, y]) {
  let closest;
  let distance = 13;
  for (const site of visibleSites()) {
    const [siteX, siteY] = projectPoint(site.point);
    const candidate = Math.hypot(x - siteX, y - siteY);
    if (candidate < distance) {
      closest = site;
      distance = candidate;
    }
  }
  return closest;
}

function onCanvas(event) {
  const rect = canvas.getBoundingClientRect();
  return [event.clientX - rect.left, event.clientY - rect.top];
}

function showTip([x, y], text) {
  tip.textContent = text;
  tip.style.left = `${Math.max(6, Math.min(width - 256, x + 13))}px`;
  tip.style.top = `${Math.max(8, Math.min(height - 58, y - 32))}px`;
  tip.hidden = false;
}

function showSite(site) {
  selectedSite = site;
  tip.hidden = true;
  byId("siteTitle").textContent = `№${site.rank} · ${site.label}`;
  byId("sitePhase").textContent = site.phase === 1 ? "Пилотная площадка" : "Площадка расширения";
  byId("siteGain").textContent = `+${number(site.gain[activeScenarioIndex()], 1)} поездок в сутки по модели при подходе до 150 м`;
  byId("siteDistance").textContent = `До действующей парковки — ${number(site.nearest_existing)} м`;
  byId("siteCard").hidden = false;
  draw();
}

function closeSite() {
  selectedSite = null;
  byId("siteCard").hidden = true;
  draw();
}

canvas.addEventListener("pointermove", (event) => {
  if (!projectPoint) return;
  if (drag) {
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (suppressClick || Math.hypot(dx, dy) >= 4) {
      suppressClick = true;
      view.dx = drag.dx + dx;
      view.dy = drag.dy + dy;
      tip.hidden = true;
      canvas.style.cursor = "grabbing";
      draw();
    }
    return;
  }

  const point = onCanvas(event);
  const near = (candidate, radius) => {
    const [x, y] = projectPoint(candidate);
    return Math.hypot(point[0] - x, point[1] - y) < radius;
  };
  const site = closestSite(point);
  canvas.style.cursor = site ? "pointer" : "grab";
  if (site) {
    showTip(point, `№${site.rank} · ${site.label}`);
    return;
  }
  const poi = report.pois.find((item) => near(item[3], 8));
  if (poi) {
    showTip(point, `${poi[1]} · до действующей парковки ${number(poi[4])} м`);
    return;
  }
  const home = byId("showHomes").checked && report.houses.find((item) => near(item[2], 6));
  if (home) {
    showTip(point, `${home[0]} · ${number(home[1])} жителей по модели`);
    return;
  }
  tip.hidden = true;
});

canvas.addEventListener("pointerdown", (event) => {
  if (!projectPoint || !event.isPrimary || event.button !== 0) return;
  suppressClick = false;
  drag = { x: event.clientX, y: event.clientY, dx: view.dx, dy: view.dy };
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener("lostpointercapture", () => {
  drag = null;
  canvas.style.cursor = "grab";
});
canvas.addEventListener("pointerleave", () => { tip.hidden = true; });
canvas.addEventListener("click", (event) => {
  if (!projectPoint || suppressClick) return;
  const site = closestSite(onCanvas(event));
  if (site) showSite(site);
  else closeSite();
});

byId("zoomIn").addEventListener("click", () => {
  view.scale = Math.min(5, view.scale * 1.35);
  draw();
});
byId("zoomOut").addEventListener("click", () => {
  view.scale = Math.max(.8, view.scale / 1.35);
  draw();
});
byId("resetMap").addEventListener("click", () => {
  view = { scale: 1, dx: 0, dy: 0 };
  tip.hidden = true;
  closeSite();
});
byId("closeSite").addEventListener("click", closeSite);

byId("siteRows").addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-site]");
  if (!button || controls.disabled) return;
  const site = report.sites.find(({ rank }) => rank === Number(button.dataset.site));
  if (site.phase > applied.phase) {
    byId("phase").value = String(site.phase);
    if (!await applyCoverage(formSelection())) return;
  }
  view = { scale: 1.32, dx: 0, dy: 0 };
  draw();
  const [x, y] = projectPoint(site.point);
  view.dx = width / 2 - x;
  view.dy = height / 2 - y;
  showSite(site);
  byId("map").scrollIntoView();
  byId("siteCard").focus({ preventScroll: true });
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  applyCoverage(formSelection());
});
form.addEventListener("change", () => {
  updateMessage("Настройки изменены. Нажмите «Сравнить покрытие».");
});
for (const id of ["showHomes", "showPark", "showFlows", "showZones"]) {
  byId(id).addEventListener("change", () => {
    tip.hidden = true;
    draw();
  });
}
reload.addEventListener("click", load);
new ResizeObserver(draw).observe(mapBox);
load();

