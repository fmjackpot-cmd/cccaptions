"""Offline PDF indexing and read-only material search for the caption server."""

import argparse
import hashlib
import json
import re
import sqlite3
import subprocess
import unicodedata
from collections import defaultdict
from contextlib import closing
from pathlib import Path


ROOT = Path(__file__).resolve().parent
INDEX_VERSION = 2
GROUP_SCHEMA = """
CREATE TABLE IF NOT EXISTS material_groups (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS material_group_documents (
    filename TEXT PRIMARY KEY, group_id INTEGER NOT NULL REFERENCES material_groups(id)
);
"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY, filename TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
    size INTEGER NOT NULL, modified_ns INTEGER NOT NULL, index_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS entries (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    entry_key TEXT NOT NULL, parent_key TEXT, number TEXT NOT NULL, category TEXT NOT NULL,
    title TEXT NOT NULL, title_key TEXT NOT NULL, category_key TEXT NOT NULL,
    toc_pdf_page INTEGER NOT NULL, toc_printed_page INTEGER,
    start_page INTEGER, end_page INTEGER, basis TEXT NOT NULL, is_heading INTEGER NOT NULL,
    references_json TEXT NOT NULL,
    PRIMARY KEY (document_id, entry_key),
    FOREIGN KEY (document_id, parent_key) REFERENCES entries(document_id, entry_key)
);
CREATE TABLE IF NOT EXISTS pages (
    id INTEGER PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    pdf_page INTEGER NOT NULL, printed_page INTEGER, entry_key TEXT, body TEXT NOT NULL,
    body_key TEXT NOT NULL, is_toc INTEGER NOT NULL,
    UNIQUE (document_id, pdf_page),
    FOREIGN KEY (document_id, entry_key) REFERENCES entries(document_id, entry_key)
);
CREATE TABLE IF NOT EXISTS keywords (
    term TEXT NOT NULL, page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    PRIMARY KEY (term, page_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS keywords_page ON keywords(page_id);
CREATE VIRTUAL TABLE IF NOT EXISTS page_search USING fts5(body_key, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS delete_page_search AFTER DELETE ON pages BEGIN
    DELETE FROM page_search WHERE rowid = old.id;
END;
"""


def normalize(text):
    return "".join(char for char in unicodedata.normalize("NFKC", text).lower() if char.isalnum())


def read_index(path):
    return connect(path.resolve().as_uri() + "?mode=ro", uri=True)


def connect(path, *, uri=False):
    database = sqlite3.connect(path, uri=uri)
    database.row_factory = sqlite3.Row
    database.execute("PRAGMA foreign_keys = ON")
    return database


def fingerprint(path):
    stat = path.stat()
    return stat.st_size, stat.st_mtime_ns


def source_file(assets, row):
    path = assets / row["filename"]
    try:
        if path.resolve().parent == assets.resolve() and fingerprint(path) == (row["size"], row["modified_ns"]):
            return path
    except OSError:
        pass
    return None


def groups(database):
    return [dict(row) for row in database.execute(
        "SELECT id, name, archived FROM material_groups ORDER BY archived, name"
    )]


def scoped_documents(database, scope):
    return database.execute("""
        SELECT d.*, g.id AS group_id, g.name AS group_name
        FROM documents d LEFT JOIN material_group_documents assignment USING (filename)
        LEFT JOIN material_groups g ON g.id = assignment.group_id
        WHERE (? = 'all' AND COALESCE(g.archived, 0) = 0)
           OR (? = 'unassigned' AND g.id IS NULL)
           OR CAST(g.id AS TEXT) = ? OR ? = 'selected'
        ORDER BY kind, filename
    """, (scope, scope, scope, scope))


