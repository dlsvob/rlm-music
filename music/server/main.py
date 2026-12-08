"""
FastAPI web server for the music lineage knowledge graph.

Serves both the REST API and the static frontend. The API provides
endpoints for searching artists, triggering crawls, and querying
the lineage graph. Crawls run in a background thread with progress
streamed via Server-Sent Events (SSE).

Architecture:
  - GET  /                        → serves the single-page frontend
  - GET  /api/search?q=...        → search MusicBrainz for an artist
  - POST /api/crawl               → start a background crawl from a seed artist
  - GET  /api/crawl/status        → SSE stream of crawl progress
  - GET  /api/graph               → full graph (nodes + edges) for D3 visualization
  - GET  /api/artist/{mbid}       → single artist detail + lineage
  - GET  /api/stats               → summary counts (artists, edges, genres)
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import time
from dataclasses import asdict
from pathlib import Path
from typing import Any

import duckdb
from fastapi import FastAPI, Query, HTTPException, Header
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import Response
from sse_starlette.sse import EventSourceResponse

from music.core.crawler import GovernorConfig, LineageCrawler
from music.core.db import build_db, expand_artist, query_ego, SCHEMA_SQL, MIGRATE_SQL
from music.core.musicbrainz import MusicBrainzClient

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# App setup
# ---------------------------------------------------------------------------

# Path to the static frontend files (served at /static/)
STATIC_DIR = Path(__file__).parent.parent / "static"

# Default output directory and database path
OUTPUT_DIR = Path("output")
DB_PATH = OUTPUT_DIR / "music.duckdb"

app = FastAPI(title="rlm-music", description="Music lineage knowledge graph")


# Middleware to prevent aggressive caching of static assets.
# Mobile browsers (especially iOS Safari) cache aggressively and won't
# pick up JS/CSS changes without this.
class NoCacheStaticMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        if request.url.path.startswith("/static/") or request.url.path == "/":
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            response.headers["Pragma"] = "no-cache"
        return response

app.add_middleware(NoCacheStaticMiddleware)

# Mount static files (CSS, JS) at /static/
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


# ---------------------------------------------------------------------------
# Crawl state — tracks background crawl progress
# ---------------------------------------------------------------------------

class CrawlState:
    """Shared mutable state for the background crawl.

    The crawl runs in a separate thread. This object lets the API
    endpoints check status and stream progress events to the frontend.

    Attributes:
        running: True while a crawl is in progress.
        events: List of progress event dicts (appended by the crawl thread).
        error: Error message if the crawl failed, else None.
        done: True once the crawl (and DB build) has finished successfully.
    """

    def __init__(self) -> None:
        self.running = False
        self.events: list[dict[str, Any]] = []
        self.error: str | None = None
        self.done = False
        self._lock = threading.Lock()

    def push_event(self, event: dict[str, Any]) -> None:
        """Thread-safe append of a progress event.

        Args:
            event: Dict with at least a "type" key (e.g. "expanding", "complete").
        """
        with self._lock:
            self.events.append(event)

    def get_events_since(self, index: int) -> list[dict[str, Any]]:
        """Return events from the given index onward (thread-safe).

        Args:
            index: Start reading from this position in the events list.

        Returns:
            List of events from index to the current end.
        """
        with self._lock:
            return self.events[index:]

    def reset(self) -> None:
        """Clear state for a new crawl."""
        self.running = False
        self.events = []
        self.error = None
        self.done = False


# Single global crawl state — only one crawl at a time
crawl_state = CrawlState()


# ---------------------------------------------------------------------------
# Background crawl runner
# ---------------------------------------------------------------------------

def _run_crawl(
    artist_name: str,
    max_depth: int,
    max_artists: int,
    max_api_calls: int,
) -> None:
    """Execute a crawl in a background thread, posting progress events.

    This function is the target for threading.Thread. It:
      1. Searches MusicBrainz for the artist
      2. Runs the lineage crawler with progress callbacks
      3. Saves JSON output
      4. Builds the DuckDB database
      5. Posts "complete" or "error" event

    Args:
        artist_name: Human-readable artist name to seed the crawl.
        max_depth: Maximum hops from seed artist.
        max_artists: Maximum artists to collect.
        max_api_calls: Budget for MusicBrainz API requests.
    """
    try:
        crawl_state.push_event({"type": "searching", "artist": artist_name})

        governor = GovernorConfig(
            max_depth=max_depth,
            max_artists=max_artists,
            max_api_calls=max_api_calls,
        )
        crawler = LineageCrawler(governor=governor)

        # Resolve artist name → MBID
        mbid = crawler.seed_by_name(artist_name)
        if mbid is None:
            crawl_state.error = f"Could not find artist: {artist_name}"
            crawl_state.push_event({"type": "error", "message": crawl_state.error})
            crawl_state.running = False
            return

        seed = crawler.artists[mbid]
        crawl_state.push_event({
            "type": "seed_found",
            "name": seed.name,
            "mbid": mbid,
        })

        # Monkey-patch the crawler's _expand to post progress events.
        # We wrap the original method so each expansion generates an SSE event.
        original_expand = crawler._expand

        def _expand_with_events(artist):
            """Wrapper that posts progress before each artist expansion."""
            crawl_state.push_event({
                "type": "expanding",
                "name": artist.name or artist.mbid,
                "depth": artist.depth,
                "total_artists": len(crawler.artists),
                "total_edges": len(crawler.edges),
            })
            original_expand(artist)

        crawler._expand = _expand_with_events

        # Run the crawl
        crawler.crawl()

        # Save JSON output
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        crawler.save(OUTPUT_DIR)

        crawl_state.push_event({
            "type": "building_db",
            "total_artists": len(crawler.artists),
            "total_edges": len(crawler.edges),
        })

        # Build DuckDB
        build_db(OUTPUT_DIR, DB_PATH)

        crawl_state.done = True
        crawl_state.push_event({
            "type": "complete",
            "total_artists": len(crawler.artists),
            "total_edges": len(crawler.edges),
        })

    except Exception as exc:
        logger.exception("Crawl failed")
        crawl_state.error = str(exc)
        crawl_state.push_event({"type": "error", "message": str(exc)})
    finally:
        crawl_state.running = False


# ---------------------------------------------------------------------------
# API endpoints
# ---------------------------------------------------------------------------

@app.get("/", response_class=HTMLResponse)
async def index():
    """Serve the single-page frontend."""
    index_path = STATIC_DIR / "index.html"
    return HTMLResponse(index_path.read_text())


@app.get("/about", response_class=HTMLResponse)
async def about():
    """Serve Dan's profile page."""
    about_path = STATIC_DIR / "about.html"
    return HTMLResponse(about_path.read_text())


