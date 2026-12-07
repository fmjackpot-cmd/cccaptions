import argparse
import csv
import hashlib
import io
import json
import os
import re
import shutil
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import webbrowser
from contextlib import closing
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener, urlopen

import caption_nlp
import materials


class MeetingRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


MEETING_OPENER = build_opener(MeetingRedirectHandler)
LOCAL_MEETING_OPENER = build_opener(ProxyHandler({}), MeetingRedirectHandler)


SITE = "https://tv.council.chungbuk.kr/"
WEB = Path(__file__).resolve().parent / "web"
FROZEN = getattr(sys, "frozen", False)
APP_HOME = Path(sys.executable).resolve().parent if FROZEN else WEB.parent
STORAGE_HOME = (
    Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "CouncilCaptions"
    if FROZEN else APP_HOME
)
DATABASE = STORAGE_HOME / "data" / "captions.sqlite3"
MATERIAL_DATABASE = STORAGE_HOME / "data" / "materials.sqlite3"
MATERIAL_ASSETS = STORAGE_HOME / "asset"
MATERIAL_WRITE_LOCK = threading.Lock()
KST = timezone(timedelta(hours=9))
LIVE_LINK = re.compile(
    r"javascript:ajax_live_loadvalance_play\(\s*'(\d+)'\s*,\s*'([^']+)'\s*,"
    r"\s*'[^']*'\s*,\s*'[^']*'\s*,\s*'(ch\d+\.sdp)'\s*\)"
)


class LivePage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.meetings = {}

    def handle_starttag(self, tag, attrs):
        if tag != "a":
            return
        match = LIVE_LINK.fullmatch((dict(attrs).get("href") or "").strip())
        if match:
            meeting_id, title, channel = match.groups()
            self.meetings[meeting_id] = {
                "id": meeting_id, "title": " ".join(title.split()), "channel": channel
            }


def read_events(stream):
    event, data = "", []
    for raw_line in stream:
        line = raw_line.decode("utf-8-sig").rstrip("\r\n")
        if not line:
            if data:
                yield event, "\n".join(data)
            event, data = "", []
            continue
        field, separator, value = line.partition(":")
        if separator:
            value = value.removeprefix(" ")
        if field == "event":
            event = value
        elif field == "data":
            data.append(value)


def open_database():
    connection = sqlite3.connect(DATABASE, isolation_level=None)
    connection.row_factory = sqlite3.Row
    return connection


def initialize_database():
    DATABASE.parent.mkdir(parents=True, exist_ok=True)
    with closing(open_database()) as database:
        database.executescript("""
            CREATE TABLE IF NOT EXISTS captions (
                id INTEGER PRIMARY KEY,
                meeting_id TEXT NOT NULL,
                title TEXT NOT NULL,
                segment INTEGER,
                completed INTEGER,
                message TEXT NOT NULL,
                received_at TEXT NOT NULL,
                revision INTEGER NOT NULL UNIQUE,
                UNIQUE (meeting_id, segment)
            );
            CREATE TABLE IF NOT EXISTS caption_revisions (
                id INTEGER PRIMARY KEY,
                meeting_id TEXT NOT NULL,
                segment INTEGER,
                completed INTEGER,
                message TEXT NOT NULL,
                received_at TEXT NOT NULL,
                channel TEXT,
                delay_ms REAL,
                raw_payload TEXT
            );
            CREATE INDEX IF NOT EXISTS revisions_segment
                ON caption_revisions (meeting_id, segment, id);
            CREATE TABLE IF NOT EXISTS ingest_log (
                id INTEGER PRIMARY KEY,
                received_at TEXT NOT NULL,
                meeting_id TEXT,
                channel TEXT,
                event TEXT NOT NULL,
                detail TEXT
            );
            CREATE TABLE IF NOT EXISTS question_marks (
                id INTEGER PRIMARY KEY,
                meeting_id TEXT NOT NULL,
                start_id INTEGER NOT NULL,
                end_id INTEGER NOT NULL,
                clear_id INTEGER NOT NULL,
                marked_at TEXT NOT NULL,
                UNIQUE (meeting_id, start_id, end_id)
            );
        """)
        database.execute("""
            INSERT INTO caption_revisions (meeting_id, segment, completed, message, received_at)
            SELECT meeting_id, segment, completed, message, received_at FROM captions AS c
            WHERE NOT EXISTS (
                SELECT 1 FROM caption_revisions AS r
                WHERE r.meeting_id = c.meeting_id AND r.segment IS c.segment
                  AND (c.segment IS NOT NULL OR r.received_at = c.received_at)
            )
            ORDER BY c.revision
        """)


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def store_caption(database, meeting, subtitle, raw_payload):
    segment = subtitle.get("segment")
    completed = subtitle.get("completed")
    delay = subtitle.get("delay")
    segment = segment if type(segment) is int else None
    completed = completed if isinstance(completed, bool) else None
    received_at = utc_now()
    with database:
        database.execute("BEGIN IMMEDIATE")
        database.execute("""
            INSERT INTO caption_revisions
                (meeting_id, segment, completed, message, received_at, channel, delay_ms, raw_payload)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?
            WHERE ? IS NULL OR NOT EXISTS (
                SELECT 1 FROM (
                    SELECT completed, message FROM caption_revisions
                    WHERE meeting_id = ? AND segment = ? ORDER BY id DESC LIMIT 1
                ) WHERE completed IS ? AND message = ?
            )
        """, (
            meeting["id"], segment, completed, subtitle["message"], received_at,
            meeting["channel"], delay if type(delay) in (int, float) else None, raw_payload,
            segment, meeting["id"], segment, completed, subtitle["message"],
        ))
        update_caption(database, meeting, segment, completed, subtitle["message"], received_at)