def manage_group(database, payload, assets):
    action = payload.get("action")
    if action == "create":
        raw = payload.get("name")
        name = " ".join(raw.split()) if isinstance(raw, str) else ""
        if not 1 <= len(name) <= 80:
            raise ValueError("회의명을 1~80자로 입력하세요.")
        try:
            database.execute("INSERT INTO material_groups (name) VALUES (?)", (name,))
        except sqlite3.IntegrityError as error:
            raise ValueError("같은 이름의 회의가 있습니다.") from error
        return
    group_id = payload.get("groupId")
    group = None
    if group_id is not None:
        if type(group_id) is not int or not 0 < group_id < 2**63:
            raise ValueError("회의를 다시 선택하세요.")
        group = database.execute("SELECT id FROM material_groups WHERE id = ?", (group_id,)).fetchone()
        if group is None:
            raise ValueError("회의를 찾지 못했습니다.")
    if action == "archive" and group and type(payload.get("archived")) is bool:
        database.execute("UPDATE material_groups SET archived = ? WHERE id = ?", (payload["archived"], group_id))
    elif action == "assign":
        document_id = payload.get("documentId")
        if not isinstance(document_id, str):
            raise ValueError("자료를 다시 선택하세요.")
        document = database.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
        if not document or not source_file(assets, document):
            raise ValueError("자료를 찾지 못했습니다. 목록을 새로고침하세요.")
        if group_id is None:
            database.execute("DELETE FROM material_group_documents WHERE filename = ?", (document["filename"],))
        else:
            database.execute("""
                INSERT INTO material_group_documents VALUES (?, ?)
                ON CONFLICT(filename) DO UPDATE SET group_id = excluded.group_id
            """, (document["filename"], group_id))
    else:
        raise ValueError("자료 관리 요청을 확인하세요.")


def catalog(database, assets):
    documents = []
    for row in database.execute("""
        SELECT d.*, assignment.group_id FROM documents d
        LEFT JOIN material_group_documents assignment USING (filename) ORDER BY kind, filename
    """):
        if not source_file(assets, row):
            continue
        document_id = row["id"]
        entries = database.execute("""
            SELECT * FROM entries WHERE document_id = ? ORDER BY start_page, rowid
        """, (document_id,)).fetchall()
        sections = [{
            "start": entry["start_page"], "end": entry["end_page"], "title": entry["title"],
            "number": entry["number"], "category": entry["category"],
            "span": entry["toc_printed_page"], "references": json.loads(entry["references_json"])
        } for entry in entries if row["kind"] != "bill" and entry["end_page"] and not entry["is_heading"]]
        pages = database.execute("""
            SELECT pdf_page, printed_page FROM pages WHERE document_id = ?
        """, (document_id,)).fetchall()
        documents.append({
            "id": document_id, "kind": row["kind"], "filename": row["filename"], "size": row["size"],
            "groupId": row["group_id"],
            "pageCount": len(pages), "entryCount": len(entries),
            "reviewCount": sum(entry["end_page"] is None for entry in entries),
            "printedPages": {page["pdf_page"]: page["printed_page"] for page in pages if page["printed_page"]},
            "sections": sections,
        })
    return documents