@app.get("/api/search")
async def search_artist(q: str = Query(..., min_length=1)):
    """Search MusicBrainz for artists matching the query string.

    Returns top 5 matches with name, MBID, type, and disambiguation.

    Args:
        q: Search query (artist name or partial name).

    Returns:
        JSON list of matching artist dicts.
    """
    try:
        client = MusicBrainzClient()
        results = client.search_artist(q, limit=5)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"MusicBrainz search failed: {exc}")
    return [
        {
            "mbid": r["id"],
            "name": r.get("name", ""),
            "type": r.get("type", ""),
            "country": r.get("country", ""),
            "disambiguation": r.get("disambiguation", ""),
            "score": r.get("score", 0),
        }
        for r in results
    ]


@app.post("/api/crawl")
async def start_crawl(
    artist: str = Query(..., min_length=1),
    depth: int = Query(2, ge=1, le=5),
    max_artists: int = Query(100, ge=10, le=500),
):
    """Start a background crawl from the given artist.

    Only one crawl can run at a time. Returns immediately with status.

    Args:
        artist: Artist name to seed the crawl.
        depth: Maximum hops from seed (1–5).
        max_artists: Maximum artists to collect (10–500).

    Returns:
        JSON with status "started" or error if already running.
    """
    if crawl_state.running:
        raise HTTPException(status_code=409, detail="A crawl is already running")

    crawl_state.reset()
    crawl_state.running = True

    # Launch crawl in background thread
    thread = threading.Thread(
        target=_run_crawl,
        args=(artist, depth, max_artists, max_artists * 2),
        daemon=True,
    )
    thread.start()

    return {"status": "started", "artist": artist, "depth": depth, "max_artists": max_artists}


