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
const pickArea = byId("pickArea");
const runArea = byId("runArea");
const demoMode = document.body.dataset.mode === "demo";
const phaseNames = ["Сейчас", "Пилот", "Весь план"];
const radii = [100, 150, 200];
const flowColors = { metro: "#376d9d", local: "#237f5a", between: "#834580", campus: "#a5572f" };
const zoneColors = {
  no_ride: ["#cc789b55", "#983252"],
  no_parking: ["#eaac6855", "#9b5a2a"],
  speed_limit: ["#9bb2de45", "#6b7f9d"],
};

let report;
let paintBasemap;
let applied;
let districtBounds;
let panBounds;
let viewCenter;
let pixelsPerWorld;
let worldToScreen;
let screenToWorld;
let projectPoint;
let selectedSite;
let drag;
let suppressClick = false;
let width = 0;
let height = 0;
let zoomFactor = 1;
let areaGeometry;
let firstCorner;
let previewCorner;
let selectingArea = false;
let areaTouched = false;
let areaBusy = false;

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
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.detail === "string" ? error.detail : `HTTP ${response.status}`);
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

  districtBounds = mapBounds(report.outline.flat(2).map(projectedPoint));
  const [west, south, east, north] = report.georeference.bounds;
  panBounds = mapBounds([lonLatToWorld([west, south]), lonLatToWorld([east, north])]);
  paintBasemap = createBasemap(context, report.basemap);
  resetView();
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

function demoCoverage(selection) {
  const byRadius = (row) => row.radius === selection.radius;
  const byScenario = (row) => row.scenario === selection.scenario;
  const rows = report.results.flatMap((row) => report.scenarios.map(({ key }, index) => ({
    radius: row.radius,
    phase: row.phase,
    scenario: key,
    percent: row.percent[index],
    covered: row.covered[index],
    residents: row.residents,
  })));
  return {
    selection,
    result: rows.find((row) => byRadius(row) && byScenario(row) && row.phase === selection.phase),
    comparison: rows.filter(byRadius),
    sensitivity: rows.filter(byScenario),
  };
}

function loadDemoReport() {
  const data = JSON.parse(byId("demoData").textContent);
  const baseline = data.results.find((row) => row.radius === 150 && row.phase === 0);
  const plan = data.results.find((row) => row.radius === 150 && row.phase === 2);
  const mean = (values) => values.reduce((total, value) => total + value, 0) / values.length;
  return {
    ...data,
    highlights: {
      baselinePercent: mean(baseline.percent),
      planPercent: mean(plan.percent),
      additionalResidents: plan.residents - baseline.residents,
    },
  };
}

async function applyCoverage(selection) {
  controls.disabled = true;
  syncAreaActions();
  updateMessage("Загружаем оценку покрытия…");
  try {
    const payload = demoMode
      ? demoCoverage(selection)
      : await request(`/api/coverage?${new URLSearchParams(selection)}`);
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
    syncAreaActions();
  }
}

async function load() {
  reload.hidden = true;
  if (demoMode) {
    runArea.textContent = "Рассчитать доступность";
    byId("areaModeNote").hidden = false;
  }
  updateMessage("Загружаем данные карты…");
  try {
    report = demoMode ? loadDemoReport() : await request("/api/map-data");
    renderReport();
    draw();
    await applyCoverage(formSelection());
  } catch {
    updateMessage("Не удалось загрузить карту. Повторите загрузку.", "error");
    reload.hidden = false;
    return;
  }
  if (!demoMode) {
    const latest = await request("/api/area-analyses/latest").catch(() => null);
    if (latest && !areaTouched) {
      areaGeometry = latest.geometry;
      showAreaResult(latest);
      syncAreaActions();
      draw();
    }
  }
}

function projectedPoint(point) {
  return localToWorld(report.georeference, point);
}