def search(database, assets, raw_terms, limit=5, *, scope="all", caption=False, document_ids=None, locations=()):
    terms = list(dict.fromkeys(filter(lambda term: 2 <= len(term) <= 80, map(normalize, raw_terms))))[:12]
    if not terms:
        return []
    selected_scope = "selected" if document_ids is not None else scope
    documents = {
        row["id"]: row for row in scoped_documents(database, selected_scope)
        if (document_ids is None or row["id"] in document_ids) and source_file(assets, row)
    }
    if not documents:
        return []
    allowed = json.dumps(list(documents))
    scores = defaultdict(int)
    hits = defaultdict(list)
    coverage = defaultdict(int)
    location_terms = set(terms).intersection(map(normalize, locations)) if caption else set()
    require_topic = bool(location_terms) and len(location_terms) < len(terms)
    topic_pages = set()
    location_pages = set()
    location_rank = defaultdict(int)
    for term in terms:
        qualifier = caption and term[0].isdigit()
        body_match = (
            "SELECT rowid FROM page_search WHERE page_search MATCH ?" if len(term) >= 3 else
            "SELECT id FROM pages WHERE entry_key IS NOT NULL AND instr(body_key, ?) > 0"
        )
        query = f"""
            WITH body_hits(page_id) AS MATERIALIZED ({body_match})
            SELECT p.id, p.document_id, p.pdf_page, p.entry_key,
                (h.page_id IS NOT NULL OR k.term IS NOT NULL) AS in_body,
                instr(e.title_key, ?) > 0 AS in_title, instr(e.category_key, ?) > 0 AS in_category,
                (k.term IS NOT NULL) AS in_keywords
            FROM pages p
            JOIN entries e ON e.document_id = p.document_id AND e.entry_key = p.entry_key
            LEFT JOIN body_hits h ON h.page_id = p.id
            LEFT JOIN keywords k ON k.term = ? AND k.page_id = p.id
            WHERE p.document_id IN (SELECT value FROM json_each(?))
              AND (h.page_id IS NOT NULL OR k.term IS NOT NULL
                OR instr(e.title_key, ?) > 0 OR instr(e.category_key, ?) > 0)
        """
        body_parameter = '"' + term + '"' if len(term) >= 3 else term
        for row in database.execute(query, (body_parameter, term, term, term, allowed, term, term)):
            score = 5 * row["in_title"] + 2 * row["in_body"] + row["in_keywords"] + row["in_category"]
            page_id = row["id"]
            scores[page_id] += min(score, 1) if qualifier else score
            hits[page_id].append(term)
            if caption and not qualifier:
                coverage[page_id] += 1
            if term in location_terms:
                location_pages.add(page_id)
                location_rank[page_id] += 2 * row["in_category"] + row["in_title"]
            elif require_topic and not qualifier:
                topic_pages.add(page_id)
    candidates = defaultdict(list)
    seen = set()
    matching_pages = topic_pages.intersection(location_pages) if require_topic else scores
    minimum = min(2, max((coverage[key] for key in matching_pages), default=0)) if caption else 0
    eligible = (key for key in matching_pages if not caption or coverage[key] >= max(1, minimum))
    for page_id in sorted(eligible, key=lambda key: (-coverage[key], -location_rank[key], -scores[key], key)):
        page = database.execute("""
            SELECT p.*, e.title, e.number, e.category, e.start_page, e.end_page, e.parent_key
            FROM pages p JOIN entries e USING (document_id, entry_key) WHERE p.id = ?
        """, (page_id,)).fetchone()
        document_id = page["document_id"]
        section = document_id, page["entry_key"]
        if section in seen or len(candidates[document_id]) >= limit:
            continue
        seen.add(section)
        document = documents[document_id]
        ancestors = []
        parent = page["parent_key"]
        while parent:
            entry = database.execute("""
                SELECT title, parent_key FROM entries WHERE document_id = ? AND entry_key = ?
            """, (document_id, parent)).fetchone()
            ancestors.append(entry["title"])
            parent = entry["parent_key"]
        body = page["body"]
        offsets = [body.lower().find(term) for term in hits[page_id]]
        start = max(0, min((offset for offset in offsets if offset >= 0), default=0) - 40)
        preview = ("…" if start else "") + body[start:start + 135] + ("…" if len(body) > start + 135 else "")
        candidates[document_id].append({
            "documentId": document_id, "filename": document["filename"], "kind": document["kind"],
            "groupName": document["group_name"],
            "page": page["pdf_page"], "printedPage": page["printed_page"], "category": page["category"],
            "startPage": page["start_page"], "endPage": page["end_page"],
            "number": page["number"], "title": page["title"], "ancestors": ancestors[::-1],
            "hits": hits[page_id], "preview": preview,
        })
    return sorted((item for rows in candidates.values() for item in rows),
                  key=lambda item: (item["kind"], item["filename"]))


