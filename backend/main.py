from contextlib import asynccontextmanager, closing, contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field

from .geo import area_statistics, geographic_rectangle

ROOT = Path(__file__).resolve().parents[1]
SOURCE_PATH = ROOT / "data" / "report.json"
GEOREFERENCE = json.loads((ROOT / "data" / "georeference.json").read_text(encoding="utf-8"))
BASEMAP = json.loads((ROOT / "data" / "basemap.json").read_text(encoding="utf-8"))
DB_PATH = Path(os.environ.get("SCOOTER_DB_PATH", ROOT / "var" / "scooter.sqlite3"))


@contextmanager
def database():
    with closing(sqlite3.connect(DB_PATH, timeout=10)) as connection, connection:
        connection.row_factory = sqlite3.Row
        yield connection


def initialize_database():
    source = SOURCE_PATH.read_bytes()
    fingerprint = sha256(source).hexdigest()
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS report (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                fingerprint TEXT NOT NULL,
                payload TEXT NOT NULL
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS coverage (
                radius INTEGER NOT NULL CHECK (radius IN (100, 150, 200)),
                phase INTEGER NOT NULL CHECK (phase IN (0, 1, 2)),
                scenario TEXT NOT NULL,
                covered REAL NOT NULL,
                percent REAL NOT NULL,
                residents INTEGER NOT NULL,
                PRIMARY KEY (radius, phase, scenario)
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS area_analyses (
                id INTEGER PRIMARY KEY,
                created_at TEXT NOT NULL,
                geometry TEXT NOT NULL,
                phase INTEGER NOT NULL CHECK (phase IN (0, 1, 2)),
                radius INTEGER NOT NULL CHECK (radius IN (100, 150, 200)),
                result TEXT NOT NULL
            )
        """)
        existing = connection.execute("SELECT fingerprint FROM report WHERE id = 1").fetchone()
        if existing and existing["fingerprint"] == fingerprint:
            return

        report = json.loads(source)
        results = report.pop("results")
        connection.execute("DELETE FROM coverage")
        connection.executemany(
            """
            INSERT INTO coverage (radius, phase, scenario, covered, percent, residents)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            [
                (item["radius"], item["phase"], scenario["key"],
                 item["covered"][index], item["percent"][index], item["residents"])
                for item in results
                for index, scenario in enumerate(report["scenarios"])
            ],
        )
        connection.execute(
            "INSERT OR REPLACE INTO report (id, fingerprint, payload) VALUES (1, ?, ?)",
            (fingerprint, json.dumps(report, ensure_ascii=False)),
        )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    initialize_database()
    yield


app = FastAPI(title="Парковки самокатов · Головинский район", lifespan=lifespan)


Scenario = Literal["commute", "mixed", "weekend"]
Coordinate = Annotated[list[float], Field(min_length=2, max_length=2)]
RectangleRing = Annotated[list[Coordinate], Field(min_length=5, max_length=5)]


class AreaPolygon(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)

    type: Literal["Polygon"]
    coordinates: Annotated[list[RectangleRing], Field(min_length=1, max_length=1)]


class AreaRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    geometry: AreaPolygon
    phase: Literal[0, 1, 2]
    radius: Literal[100, 150, 200]


@app.get("/api/health")
def health():
    with database() as connection:
        report = connection.execute("SELECT id FROM report WHERE id = 1").fetchone()
    if report is None:
        raise HTTPException(status_code=503, detail="База данных ещё не загружена")
    return {"status": "ok"}


@app.get("/api/map-data")
def map_data():
    with database() as connection:
        row = connection.execute("SELECT payload FROM report WHERE id = 1").fetchone()
        highlights = connection.execute("""
            SELECT phase, AVG(percent) AS percent, MAX(residents) AS residents
            FROM coverage
            WHERE radius = 150 AND phase IN (0, 2)
            GROUP BY phase
            ORDER BY phase
        """).fetchall()
    baseline, plan = highlights
    report = json.loads(row["payload"])
    report["georeference"] = GEOREFERENCE
    report["basemap"] = BASEMAP
    report["highlights"] = {
        "baselinePercent": baseline["percent"],
        "planPercent": plan["percent"],
        "additionalResidents": plan["residents"] - baseline["residents"],
    }
    return report


@app.get("/api/coverage")
def coverage(scenario: Scenario, phase: Annotated[int, Query(ge=0, le=2)], radius: int):
    if radius not in (100, 150, 200):
        raise HTTPException(status_code=422, detail="Укажите расстояние 100, 150 или 200 метров")
    with database() as connection:
        rows = connection.execute(
            """
            SELECT radius, phase, scenario, covered, percent, residents
            FROM coverage
            WHERE radius = ? OR scenario = ?
            ORDER BY radius, phase, scenario
            """,
            (radius, scenario),
        ).fetchall()

    selected = next(
        (row for row in rows if row["radius"] == radius
         and row["phase"] == phase and row["scenario"] == scenario),
        None,
    )
    if selected is None:
        raise HTTPException(status_code=404, detail="Для этих параметров нет результата")
    return {
        "selection": {"scenario": scenario, "phase": phase, "radius": radius},
        "result": dict(selected),
        "comparison": [dict(row) for row in rows if row["radius"] == radius],
        "sensitivity": [dict(row) for row in rows if row["scenario"] == scenario],
    }


@app.post("/api/area-analyses", status_code=201)
def create_area_analysis(selection: AreaRequest):
    geometry = selection.geometry.model_dump()
    try:
        rectangle = geographic_rectangle(geometry["coordinates"][0], GEOREFERENCE["bounds"])
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error

    with database() as connection:
        row = connection.execute("SELECT payload FROM report WHERE id = 1").fetchone()
        result = area_statistics(
            json.loads(row["payload"]), GEOREFERENCE, rectangle, selection.phase, selection.radius
        )
        created_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        cursor = connection.execute(
            """
            INSERT INTO area_analyses (created_at, geometry, phase, radius, result)
            VALUES (?, ?, ?, ?, ?)
            """,
            (created_at, json.dumps(geometry), selection.phase, selection.radius, json.dumps(result)),
        )
        analysis_id = cursor.lastrowid
    return {"id": analysis_id, "created_at": created_at, **selection.model_dump(), "result": result}


@app.get("/api/area-analyses/latest")
def latest_area_analysis():
    with database() as connection:
        row = connection.execute(
            "SELECT id, created_at, geometry, phase, radius, result FROM area_analyses ORDER BY id DESC LIMIT 1"
        ).fetchone()
    if row is None:
        return None
    return {**dict(row), "geometry": json.loads(row["geometry"]), "result": json.loads(row["result"])}


app.mount("/", StaticFiles(directory=ROOT / "web", html=True), name="web")

