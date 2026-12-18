from contextlib import asynccontextmanager, closing, contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
from typing import Literal

from fastapi import FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict

ROOT = Path(__file__).resolve().parents[1]
SOURCE_PATH = ROOT / "data" / "report.json"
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


class CoverageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    scenario: Literal["commute", "mixed", "weekend"]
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
    report["highlights"] = {
        "baselinePercent": baseline["percent"],
        "planPercent": plan["percent"],
        "additionalResidents": plan["residents"] - baseline["residents"],
    }
    return report


@app.post("/api/coverage")
def coverage(selection: CoverageRequest):
    with database() as connection:
        rows = connection.execute(
            """
            SELECT radius, phase, scenario, covered, percent, residents
            FROM coverage
            WHERE radius = ? OR scenario = ?
            ORDER BY radius, phase, scenario
            """,
            (selection.radius, selection.scenario),
        ).fetchall()

    selected = next(
        (row for row in rows if row["radius"] == selection.radius
         and row["phase"] == selection.phase and row["scenario"] == selection.scenario),
        None,
    )
    if selected is None:
        raise HTTPException(status_code=404, detail="Для этих параметров нет результата")
    return {
        "selection": selection,
        "result": dict(selected),
        "comparison": [dict(row) for row in rows if row["radius"] == selection.radius],
        "sensitivity": [dict(row) for row in rows if row["scenario"] == selection.scenario],
    }


app.mount("/", StaticFiles(directory=ROOT / "web", html=True), name="web")