def update_caption(database, meeting, segment, completed, message, received_at):
    database.execute("""
        INSERT INTO captions (meeting_id, title, segment, completed, message, received_at, revision)
        VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(revision), 0) + 1 FROM captions))
        ON CONFLICT (meeting_id, segment) DO UPDATE SET
            completed = excluded.completed,
            message = excluded.message,
            received_at = excluded.received_at,
            revision = excluded.revision
        WHERE (captions.message IS NOT excluded.message OR captions.completed IS NOT excluded.completed)
          AND (captions.completed IS NOT 1 OR excluded.completed IS 1)
    """, (
        meeting["id"], meeting["title"], segment, completed, message, received_at,
    ))


def log_ingest(database, event, meeting=None, detail=None):
    database.execute("""
        INSERT INTO ingest_log (received_at, meeting_id, channel, event, detail)
        VALUES (?, ?, ?, ?, ?)
    """, (utc_now(), (meeting or {}).get("id"), (meeting or {}).get("channel"), event, detail))


class Collector:
    def __init__(self, meeting):
        self.meeting = meeting
        self.state = "connecting"
        self.last_caption = time.monotonic()
        self.gap = False
        self.stop = threading.Event()

    def run(self):
        with closing(open_database()) as database:
            while not self.stop.is_set():
                try:
                    self.state = "connecting"
                    log_ingest(database, "connecting", self.meeting)
                    self.collect(database)
                except (OSError, HTTPException, ValueError, sqlite3.Error) as error:
                    print(f"Subtitle collection: {error}", flush=True)
                    self.state = "unavailable"
                    try:
                        log_ingest(database, "connection_error", self.meeting, str(error))
                    except sqlite3.Error as log_error:
                        print(f"Ingest log: {log_error}", flush=True)
                self.stop.wait(15)

    def collect(self, database):
        meeting = self.meeting
        channel = meeting["channel"]
        request = Request(
            f"{SITE}sse_ai_titles/{channel}", headers={"Accept": "text/event-stream"}
        )
        with urlopen(request, timeout=45) as response:
            if response.headers.get_content_type() != "text/event-stream":
                raise ValueError("Subtitle source did not return SSE")
            self.last_caption = time.monotonic()
            self.state = "connected"
            log_ingest(database, "connected", meeting)
            for event, data in read_events(response):
                if self.stop.is_set():
                    return
                if event != channel:
                    continue
                try:
                    subtitle = json.loads(data)
                except json.JSONDecodeError:
                    continue
                if not isinstance(subtitle, dict) or not isinstance(subtitle.get("message"), str):
                    continue
                if subtitle["message"].strip():
                    self.last_caption = time.monotonic()
                    store_caption(database, meeting, subtitle, data)
        self.state = "ended"
        log_ingest(database, "stream_ended", meeting)