@app.get("/api/crawl/status")
async def crawl_status_sse():
    """Stream crawl progress via Server-Sent Events.

    The frontend connects to this endpoint and receives real-time
    updates as the crawl discovers artists and edges. Each event
    is a JSON dict with a "type" field.

    Event types:
      - searching: Looking up artist on MusicBrainz
      - seed_found: Seed artist resolved (includes name + mbid)
      - expanding: About to expand an artist (includes name, depth, totals)
      - building_db: Crawl done, building DuckDB
      - complete: All done (includes final totals)
      - error: Something went wrong (includes message)

    Returns:
        SSE event stream.
    """
    async def event_generator():
        """Yields SSE events as the crawl progresses."""
        index = 0
        while True:
            events = crawl_state.get_events_since(index)
            for event in events:
                yield {"event": "progress", "data": json.dumps(event)}
                index += 1

                # Stop streaming after terminal events
                if event["type"] in ("complete", "error"):
                    return

            # If crawl isn't running and we've seen all events, stop
            if not crawl_state.running and index >= len(crawl_state.events):
                return

            await asyncio.sleep(0.3)

    return EventSourceResponse(event_generator())


@app.get("/api/graph")
async def get_graph():
    """Return the full graph as nodes + links for D3 force visualization.

    Reads from the DuckDB database and returns:
      - nodes: Array of artist objects with mbid, name, type, genres, etc.
      - links: Array of edge objects with source, target, rel_type

    Returns:
        JSON with "nodes" and "links" arrays, or error if DB doesn't exist.
    """
    if not DB_PATH.exists():
        return {"nodes": [], "links": []}

    con = duckdb.connect(str(DB_PATH), read_only=True)

    # Fetch all artists
    artists = con.execute("""
        SELECT mbid, name, sort_name, artist_type, country,
               begin_year, end_year, disambiguation, depth, is_seed
        FROM artists
        ORDER BY depth, name
    """).fetchall()
    cols = [d[0] for d in con.description]

    nodes = []
    for row in artists:
        node = dict(zip(cols, row))
        # Fetch genres for this artist
        genres = con.execute(
            "SELECT genre FROM artist_genres WHERE mbid = ?", [node["mbid"]]
        ).fetchall()
        node["genres"] = [g[0] for g in genres]
        nodes.append(node)

    # Fetch all edges
    edges = con.execute("""
        SELECT source_mbid, target_mbid, rel_type, begin_year, end_year
        FROM lineage_edges
    """).fetchall()

    links = [
        {
            "source": e[0],
            "target": e[1],
            "rel_type": e[2],
            "begin_year": e[3],
            "end_year": e[4],
        }
        for e in edges
    ]

    con.close()
    return {"nodes": nodes, "links": links}


@app.get("/api/artist/{mbid}/releases")
async def get_artist_releases(mbid: str):
    """Fetch an artist's albums (release groups) from MusicBrainz.

    Calls the MusicBrainz browse API for release groups, extracts
    Wikipedia URLs, and returns a sorted list. Used by the frontend
    to show discography under each artist in the detail panel.

    Wrapped in asyncio.to_thread because MusicBrainzClient._get() uses
    time.sleep for rate limiting, which would block the async event loop.

    Args:
        mbid: MusicBrainz UUID of the artist.

    Returns:
        JSON list of release group dicts with title, year, wikipedia_url, mbid.
    """
    # Try to get the artist name from our DB (for better Wikipedia fallback URLs)
    artist_name = ""
    if DB_PATH.exists():
        con = duckdb.connect(str(DB_PATH), read_only=True)
        row = con.execute("SELECT name FROM artists WHERE mbid = ?", [mbid]).fetchone()
        con.close()
        if row:
            artist_name = row[0]

    client = MusicBrainzClient()

    # Run in a thread to avoid blocking the async event loop during rate-limit sleeps
    releases = await asyncio.to_thread(client.fetch_release_groups, mbid, artist_name)
    return releases


