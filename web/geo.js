"use strict";

const earthCircumference = 2 * Math.PI * 6378137;

function localToWorld({ origin, coefficients }, [x, y]) {
  return coefficients.map(([offset, east, north]) =>
    offset + east * (x - origin[0]) + north * (y - origin[1]),
  );
}

function lonLatToWorld([lon, lat]) {
  return [(lon + 180) / 360, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2];
}

function worldToLonLat([x, y]) {
  return [360 * x - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI];
}

function withinWorldBounds([x, y], bounds) {
  return [
    Math.min(bounds.right, Math.max(bounds.left, x)),
    Math.min(bounds.bottom, Math.max(bounds.top, y)),
  ];
}

function clampedMapCenter([x, y], bounds, width, height, scale) {
  const limit = (center, min, max, pixels) => {
    const half = pixels / (2 * scale);
    return 2 * half >= max - min ? (min + max) / 2 : Math.min(max - half, Math.max(min + half, center));
  };
  return [
    limit(x, bounds.left, bounds.right, width),
    limit(y, bounds.top, bounds.bottom, height),
  ];
}

function mapBounds(points) {
  return {
    left: Math.min(...points.map(([x]) => x)),
    right: Math.max(...points.map(([x]) => x)),
    top: Math.min(...points.map(([, y]) => y)),
    bottom: Math.max(...points.map(([, y]) => y)),
  };
}

const basemapLabelStyles = {
  place: ["600 13px system-ui", "#43535c", .064],
  station: ["650 12px system-ui", "#793d56", .077],
  water: ["italic 600 12px system-ui", "#3c6a81", .075],
  park: ["600 12px system-ui", "#416348", .11],
  street: ["500 11px system-ui", "#59564b", .13],
};

function createBasemap(ctx, { bounds, layers, labels }) {
  const [west, south, east, north] = bounds;
  const latitude = (south + north) / 2;
  const [originX, originY] = lonLatToWorld([(west + east) / 2, latitude]);
  const metresPerWorld = earthCircumference * Math.cos(latitude * Math.PI / 180);
  const paths = {};
  for (const [layer, features] of Object.entries(layers)) {
    const path = new Path2D();
    const isArea = layer === "green" || layer === "water";
    for (const feature of features) {
      for (const line of isArea ? feature : [feature]) {
        line.forEach((coordinate, index) => {
          const [x, y] = lonLatToWorld(coordinate);
          if (index === 0) path.moveTo(x - originX, y - originY);
          else path.lineTo(x - originX, y - originY);
        });
        if (isArea) path.closePath();
      }
    }
    paths[layer] = path;
  }
  const anchors = labels.map(({ name, kind, point }) => ({ name, kind, world: lonLatToWorld(point) }));

  return function paintBasemap({ left, top, scale, width, height, dpi }) {
    const density = scale / metresPerWorld;
    const lineScale = Math.min(1.6, .74 + density * 1.5);
    const fill = (layer, color) => {
      ctx.fillStyle = color;
      ctx.fill(paths[layer]);
    };
    const stroke = (layer, color, lineWidth) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth * lineScale / scale;
      ctx.stroke(paths[layer]);
    };

    ctx.save();
    ctx.setTransform(scale * dpi, 0, 0, scale * dpi,
      (originX - left) * scale * dpi, (originY - top) * scale * dpi);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    fill("green", "#d8e5cd");
    stroke("river", "#bad3e3", 1.7);
    fill("water", "#b9d8e8");
    stroke("minor", "#fffdfa", 1.8);
    ctx.setLineDash([4 / scale, 3 / scale]);
    stroke("rail", "#a2a6a0", 1.25);
    ctx.setLineDash([]);
    stroke("secondary", "#d5d2c7", 4);
    stroke("secondary", "#fdfbf5", 2.8);
    stroke("major", "#c6bca3", 5.6);
    stroke("major", "#fff3d4", 4.2);
    ctx.restore();

    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#fffffff0";
    ctx.lineWidth = 3;
    const placed = [];
    for (const { name, kind, world } of anchors) {
      const [font, color, minDensity] = basemapLabelStyles[kind];
      if (density < minDensity) continue;
      const x = (world[0] - left) * scale;
      const y = (world[1] - top) * scale;
      if (y < 52 || y > height - 37) continue;
      ctx.font = font;
      const half = ctx.measureText(name).width / 2 + 6;
      if (x < half || x > width - half) continue;
      if (placed.some(([px, py, padding]) => Math.abs(x - px) < half + padding && Math.abs(y - py) < 21)) continue;
      ctx.fillStyle = color;
      ctx.strokeText(name, x, y);
      ctx.fillText(name, x, y);
      placed.push([x, y, half]);
    }
    ctx.restore();
  };
}

function rectangleGeometry([x1, y1], [x2, y2]) {
  const west = Math.min(x1, x2), east = Math.max(x1, x2);
  const south = Math.min(y1, y2), north = Math.max(y1, y2);
  return {
    type: "Polygon",
    coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]],
  };
}

function estimateDemoArea(report, { geometry, phase, radius }) {
  // The public preview uses the same centre-point and local-metre rules as the API.
  const region = mapBounds(geometry.coordinates[0].map(lonLatToWorld));
  const inside = (point) => {
    const [x, y] = localToWorld(report.georeference, point);
    return x >= region.left && x <= region.right && y >= region.top && y <= region.bottom;
  };
  const proposed = report.sites.filter((site) => site.phase <= phase).map((site) => site.point);
  const activeParking = [...report.parking, ...proposed];
  const homes = report.houses.filter(([, , point]) => inside(point));
  return {
    houses: homes.length,
    residents: homes.reduce((total, [, people]) => total + people, 0),
    residents_with_access: homes.reduce((total, [, people, [x, y]]) =>
      total + (activeParking.some(([px, py]) => (px - x) ** 2 + (py - y) ** 2 <= radius ** 2) ? people : 0), 0),
    existing_parking: report.parking.filter(inside).length,
    proposed_parking: proposed.filter(inside).length,
  };
}