def discover_live():
    with urlopen(SITE, timeout=10) as response:
        page = response.read().decode(response.headers.get_content_charset() or "utf-8")
    parser = LivePage()
    parser.feed(page)
    return parser.meetings


class Broadcasts:
    def __init__(self):
        self.collectors = {}
        self.state = "searching"
        self.stop = threading.Event()

    def run(self):
        with closing(open_database()) as database:
            while not self.stop.is_set():
                try:
                    self.refresh(database, discover_live())
                except (OSError, HTTPException, ValueError, sqlite3.Error) as error:
                    if self.state != "unavailable":
                        try:
                            log_ingest(database, "discovery_error", detail=str(error))
                        except sqlite3.Error as log_error:
                            print(f"Ingest log: {log_error}", flush=True)
                    self.state = "unavailable"
                self.stop.wait(15)
            for collector in self.collectors.values():
                collector.stop.set()

    def refresh(self, database, meetings):
        if self.state == "unavailable":
            log_ingest(database, "discovery_recovered")
        self.state = "connected" if meetings else "off_air"
        active = {}
        for meeting_id, collector in self.collectors.items():
            if meetings.get(meeting_id) != collector.meeting:
                collector.stop.set()
                log_ingest(database, "broadcast_removed", collector.meeting)
            else:
                active[meeting_id] = collector
        for meeting_id, meeting in meetings.items():
            if meeting_id not in active:
                collector = Collector(meeting)
                active[meeting_id] = collector
                log_ingest(database, "broadcast_found", meeting)
                threading.Thread(target=collector.run, daemon=True).start()
            collector = active[meeting_id]
            gap = collector.state == "connected" and time.monotonic() - collector.last_caption >= 30
            if gap != collector.gap:
                if gap or collector.state == "connected":
                    log_ingest(database, "caption_gap" if gap else "captions_resumed", meeting)
                collector.gap = gap
        self.collectors = active


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_request(self, code="-", size="-"):
        if not self.path.startswith("/api/captions?") or str(code) != "200":
            super().log_request(code, size)

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == "/api/captions":
            self.show_captions(parse_qs(url.query))
            return
        if url.path in {"/api/materials", "/api/materials/search"}:
            self.show_materials(url.path, url.query)
            return
        if match := re.fullmatch(r"/api/materials/([a-f0-9]{64})/pdf", url.path):
            self.show_material_pdf(match[1])
            return
        if url.path == "/captions.csv":
            self.export_captions()
            return
        asset = {
            "/": ("index.html", "text/html"),
            "/app.js": ("app.js", "text/javascript"),
            "/question-parser.mjs": ("question-parser.mjs", "text/javascript"),
            "/question-search.mjs": ("question-search.mjs", "text/javascript"),
        }.get(url.path)
        if re.fullmatch(r"/pdfjs/(?:build/pdf(?:\.worker)?\.min\.mjs|cmaps/[\w-]+\.bcmap|standard_fonts/[\w.-]+\.(?:pfb|ttf)|wasm/[\w-]+\.(?:js|wasm))", url.path):
            path = WEB.parent / "node_modules" / "pdfjs-dist" / url.path.removeprefix("/pdfjs/")
            if path.is_file():
                mime = {".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm"}
                self.send_body(path.read_bytes(), mime.get(path.suffix, "application/octet-stream"))
                return
        if asset is None:
            self.send_error(404)
            return
        filename, mime = asset
        self.send_body((WEB / filename).read_bytes(), mime)

    def send_body(self, body, mime, filename=None):
        self.send_response(200)
        self.send_header("Content-Type", f"{mime}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, payload):
        self.send_body(json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json")

    def show_materials(self, route, query):
        is_search = route.endswith("/search")
        if not MATERIAL_DATABASE.is_file():
            self.send_json({"results": []} if is_search else {"documents": [], "groups": []})
            return
        try:
            values = parse_qs(query, max_num_fields=18) if is_search else {}
        except ValueError:
            self.send_error(400)
            return
        scope = values.get("scope", ["all"])[0]
        if not re.fullmatch(r"all|unassigned|[1-9][0-9]{0,18}", scope):
            self.send_error(400)
            return
        document_ids = values.get("document")
        if document_ids and any(not re.fullmatch(r"[a-f0-9]{64}", value) for value in document_ids):
            self.send_error(400)
            return
        try:
            with closing(materials.read_index(MATERIAL_DATABASE)) as database, database:
                database.execute("BEGIN")
                payload = ({"results": materials.search(database, MATERIAL_ASSETS, values.get("term", []),
                                                       scope=scope, caption=values.get("mode") == ["caption"],
                                                       document_ids=document_ids, locations=values.get("location", []))}
                           if is_search else {"documents": materials.catalog(database, MATERIAL_ASSETS),
                                              "groups": materials.groups(database)})
        except sqlite3.Error as error:
            self.log_error("Material index: %s", error)
            self.send_error(503, "Material index unavailable")
            return
        self.send_json(payload)

    def index_material(self):
        try:
            size = int(self.headers.get("Content-Length", 0))
            origin = self.headers.get("Origin")
            if (not 0 < size <= 256 * 1024**2 or self.headers.get_content_type() != "application/octet-stream"
                    or (origin and origin != "http://" + self.headers.get("Host", ""))):
                raise ValueError("PDF 색인 요청을 확인하세요.")
            header = self.rfile.readline(min(size, 64 * 1024**2) + 1)
            if not header.endswith(b"\n") or not len(header) < size:
                raise ValueError("PDF 색인 정보를 읽지 못했습니다.")
            metadata = json.loads(header)
            filename, parsed = metadata["filename"], metadata["book"]
            if (not isinstance(filename, str) or not 4 < len(filename) <= 180
                    or re.search(r'[<>:"/\\|?*\x00-\x1f]', filename)
                    or not filename.lower().endswith(".pdf")):
                raise ValueError("PDF 파일명을 확인하세요.")
            pdf = self.rfile.read(size - len(header))
            if not pdf.startswith(b"%PDF-") or len(pdf) != size - len(header):
                raise ValueError("PDF 파일을 읽지 못했습니다.")
            document_id = hashlib.sha256(pdf).hexdigest()
            if metadata["id"] != document_id:
                raise ValueError("선택한 PDF와 색인 정보가 일치하지 않습니다.")
            with MATERIAL_WRITE_LOCK:
                MATERIAL_ASSETS.mkdir(parents=True, exist_ok=True)
                MATERIAL_DATABASE.parent.mkdir(parents=True, exist_ok=True)
                with closing(materials.connect(MATERIAL_DATABASE)) as database:
                    database.execute("PRAGMA journal_mode = WAL")
                    database.executescript(materials.SCHEMA + materials.GROUP_SCHEMA)
                    current = database.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
                    if current and materials.source_file(MATERIAL_ASSETS, current):
                        self.send_json({"id": document_id, "kind": current["kind"]})
                        return
                    path = MATERIAL_ASSETS / filename
                    if current:
                        path = MATERIAL_ASSETS / current["filename"]
                    elif path.exists() or database.execute(
                            "SELECT 1 FROM documents WHERE filename = ?", (filename,)).fetchone():
                        path = MATERIAL_ASSETS / (Path(filename).stem + " (" + document_id[:16] + ").pdf")
                    created = False
                    try:
                        if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == document_id:
                            pass
                        else:
                            with path.open("xb") as output:
                                created = True
                                output.write(pdf)
                        materials.store_document(database, document_id, path, materials.fingerprint(path), parsed)
                    except Exception:
                        if created:
                            path.unlink(missing_ok=True)
                        raise
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError, OSError, sqlite3.Error) as error:
            self.close_connection = True
            self.log_error("Material indexing: %s", error)
            self.send_json({"error": str(error)})
            return
        self.send_json({"id": document_id, "kind": parsed["kind"]})

    def update_material_groups(self):
        try:
            size = int(self.headers.get("Content-Length", 0))
            origin = self.headers.get("Origin")
            if (not 0 < size <= 4096 or self.headers.get_content_type() != "application/json"
                    or (origin and origin != "http://" + self.headers.get("Host", ""))):
                raise ValueError("자료 관리 요청을 확인하세요.")
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict):
                raise ValueError("자료 관리 요청을 확인하세요.")
            with closing(materials.connect(MATERIAL_DATABASE)) as database, database:
                database.execute("BEGIN IMMEDIATE")
                materials.manage_group(database, payload, MATERIAL_ASSETS)
        except ValueError as error:
            self.close_connection = True
            self.send_json({"error": str(error)})
            return
        except sqlite3.Error as error:
            self.log_error("Material groups: %s", error)
            self.send_error(503, "Material index unavailable")
            return
        self.send_json({"saved": True})

    def show_material_pdf(self, document_id):
        if not MATERIAL_DATABASE.is_file():
            self.send_error(404)
            return
        try:
            with closing(materials.read_index(MATERIAL_DATABASE)) as database:
                document = database.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
                path = materials.source_file(MATERIAL_ASSETS, document) if document else None
                if path is None:
                    self.send_error(404)
                    return
                source = path.open("rb")
        except (OSError, sqlite3.Error) as error:
            self.log_error("Material PDF: %s", error)
            self.send_error(503, "Material PDF unavailable")
            return
        with source:
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Length", str(document["size"]))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                shutil.copyfileobj(source, self.wfile)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def forward_meeting(self, query):
        params = parse_qs(query)
        try:
            target = urlsplit(params.get("target", [""])[0])
            port = target.port
            local = (target.scheme == "http" and target.hostname in ("localhost", "127.0.0.1")
                     and target.username is None and port != 0)
            hosted = (target.scheme == "https" and target.netloc.endswith(".netlify.app")
                      and target.netloc.replace("-", "").replace(".", "").isalnum())
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_error(400)
            return
        if (self.headers.get("Origin") != "http://" + self.headers.get("Host", "")
                or not (local or hosted)
                or target.path not in ("/.netlify/functions/meeting", "/.netlify/functions/meeting-document")):
            self.send_error(400)
            return
        if not 0 <= size <= 4500000:
            self.send_error(413)
            return
        headers = {key: self.headers[key] for key in (
            "Authorization", "Content-Type", "X-Pdf-Name", "X-Document-Type"
        ) if key in self.headers}
        method = "GET" if params.get("read") == ["1"] else "POST"
        if local:
            target = target._replace(netloc=f"127.0.0.1:{port or 80}")
        opener = LOCAL_MEETING_OPENER if local else MEETING_OPENER
        request = Request(target.geturl(), data=self.rfile.read(size) if method == "POST" else None,
                          headers=headers, method=method)
        try:
            response = opener.open(request, timeout=60)
        except HTTPError as error:
            response = error
        except (URLError, TimeoutError):
            self.send_error(502, "Meeting server unavailable")
            return
        with response:
            content_type = response.headers.get_content_type()
            pdf = (method == "GET" and target.path.endswith("/meeting-document")
                   and response.code == 200 and content_type in ("application/pdf", "application/octet-stream"))
            limit = 4500000 if pdf else 1024 * 1024
            body = response.read(limit + 1)
            if len(body) > limit:
                self.send_error(502, "Meeting response too large")
                return
            self.send_response(response.code)
            self.send_header("Content-Type", content_type if pdf else "application/json")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def do_POST(self):
        route = urlsplit(self.path)
        if route.path == "/api/caption-keywords":
            self.caption_keywords()
            return
        if route.path == "/api/dashboard-meeting":
            self.forward_meeting(route.query)
            return
        if self.path == "/api/materials/index":
            self.index_material()
            return
        if self.path == "/api/materials/groups" and MATERIAL_DATABASE.is_file():
            self.update_material_groups()
            return
        if self.path != "/api/question-marks":
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 4096 or self.headers.get_content_type() != "application/json":
                raise ValueError()
            payload = json.loads(self.rfile.read(size))
            meeting_id = payload["meetingId"]
            start, end, clear = (payload[key] for key in ("start", "end", "clear"))
            if not isinstance(meeting_id, str) or not all(
                type(value) is int and 0 < value < 2**63 for value in (start, end, clear)
            ) or not start <= clear <= end:
                raise ValueError()
        except (ValueError, TypeError, KeyError):
            self.close_connection = True
            self.send_error(400)
            return
        with closing(open_database()) as database:
            count = database.execute("""
                SELECT COUNT(*) FROM captions WHERE meeting_id = ? AND id IN (?, ?, ?)
            """, (meeting_id, start, end, clear)).fetchone()[0]
            if count != len({start, end, clear}):
                self.send_error(400)
                return
            database.execute("""
                INSERT INTO question_marks (meeting_id, start_id, end_id, clear_id, marked_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (meeting_id, start_id, end_id) DO UPDATE SET
                    clear_id = excluded.clear_id, marked_at = excluded.marked_at
            """, (meeting_id, start, end, clear, utc_now()))
        self.send_json({"saved": True})

    def caption_keywords(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 16000 or self.headers.get_content_type() != "application/json":
                raise ValueError
            rows = json.loads(self.rfile.read(size))
            if not isinstance(rows, list) or not 1 <= len(rows) <= 3 or not all(
                isinstance(row, str) and len(row) <= 1200 for row in rows
            ):
                raise ValueError
        except (ValueError, TypeError):
            self.send_error(400)
            return
        try:
            self.send_json({"keywords": caption_nlp.analyze_captions(rows, STORAGE_HOME if FROZEN else None)})
        except (ImportError, OSError, RuntimeError, ValueError) as error:
            self.log_error("Caption NLP unavailable: %s", type(error).__name__)
            self.send_error(503)

    def show_captions(self, query):
        broadcasts = self.server.broadcasts
        active = broadcasts.collectors
        available = [collector.meeting for collector in active.values()]
        selected = query.get("selected", [""])[0]
        collector = active.get(selected)
        if not selected:
            collector = next(
                (item for item in active.values() if item.meeting["title"].endswith("교육위원회")),
                next(iter(active.values()), None),
            )
        state = collector.state if collector else broadcasts.state
        meeting = collector.meeting if collector else None
        known_meeting = query.get("meeting", [""])[0]
        try:
            after = min(max(int(query.get("after", ["0"])[0]), 0), 2**63 - 1)
        except ValueError:
            self.send_error(400)
            return
        with closing(open_database()) as database:
            if meeting is None:
                if selected:
                    state = "unavailable" if broadcasts.state == "unavailable" else "off_air"
                    latest = database.execute("""
                        SELECT meeting_id AS id, title FROM captions
                        WHERE meeting_id = ? ORDER BY id DESC LIMIT 1
                    """, (selected,)).fetchone()
                else:
                    latest = database.execute(
                        "SELECT meeting_id AS id, title FROM captions ORDER BY id DESC LIMIT 1"
                    ).fetchone()
                meeting = dict(latest) if latest else None
            rows = []
            marks = []
            if meeting:
                if known_meeting != meeting["id"]:
                    after = 0
                rows = [dict(row) for row in database.execute("""
                    SELECT id, completed, message, received_at, revision
                    FROM captions WHERE meeting_id = ? AND revision > ? ORDER BY id
                """, (meeting["id"], after))]
                marks = [dict(row) for row in database.execute("""
                    SELECT id, start_id, end_id, clear_id
                    FROM question_marks WHERE meeting_id = ? ORDER BY start_id, end_id
                """, (meeting["id"],))]
        self.send_json({
            "state": state, "meeting": meeting, "available": available,
            "captions": rows, "questionMarks": marks,
        })

    def export_captions(self):
        output = io.StringIO(newline="")
        writer = csv.writer(output)
        writer.writerow(["회의 번호", "회의명", "자막 구간", "갱신 시각(KST)", "자막 상태", "자막"])
        with closing(open_database()) as database:
            for row in database.execute("SELECT * FROM captions ORDER BY id"):
                received = datetime.fromisoformat(row["received_at"]).astimezone(KST)
                status = {1: "확정", 0: "갱신 중", None: "미표시"}[row["completed"]]
                message = row["message"]
                if message.lstrip().startswith(("=", "+", "-", "@")) or message.startswith(("\t", "\r", "\n")):
                    message = "'" + message
                writer.writerow([
                    row["meeting_id"], row["title"], row["segment"],
                    received.strftime("%Y-%m-%d %H:%M:%S"), status, message,
                ])
        self.send_body(output.getvalue().encode("utf-8-sig"), "text/csv", "council-captions.csv")


class CaptionServer(ThreadingHTTPServer):
    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.allow_reuse_address = False
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def migrate_legacy_storage(old_home, new_home):
    if new_home.exists():
        return
    databases = [name for name in ("captions.sqlite3", "materials.sqlite3")
                 if (old_home / "data" / name).is_file()]
    old_assets = old_home / "asset"
    pdfs = [path for path in old_assets.iterdir() if path.is_file() and path.suffix.lower() == ".pdf"] \
        if old_assets.is_dir() else []
    if not databases and not pdfs:
        return

    new_home.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="CouncilCaptions-", dir=new_home.parent) as temp:
        staging = Path(temp) / "storage"
        (staging / "data").mkdir(parents=True)
        for name in databases:
            uri = (old_home / "data" / name).resolve().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True)) as source, \
                    closing(sqlite3.connect(staging / "data" / name)) as target:
                source.backup(target)
        if pdfs:
            assets = staging / "asset"
            assets.mkdir()
            for pdf in pdfs:
                shutil.copy2(pdf, assets / pdf.name)
        try:
            staging.rename(new_home)
        except FileExistsError:
            if not new_home.is_dir():
                raise