@app.get("/api/artist/{mbid}")
async def get_artist(mbid: str):
    """Get detailed info for a single artist, including lineage relationships.

    Returns the artist's metadata plus lists of related artists grouped
    by relationship type (influenced_by, influenced, member_of, etc.).

    Args:
        mbid: MusicBrainz UUID of the artist to look up.

    Returns:
        JSON with artist info and lineage lists.

    Raises:
        HTTPException 404 if artist not found in database.
    """
    if not DB_PATH.exists():
        raise HTTPException(status_code=404, detail="Database not found. Run a crawl first.")

    con = duckdb.connect(str(DB_PATH), read_only=True)

    # Get the artist
    result = con.execute("SELECT * FROM artists WHERE mbid = ?", [mbid]).fetchone()
    if not result:
        con.close()
        raise HTTPException(status_code=404, detail=f"Artist {mbid} not found")

    cols = [d[0] for d in con.description]
    artist = dict(zip(cols, result))

    # Get genres
    genres = con.execute("SELECT genre FROM artist_genres WHERE mbid = ?", [mbid]).fetchall()
    artist["genres"] = [g[0] for g in genres]

    # Helper to fetch related artists by relationship type and direction
    def fetch_related(rel_type: str, direction: str) -> list[dict]:
        if direction == "outgoing":
            rows = con.execute("""
                SELECT a.name, a.mbid, a.artist_type, a.begin_year, a.end_year
                FROM lineage_edges e
                JOIN artists a ON a.mbid = e.target_mbid
                WHERE e.source_mbid = ? AND e.rel_type = ?
            """, [mbid, rel_type]).fetchall()
        else:
            rows = con.execute("""
                SELECT a.name, a.mbid, a.artist_type, a.begin_year, a.end_year
                FROM lineage_edges e
                JOIN artists a ON a.mbid = e.source_mbid
                WHERE e.target_mbid = ? AND e.rel_type = ?
            """, [mbid, rel_type]).fetchall()

        return [
            {"name": r[0], "mbid": r[1], "type": r[2], "begin_year": r[3], "end_year": r[4]}
            for r in rows
        ]

    lineage = {
        "artist": artist,
        "influenced_by": fetch_related("influenced_by", "outgoing"),
        "influenced": fetch_related("influenced_by", "incoming"),
        "member_of": fetch_related("member_of", "outgoing"),
        "members": fetch_related("member_of", "incoming"),
        "collaborators": (
            fetch_related("collaboration", "outgoing")
            + fetch_related("collaboration", "incoming")
        ),
        "taught_by": fetch_related("teacher_of", "outgoing"),
        "students": fetch_related("teacher_of", "incoming"),
    }

    con.close()
    return lineage


@app.get("/api/seed")
async def get_seed():
    """Return just the seed artist's MBID and name.

    Lightweight endpoint used on initial page load to find the starting
    artist without fetching the entire graph. Returns null if no data exists.
    """
    if not DB_PATH.exists():
        return {"seed": None}

    con = duckdb.connect(str(DB_PATH), read_only=True)
    row = con.execute("SELECT mbid, name FROM artists WHERE is_seed = TRUE LIMIT 1").fetchone()
    con.close()

    if row:
        return {"seed": {"mbid": row[0], "name": row[1]}}
    return {"seed": None}


@app.get("/api/stats")
async def get_stats():
    """Return summary statistics about the knowledge base.

    Returns:
        JSON with counts of artists, edges, genres, and relationship type breakdown.
    """
    if not DB_PATH.exists():
        return {"artists": 0, "edges": 0, "genres": 0, "has_data": False}

    con = duckdb.connect(str(DB_PATH), read_only=True)

    artist_count = con.execute("SELECT COUNT(*) FROM artists").fetchone()[0]
    edge_count = con.execute("SELECT COUNT(*) FROM lineage_edges").fetchone()[0]
    genre_count = con.execute("SELECT COUNT(DISTINCT genre) FROM artist_genres").fetchone()[0]
    named_count = con.execute("SELECT COUNT(*) FROM artists WHERE name != ''").fetchone()[0]

    # Breakdown by relationship type
    rel_types = con.execute(
        "SELECT rel_type, COUNT(*) FROM lineage_edges GROUP BY rel_type ORDER BY COUNT(*) DESC"
    ).fetchall()

    con.close()

    return {
        "artists": artist_count,
        "artists_named": named_count,
        "edges": edge_count,
        "genres": genre_count,
        "rel_types": {r[0]: r[1] for r in rel_types},
        "has_data": artist_count > 0,
    }