function resetView() {
  zoomFactor = 1;
  viewCenter = [
    (districtBounds.left + districtBounds.right) / 2,
    (districtBounds.top + districtBounds.bottom) / 2,
  ];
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
    context.globalAlpha = .62;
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
  if (!districtBounds) return;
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

  const padding = Math.min(72, width * .14, height * .17);
  const fit = Math.min(
    (width - padding) / (districtBounds.right - districtBounds.left),
    (height - padding) / (districtBounds.bottom - districtBounds.top),
  );
  pixelsPerWorld = fit * zoomFactor;
  viewCenter = clampedMapCenter(viewCenter, panBounds, width, height, pixelsPerWorld);
  const left = viewCenter[0] - width / (2 * pixelsPerWorld);
  const top = viewCenter[1] - height / (2 * pixelsPerWorld);
  worldToScreen = ([x, y]) => [(x - left) * pixelsPerWorld, (y - top) * pixelsPerWorld];
  screenToWorld = ([x, y]) => [left + x / pixelsPerWorld, top + y / pixelsPerWorld];
  projectPoint = (point) => worldToScreen(projectedPoint(point));

  context.setTransform(dpi, 0, 0, dpi, 0, 0);
  context.clearRect(0, 0, width, height);
  paintBasemap({ left, top, width, height, scale: pixelsPerWorld, dpi });
  context.setLineDash([6, 4]);
  paintPolygons(report.outline, "transparent", "#fff", 3);
  paintPolygons(report.outline, "transparent", "#234757", 1.5);
  context.setLineDash([]);
  byId("zoomIn").disabled = zoomFactor >= 7;
  byId("zoomOut").disabled = zoomFactor <= 1;

  if (byId("showZones").checked) {
    for (const [rule, polygons] of report.restrictions) {
      paintPolygons(polygons, ...zoneColors[rule], 1);
    }
  }
  if (byId("showHomes").checked) {
    for (const [, residents, , polygons] of report.houses) {
      const fill = residents > 500 ? "#37887288" : residents > 240 ? "#62aa8f79" : residents > 110 ? "#86bda66e" : "#acd2bf66";
      paintPolygons(polygons, fill, "#456e5d7d", .55);
    }
  }
  if (applied && byId("showFlows").checked) drawFlows(activeScenarioIndex());
  drawAreaOutline();
  if (byId("showPark").checked) {
    for (const point of report.parking) paintCircle(point, 2.7, "#284d64", .8);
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

  drawScale();
}

function drawScale() {
  const [, latitude] = worldToLonLat(viewCenter);
  const pixelsPerMetre = pixelsPerWorld / (earthCircumference * Math.cos(latitude * Math.PI / 180));
  const metres = [2000, 1000, 500, 200, 100, 50, 20, 10].find((item) => item * pixelsPerMetre <= 90) || 10;
  const line = metres * pixelsPerMetre;
  context.fillStyle = "#ffffffea";
  context.fillRect(9, height - 37, Math.max(line + 12, 48), 28);
  context.fillStyle = "#243d46";
  context.strokeStyle = "#243d46";
  context.lineWidth = 1.4;
  context.beginPath();
  context.moveTo(15, height - 15);
  context.lineTo(15 + line, height - 15);
  context.stroke();
  context.font = "11px system-ui";
  context.textAlign = "left";
  context.fillText(`${metres} м`, 15, height - 26);
}

function drawAreaOutline() {
  const area = firstCorner && previewCorner ? rectangleGeometry(firstCorner, previewCorner) : areaGeometry;
  if (!area) return;
  const points = area.coordinates[0].map((point) => worldToScreen(lonLatToWorld(point)));
  context.beginPath();
  context.moveTo(...points[0]);
  for (const point of points.slice(1)) context.lineTo(...point);
  context.closePath();
  context.fillStyle = "#7b50bb36";
  context.fill();
  context.strokeStyle = "#674aa3";
  context.lineWidth = 2;
  context.setLineDash([7, 4]);
  context.stroke();
  context.setLineDash([]);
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

function areaMessage(message = "", error = false) {
  const status = byId("areaStatus");
  status.textContent = message;
  status.classList.toggle("error", error);
}

function syncAreaActions() {
  pickArea.disabled = !applied || areaBusy;
  runArea.disabled = !areaGeometry || selectingArea || areaBusy || controls.disabled;
  byId("areaLegend").hidden = !areaGeometry && !selectingArea;
}

function setAreaMode(enabled) {
  selectingArea = enabled;
  firstCorner = null;
  previewCorner = null;
  pickArea.textContent = enabled ? "Отменить выбор" : "Выделить область";
  pickArea.setAttribute("aria-pressed", String(enabled));
  canvas.toggleAttribute("data-selecting", enabled);
  canvas.style.cursor = enabled ? "crosshair" : "grab";
  const hint = byId("mapDrawHint");
  hint.hidden = !enabled;
  hint.textContent = enabled ? "Укажите первый угол области" : "";
  tip.hidden = true;
  if (enabled) {
    areaTouched = true;
    areaMessage();
    closeSite();
    canvas.focus();
  }
  syncAreaActions();
  draw();
}

function coordinateAt(point) {
  return worldToLonLat(withinWorldBounds(screenToWorld(point), panBounds))
    .map((value) => Number(value.toFixed(7)));
}

function chooseAreaCorner(point) {
  const coordinate = coordinateAt(point);
  if (!firstCorner) {
    firstCorner = coordinate;
    byId("mapDrawHint").textContent = "Укажите противоположный угол";
    return;
  }
  if (coordinate[0] === firstCorner[0] || coordinate[1] === firstCorner[1]) {
    byId("mapDrawHint").textContent = "Выберите угол дальше от первого";
    return;
  }
  areaGeometry = rectangleGeometry(firstCorner, coordinate);
  byId("areaResult").hidden = true;
  setAreaMode(false);
  areaMessage("Область выбрана. Запустите расчёт.");
  if (!runArea.disabled) runArea.focus();
}

function showAreaResult({ id, phase, radius, result }) {
  byId("areaParameters").textContent = `${phaseNames[phase]} · до ${radius} м по прямой`;
  byId("areaHouses").textContent = number(result.houses);
  byId("areaResidents").textContent = number(result.residents);
  byId("areaAccess").textContent = number(result.residents_with_access);
  byId("areaExisting").textContent = number(result.existing_parking);
  byId("areaProposed").textContent = number(result.proposed_parking);
  byId("areaSaved").textContent = id ? `Сохранено в SQLite · запись №${id}` : "";
  byId("areaResult").hidden = false;
}

pickArea.addEventListener("click", () => setAreaMode(!selectingArea));
runArea.addEventListener("click", async () => {
  if (runArea.disabled) return;
  const { phase, radius } = applied;
  const selection = { geometry: areaGeometry, phase, radius };
  areaBusy = true;
  syncAreaActions();
  areaMessage(demoMode ? "Считаем доступность…" : "Считаем и сохраняем…");
  try {
    const response = demoMode
      ? { ...selection, result: estimateDemoArea(report, selection) }
      : await request("/api/area-analyses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(selection),
      });
    showAreaResult(response);
    areaMessage(response.result.houses ? "" : "В выделенной области нет жилых домов из набора данных.");
  } catch (error) {
    areaMessage(`Не удалось выполнить расчёт (${error.message}).`, true);
  } finally {
    areaBusy = false;
    syncAreaActions();
  }
});

canvas.addEventListener("pointermove", (event) => {
  if (!projectPoint) return;
  if (selectingArea) {
    if (firstCorner) {
      previewCorner = coordinateAt(onCanvas(event));
      draw();
    }
    return;
  }
  if (drag) {
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (suppressClick || Math.hypot(dx, dy) >= 4) {
      suppressClick = true;
      viewCenter = [drag.center[0] - dx / pixelsPerWorld, drag.center[1] - dy / pixelsPerWorld];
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
  if (selectingArea) return;
  drag = { x: event.clientX, y: event.clientY, center: [...viewCenter] };
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener("lostpointercapture", () => {
  drag = null;
  canvas.style.cursor = selectingArea ? "crosshair" : "grab";
});
canvas.addEventListener("pointerleave", () => { tip.hidden = true; });
canvas.addEventListener("click", (event) => {
  if (!projectPoint || suppressClick) return;
  const position = onCanvas(event);
  if (selectingArea) {
    chooseAreaCorner(position);
    return;
  }
  const site = closestSite(position);
  if (site) showSite(site);
  else closeSite();
});

canvas.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && selectingArea) {
    setAreaMode(false);
    pickArea.focus();
    return;
  }
  const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
  if (!direction || !viewCenter || selectingArea) return;
  event.preventDefault();
  viewCenter = viewCenter.map((coordinate, axis) => coordinate + direction[axis] * 48 / pixelsPerWorld);
  tip.hidden = true;
  draw();
});

byId("zoomIn").addEventListener("click", () => {
  zoomFactor = Math.min(7, zoomFactor * 1.35);
  tip.hidden = true;
  draw();
});
byId("zoomOut").addEventListener("click", () => {
  zoomFactor = Math.max(1, zoomFactor / 1.35);
  tip.hidden = true;
  draw();
});
byId("resetMap").addEventListener("click", () => {
  if (!districtBounds) return;
  resetView();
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
  if (selectingArea) setAreaMode(false);
  zoomFactor = Math.max(1.55, zoomFactor);
  viewCenter = projectedPoint(site.point);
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
    byId("flowLegend").hidden = !byId("showFlows").checked;
    byId("zoneLegend").hidden = !byId("showZones").checked;
    draw();
  });
}
reload.addEventListener("click", load);
new ResizeObserver(draw).observe(mapBox);
load();