def run_with_tray(server, url):
    import pystray
    from PIL import Image, ImageDraw

    image = Image.new("RGBA", (64, 64))
    drawing = ImageDraw.Draw(image)
    drawing.rounded_rectangle((2, 2, 61, 61), radius=12, fill="#22685b")
    drawing.rounded_rectangle((12, 17, 51, 43), radius=6, fill="white")
    drawing.polygon(((20, 42), (20, 51), (30, 42)), fill="white")
    for x in (22, 31, 40):
        drawing.ellipse((x - 2, 28, x + 2, 32), fill="#22685b")

    def open_view(_icon, _item):
        threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()

    def exit_app(icon, _item):
        icon.stop()

    icon = pystray.Icon("CouncilCaptions", image, "충북도의회 생방송 AI자막",
                        pystray.Menu(
                            pystray.MenuItem("모니터링 열기", open_view, default=True),
                            pystray.MenuItem("서버 종료", exit_app),
                        ))
    serving = threading.Thread(target=server.serve_forever, daemon=True)
    serving.start()
    try:
        icon.run()
    finally:
        server.shutdown()
        serving.join()


def main():
    parser = argparse.ArgumentParser(description="충북도의회 생방송 AI자막 웹페이지")
    parser.add_argument("--port", type=int, default=8766 if FROZEN else 8765)
    parser.add_argument("--open", action=argparse.BooleanOptionalAction, default=FROZEN,
                        help="기본 브라우저에서 자막 페이지 열기")
    args = parser.parse_args()
    try:
        server = CaptionServer(("127.0.0.1", args.port), Handler)
    except OSError as error:
        parser.exit(1, f"포트 {args.port}에서 시작하지 못했습니다. 실행 중인 자막 서버를 확인하세요. ({error})\n")
    with server:
        if FROZEN:
            try:
                migrate_legacy_storage(APP_HOME, STORAGE_HOME)
            except (OSError, sqlite3.Error) as error:
                parser.exit(1, f"기존 자막 및 자료를 AppData로 복사하지 못했습니다. ({error})\n")
        initialize_database()
        if MATERIAL_DATABASE.is_file():
            with closing(materials.connect(MATERIAL_DATABASE)) as database:
                database.executescript(materials.GROUP_SCHEMA)
        server.broadcasts = Broadcasts()
        threading.Thread(target=server.broadcasts.run, daemon=True).start()
        if FROZEN:
            threading.Thread(target=caption_nlp.warm_up, args=(STORAGE_HOME,), daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}/"
        print(url, flush=True)
        if args.open:
            threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
        try:
            if FROZEN and sys.platform == "win32":
                run_with_tray(server, url)
            else:
                server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.broadcasts.stop.set()


if __name__ == "__main__":
    if FROZEN and sys.stdout is None:
        STORAGE_HOME.mkdir(parents=True, exist_ok=True)
        with (STORAGE_HOME / "council-captions.log").open("w", encoding="utf-8", buffering=1) as log:
            sys.stdout = sys.stderr = log
            try:
                main()
            except Exception:
                import traceback
                traceback.print_exc()
                raise
    else:
        main()