@app.get("/api/ego/{mbid}")
async def get_ego(mbid: str, hops: int = Query(2, ge=1, le=5)):
    """Return the ego-graph (N-hop neighborhood) of an artist.

    If the artist hasn't been expanded yet, fetches their relationships
    from MusicBrainz on demand and merges into the database before
    returning the neighborhood.

    Args:
        mbid: MusicBrainz UUID of the center artist.
        hops: Number of hops from center (1–5, default 2).

    Returns:
        JSON with center artist, neighborhood nodes, and links between them.
        Each node includes a total_edges count so the frontend can indicate
        that unexpanded nodes have more connections than shown.
    """
    if not DB_PATH.exists():
        # No DB yet — create it, expand this single artist, then return ego
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        con = duckdb.connect(str(DB_PATH))
        con.execute(SCHEMA_SQL)
        con.execute(MIGRATE_SQL)
        con.close()

    # Expand the center artist on demand if not yet expanded
    await asyncio.to_thread(expand_artist, DB_PATH, mbid)

    # For multi-hop requests, also expand immediate neighbors so the
    # 2nd+ hop data actually exists in the DB.  Each expand_artist call
    # hits MusicBrainz (rate-limited at ~1 req/sec), so we only expand
    # one layer of neighbors — enough for hops=2.  Higher hop counts
    # will show whatever has already been expanded.
    if hops >= 2:
        hop1 = await asyncio.to_thread(query_ego, DB_PATH, mbid, hops=1)
        unexpanded = [
            n["mbid"] for n in hop1.get("nodes", [])
            if not n.get("expanded") and n["mbid"] != mbid
        ]
        for neighbor_mbid in unexpanded:
            await asyncio.to_thread(expand_artist, DB_PATH, neighbor_mbid)

    result = await asyncio.to_thread(query_ego, DB_PATH, mbid, hops=hops)

    if not result["center"]:
        raise HTTPException(
            status_code=404,
            detail=f"Artist {mbid} not found — MusicBrainz may be temporarily unavailable",
        )

    return result


@app.post("/api/expand/{mbid}")
async def do_expand(mbid: str):
    """Explicitly expand an artist — fetch their relationships from MusicBrainz.

    Used when the user taps an unexpanded neighbor node. After expansion
    the frontend re-fetches the ego-graph to show the new data.

    Args:
        mbid: MusicBrainz UUID of the artist to expand.

    Returns:
        JSON with expanded status.
    """
    if not DB_PATH.exists():
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        con = duckdb.connect(str(DB_PATH))
        con.execute(SCHEMA_SQL)
        con.execute(MIGRATE_SQL)
        con.close()

    was_new = expand_artist(DB_PATH, mbid)
    return {"expanded": True, "was_new": was_new, "mbid": mbid}


# ---------------------------------------------------------------------------
# Chat — Visitor-to-host messaging via Telegram
# ---------------------------------------------------------------------------

# CHAT_PASSPHRASE gates visitor access to the chat panel.
# TELEGRAM_BOT_TOKEN is the bot's HTTP API token from @BotFather.
# TELEGRAM_CHAT_ID is Dan's personal chat ID (where messages are forwarded).
CHAT_PASSPHRASE = os.environ.get("CHAT_PASSPHRASE", "")
TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
TELEGRAM_CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "")

# Allowed visitor names (case-insensitive check).
ALLOWED_VISITORS = {"erica", "dan"}

# Lazy-initialized httpx async client for Telegram API calls.
# Created on first use to avoid import-time side effects.
_tg_client: Any = None


def _get_tg_client():
    """Return (or create) the shared httpx.AsyncClient for Telegram API."""
    global _tg_client
    if _tg_client is None:
        import httpx
        _tg_client = httpx.AsyncClient(timeout=10)
    return _tg_client


async def _tg_send(chat_id: str, text: str, reply_to: int | None = None) -> int | None:
    """Send a message via the Telegram Bot API.

    Args:
        chat_id: Telegram chat ID to send to.
        text: Message text (Telegram Markdown supported).
        reply_to: Optional message ID to reply to.

    Returns:
        The Telegram message_id of the sent message, or None on failure.
    """
    if not TELEGRAM_BOT_TOKEN:
        logger.warning("TELEGRAM_BOT_TOKEN not set — cannot send Telegram message")
        return None
    url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage"
    payload: dict[str, Any] = {
        "chat_id": chat_id,
        "text": text,
        "parse_mode": "Markdown",
    }
    if reply_to:
        payload["reply_to_message_id"] = reply_to
    try:
        client = _get_tg_client()
        resp = await client.post(url, json=payload)
        data = resp.json()
        if data.get("ok"):
            return data["result"]["message_id"]
        logger.error("Telegram sendMessage failed: %s", data)
    except Exception as exc:
        logger.error("Telegram send error: %s", exc)
    return None


class VisitorMessage(BaseModel):
    """Payload when a visitor sends a message from the chat panel."""
    conversation_id: str    # UUID generated client-side
    text: str               # the visitor's message
    visitor_name: str = ""  # who they are (validated against ALLOWED_VISITORS)
    artist_context: str | None = None  # JSON: which artist they're viewing


class NameCheck(BaseModel):
    """Payload for the name validation endpoint."""
    name: str


