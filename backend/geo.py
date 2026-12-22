from math import asinh, pi, radians, tan


def geographic_rectangle(ring, bounds):
    if ring[0] != ring[-1]:
        raise ValueError("Контур прямоугольника должен быть замкнут")

    west = min(lon for lon, _ in ring)
    east = max(lon for lon, _ in ring)
    south = min(lat for _, lat in ring)
    north = max(lat for _, lat in ring)
    min_lon, min_lat, max_lon, max_lat = bounds
    if not (min_lon <= west < east <= max_lon and min_lat <= south < north <= max_lat):
        raise ValueError("Выберите область ненулевого размера в пределах карты")

    corners = {(west, south), (west, north), (east, south), (east, north)}
    if {tuple(point) for point in ring[:-1]} != corners or any(
        a[0] != b[0] and a[1] != b[1] for a, b in zip(ring, ring[1:])
    ):
        raise ValueError("Область должна быть прямоугольником с четырьмя сторонами")
    return west, south, east, north


def lon_lat_to_world(lon, lat):
    return (lon + 180) / 360, (1 - asinh(tan(radians(lat))) / pi) / 2


def area_statistics(report, georeference, rectangle, phase, radius):
    west, south, east, north = rectangle
    left, top = lon_lat_to_world(west, north)
    right, bottom = lon_lat_to_world(east, south)
    origin_x, origin_y = georeference["origin"]
    (x0, xx, xy), (y0, yx, yy) = georeference["coefficients"]

    def inside(point):
        x, y = point[0] - origin_x, point[1] - origin_y
        return left <= x0 + xx * x + xy * y <= right and top <= y0 + yx * x + yy * y <= bottom

    existing = report["parking"]
    proposed = [site["point"] for site in report["sites"] if site["phase"] <= phase]
    active = existing + proposed
    homes = [(residents, point) for _, residents, point, *_ in report["houses"] if inside(point)]
    accessible = sum(
        residents for residents, (x, y) in homes
        if any((px - x) ** 2 + (py - y) ** 2 <= radius ** 2 for px, py in active)
    )
    return {
        "houses": len(homes),
        "residents": sum(residents for residents, _ in homes),
        "residents_with_access": accessible,
        "existing_parking": sum(inside(point) for point in existing),
        "proposed_parking": sum(inside(point) for point in proposed),
    }