def store_document(database, document_id, path, stamp, parsed):
    pages, entries = parsed["pages"], parsed["entries"]
    if parsed["kind"] not in {"budget", "receipt", "questions", "bill"} or not entries:
        raise ValueError("지원하는 목차 항목이 없습니다.")
    if not pages or any(page["page"] != number for number, page in enumerate(pages, 1)):
        raise ValueError("실제 PDF 쪽 순서가 올바르지 않습니다.")

    owners = {}
    for entry in entries:
        start, end = entry.get("startPdfPage"), entry.get("endPdfPage")
        if end is None:
            continue
        if start is None or not 1 <= start <= end <= len(pages):
            raise ValueError(f"목차 쪽 범위 오류 ({entry['title']})")
        for page in pages[start - 1:end]:
            if page["toc"]:
                raise ValueError(f"본문 범위에 목차 쪽이 포함됐습니다 ({entry['title']})")
            if not entry.get("heading"):
                owners[page["page"]] = entry["key"]
    if not owners:
        raise ValueError("확인된 본문 범위가 없습니다.")

    with database:
        database.execute("DELETE FROM documents WHERE id = ? OR filename = ?", (document_id, path.name))
        database.execute("INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?)",
                         (document_id, path.name, parsed["kind"], *stamp, INDEX_VERSION))
        database.executemany("""
            INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, ((
            document_id, entry["key"], entry.get("parent"), str(entry["number"]), entry["category"],
            entry["title"], normalize(entry["title"]), normalize(entry["category"]), entry["tocPage"],
            entry.get("tocPrintedPage"), entry.get("startPdfPage"), entry.get("endPdfPage"),
            entry.get("locationBasis", "unresolved") if entry.get("endPdfPage") else "unresolved",
            int(bool(entry.get("heading"))), json.dumps(entry.get("references", {}))
        ) for entry in entries))
        for page in pages:
            number, body = page["page"], page["text"]
            owner = owners.get(number)
            body_key = normalize(body) if owner else ""
            page_id = database.execute("""
                INSERT INTO pages (document_id, pdf_page, printed_page, entry_key, body, body_key, is_toc)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            """, (document_id, number, page.get("printed"), owner, body, body_key, int(page["toc"]))).lastrowid
            if owner:
                database.execute("INSERT INTO page_search (rowid, body_key) VALUES (?, ?)", (page_id, body_key))
                terms = {normalize(term) for term in page.get("terms", [])}
                database.executemany("INSERT INTO keywords (term, page_id) VALUES (?, ?)",
                                     ((term, page_id) for term in terms if len(term) >= 2))
    return len(owners)


def index_file(database, path):
    stamp = fingerprint(path)
    with path.open("rb") as source:
        document_id = hashlib.file_digest(source, "sha256").hexdigest()
    current = database.execute("SELECT * FROM documents WHERE id = ?", (document_id,)).fetchone()
    if current and current["index_version"] == INDEX_VERSION and current["filename"] == path.name:
        with database:
            database.execute("UPDATE documents SET size = ?, modified_ns = ? WHERE id = ?", (*stamp, document_id))
        print(f"{path.name}: unchanged", flush=True)
        return

    print(f"{path.name}: indexing", flush=True)
    result = subprocess.run(
        ["node", str(ROOT / "extract-materials.mjs"), str(path)], cwd=ROOT,
        check=True, stdout=subprocess.PIPE, encoding="utf-8",
    )
    if fingerprint(path) != stamp:
        raise ValueError("분석 중 파일이 변경됐습니다.")
    parsed = json.loads(result.stdout)
    indexed = store_document(database, document_id, path, stamp, parsed)
    review = sum(entry.get("endPdfPage") is None for entry in parsed["entries"])
    print(f"{path.name}: {len(parsed['entries'])} entries, {indexed}/{len(parsed['pages'])} indexed pages, "
          f"{review} to review", flush=True)


def main():
    parser = argparse.ArgumentParser(description="1번 회의자료 PDF 로컬 색인")
    parser.add_argument("--asset-dir", type=Path, default=ROOT / "asset")
    parser.add_argument("--database", type=Path, default=ROOT / "data" / "materials.sqlite3")
    args = parser.parse_args()
    paths = sorted(path.resolve() for path in args.asset_dir.glob("1.*.pdf") if path.is_file())
    if not paths:
        parser.exit(1, "색인할 1번 PDF가 없습니다.\n")
    args.database.parent.mkdir(parents=True, exist_ok=True)
    failed = False
    with closing(connect(args.database)) as database:
        database.execute("PRAGMA journal_mode = WAL")
        database.executescript(SCHEMA + GROUP_SCHEMA)
        for path in paths:
            try:
                index_file(database, path)
            except (OSError, ValueError, subprocess.CalledProcessError, sqlite3.Error) as error:
                print(f"{path.name}: {error}", flush=True)
                failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