@app.post("/api/chat/validate-name")
async def chat_validate_name(
    req: NameCheck,
    x_chat_passphrase: str | None = Header(None),
):
    """Check whether a visitor name is allowed.

    Returns 200 if the name is recognized, 403 if not, 401 if the
    passphrase is wrong.
    """
    if not CHAT_PASSPHRASE:
        raise HTTPException(503, "Chat not configured")
    if x_chat_passphrase != CHAT_PASSPHRASE:
        raise HTTPException(401, "Invalid passphrase")
    if req.name.strip().lower() not in ALLOWED_VISITORS:
        raise HTTPException(403, "Name not recognized")
    return {"ok": True}


@app.post("/api/chat/send")
async def chat_send(
    req: VisitorMessage,
    x_chat_passphrase: str | None = Header(None),
):
    """Receive a visitor's message, store it, and forward to Dan via Telegram.

    The visitor's browser generates a conversation_id (UUID) on first message,
    stored in localStorage so follow-up messages stay grouped. Each message
    is saved to DuckDB and forwarded to Dan's Telegram as a notification.

    Args:
        req: The visitor's message payload.
        x_chat_passphrase: Passphrase header for access control.

    Returns:
        JSON with the stored message ID and conversation ID.
    """
    if not CHAT_PASSPHRASE:
        raise HTTPException(503, "Chat not configured")
    if x_chat_passphrase != CHAT_PASSPHRASE:
        raise HTTPException(401, "Invalid passphrase")

    # Ensure DB exists
    if not DB_PATH.exists():
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        con = duckdb.connect(str(DB_PATH))
        con.execute(SCHEMA_SQL)
        con.execute(MIGRATE_SQL)
        con.close()

    con = duckdb.connect(str(DB_PATH))
    try:
        # Upsert conversation — create if new, update last_active if existing
        con.execute("""
            INSERT INTO chat_conversations (id, visitor_name, artist_context)
            VALUES (?, ?, ?)
            ON CONFLICT (id) DO UPDATE
            SET last_active = now(),
                visitor_name = COALESCE(excluded.visitor_name, chat_conversations.visitor_name),
                artist_context = COALESCE(excluded.artist_context, chat_conversations.artist_context)
        """, [req.conversation_id, req.visitor_name.strip() or None, req.artist_context])

        # Insert the visitor's message
        con.execute("""
            INSERT INTO chat_messages (id, conversation_id, role, text)
            VALUES (nextval('chat_msg_seq'), ?, 'visitor', ?)
        """, [req.conversation_id, req.text])

        msg_id = con.execute("SELECT currval('chat_msg_seq')").fetchone()[0]
    finally:
        con.close()

    # Forward to Dan via Telegram with conversation context
    artist_name = ""
    if req.artist_context:
        try:
            ctx = json.loads(req.artist_context)
            artist_name = ctx.get("name", "")
        except (json.JSONDecodeError, TypeError):
            pass

    sender = req.visitor_name.strip() or "visitor"
    tg_text = f"🎵 *{sender}*"
    if artist_name:
        tg_text += f" (viewing {artist_name})"
    tg_text += f"\n\n{req.text}"
    # Include conversation ID for reply routing (abbreviated for readability)
    tg_text += f"\n\n`conv:{req.conversation_id[:8]}`"

    tg_msg_id = await _tg_send(TELEGRAM_CHAT_ID, tg_text)

    # Store the Telegram message ID so we can route Dan's replies
    if tg_msg_id:
        con = duckdb.connect(str(DB_PATH))
        try:
            con.execute("""
                UPDATE chat_messages
                SET telegram_message_id = ?
                WHERE id = ?
            """, [tg_msg_id, msg_id])
        finally:
            con.close()

    return {"ok": True, "message_id": msg_id, "conversation_id": req.conversation_id}


@app.get("/api/chat/poll/{conversation_id}")
async def chat_poll(
    conversation_id: str,
    after: int = Query(0, description="Only return messages with id > this value"),
    x_chat_passphrase: str | None = Header(None),
):
    """Poll for new messages in a conversation.

    The visitor's browser calls this periodically to check for Dan's replies.
    Returns only messages newer than the 'after' parameter, so the client
    can poll efficiently without re-fetching the full history.

    Args:
        conversation_id: The conversation UUID.
        after: Message ID watermark — only messages with id > after are returned.
        x_chat_passphrase: Passphrase header for access control.

    Returns:
        JSON list of new messages (id, role, text, created_at).
    """
    if not CHAT_PASSPHRASE:
        raise HTTPException(503, "Chat not configured")
    if x_chat_passphrase != CHAT_PASSPHRASE:
        raise HTTPException(401, "Invalid passphrase")

    if not DB_PATH.exists():
        return {"messages": []}

    con = duckdb.connect(str(DB_PATH), read_only=True)
    try:
        rows = con.execute("""
            SELECT id, role, text, created_at
            FROM chat_messages
            WHERE conversation_id = ? AND id > ?
            ORDER BY id ASC
        """, [conversation_id, after]).fetchall()
    finally:
        con.close()

    return {
        "messages": [
            {"id": r[0], "role": r[1], "text": r[2], "created_at": str(r[3])}
            for r in rows
        ]
    }


@app.post("/api/telegram/webhook")
async def telegram_webhook(request: Request):
    """Receive incoming messages from Telegram (Dan's replies).

    When Dan replies to a forwarded visitor message in Telegram, this
    webhook receives the reply. It extracts the conversation ID from
    the original message and stores Dan's reply in the DB, where the
    visitor's next poll will pick it up.

    The webhook expects Telegram's Update JSON format. Only replies
    to previously-forwarded messages are processed — Dan must use
    Telegram's reply feature to associate his response with a conversation.
    """
    try:
        update = await request.json()
    except Exception:
        return {"ok": True}

    message = update.get("message", {})
    text = message.get("text", "")
    reply_to = message.get("reply_to_message", {})

    if not text:
        return {"ok": True}

    if not DB_PATH.exists():
        return {"ok": True}

    con = duckdb.connect(str(DB_PATH))
    try:
        conversation_id = None

        # First try: if Dan replied to a specific forwarded message, route
        # to that conversation via the stored telegram_message_id.
        if reply_to:
            reply_to_id = reply_to.get("message_id")
            if reply_to_id:
                row = con.execute("""
                    SELECT conversation_id
                    FROM chat_messages
                    WHERE telegram_message_id = ?
                    LIMIT 1
                """, [reply_to_id]).fetchone()
                if row:
                    conversation_id = row[0]

        # Fallback: route to the most recently active conversation.
        # This lets Dan just type into the bot chat like a normal text.
        if not conversation_id:
            row = con.execute("""
                SELECT id FROM chat_conversations
                ORDER BY last_active DESC
                LIMIT 1
            """).fetchone()
            if row:
                conversation_id = row[0]

        if not conversation_id:
            logger.info("No active conversations to route Telegram reply to")
            return {"ok": True}

        # Store Dan's reply as a 'host' message in the conversation
        con.execute("""
            INSERT INTO chat_messages (id, conversation_id, role, text)
            VALUES (nextval('chat_msg_seq'), ?, 'host', ?)
        """, [conversation_id, text])
    finally:
        con.close()

    return {"ok": True}


# ---------------------------------------------------------------------------
# Ask — Claude-backed question answering about the app and music lineage
# ---------------------------------------------------------------------------

# Without a key the endpoint reports itself unavailable rather than erroring,
# so the app still works when it is deployed without one.
ANTHROPIC_API_KEY = os.environ.get("ANTHROPIC_API_KEY", "")

ASK_MODEL = "claude-haiku-5-5"

# How many questions one caller may ask per hour. The endpoint is unauthenticated
# and every call costs money, so this is a spend ceiling, not abuse prevention.
ASK_RATE_LIMIT = 20
ASK_RATE_WINDOW_SECS = 3600

# Turns of prior conversation to send back as context. Each turn is re-sent on
# every request, so this caps what a long session costs.
ASK_MAX_HISTORY = 10

ASK_SYSTEM = """You are the help assistant embedded in rlm-music, a web app that \
visualizes how musicians are connected to each other.

How the app works:
- Data comes from MusicBrainz, the open music encyclopedia. The app has no data \
of its own beyond what it has fetched from there.
- The main view is an ego-graph: one artist sits at the center, and their \
connections radiate outward. Circles are artists; lines are relationships.
- Clicking any neighbor makes that artist the new center.
- The "Hops" dropdown controls how many levels of connections are shown, from 1 \
to 5. Higher numbers take longer to load.
- Scrolling zooms, dragging the background pans, and holding Shift while \
dragging a box zooms into that region.
- Dragging a circle pulls that artist out of the tangle.
- The legend lists relationship types, each in its own color: influenced by, \
member of, collaboration, teacher, subgroup, supporting musician, founder, \
tribute, personal, same person, named after. Clicking a type in the legend \
hides or shows it, and those choices are remembered.
- The side panel (a bottom sheet on phones) shows the focused artist's genres, \
country, active years, and their connections grouped by relationship type.
- The message button opens a direct line to Dan, who built the app. Suggest it \
for anything you cannot answer, and for bug reports and feature requests.

Answer questions about using the app, and general questions about music history \
and how artists influenced one another.

Keep answers short — two or three sentences for most questions. Use plain text, \
not Markdown; the chat panel renders it literally. If you do not know something, \
or it is about this app's data for a specific artist you cannot see, say so \
plainly and suggest checking the graph or messaging Dan."""

# Lazy-initialized Anthropic client, created on first use so that importing this
# module never requires a key.
_ask_client: Any = None

# caller IP -> list of request timestamps inside the current window
_ask_calls: dict[str, list[float]] = {}


def _get_ask_client():
    """Return (or create) the shared Anthropic client."""
    global _ask_client
    if _ask_client is None:
        import anthropic
        _ask_client = anthropic.Anthropic(api_key=ANTHROPIC_API_KEY)
    return _ask_client


def _ask_rate_limited(caller: str) -> bool:
    """Record a call from `caller` and report whether it exceeds the limit."""
    now = time.time()
    recent = [t for t in _ask_calls.get(caller, []) if now - t < ASK_RATE_WINDOW_SECS]
    if len(recent) >= ASK_RATE_LIMIT:
        _ask_calls[caller] = recent
        return True
    recent.append(now)
    _ask_calls[caller] = recent
    return False


class AskTurn(BaseModel):
    """One prior turn of the question-and-answer conversation."""
    role: str   # 'user' or 'assistant'
    content: str


class AskRequest(BaseModel):
    """A visitor's question, with the conversation so far."""
    question: str
    history: list[AskTurn] = []
    artist_context: str | None = None


@app.post("/api/ask")
async def ask(req: AskRequest, request: Request):
    """Answer a visitor's question about the app or about music lineage.

    Args:
        req: The question, prior turns, and the artist currently on screen.
        request: Used only for the caller's IP, which keys the rate limit.

    Returns:
        JSON {"answer": str}.
    """
    import anthropic

    if not ANTHROPIC_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="The question bot is not configured on this server.",
        )

    question = req.question.strip()
    if not question:
        raise HTTPException(status_code=400, detail="Question is empty")

    caller = request.client.host if request.client else "unknown"
    if _ask_rate_limited(caller):
        raise HTTPException(
            status_code=429,
            detail="That is a lot of questions. Try again in a little while.",
        )

    # Only the most recent turns are replayed, to bound per-request cost.
    messages: list[dict[str, Any]] = [
        {"role": t.role, "content": t.content}
        for t in req.history[-ASK_MAX_HISTORY:]
        if t.role in ("user", "assistant") and t.content.strip()
    ]
    messages.append({"role": "user", "content": question})

    system = ASK_SYSTEM
    if req.artist_context:
        system += f"\n\nThe visitor is currently looking at: {req.artist_context}."

    try:
        # Effort is set explicitly because this model defaults to medium;
        # low suits short help answers and keeps thinking shallow. Thinking
        # itself is left at its default (on) rather than disabled, since a
        # little reasoning improves the music-history answers.
        resp = await asyncio.to_thread(
            lambda: _get_ask_client().messages.create(
                model=ASK_MODEL,
                max_tokens=1500,
                output_config={"effort": "low"},
                system=system,
                messages=messages,
            )
        )
    except anthropic.AuthenticationError:
        logger.error("Anthropic rejected the API key")
        raise HTTPException(status_code=503, detail="The question bot is misconfigured.")
    except anthropic.RateLimitError:
        raise HTTPException(status_code=429, detail="Busy right now — try again shortly.")
    except anthropic.APIStatusError as exc:
        logger.error("Anthropic API error %s: %s", exc.status_code, exc.message)
        raise HTTPException(status_code=502, detail="Could not reach the question bot.")
    except anthropic.APIConnectionError:
        raise HTTPException(status_code=502, detail="Could not reach the question bot.")

    if resp.stop_reason == "refusal":
        return {"answer": "I can't answer that one. Try asking something else."}

    answer = "".join(b.text for b in resp.content if b.type == "text").strip()
    return {"answer": answer or "I don't have an answer for that."}


# ---------------------------------------------------------------------------
# Server runner
# ---------------------------------------------------------------------------

def run(host: str = "0.0.0.0", port: int = 8000) -> None:
    """Start the uvicorn server.

    Args:
        host: Bind address.
        port: Bind port.
    """
    import uvicorn
    uvicorn.run(app, host=host, port=port, log_level="info")
