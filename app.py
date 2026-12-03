#!/usr/bin/env python3

import os
import sys
import logging
import json
import re
import queue
import threading
import concurrent.futures
import time
import hashlib
import base64
import html
import socket
import ipaddress
from urllib.parse import urlparse, quote
from collections import OrderedDict
from functools import wraps, reduce
import operator
from datetime import datetime, timezone, timedelta
from dotenv import load_dotenv
from google import genai
from google.genai import types
from flask import Flask, Response, request, jsonify, render_template, g
import requests
from requests.adapters import HTTPAdapter
import voyageai
from pymongo import MongoClient, DESCENDING, ASCENDING
from pymongo.errors import ConnectionFailure, OperationFailure, ConfigurationError

# --- Initialization & Configuration ---
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')
load_dotenv()

# --- Constants & Per-User Limits ---
MAX_LLM_CONTENT_CHARS = int(os.getenv("MAX_LLM_CONTENT_CHARS", 12000))
MSTASH_API_BASE = os.getenv("MSTASH_API_BASE", "https://m-stash.com").rstrip("/")
MSTASH_PUBLISHABLE_KEY = os.getenv("MSTASH_PUBLISHABLE_KEY", "pk_dHj6SnF1sxWzfZcCHkmiUWPGM4iHHadB")

USER_MAX_WATCHERS = int(os.getenv("USER_MAX_WATCHERS", 10))
USER_MAX_SOURCES = int(os.getenv("USER_MAX_SOURCES", 5))
USER_DAILY_SCANS = int(os.getenv("USER_DAILY_SCANS", 25))
USER_DAILY_SUMMARIES = int(os.getenv("USER_DAILY_SUMMARIES", 50))
USER_DAILY_SEARCHES = int(os.getenv("USER_DAILY_SEARCHES", 60))

# --- MongoDB Atlas Configuration ---
MDB_URI = os.getenv("MDB_URI")
mongo_client = None
log_collection = None
daily_stats_collection = None
config_collection = None
content_collection = None
radar_collection = None
vault_collection = None

DB_NAME_LOGS = "sauron_logs"
DB_NAME_CONTENT = "sauron_content"
DB_NAME_SHARED = "sauron_shared"
CONTENT_COLL_NAME = "feed_items"
TEXT_INDEX_NAME = "feed_items_text_index"
VECTOR_INDEX_NAME = "feed_items_vector_index"

# Shared "AI Radar" (global, TTL-pruned) + per-user Vault collections.
RADAR_COLL_NAME = "radar_items"
RADAR_TEXT_INDEX_NAME = "radar_items_text_index"
RADAR_VECTOR_INDEX_NAME = "radar_items_vector_index"
VAULT_COLL_NAME = "vault_items"
USER_MAX_VAULT_ITEMS = int(os.getenv("USER_MAX_VAULT_ITEMS", 200))

if MDB_URI:
    try:
        mongo_client = MongoClient(MDB_URI, serverSelectionTimeoutMS=5000)
        mongo_client.admin.command('ismaster')

        logs_db = mongo_client[DB_NAME_LOGS]

        log_coll_name = "events"
        try:
            if log_coll_name not in logs_db.list_collection_names():
                timeseries_options = {
                    'timeField': 'timestamp',
                    'metaField': 'details',
                    'granularity': 'minutes'
                }
                logs_db.create_collection(log_coll_name, timeseries=timeseries_options)
                logging.info(f"✅ Created '{log_coll_name}' as an optimized time-series collection.")
            else:
                coll_info_list = list(logs_db.list_collections(filter={'name': log_coll_name}))
                if coll_info_list and coll_info_list[0].get('type') == 'timeseries':
                    logging.info(f"✅ Verified '{log_coll_name}' is an existing time-series collection.")
                else:
                    logging.warning(f"⚠️ Collection '{log_coll_name}' exists but is not a time-series collection.")
        except OperationFailure as e:
            logging.error(f"❌ Could not create time-series collection '{log_coll_name}': {e}. Using standard collection as fallback.")
        except Exception as e:
            logging.error(f"❌ An unexpected error occurred during time-series setup: {e}")

        log_collection = logs_db.events
        daily_stats_collection = logs_db.daily_stats
        config_collection = logs_db.app_config

        content_db = mongo_client[DB_NAME_CONTENT]
        content_collection = content_db[CONTENT_COLL_NAME]
        vault_collection = content_db[VAULT_COLL_NAME]

        shared_db = mongo_client[DB_NAME_SHARED]
        radar_collection = shared_db[RADAR_COLL_NAME]

        logging.info("✅ Successfully connected to MongoDB Atlas for all features.")
    except (ConnectionFailure, ConfigurationError) as e:
        logging.error(f"❌ Could not connect to MongoDB Atlas: {e}. All database features will be disabled.")
        mongo_client = None
        log_collection = None
        daily_stats_collection = None
        config_collection = None
        content_collection = None
        radar_collection = None
        vault_collection = None
else:
    logging.info("ℹ️ MDB_URI not set. Analytics and Hybrid Search will be disabled.")


# --- Per-User Scoped SSE Broadcaster ---
class EventBroadcaster:
    """Thread-safe pub/sub broadcaster that scopes events strictly to each authenticated user."""
    def __init__(self, max_client_queue: int = 500):
        self._clients = {}  # queue.Queue -> user_key
        self._lock = threading.Lock()
        self._max_client_queue = max_client_queue

    def subscribe(self, user_key: str = "global") -> queue.Queue:
        q = queue.Queue(maxsize=self._max_client_queue)
        with self._lock:
            self._clients[q] = user_key
        return q

    def unsubscribe(self, q: queue.Queue):
        with self._lock:
            self._clients.pop(q, None)

    def put(self, item: dict, user_key: str = None):
        with self._lock:
            stale_clients = []
            for q, client_user in self._clients.items():
                if user_key is not None and client_user != user_key:
                    continue
                try:
                    q.put_nowait(item)
                except queue.Full:
                    stale_clients.append(q)
            for q in stale_clients:
                self._clients.pop(q, None)


# --- Per-User Isolated Runtime Workspace ---
class UserWorkspace:
    def __init__(self, initial_patterns: list, initial_sources: list):
        self.patterns_lock = threading.Lock()
        self.sources_lock = threading.Lock()
        self.processed_ids_lock = threading.Lock()
        self.search_patterns = {}
        self.api_sources = {}
        self.processed_ids = set()
        self.is_manually_paused = threading.Event()
        self.is_scan_cancelled = threading.Event()

        for item in initial_patterns:
            try:
                self.search_patterns[item['label']] = re.compile(item['pattern'])
            except (re.error, KeyError, TypeError):
                continue

        for src in initial_sources:
            if isinstance(src, dict) and 'name' in src:
                self.api_sources[src['name']] = src


# --- Flask App & Concurrency Initialization ---
app = Flask(__name__)
update_queue = EventBroadcaster()
is_paused_due_to_rate_limit = threading.Event()

workspaces_lock = threading.Lock()
USER_WORKSPACES: dict[str, UserWorkspace] = {}

auth_cache_lock = threading.Lock()
TOKEN_VERIFY_CACHE: dict[str, tuple[str, float]] = {}  # token_hash -> (user_key, expires_epoch)

MAX_WORKERS = int(os.getenv("MAX_WORKERS", 5))
PAGES_PER_SCAN = 10

global_executor = concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix='SauronScanner')

# --- Default Configuration Seeds ---
DEFAULT_PATTERNS = json.dumps([
    {"pattern": "(?i)mongodb", "label": "MongoDB"},
    {"pattern": "(?i)vector search", "label": "Vector Search"},
    {"pattern": "(?i)voyageai", "label": "VoyageAI"},
])
SEARCH_PATTERNS_JSON = os.getenv("SEARCH_PATTERNS", DEFAULT_PATTERNS)
DEFAULT_API_SOURCES = os.getenv("DEFAULT_API_SOURCES", json.dumps([]))

SEED_PATTERNS = []
SEED_SOURCES = []

API_SOURCE_TEMPLATES = [
    {
        "id": "github-issues",
        "name": "GitHub Repo Issues",
        "description": "Fetches all issues from a specific GitHub repository.",
        "variables": [
            {"name": "Owner", "key": "{OWNER}", "placeholder": "e.g., langchain-ai"},
            {"name": "Repo", "key": "{REPO}", "placeholder": "e.g., langchain"}
        ],
        "config": {
            "name": "GitHub Issues for {OWNER}/{REPO}",
            "apiUrl": "https://api.github.com/repos/{OWNER}/{REPO}/issues?state=all&per_page=100&page={PAGE}",
            "dataRoot": "",
            "fieldMappings": {
                "id": "id", "title": "title", "url": "html_url",
                "text": "body", "by": "user.login", "time": "created_at"
            },
            "fieldsToCheck": ["title", "body"]
        }
    },
    {
        "id": "hn-story-search",
        "name": "Hacker News Story Search",
        "description": "Searches for stories on Hacker News by date.",
        "variables": [
            {"name": "Query", "key": "{QUERY}", "placeholder": "e.g., ai"}
        ],
        "config": {
            "name": "Hacker News '{QUERY}' Stories",
            "apiUrl": "https://hn.algolia.com/api/v1/search_by_date?query={QUERY}&tags=story&page={PAGE}",
            "dataRoot": "hits",
            "fieldMappings": {
                "id": "objectID", "title": "title", "url": "url",
                "text": "story_text", "by": "author", "time": "created_at"
            },
            "fieldsToCheck": ["title", "story_text"]
        }
    },
    {
        "id": "hn-comment-search",
        "name": "Hacker News Comment Search",
        "description": "Searches for comments on Hacker News by date.",
        "variables": [
            {"name": "Query", "key": "{QUERY}", "placeholder": "e.g., mongodb"}
        ],
        "config": {
            "name": "Hacker News '{QUERY}' Comments",
            "apiUrl": "https://hn.algolia.com/api/v1/search_by_date?query={QUERY}&tags=comment&page={PAGE}",
            "dataRoot": "hits",
            "fieldMappings": {
                "id": "objectID", "title": "story_title", "url": "story_url",
                "text": "comment_text", "by": "author", "time": "created_at"
            },
            "fieldsToCheck": ["story_title", "comment_text"]
        }
    }
]

# --- Common Request Headers & Pooled HTTP Session ---
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36",
}
http_session = requests.Session()
http_session.headers.update(HEADERS)
_pool_size = max(MAX_WORKERS * 2, 10)
_adapter = HTTPAdapter(pool_connections=_pool_size, pool_maxsize=_pool_size)
http_session.mount("https://", _adapter)
http_session.mount("http://", _adapter)

GITHUB_PAT = os.getenv("GITHUB_PAT")
if GITHUB_PAT:
    logging.info("✅ GitHub PAT found. Authenticated requests will be used for GitHub APIs.")
else:
    logging.warning("⚠️ GitHub PAT not found. Using unauthenticated requests, which may lead to rate limiting.")

# --- AI & Embedding Client Configuration (Google Gemini) ---
gemini_client = None
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
GEMINI_CHAT_MODEL = os.getenv("GEMINI_CHAT_MODEL", "gemini-2.5-flash")
try:
    if not GEMINI_API_KEY:
        raise ValueError("GEMINI_API_KEY environment variable is required for AI summary & embedding features.")

    gemini_client = genai.Client(api_key=GEMINI_API_KEY)
    logging.info(f"✅ Google Gemini client configured for Chat Summaries: '{GEMINI_CHAT_MODEL}'.")
except Exception as e:
    logging.error(f"❌ Error initializing Google Gemini client for chat: {e}. Summary features will be disabled.")
    gemini_client = None

EMBEDDING_PROVIDER = os.getenv("EMBEDDING_PROVIDER", "voyageai").lower()
EMBEDDING_DIMENSIONS = None
voyage_client = None
VOYAGE_EMBEDDING_MODEL = None
GEMINI_EMBEDDING_MODEL = None

# Maps our internal input_type hints to Gemini embedding task types for best retrieval quality.
GEMINI_EMBED_TASK_TYPES = {"document": "RETRIEVAL_DOCUMENT", "query": "RETRIEVAL_QUERY"}

logging.info(f"ℹ️ Using '{EMBEDDING_PROVIDER}' as the embedding provider.")

if EMBEDDING_PROVIDER == "gemini":
    if gemini_client:
        GEMINI_EMBEDDING_MODEL = os.getenv("GEMINI_EMBEDDING_MODEL", "gemini-embedding-001")
        EMBEDDING_DIMENSIONS = int(os.getenv("GEMINI_EMBEDDING_DIMENSIONS", 1536))
        logging.info(f"-> Gemini Embeddings: '{GEMINI_EMBEDDING_MODEL}' ({EMBEDDING_DIMENSIONS} dimensions).")
    else:
        logging.error("❌ EMBEDDING_PROVIDER is 'gemini' but the Gemini client failed to initialize. Embeddings disabled.")

elif EMBEDDING_PROVIDER == "voyageai":
    try:
        VOYAGE_API_KEY = os.getenv("VOYAGE_API_KEY")
        if not VOYAGE_API_KEY:
            raise ValueError("VOYAGE_API_KEY environment variable is required when EMBEDDING_PROVIDER is 'voyageai'.")

        voyage_client = voyageai.Client(api_key=VOYAGE_API_KEY)
        VOYAGE_EMBEDDING_MODEL = os.getenv("VOYAGE_EMBEDDING_MODEL", "voyage-3.5-lite")
        EMBEDDING_DIMENSIONS = int(os.getenv("VOYAGE_EMBEDDING_DIMENSIONS", 1024))
        logging.info(f"-> Voyage AI Embeddings: '{VOYAGE_EMBEDDING_MODEL}' ({EMBEDDING_DIMENSIONS} dimensions).")
    except Exception as e:
        logging.error(f"❌ Error initializing Voyage AI client: {e}. Embedding features will be disabled.")
        voyage_client = None
        EMBEDDING_DIMENSIONS = None

else:
    logging.error(f"❌ Invalid EMBEDDING_PROVIDER: '{EMBEDDING_PROVIDER}'. Must be 'gemini' or 'voyageai'. Embeddings disabled.")

if EMBEDDING_DIMENSIONS is None:
    logging.warning("⚠️ Vector embedding generation is DISABLED due to configuration errors.")

CONTENT_SUMMARY_SYSTEM_PROMPT = """You are an expert AI analyst. Your task is to analyze the provided content from an API and provide a concise, insightful summary for a business and technical audience.

**Core Directives:**
- **Summarize Key Points:** Distill the main problem, user request, or key discussion points from the content.
- **Ignore Boilerplate:** Disregard markdown, code blocks (unless essential), and irrelevant text.
- **Format for Clarity:** Your final output must be a single, well-written paragraph of no more than 150 words.
- **Be Objective:** Do not add personal opinions, disclaimers, or apologies.
- **Ground Your Answer:** Base your summary *only* on the provided text.
- **Identify Relevance:** Briefly mention why this content might be relevant to the keyword that was matched.

Your summary will be displayed in a web UI, so it must be professional and easy to read."""


# --- SSRF Network Protection ---
def is_safe_external_url(raw_url: str) -> tuple[bool, str]:
    """Blocks private, loopback, link-local, metadata, and non-HTTP(S) URLs to prevent SSRF."""
    if not raw_url or not isinstance(raw_url, str):
        return False, "Empty or invalid URL."
    try:
        parsed = urlparse(raw_url.strip())
        if parsed.scheme not in ("http", "https"):
            return False, "Only http:// and https:// URLs are permitted."
        hostname = parsed.hostname
        if not hostname:
            return False, "Missing hostname in URL."
        lowered = hostname.lower()
        if lowered in ("localhost", "0.0.0.0") or lowered.endswith((".local", ".internal")):
            return False, "Local and internal hostnames are blocked."

        addr_info = socket.getaddrinfo(hostname, parsed.port or (443 if parsed.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
        for family, _, _, _, sockaddr in addr_info:
            ip_obj = ipaddress.ip_address(sockaddr[0])
            if (
                ip_obj.is_private
                or ip_obj.is_loopback
                or ip_obj.is_link_local
                or ip_obj.is_multicast
                or ip_obj.is_reserved
                or ip_obj.is_unspecified
            ):
                return False, "Target resolves to a restricted private or loopback IP range."
        return True, ""
    except socket.gaierror:
        return False, "Could not resolve target hostname."
    except Exception as e:
        return False, f"Invalid URL: {e}"


def safe_external_get(api_url: str, headers: dict, timeout: int = 20) -> requests.Response:
    """Performs an SSRF-validated GET request without following redirects onto internal networks."""
    current_url = api_url
    for _ in range(4):
        ok, reason = is_safe_external_url(current_url)
        if not ok:
            raise requests.RequestException(f"Blocked URL ({reason})")
        resp = http_session.get(current_url, headers=headers, timeout=timeout, allow_redirects=False)
        if resp.is_redirect or resp.is_permanent_redirect:
            next_url = resp.headers.get("Location")
            if not next_url:
                break
            current_url = requests.compat.urljoin(current_url, next_url)
            continue
        return resp
    raise requests.RequestException("Too many redirects.")


# --- Server-Side m-stash Token Verification & Atomic Quota Enforcement ---
# Real m-stash REST surface (see https://m-stash.com/mstash.js): a GET on the caller's
# own records (`me.list(type)` -> GET /v1/me/resources/{type}) validates the Bearer token.
# 2xx => valid session; 401/403 => invalid/expired token.
MSTASH_VERIFY_PATH = f"{MSTASH_API_BASE}/v1/me/resources/sauron-auth-probe"


def _mstash_headers(token: str) -> dict:
    return {
        "X-M-Stash-App": MSTASH_PUBLISHABLE_KEY,
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
    }


def _derive_user_key(token: str) -> str:
    """Stable, privacy-preserving per-user scope key.

    Prefers a JWT subject/namespace claim so a user's server-side scope survives re-login;
    falls back to a hash of the (already server-validated) token for opaque tokens.
    """
    anchor = None
    parts = token.split(".")
    if len(parts) == 3:  # Looks like a JWT: decode the (untrusted-but-already-verified) claims.
        try:
            seg = parts[1] + "=" * (-len(parts[1]) % 4)
            claims = json.loads(base64.urlsafe_b64decode(seg.encode("utf-8")))
            for key in ("namespace", "sub", "uid", "userId", "user_id"):
                if claims.get(key):
                    anchor = str(claims[key])
                    break
        except Exception:
            anchor = None
    anchor = anchor or token
    return f"u_{hashlib.sha256(anchor.encode('utf-8')).hexdigest()[:24]}"


def extract_bearer_token() -> str | None:
    auth_header = request.headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        token = auth_header[7:].strip()
        if token:
            return token
    q_token = request.args.get("token", "").strip()
    return q_token or None


def verify_mstash_token(token: str) -> str | None:
    """Verifies a user's m-stash Bearer token server-side and returns a stable, scoped user_key."""
    if not token or len(token) < 12:
        return None

    token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()[:32]
    now = time.time()

    with auth_cache_lock:
        cached = TOKEN_VERIFY_CACHE.get(token_hash)
        if cached and cached[1] > now:
            return cached[0]

    try:
        resp = http_session.get(
            MSTASH_VERIFY_PATH,
            params={"limit": 1},
            headers=_mstash_headers(token),
            timeout=8,
        )
    except requests.RequestException as e:
        logging.error(f"m-stash token verification network error: {e}")
        return None  # Fail closed: if we cannot verify, we deny.

    # An INVALID/expired token makes m-stash reply 401/403 ("Invalid or expired token").
    # A VALID token whose probe resource simply doesn't exist replies 404 ("Resource not
    # found") — that still proves the session is authentic, so 404 (and any 2xx) = verified.
    if resp.status_code in (401, 403):
        with auth_cache_lock:
            TOKEN_VERIFY_CACHE.pop(token_hash, None)
        return None

    if not (200 <= resp.status_code < 300 or resp.status_code == 404):
        logging.warning(f"Unexpected m-stash verification status {resp.status_code}; denying request.")
        return None

    user_key = _derive_user_key(token)
    with auth_cache_lock:
        TOKEN_VERIFY_CACHE[token_hash] = (user_key, now + 300)
    return user_key


_mem_quota_lock = threading.Lock()
_MEM_DAILY_QUOTAS: dict[tuple[str, str, str], int] = {}


def enforce_server_daily_quota(user_key: str, field: str, limit: int) -> tuple[bool, int]:
    """Enforces tamper-proof per-user daily quotas on the server (MongoDB atomic $inc + memory fallback)."""
    date_str = datetime.now(timezone.utc).strftime('%Y-%m-%d')
    doc_id = f"quota:{user_key}:{date_str}"

    if config_collection is not None:
        try:
            res = config_collection.find_one_and_update(
                {"_id": doc_id, "$or": [{field: {"$lt": limit}}, {field: {"$exists": False}}]},
                {
                    "$inc": {field: 1},
                    "$setOnInsert": {"created_at": datetime.now(timezone.utc), "user_key": user_key, "date": date_str}
                },
                upsert=True,
                return_document=True
            )
            if res is None:
                return False, limit
            return True, int(res.get(field, 1))
        except OperationFailure:
            # DuplicateKeyError when document exists and field >= limit
            return False, limit
        except Exception as e:
            logging.warning(f"MongoDB quota check fallback triggered: {e}")

    with _mem_quota_lock:
        key = (user_key, date_str, field)
        used = _MEM_DAILY_QUOTAS.get(key, 0)
        if used >= limit:
            return False, used
        _MEM_DAILY_QUOTAS[key] = used + 1
        return True, used + 1


def require_mstash_auth(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        token = extract_bearer_token()
        if not token:
            return jsonify({"error": "Authentication required. Please sign in."}), 401
        user_key = verify_mstash_token(token)
        if not user_key:
            return jsonify({"error": "Invalid or expired m-stash session. Please sign in again."}), 401
        g.user_key = user_key
        g.workspace = get_or_create_workspace(user_key)
        return f(*args, **kwargs)
    return decorated


# --- Persistent Configuration Helpers (Scoped Per User) ---
def save_persisted_config(user_key: str, key: str, value):
    if config_collection is None:
        return
    try:
        config_collection.update_one(
            {"_id": f"{user_key}:{key}"},
            {"$set": {"value": value, "user_key": user_key, "updated_at": datetime.now(timezone.utc)}},
            upsert=True
        )
    except Exception as e:
        logging.warning(f"Could not persist '{key}' config to MongoDB: {e}")


def load_persisted_config(user_key: str, key: str):
    if config_collection is None:
        return None
    try:
        doc = config_collection.find_one({"_id": f"{user_key}:{key}"})
        return doc.get("value") if doc else None
    except Exception as e:
        logging.warning(f"Could not load persisted '{key}' config from MongoDB: {e}")
        return None


def get_or_create_workspace(user_key: str) -> UserWorkspace:
    with workspaces_lock:
        ws = USER_WORKSPACES.get(user_key)
        if ws is not None:
            return ws

        saved_patterns = load_persisted_config(user_key, "search_patterns")
        saved_sources = load_persisted_config(user_key, "api_sources")

        patterns_to_load = saved_patterns if saved_patterns is not None else SEED_PATTERNS
        sources_to_load = saved_sources if saved_sources is not None else SEED_SOURCES

        ws = UserWorkspace(patterns_to_load, sources_to_load)
        USER_WORKSPACES[user_key] = ws
        return ws


# --- Hybrid Search & Index Management ---
def get_embedding(text: str, input_type: str = "document") -> list[float]:
    if not text:
        return []

    if EMBEDDING_PROVIDER == "gemini":
        if not gemini_client:
            return []
        try:
            task_type = GEMINI_EMBED_TASK_TYPES.get(input_type, "RETRIEVAL_DOCUMENT")
            result = gemini_client.models.embed_content(
                model=GEMINI_EMBEDDING_MODEL,
                contents=text,
                config=types.EmbedContentConfig(
                    task_type=task_type,
                    output_dimensionality=EMBEDDING_DIMENSIONS,
                ),
            )
            if not result.embeddings:
                return []
            return list(result.embeddings[0].values)
        except Exception as e:
            logging.error(f"Failed to generate Gemini embedding: {e}")
            return []

    elif EMBEDDING_PROVIDER == "voyageai":
        if not voyage_client:
            return []
        try:
            result = voyage_client.embed(texts=[text], model=VOYAGE_EMBEDDING_MODEL, input_type=input_type)
            return result.embeddings[0]
        except Exception as e:
            logging.error(f"Failed to generate Voyage AI embedding: {e}")
            return []

    else:
        logging.warning(f"Embedding generation skipped: provider '{EMBEDDING_PROVIDER}' is not configured correctly.")
        return []


def wait_for_index(coll, index_name: str, timeout: int = 300):
    logging.info(f"⏳ Waiting for index '{index_name}' to be ready...")
    start_time = time.time()
    while time.time() - start_time < timeout:
        try:
            indexes = list(coll.list_search_indexes(name=index_name))
            if indexes and (indexes[0].get('status') == 'READY' or indexes[0].get('queryable') is True):
                logging.info(f"✅ Index '{index_name}' is ready.")
                return True
            time.sleep(5)
        except OperationFailure:
            time.sleep(5)
    raise TimeoutError(f"Index '{index_name}' did not become ready in {timeout}s.")


def _ensure_hybrid_indexes(coll, db_name, coll_name, text_index_name, vector_index_name):
    """Idempotently create the Atlas Search (text) + Vector indexes for a collection."""
    db = mongo_client[db_name]
    if coll_name not in db.list_collection_names():
        db.create_collection(coll_name)
        logging.info(f"✅ Collection '{coll_name}' did not exist and was created.")

    existing_indexes = {idx['name']: idx for idx in coll.list_search_indexes()}

    if text_index_name not in existing_indexes:
        logging.info(f"🛠️ Creating text index: '{text_index_name}'...")
        coll.create_search_index(model={"name": text_index_name, "definition": {"mappings": {"dynamic": True}}})
        wait_for_index(coll, text_index_name)
    else:
        logging.info(f"ℹ️ Text index '{text_index_name}' already exists.")

    recreate_vector_index = False
    if vector_index_name in existing_indexes:
        index_def = existing_indexes[vector_index_name].get('latestDefinition')
        if index_def:
            try:
                existing_dims = index_def['mappings']['fields']['content_embedding']['dimensions']
                if existing_dims != EMBEDDING_DIMENSIONS:
                    logging.warning(
                        f"⚠️ Vector index '{vector_index_name}' dimension mismatch! "
                        f"Index has {existing_dims}, config requires {EMBEDDING_DIMENSIONS}. Recreating."
                    )
                    coll.drop_search_index(vector_index_name)
                    recreate_vector_index = True
                else:
                    logging.info(f"ℹ️ Vector index '{vector_index_name}' already exists and dimensions match.")
            except KeyError as e:
                logging.warning(f"Could not parse vector index '{vector_index_name}'. Recreating. Missing key {e}")
                coll.drop_search_index(vector_index_name)
                recreate_vector_index = True
        else:
            logging.warning(f"Existing vector index '{vector_index_name}' definition pending. Recreating to be safe.")
            coll.drop_search_index(vector_index_name)
            recreate_vector_index = True
    else:
        recreate_vector_index = True

    if recreate_vector_index:
        logging.info(f"🛠️ Creating vector index '{vector_index_name}' with {EMBEDDING_DIMENSIONS} dimensions...")
        coll.create_search_index(model={
            "name": vector_index_name,
            "definition": {"mappings": {"fields": {"content_embedding": {
                "type": "knnVector",
                "dimensions": EMBEDDING_DIMENSIONS,
                "similarity": "cosine"
            }}}}
        })
        wait_for_index(coll, vector_index_name)


def create_hybrid_search_indexes():
    if content_collection is None:
        logging.warning("DB not available, skipping index creation.")
        return
    if EMBEDDING_DIMENSIONS is None:
        logging.warning("EMBEDDING_DIMENSIONS not set, skipping vector index creation.")
        return

    try:
        _ensure_hybrid_indexes(content_collection, DB_NAME_CONTENT, CONTENT_COLL_NAME, TEXT_INDEX_NAME, VECTOR_INDEX_NAME)
    except (OperationFailure, TimeoutError, Exception) as e:
        logging.error(f"❌ Failed to create or verify feed search indexes: {e}")

    # Shared "AI Radar" collection: hybrid search indexes + a TTL index to self-prune.
    if radar_collection is not None:
        try:
            _ensure_hybrid_indexes(radar_collection, DB_NAME_SHARED, RADAR_COLL_NAME, RADAR_TEXT_INDEX_NAME, RADAR_VECTOR_INDEX_NAME)
            radar_collection.create_index("expireAt", expireAfterSeconds=0, name="radar_ttl")
            radar_collection.create_index([("time", DESCENDING)])
            logging.info("✅ Shared AI Radar indexes (hybrid + TTL) verified.")
        except (OperationFailure, TimeoutError, Exception) as e:
            logging.error(f"❌ Failed to create or verify AI Radar indexes: {e}")


# --- Core Application Logic ---
def log_event_and_update_stats(event_type, details, user_key: str = "global"):
    if log_collection is None or daily_stats_collection is None:
        update_queue.put({"type": "local_analytics_update", "eventType": event_type, "details": details}, user_key=user_key)
        return

    now = datetime.now(timezone.utc)
    enriched_details = {**details, "userKey": user_key}
    try:
        log_collection.insert_one({"timestamp": now, "eventType": event_type, "details": enriched_details})
    except Exception as e:
        logging.error(f"Failed to log to events collection: {e}")

    try:
        date_str = now.strftime('%Y-%m-%d')
        stat_doc_id = f"{user_key}:{date_str}"
        hour_str = str(now.hour)
        inc_op = {}

        if event_type == 'scan_started':
            source_name_safe = details.get('sourceName', 'Unknown').replace('.', '_').replace('$', '_')
            inc_op = {'totalScansStarted': 1, f'scansBySource.{source_name_safe}': 1}
        elif event_type == 'item_matched':
            source_name_safe = details.get('sourceName', 'Unknown').replace('.', '_').replace('$', '_')
            label_safe = details.get('matchedLabel', 'Unknown').replace('.', '_').replace('$', '_')
            inc_op = {
                'totalItemsMatched': 1, f'hourlyActivity.{hour_str}': 1,
                f'matchesByLabel.{label_safe}': 1, f'matchesBySourceLabel.{source_name_safe}.{label_safe}': 1
            }
        elif event_type == 'summary_generated' and details.get('success'):
            inc_op = {'totalSummariesGenerated': 1}

        if inc_op:
            daily_stats_collection.update_one(
                {'_id': stat_doc_id},
                {'$inc': inc_op, '$setOnInsert': {'_id': stat_doc_id, 'date': date_str, 'user_key': user_key}},
                upsert=True
            )
    except Exception as e:
        logging.error(f"Failed to update daily stats in MongoDB: {e}, full error: {getattr(e, 'details', {})}")


def get_nested_value(data_dict, key_string):
    if not key_string:
        return data_dict
    try:
        return reduce(operator.getitem, key_string.split('.'), data_dict)
    except (KeyError, TypeError, IndexError):
        return None


def build_request_headers(api_url: str) -> dict:
    req_headers = {}
    parsed = urlparse(api_url)
    if parsed.hostname and parsed.hostname.lower() == "api.github.com":
        req_headers["Accept"] = "application/vnd.github.v3+json"
        if GITHUB_PAT:
            req_headers["Authorization"] = f"Bearer {GITHUB_PAT}"
    return req_headers


def get_llm_summary(prompt_text: str, workspace: UserWorkspace | None = None, user_key: str | None = None):
    if not gemini_client:
        return "[Error: Gemini client not configured]"
    if workspace and workspace.is_manually_paused.is_set():
        logging.warning("LLM request cancelled due to manual pause.")
        return "[Status: Paused. Request cancelled.]"
    if is_paused_due_to_rate_limit.is_set():
        logging.warning("LLM request blocked due to rate limit pause.")
        return "[Status: Paused due to rate limit. Request not sent.]"
    try:
        response = gemini_client.models.generate_content(
            model=GEMINI_CHAT_MODEL,
            contents=prompt_text,
            config=types.GenerateContentConfig(
                system_instruction=CONTENT_SUMMARY_SYSTEM_PROMPT,
                temperature=0.3,
                max_output_tokens=800,
            ),
        )
        try:
            summary = (response.text or "").strip()
        except Exception:
            summary = ""
        if not summary:
            return "[Error: Gemini returned no usable text (it may have been blocked by safety filters)]"
        return summary
    except Exception as e:
        error_str = str(e).lower()
        if any(flag in error_str for flag in ("rate limit", "resource_exhausted", "resource exhausted", "quota", "429", "too many requests")):
            logging.warning(f"RATE LIMIT EXCEEDED. Pausing all LLM requests. Error: {e}")
            is_paused_due_to_rate_limit.set()
            reason = "Rate limit exceeded. Please wait a moment before resuming."
            match = re.search(r'(?:try again in|retry.{0,12}?)([\d\.]+)\s*s', error_str)
            if match:
                reason = f"Rate limit exceeded. The API suggests waiting {match.group(1)} seconds. Please wait and then click 'Resume'."
            update_queue.put({"type": "status", "status": "rate_limit_paused", "reason": reason}, user_key=user_key)
            return f"[Error: Paused due to rate limit: {e}]"
        else:
            logging.error(f"An unexpected error occurred in get_llm_summary: {e}")
            return f"[Error calling LLM: {e}]"


def is_valid_summary(summary) -> bool:
    return isinstance(summary, str) and bool(summary.strip()) and not summary.startswith(("[Error:", "[Status:"))


MIN_BODY_CHARS = int(os.getenv("MIN_BODY_CHARS", 20))


def has_meaningful_body(text, title=None) -> bool:
    """True when an item carries real body content beyond its title (HTML/whitespace stripped)."""
    plain = re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', str(text or '')))).strip()
    if len(plain) < MIN_BODY_CHARS:
        return False
    title_plain = re.sub(r'\s+', ' ', str(title or '')).strip().lower()
    return plain.lower() != title_plain


def build_item_analysis_prompt(title, text, matched_label, source_name) -> str:
    safe_title = str(title or '')[:500]
    safe_body = str(text or '')[:MAX_LLM_CONTENT_CHARS]
    return (f"## Matched Keyword\n`{matched_label}`\n\n"
            f"## API Content to Analyze (from {source_name})\n\n"
            f"Title: {safe_title}\n\nContent:\n{safe_body}")


# In-process LRU of AI analyses keyed by prompt hash. Backs up the MongoDB cache (and
# covers deployments without MongoDB) so identical content is never paid for twice.
SUMMARY_CACHE_MAX = int(os.getenv("SUMMARY_CACHE_MAX", 1000))
_summary_cache: "OrderedDict[str, str]" = OrderedDict()
_summary_cache_lock = threading.Lock()


def _summary_cache_key(prompt_text: str) -> str:
    return hashlib.sha256(prompt_text.encode('utf-8')).hexdigest()


def summary_cache_get(prompt_text: str) -> str | None:
    key = _summary_cache_key(prompt_text)
    with _summary_cache_lock:
        summary = _summary_cache.get(key)
        if summary is not None:
            _summary_cache.move_to_end(key)
        return summary


def summary_cache_put(prompt_text: str, summary: str) -> None:
    if not is_valid_summary(summary):
        return
    key = _summary_cache_key(prompt_text)
    with _summary_cache_lock:
        _summary_cache[key] = summary
        _summary_cache.move_to_end(key)
        while len(_summary_cache) > SUMMARY_CACHE_MAX:
            _summary_cache.popitem(last=False)


def process_and_queue_api_item(item, matched_label, source_config, workspace: UserWorkspace, user_key: str):
    mappings = source_config.get('fieldMappings', {})
    item_id_from_source = get_nested_value(item, mappings.get('id'))
    if not item_id_from_source:
        logging.warning(f"Could not extract a unique ID from an item in '{source_config['name']}'. Skipping.")
        return

    unique_item_id = f"{source_config['name']}-{item_id_from_source}"

    with workspace.processed_ids_lock:
        if unique_item_id in workspace.processed_ids:
            return
        workspace.processed_ids.add(unique_item_id)

    # Title-only matches carry nothing to read or analyze, so they never reach the feed or archive.
    if not has_meaningful_body(get_nested_value(item, mappings.get('text')), get_nested_value(item, mappings.get('title'))):
        logging.info(f"⏭️ Skipping '{unique_item_id}': no body text.")
        return

    if content_collection is not None:
        existing_doc = content_collection.find_one({'_id': unique_item_id}, {'content_embedding': 0})
        if existing_doc and existing_doc.get('ai_summary') and not existing_doc['ai_summary'].startswith(("[Error:", "[Status:")):
            logging.info(f"🔁 Item {unique_item_id} already has a valid summary in DB. Using cached result.")
            content_collection.update_one({'_id': unique_item_id}, {'$addToSet': {'owner_keys': user_key}})
            time_from_doc = existing_doc.get('time')
            if isinstance(time_from_doc, datetime):
                if time_from_doc.tzinfo is None:
                    time_from_doc = time_from_doc.replace(tzinfo=timezone.utc)
                unix_timestamp = int(time_from_doc.timestamp())
            else:
                unix_timestamp = 0

            item_data = {
                "id": unique_item_id, "type": "api_item", "source_name": source_config['name'],
                "by": existing_doc.get('by'), "time": unix_timestamp,
                "title": existing_doc.get('title'), "url": existing_doc.get('url'),
                "text": existing_doc.get('text'), "ai_summary": existing_doc['ai_summary'],
                "matched_label": matched_label, "processed_at": datetime.now(timezone.utc).isoformat(),
                "summary_status": "complete"
            }
            update_queue.put(item_data, user_key=user_key)
            update_queue.put({"type": "summary_update", "id": unique_item_id, "ai_summary": existing_doc['ai_summary']}, user_key=user_key)
            return

    logging.info(f"✅ NEW MATCH: Item '{unique_item_id}' matched '{matched_label}'. Stored raw; AI analysis is on-demand.")
    log_event_and_update_stats("item_matched", {
        "sourceName": source_config.get('name'), "matchedLabel": matched_label, "itemId": str(item_id_from_source)
    }, user_key=user_key)

    title_val = get_nested_value(item, mappings.get('title'))
    url_val = get_nested_value(item, mappings.get('url'))
    by_val = get_nested_value(item, mappings.get('by'))
    text_val = get_nested_value(item, mappings.get('text'))
    raw_time = get_nested_value(item, mappings.get('time'))
    time_str = str(raw_time) if raw_time is not None else ""

    if not url_val:
        source_name = source_config.get('name', '')
        if 'Hacker News' in source_name:
            object_id = get_nested_value(item, mappings.get('id'))
            if object_id:
                url_val = f"https://news.ycombinator.com/item?id={object_id}"

    unix_timestamp = 0
    if time_str:
        try:
            if time_str.isdigit():
                unix_timestamp = int(time_str)
            else:
                time_str_cleaned = time_str.replace('Z', '+00:00')
                if '.' in time_str_cleaned:
                    parts = time_str_cleaned.split('.')
                    if len(parts) > 1 and len(parts[1]) > 6:
                        frac_and_tz = parts[1]
                        tz_match = re.search(r'([+-]\d{2}:\d{2})$', frac_and_tz)
                        tz_suffix = tz_match.group(1) if tz_match else ''
                        frac_digits = re.match(r'(\d+)', frac_and_tz)
                        frac_part = frac_digits.group(1)[:6] if frac_digits else '000000'
                        time_str_cleaned = f"{parts[0]}.{frac_part}{tz_suffix}"
                parsed_dt = datetime.fromisoformat(time_str_cleaned)
                if parsed_dt.tzinfo is None:
                    parsed_dt = parsed_dt.replace(tzinfo=timezone.utc)
                unix_timestamp = int(parsed_dt.timestamp())
        except (ValueError, TypeError) as e:
            logging.warning(f"Could not parse timestamp '{time_str}': {e}")

    item_data = {
        "id": unique_item_id, "type": "api_item", "source_name": source_config['name'],
        "by": by_val, "time": unix_timestamp, "title": title_val, "url": url_val,
        "text": text_val, "matched_label": matched_label,
        "processed_at": datetime.now(timezone.utc).isoformat(), "summary_status": "not_analyzed"
    }

    # AI analysis is on-demand (/generate-summary) to protect the LLM budget. Reuse any
    # in-memory analysis of identical content; otherwise persist the raw match only.
    cached_summary = summary_cache_get(build_item_analysis_prompt(title_val, text_val, matched_label, source_config['name']))
    if cached_summary:
        item_data["ai_summary"] = cached_summary
        item_data["summary_status"] = "complete"

    if content_collection is not None:
        doc_to_store = {
            "title": title_val,
            "url": url_val,
            "by": by_val,
            "time": datetime.fromtimestamp(unix_timestamp, tz=timezone.utc),
            "source_name": source_config['name'],
            "matched_label": matched_label,
            "text": text_val,
        }
        if cached_summary:
            doc_to_store["ai_summary"] = cached_summary
        try:
            content_collection.update_one(
                {'_id': unique_item_id},
                {'$set': doc_to_store, '$addToSet': {'owner_keys': user_key}},
                upsert=True
            )
            logging.info(f"📝 Stored raw match {unique_item_id}.")
        except Exception as e:
            logging.error(f"❌ Failed to store match {unique_item_id}: {e}")

    update_queue.put(item_data, user_key=user_key)


def check_if_item_matches(item, source_config, workspace: UserWorkspace):
    if not item:
        return None
    content_to_check = " ".join([str(get_nested_value(item, field) or '') for field in source_config.get('fieldsToCheck', [])])
    with workspace.patterns_lock:
        current_patterns = workspace.search_patterns.copy()
    for label, pattern in current_patterns.items():
        if pattern.search(content_to_check):
            return label
    return None


def perform_api_scan(source_config, workspace: UserWorkspace, user_key: str, start_page=1):
    source_name = source_config.get('name', 'Unknown Source')
    update_queue.put({"type": "status", "status": "scanning", "reason": f"Starting scan for {source_name}...", "source_name": source_name}, user_key=user_key)
    logging.info(f"API SCAN [{user_key}]: Starting for source '{source_name}' from page {start_page}...")
    log_event_and_update_stats("scan_started", {"sourceName": source_name, "startPage": start_page}, user_key=user_key)

    api_url_template = source_config.get('apiUrl')
    if not api_url_template:
        update_queue.put({"type": "status", "status": "error", "reason": f"Missing 'apiUrl' in config for {source_name}"}, user_key=user_key)
        return

    is_zero_indexed = source_config.get("paginationZeroIndexed", False)
    current_page = start_page
    pages_scanned = 0

    try:
        while pages_scanned < PAGES_PER_SCAN:
            if workspace.is_scan_cancelled.is_set():
                break

            if workspace.is_manually_paused.is_set():
                update_queue.put({"type": "status", "status": "manually_paused", "reason": f"Scan paused for {source_name}.", "source_name": source_name}, user_key=user_key)
                while workspace.is_manually_paused.is_set() and not workspace.is_scan_cancelled.is_set():
                    time.sleep(0.5)
                if workspace.is_scan_cancelled.is_set():
                    break

            if is_paused_due_to_rate_limit.is_set():
                logging.warning(f"API scan for {source_name} paused due to rate limit.")
                return

            page_to_request = current_page - 1 if is_zero_indexed else current_page
            api_url = api_url_template.replace("{PAGE}", str(page_to_request))
            update_queue.put({"type": "status", "status": "scanning", "reason": f"Fetching page {current_page} from {source_name}...", "source_name": source_name}, user_key=user_key)

            response = safe_external_get(api_url, headers=build_request_headers(api_url), timeout=20)
            response.raise_for_status()

            try:
                data = response.json()
            except json.JSONDecodeError:
                logging.error(f"Failed to decode JSON from {api_url}")
                update_queue.put({"type": "status", "status": "error", "reason": f"Could not parse response from {source_name}."}, user_key=user_key)
                return

            items = get_nested_value(data, source_config.get('dataRoot'))

            if not isinstance(items, list) or not items:
                update_queue.put({"type": "status", "status": "idle", "reason": f"Scan of {source_name} complete."}, user_key=user_key)
                log_event_and_update_stats("scan_completed", {"sourceName": source_name, "reason": "no_more_items", "pagesScanned": pages_scanned}, user_key=user_key)
                return

            for item in items:
                if workspace.is_scan_cancelled.is_set():
                    break
                if matched_label := check_if_item_matches(item, source_config, workspace):
                    global_executor.submit(process_and_queue_api_item, item, matched_label, source_config, workspace, user_key)

            if workspace.is_scan_cancelled.is_set():
                break

            pages_scanned += 1
            current_page += 1

        if workspace.is_scan_cancelled.is_set():
            update_queue.put({"type": "status", "status": "idle", "reason": f"Scan for {source_name} cancelled."}, user_key=user_key)
            log_event_and_update_stats("scan_cancelled", {"sourceName": source_name}, user_key=user_key)
            return

        total_pages_scanned = current_page - 1
        update_queue.put({
            "type": "status",
            "status": "scan_paused",
            "source_name": source_name,
            "reason": f"Paused after scanning {total_pages_scanned} total pages.",
            "next_page": current_page
        }, user_key=user_key)
        log_event_and_update_stats("scan_paused_limit", {"sourceName": source_name, "nextPage": current_page}, user_key=user_key)

    except requests.RequestException as e:
        logging.error(f"API SCAN: Failed to fetch from {source_name}: {e}")
        update_queue.put({"type": "status", "status": "error", "reason": f"Failed to fetch data: {e}"}, user_key=user_key)
        log_event_and_update_stats("scan_error", {"sourceName": source_name, "error": str(e)}, user_key=user_key)
    except Exception as e:
        logging.error(f"API SCAN: An unexpected error occurred: {e}", exc_info=True)
        update_queue.put({"type": "status", "status": "error", "reason": f"An unexpected error occurred: {e}"}, user_key=user_key)
        log_event_and_update_stats("scan_error", {"sourceName": source_name, "error": str(e)}, user_key=user_key)


# --- Shared "AI Radar": a global, TTL-pruned feed of AI chatter from Hacker News comments ---
ENABLE_SHARED_RADAR = os.getenv("ENABLE_SHARED_RADAR", "true").lower() == "true"
RADAR_SCAN_INTERVAL = int(os.getenv("RADAR_SCAN_INTERVAL_SECONDS", 1200))   # 20 minutes
RADAR_TTL_DAYS = int(os.getenv("RADAR_TTL_DAYS", 7))
RADAR_MAX_NEW_PER_CYCLE = int(os.getenv("RADAR_MAX_NEW_PER_CYCLE", 8))
RADAR_QUERIES = [q.strip() for q in os.getenv(
    "RADAR_QUERIES", "artificial intelligence,LLM,vector database,RAG,AI agents"
).split(",") if q.strip()]

# Server-side "watchers" that tag incoming HN comments with an AI topic label.
RADAR_WATCHERS = [
    (re.compile(r"(?i)\b(rag|retrieval[- ]augmented)\b"), "RAG"),
    (re.compile(r"(?i)\b(vector (search|database|db)|embeddings?)\b"), "Vector Search"),
    (re.compile(r"(?i)\b(agent(ic|s)?|multi[- ]agent)\b"), "AI Agents"),
    (re.compile(r"(?i)\b(llms?|large language models?|gpt|claude|gemini|llama)\b"), "LLMs"),
    (re.compile(r"(?i)\b(mongodb|atlas|voyageai|voyage ai)\b"), "MongoDB / Voyage"),
    (re.compile(r"(?i)\b(fine[- ]tun\w*|training|dataset|inference)\b"), "Model Ops"),
]
_radar_scanner_started = threading.Event()


def _clean_comment_html(raw: str) -> str:
    if not raw:
        return ""
    no_tags = re.sub(r"<[^>]+>", " ", raw)
    return re.sub(r"\s+", " ", html.unescape(no_tags)).strip()


def _label_for_radar_text(text: str) -> str | None:
    for pattern, label in RADAR_WATCHERS:
        if pattern.search(text):
            return label
    return None


def scan_shared_radar_once() -> int:
    """One bounded pass: pull recent HN comments about AI topics, summarize+embed, upsert into the shared radar."""
    if radar_collection is None or gemini_client is None or EMBEDDING_DIMENSIONS is None:
        return 0

    new_count = 0
    ttl_expiry = datetime.now(timezone.utc) + timedelta(days=RADAR_TTL_DAYS)

    for query in RADAR_QUERIES:
        if new_count >= RADAR_MAX_NEW_PER_CYCLE:
            break
        url = f"https://hn.algolia.com/api/v1/search_by_date?query={quote(query)}&tags=comment&page=0&hitsPerPage=40"
        try:
            resp = safe_external_get(url, headers={}, timeout=20)
            resp.raise_for_status()
            hits = resp.json().get("hits", [])
        except Exception as e:
            logging.warning(f"RADAR: fetch failed for '{query}': {e}")
            continue

        for hit in hits:
            if new_count >= RADAR_MAX_NEW_PER_CYCLE:
                break
            object_id = hit.get("objectID")
            if not object_id:
                continue
            doc_id = f"radar-hn-{object_id}"
            try:
                if radar_collection.find_one({"_id": doc_id}, {"_id": 1}):
                    continue
            except Exception:
                return new_count

            text = _clean_comment_html(hit.get("comment_text") or "")
            title = hit.get("story_title") or "Hacker News discussion"
            if len(text) < 60:
                continue
            label = _label_for_radar_text(f"{title} {text}")
            if not label:
                continue

            prompt_text = (f"## Matched AI Topic\n`{label}`\n\n"
                           f"## Hacker News comment to analyze (re: {title})\n\n{text[:MAX_LLM_CONTENT_CHARS]}")
            ai_summary = get_llm_summary(prompt_text)
            if ai_summary.startswith(("[Error:", "[Status:")):
                continue

            embedding = get_embedding(f"Title: {title}\nSummary: {ai_summary}", input_type="document")

            try:
                created_at = datetime.fromtimestamp(int(hit.get("created_at_i", time.time())), tz=timezone.utc)
            except (TypeError, ValueError, OSError):
                created_at = datetime.now(timezone.utc)

            doc = {
                "title": title,
                "url": f"https://news.ycombinator.com/item?id={object_id}",
                "by": hit.get("author"),
                "time": created_at,
                "source_name": "Hacker News (AI Radar)",
                "matched_label": label,
                "ai_summary": ai_summary,
                "text": text,
                "created_at": datetime.now(timezone.utc),
                "expireAt": ttl_expiry,
            }
            if embedding:
                doc["content_embedding"] = embedding
            try:
                radar_collection.update_one({"_id": doc_id}, {"$set": doc}, upsert=True)
                new_count += 1
            except Exception as e:
                logging.error(f"RADAR: failed to store {doc_id}: {e}")

    if new_count:
        logging.info(f"📡 AI Radar: ingested {new_count} new shared item(s).")
    return new_count


def _radar_scanner_loop():
    time.sleep(12)  # let the web server & indexes settle first
    while True:
        try:
            scan_shared_radar_once()
        except Exception as e:
            logging.error(f"RADAR loop error: {e}")
        time.sleep(max(RADAR_SCAN_INTERVAL, 120))


def start_radar_scanner():
    if not ENABLE_SHARED_RADAR or radar_collection is None:
        return
    if _radar_scanner_started.is_set():
        return
    _radar_scanner_started.set()
    threading.Thread(target=_radar_scanner_loop, name="SauronRadarScanner", daemon=True).start()
    logging.info("📡 Shared AI Radar background scanner started.")


# --- Flask Routes ---
@app.route('/')
def index():
    return render_template('index.html')


@app.route('/healthz')
def healthz():
    """Lightweight liveness probe (no template render, no DB round-trip)."""
    return jsonify({"status": "ok", "radar": ENABLE_SHARED_RADAR and radar_collection is not None}), 200


@app.route('/stream')
def stream():
    token = extract_bearer_token()
    user_key = verify_mstash_token(token) if token else None
    if not user_key:
        return jsonify({"error": "Authentication required for SSE stream."}), 401

    def event_stream():
        client_queue = update_queue.subscribe(user_key=user_key)
        try:
            while True:
                try:
                    data = client_queue.get(timeout=15)
                    yield f"data: {json.dumps(data)}\n\n"
                except queue.Empty:
                    yield ": keepalive\n\n"
        finally:
            update_queue.unsubscribe(client_queue)

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    }
    return Response(event_stream(), mimetype="text/event-stream", headers=headers)


@app.route('/patterns', methods=['GET', 'POST'])
@require_mstash_auth
def manage_patterns():
    ws: UserWorkspace = g.workspace
    user_key: str = g.user_key

    if request.method == 'GET':
        with ws.patterns_lock:
            patterns_list = [{"label": label, "pattern": pattern.pattern} for label, pattern in ws.search_patterns.items()]
        return jsonify(patterns_list)

    new_patterns_list = request.get_json(silent=True)
    if not isinstance(new_patterns_list, list):
        return jsonify({"error": "Invalid data format"}), 400
    if len(new_patterns_list) > USER_MAX_WATCHERS:
        return jsonify({"error": f"Maximum {USER_MAX_WATCHERS} Watchers permitted per user."}), 429

    new_patterns = {}
    valid_raw_patterns = []
    for item in new_patterns_list:
        try:
            label = str(item['label']).strip()[:80]
            pat_str = str(item['pattern']).strip()[:300]
            if not label or not pat_str:
                continue
            new_patterns[label] = re.compile(pat_str)
            valid_raw_patterns.append({"label": label, "pattern": pat_str})
        except (re.error, KeyError, TypeError) as e:
            logging.error(f"Skipping invalid pattern item {item}: {e}")
            continue

    with ws.patterns_lock:
        ws.search_patterns = new_patterns

    save_persisted_config(user_key, "search_patterns", valid_raw_patterns)
    log_event_and_update_stats("config_update", {"configType": "patterns", "count": len(new_patterns)}, user_key=user_key)
    return jsonify({"status": "success"})


@app.route('/validate-regex', methods=['POST'])
def validate_regex():
    data = request.get_json(silent=True) or {}
    pattern = data.get('pattern')
    if pattern is None or len(str(pattern)) > 300:
        return jsonify({"valid": False, "error": "Invalid or overly long regex pattern."}), 400
    try:
        re.compile(pattern)
        return jsonify({"valid": True})
    except re.error as e:
        return jsonify({"valid": False, "error": str(e)})


@app.route('/api-sources', methods=['GET', 'POST'])
@require_mstash_auth
def manage_api_sources():
    ws: UserWorkspace = g.workspace
    user_key: str = g.user_key

    if request.method == 'GET':
        with ws.sources_lock:
            return jsonify(list(ws.api_sources.values()))

    new_sources_list = request.get_json(silent=True)
    if not isinstance(new_sources_list, list):
        return jsonify({"error": "Invalid data format"}), 400
    if len(new_sources_list) > USER_MAX_SOURCES:
        return jsonify({"error": f"Maximum {USER_MAX_SOURCES} API Sources permitted per user."}), 429

    new_sources = {}
    for source in new_sources_list:
        if not isinstance(source, dict) or 'name' not in source or 'apiUrl' not in source:
            continue
        probe_url = str(source['apiUrl']).replace("{PAGE}", "1")
        safe_ok, reason = is_safe_external_url(probe_url)
        if not safe_ok:
            return jsonify({"error": f"Unsafe URL in source '{source.get('name')}': {reason}"}), 400
        new_sources[str(source['name'])[:120]] = source

    with ws.sources_lock:
        ws.api_sources = new_sources

    save_persisted_config(user_key, "api_sources", list(new_sources.values()))
    log_event_and_update_stats("config_update", {"configType": "api_sources", "count": len(new_sources)}, user_key=user_key)
    return jsonify({"status": "success"})


@app.route('/api-source-templates')
def get_api_source_templates():
    return jsonify(API_SOURCE_TEMPLATES)


@app.route('/scan-source', methods=['POST'])
@require_mstash_auth
def scan_source():
    ws: UserWorkspace = g.workspace
    user_key: str = g.user_key

    data = request.get_json(silent=True) or {}
    source_name = data.get('source_name')
    try:
        start_page = max(int(data.get('start_page', 1)), 1)
    except (TypeError, ValueError):
        start_page = 1

    if not source_name:
        return jsonify({"error": "Missing 'source_name' in request body"}), 400
    with ws.sources_lock:
        source_config = ws.api_sources.get(source_name)
    if not source_config:
        return jsonify({"error": f"Source '{source_name}' not found."}), 404

    allowed, _ = enforce_server_daily_quota(user_key, "scans", USER_DAILY_SCANS)
    if not allowed:
        return jsonify({"error": f"Daily limit of {USER_DAILY_SCANS} scans reached."}), 429

    ws.is_manually_paused.clear()
    ws.is_scan_cancelled.clear()

    global_executor.submit(perform_api_scan, source_config, ws, user_key, start_page)
    return jsonify({"status": f"API scan for source '{source_name}' initiated."})


@app.route('/scan-all-sources', methods=['POST'])
@require_mstash_auth
def scan_all_sources():
    ws: UserWorkspace = g.workspace
    user_key: str = g.user_key

    data = request.get_json(silent=True) or {}
    source_names_to_scan = data.get('source_names')

    if not source_names_to_scan or not isinstance(source_names_to_scan, list):
        return jsonify({"error": "A list of 'source_names' to scan must be provided."}), 400

    with ws.sources_lock:
        sources_to_scan = [
            ws.api_sources[name] for name in source_names_to_scan[:USER_MAX_SOURCES] if name in ws.api_sources
        ]

    if not sources_to_scan:
        return jsonify({"error": "None of the provided source names were found or enabled."}), 404

    allowed, _ = enforce_server_daily_quota(user_key, "scans", USER_DAILY_SCANS)
    if not allowed:
        return jsonify({"error": f"Daily limit of {USER_DAILY_SCANS} scans reached."}), 429

    ws.is_manually_paused.clear()
    ws.is_scan_cancelled.clear()

    logging.info(f"Initiating parallel scan [{user_key}] for {len(sources_to_scan)} requested sources.")
    for source_config in sources_to_scan:
        global_executor.submit(perform_api_scan, source_config, ws, user_key, 1)

    return jsonify({"status": f"{len(sources_to_scan)} source scans initiated in parallel."})


@app.route('/generate-summary', methods=['POST'])
@require_mstash_auth
def generate_summary():
    user_key: str = g.user_key

    data = request.get_json(silent=True)
    if not data or not all(k in data for k in ['title', 'text', 'matched_label', 'source_name']):
        return jsonify({"error": "Missing required data for summary generation."}), 400

    if not has_meaningful_body(data['text'], data['title']):
        return jsonify({"error": "This item has no body text to analyze."}), 422

    item_id = str(data.get('id') or '')[:300]
    prompt_text = build_item_analysis_prompt(data['title'], data['text'], data['matched_label'], data['source_name'])

    def cached_response(summary: str):
        resp = jsonify({"ai_summary": summary, "cached": True})
        resp.headers['X-Sauron-Cache'] = 'hit'
        return resp

    # Cache-first: a stored analysis for this item, or identical content, costs no LLM budget or quota.
    if item_id and content_collection is not None:
        try:
            existing = content_collection.find_one({'_id': item_id}, {'ai_summary': 1})
            if existing and is_valid_summary(existing.get('ai_summary')):
                summary_cache_put(prompt_text, existing['ai_summary'])
                return cached_response(existing['ai_summary'])
        except Exception as e:
            logging.warning(f"Summary cache lookup failed for {item_id}: {e}")

    cached_summary = summary_cache_get(prompt_text)
    if cached_summary:
        _persist_item_analysis(item_id, data['title'], cached_summary, user_key)
        return cached_response(cached_summary)

    allowed, _ = enforce_server_daily_quota(user_key, "summaries", USER_DAILY_SUMMARIES)
    if not allowed:
        return jsonify({"error": f"Daily limit of {USER_DAILY_SUMMARIES} manual summaries reached."}), 429

    # Explicit user request: don't tie it to the scan's pause state (global rate-limit pauses still apply).
    summary = get_llm_summary(prompt_text, user_key=user_key)
    success = is_valid_summary(summary)
    log_event_and_update_stats("summary_generated", {
        "sourceName": data.get('source_name'), "itemId": item_id,
        "success": success, "error": None if success else summary
    }, user_key=user_key)
    if not success:
        return jsonify({"error": summary.strip('[]')}), 502

    summary_cache_put(prompt_text, summary)
    _persist_item_analysis(item_id, data['title'], summary, user_key)
    resp = jsonify({"ai_summary": summary, "cached": False})
    resp.headers['X-Sauron-Cache'] = 'miss'
    return resp


def _persist_item_analysis(item_id: str, title, summary: str, user_key: str) -> None:
    """Write an on-demand analysis back to stored matches (and the user's vault copy) so it is reused."""
    if not item_id or (content_collection is None and vault_collection is None):
        return
    update = {"ai_summary": summary, "summary_generated_at": datetime.now(timezone.utc)}
    embedding = get_embedding(f"Title: {str(title or '')[:500]}\nSummary: {summary}", input_type="document")
    if embedding:
        update["content_embedding"] = embedding
    try:
        if content_collection is not None:
            content_collection.update_one({'_id': item_id}, {'$set': update, '$addToSet': {'owner_keys': user_key}})
        if vault_collection is not None:
            vault_collection.update_many({'owner_key': user_key, 'item_id': item_id}, {'$set': update})
    except Exception as e:
        logging.error(f"❌ Failed to persist analysis for {item_id}: {e}")


def _serialize_item(doc: dict) -> dict:
    """Prepare a stored Mongo document for JSON: id, ISO timestamps, drop internal fields."""
    doc = dict(doc)
    # Vault docs carry a composite _id but expose the original item id for round-tripping.
    if doc.get("item_id"):
        doc["id"] = doc["item_id"]
        doc.pop("_id", None)
    elif "_id" in doc:
        doc["id"] = str(doc.pop("_id"))
    for internal in ("content_embedding", "owner_key", "owner_keys", "expireAt", "item_id"):
        doc.pop(internal, None)
    for key in ("time", "created_at", "saved_at"):
        val = doc.get(key)
        if isinstance(val, datetime):
            if val.tzinfo is None:
                val = val.replace(tzinfo=timezone.utc)
            doc[key] = val.isoformat()
    return doc


def _hybrid_search_pipeline(query_embedding, query, text_index, vector_index, limit=10):
    """MongoDB Atlas $rankFusion: fuse Vector Search (70%) with BM25 full-text (30%)."""
    return [
        {"$rankFusion": {
            "input": {"pipelines": {
                "vectorPipeline": [
                    {"$vectorSearch": {
                        "index": vector_index, "path": "content_embedding",
                        "queryVector": query_embedding, "numCandidates": 150, "limit": 20,
                    }}
                ],
                "fullTextPipeline": [
                    {"$search": {"index": text_index, "text": {"query": query, "path": ["title", "ai_summary", "text"]}}},
                    {"$limit": 20},
                ],
            }},
            "combination": {"weights": {"vectorPipeline": 0.7, "fullTextPipeline": 0.3}},
            "scoreDetails": True,
        }},
        {"$match": {"text": {"$regex": r"\S"}}},
        {"$project": {
            "_id": 0, "id": "$_id", "title": 1, "url": 1, "ai_summary": 1,
            "source_name": 1, "matched_label": 1, "by": 1,
            "text": {"$substrCP": [{"$ifNull": ["$text", ""]}, 0, 4000]},
            "time": {"$dateToString": {"date": "$time", "format": "%Y-%m-%dT%H:%M:%S.%LZ", "onNull": ""}},
            "scoreDetails": {"$meta": "scoreDetails"},
        }},
        {"$addFields": {"score": "$scoreDetails.value"}},
        {"$limit": limit},
    ]


@app.route('/hybrid-search', methods=['POST'])
@require_mstash_auth
def hybrid_search():
    user_key: str = g.user_key
    if content_collection is None:
        return jsonify({"error": "Database not configured for search."}), 503

    data = request.get_json(silent=True) or {}
    query = str(data.get('query') or '').strip()[:1000]
    if not query:
        return jsonify({"error": "Missing 'query' in request body"}), 400

    allowed, _ = enforce_server_daily_quota(user_key, "searches", USER_DAILY_SEARCHES)
    if not allowed:
        return jsonify({"error": f"Daily limit of {USER_DAILY_SEARCHES} Hybrid AI searches reached."}), 429

    try:
        query_embedding = get_embedding(query, input_type="query")
        if not query_embedding:
            return jsonify({"error": "Failed to generate query embedding."}), 500

        pipeline = _hybrid_search_pipeline(query_embedding, query, TEXT_INDEX_NAME, VECTOR_INDEX_NAME)
        results = list(content_collection.aggregate(pipeline))
        return jsonify(results)

    except OperationFailure as e:
        logging.error(f"Hybrid search failed: {e.details}")
        return jsonify({"error": f"An error occurred during the search operation: {e.details}"}), 500
    except Exception as e:
        logging.error(f"An unexpected error occurred in hybrid search: {e}")
        return jsonify({"error": "An unexpected server error occurred."}), 500


# --- Shared AI Radar + per-user Vault APIs ---
@app.route('/radar', methods=['GET'])
@require_mstash_auth
def radar_feed():
    if radar_collection is None:
        return jsonify({"error": "Shared AI Radar is not configured (MongoDB required)."}), 503
    try:
        page = max(request.args.get('page', 1, type=int), 1)
        per_page = min(max(request.args.get('per_page', 20, type=int), 1), 50)

        query_filter = {}
        label = request.args.get('label', type=str)
        if label:
            query_filter['matched_label'] = label
        search_query = request.args.get('query', type=str)
        if search_query:
            rx = re.compile(re.escape(search_query[:200]), re.IGNORECASE)
            query_filter['$or'] = [
                {'title': {'$regex': rx}}, {'ai_summary': {'$regex': rx}}, {'text': {'$regex': rx}},
            ]

        total = radar_collection.count_documents(query_filter)
        cursor = (radar_collection.find(query_filter, {'content_embedding': 0})
                  .sort('time', DESCENDING).skip((page - 1) * per_page).limit(per_page))
        data = [_serialize_item(d) for d in cursor]
        return jsonify({
            "pagination": {"page": page, "per_page": per_page, "total_items": total,
                           "total_pages": (total + per_page - 1) // per_page},
            "data": data,
        })
    except Exception as e:
        logging.error(f"radar_feed error: {e}")
        return jsonify({"error": "Failed to load the AI Radar feed."}), 500


@app.route('/radar/search', methods=['POST'])
@require_mstash_auth
def radar_search():
    user_key: str = g.user_key
    if radar_collection is None:
        return jsonify({"error": "Shared AI Radar is not configured."}), 503

    data = request.get_json(silent=True) or {}
    query = str(data.get('query') or '').strip()[:1000]
    if not query:
        return jsonify({"error": "Missing 'query' in request body"}), 400

    allowed, _ = enforce_server_daily_quota(user_key, "searches", USER_DAILY_SEARCHES)
    if not allowed:
        return jsonify({"error": f"Daily limit of {USER_DAILY_SEARCHES} Hybrid AI searches reached."}), 429

    try:
        query_embedding = get_embedding(query, input_type="query")
        if not query_embedding:
            return jsonify({"error": "Failed to generate query embedding."}), 500
        pipeline = _hybrid_search_pipeline(query_embedding, query, RADAR_TEXT_INDEX_NAME, RADAR_VECTOR_INDEX_NAME)
        return jsonify(list(radar_collection.aggregate(pipeline)))
    except OperationFailure as e:
        logging.error(f"Radar hybrid search failed: {e.details}")
        return jsonify({"error": f"Search error: {e.details}"}), 500
    except Exception as e:
        logging.error(f"Radar hybrid search error: {e}")
        return jsonify({"error": "An unexpected server error occurred."}), 500


@app.route('/vault/import', methods=['POST'])
@require_mstash_auth
def vault_import():
    user_key: str = g.user_key
    if vault_collection is None:
        return jsonify({"error": "Vault requires MongoDB to be configured."}), 503

    item = request.get_json(silent=True) or {}
    item_id = str(item.get('id') or '').strip()
    if not item_id or not item.get('title'):
        return jsonify({"error": "Missing item id or title to import."}), 400

    doc_id = f"{user_key}:{item_id}"
    try:
        if vault_collection.find_one({"_id": doc_id}, {"_id": 1}):
            return jsonify({"status": "already_saved"})
        if vault_collection.count_documents({"owner_key": user_key}) >= USER_MAX_VAULT_ITEMS:
            return jsonify({"error": f"Vault is full ({USER_MAX_VAULT_ITEMS} items). Remove some to import more."}), 429
    except Exception as e:
        logging.error(f"vault_import precheck error: {e}")

    raw_time = item.get('time')
    stored_time = datetime.now(timezone.utc)
    try:
        if isinstance(raw_time, (int, float)) and raw_time > 0:
            stored_time = datetime.fromtimestamp(int(raw_time), tz=timezone.utc)
        elif isinstance(raw_time, str) and raw_time:
            stored_time = datetime.fromisoformat(raw_time.replace('Z', '+00:00'))
            if stored_time.tzinfo is None:
                stored_time = stored_time.replace(tzinfo=timezone.utc)
    except Exception:
        stored_time = datetime.now(timezone.utc)

    title = str(item.get('title') or '')[:500]
    summary = str(item.get('ai_summary') or '')
    doc = {
        "owner_key": user_key,
        "item_id": item_id,
        "title": title,
        "url": item.get('url'),
        "by": item.get('by'),
        "time": stored_time,
        "source_name": str(item.get('source_name') or 'Imported')[:120],
        "matched_label": str(item.get('matched_label') or 'Saved')[:80],
        "ai_summary": summary,
        "text": str(item.get('text') or '')[:8000],
        "origin": str(item.get('origin') or 'import')[:40],
        "saved_at": datetime.now(timezone.utc),
    }
    embedding = get_embedding(f"Title: {title}\nSummary: {summary}", input_type="document") if summary else []
    if embedding:
        doc["content_embedding"] = embedding
    try:
        vault_collection.update_one({"_id": doc_id}, {"$set": doc}, upsert=True)
        log_event_and_update_stats("vault_import", {"itemId": item_id, "source": doc["source_name"]}, user_key=user_key)
        return jsonify({"status": "saved"})
    except Exception as e:
        logging.error(f"vault_import store error: {e}")
        return jsonify({"error": "Failed to save item to vault."}), 500


@app.route('/vault', methods=['GET'])
@require_mstash_auth
def vault_list():
    user_key: str = g.user_key
    if vault_collection is None:
        return jsonify({"error": "Vault requires MongoDB to be configured."}), 503
    try:
        page = max(request.args.get('page', 1, type=int), 1)
        per_page = min(max(request.args.get('per_page', 20, type=int), 1), 100)

        allowed_sort = {'saved_at', 'time', 'title', 'source_name', 'matched_label'}
        sort_by = request.args.get('sort_by', 'saved_at', type=str)
        if sort_by not in allowed_sort:
            sort_by = 'saved_at'
        sort_dir = DESCENDING if request.args.get('sort_order', 'desc', type=str).lower() == 'desc' else ASCENDING

        query_filter = {"owner_key": user_key}
        for field in ('source_name', 'matched_label'):
            vals = request.args.getlist(field)
            if vals:
                query_filter[field] = {"$in": vals}
        search_query = request.args.get('query', type=str)
        if search_query:
            rx = re.compile(re.escape(search_query[:200]), re.IGNORECASE)
            query_filter['$or'] = [
                {'title': {'$regex': rx}}, {'ai_summary': {'$regex': rx}}, {'text': {'$regex': rx}},
            ]

        total = vault_collection.count_documents(query_filter)
        cursor = (vault_collection.find(query_filter, {'content_embedding': 0})
                  .sort(sort_by, sort_dir).skip((page - 1) * per_page).limit(per_page))
        data = [_serialize_item(d) for d in cursor]
        return jsonify({
            "pagination": {"page": page, "per_page": per_page, "total_items": total,
                           "total_pages": (total + per_page - 1) // per_page},
            "data": data,
        })
    except Exception as e:
        logging.error(f"vault_list error: {e}")
        return jsonify({"error": "Failed to load your vault."}), 500


@app.route('/vault/stats', methods=['GET'])
@require_mstash_auth
def vault_stats():
    user_key: str = g.user_key
    if vault_collection is None:
        return jsonify({"total": 0, "limit": USER_MAX_VAULT_ITEMS, "by_label": {}, "by_source": {}})
    try:
        def group_counts(field):
            out = {}
            for row in vault_collection.aggregate([
                {"$match": {"owner_key": user_key}},
                {"$group": {"_id": f"${field}", "c": {"$sum": 1}}},
                {"$sort": {"c": -1}},
            ]):
                out[row["_id"] or "Unknown"] = row["c"]
            return out

        total = vault_collection.count_documents({"owner_key": user_key})
        return jsonify({
            "total": total, "limit": USER_MAX_VAULT_ITEMS,
            "by_label": group_counts("matched_label"), "by_source": group_counts("source_name"),
        })
    except Exception as e:
        logging.error(f"vault_stats error: {e}")
        return jsonify({"total": 0, "limit": USER_MAX_VAULT_ITEMS, "by_label": {}, "by_source": {}})


@app.route('/vault/<path:item_id>', methods=['DELETE'])
@require_mstash_auth
def vault_remove(item_id):
    user_key: str = g.user_key
    if vault_collection is None:
        return jsonify({"error": "Vault requires MongoDB to be configured."}), 503
    try:
        res = vault_collection.delete_one({"_id": f"{user_key}:{item_id}", "owner_key": user_key})
        return jsonify({"status": "removed" if res.deleted_count else "not_found"})
    except Exception as e:
        logging.error(f"vault_remove error: {e}")
        return jsonify({"error": "Failed to remove item from vault."}), 500


@app.route('/pause-scan', methods=['POST'])
@require_mstash_auth
def pause_scan():
    g.workspace.is_manually_paused.set()
    return jsonify({"status": "Scan pause signal sent."})


@app.route('/resume-scan', methods=['POST'])
@require_mstash_auth
def resume_scan():
    g.workspace.is_manually_paused.clear()
    return jsonify({"status": "Scan resume signal sent."})


@app.route('/cancel-scan', methods=['POST'])
@require_mstash_auth
def cancel_scan():
    g.workspace.is_scan_cancelled.set()
    g.workspace.is_manually_paused.clear()
    return jsonify({"status": "Scan cancellation signal sent."})


@app.route('/resume-operations', methods=['POST'])
@require_mstash_auth
def resume_operations():
    if is_paused_due_to_rate_limit.is_set():
        is_paused_due_to_rate_limit.clear()
        update_queue.put({"type": "status", "status": "idle", "reason": "Operations resumed by user."}, user_key=g.user_key)
        return jsonify({"status": "Resumed operations."})
    return jsonify({"status": "Operations were not paused."})


@app.route('/send-to-slack', methods=['POST'])
@require_mstash_auth
def send_to_slack():
    data = request.get_json(silent=True) or {}
    item = data.get('item')
    webhook_url = str(data.get('webhookUrl') or '').strip()
    if not item or not webhook_url:
        return jsonify({"error": "Missing item data or webhook URL"}), 400

    parsed_hook = urlparse(webhook_url)
    if parsed_hook.scheme != "https" or parsed_hook.hostname != "hooks.slack.com" or not parsed_hook.path.startswith("/services/"):
        return jsonify({"error": "Invalid Slack webhook URL."}), 400

    try:
        source_name = item.get('source_name', 'Unknown Source')
        title = item.get('title') or f"Item by {item.get('by', 'N/A')}"
        item_url = item.get('url')
        author = item.get('by', 'N/A')
        post_time = datetime.fromtimestamp(item.get('time', 0), tz=timezone.utc).strftime('%B %d, %Y at %I:%M %p UTC')
        ai_summary = item.get('ai_summary')
        summary_heading = "AI Summary"
        if not is_valid_summary(ai_summary):
            summary_heading = "Excerpt"
            excerpt = html.unescape(re.sub(r'<[^>]+>', ' ', str(item.get('text') or ''))).strip()
            ai_summary = (excerpt[:600] + ('…' if len(excerpt) > 600 else '')) or 'No content available.'
        formatted_summary = ai_summary.replace('\n', '\n> ')

        slack_payload = {"blocks": [
            {"type": "header", "text": {"type": "plain_text", "text": f"New '{item.get('matched_label', 'N/A')}' Mention from {source_name}"[:150]}},
            {"type": "section", "text": {"type": "mrkdwn", "text": f"*<{item_url}|{title}>*" if item_url else f"*{title}*"}},
            {"type": "section", "text": {"type": "mrkdwn", "text": f"*{summary_heading}:*\n> {formatted_summary}"}},
            {"type": "context", "elements": [
                {"type": "mrkdwn", "text": f"*Author:* `{author}`"},
                {"type": "mrkdwn", "text": f"*Posted:* {post_time}"},
                {"type": "mrkdwn", "text": f"*Source:* <{item_url}|View Source>" if item_url else f"*Source:* {source_name}"}
            ]},
            {"type": "divider"},
            {"type": "context", "elements": [{"type": "mrkdwn", "text": "Sent from The-Eye-Of-Sauron"}]}
        ]}
        response = http_session.post(webhook_url, json=slack_payload, timeout=10, allow_redirects=False)
        response.raise_for_status()
        log_event_and_update_stats("slack_notification_sent", {"itemId": item.get('id'), "success": True}, user_key=g.user_key)
        return jsonify({"status": "success"})
    except requests.RequestException as e:
        logging.error(f"Error sending to Slack: {e}")
        log_event_and_update_stats("slack_notification_failed", {"itemId": item.get('id'), "success": False, "error": str(e)}, user_key=g.user_key)
        return jsonify({"error": f"Failed to send to Slack: {e}"}), 500
    except Exception as e:
        logging.error(f"An unexpected error occurred in send_to_slack: {e}")
        return jsonify({"error": "An unexpected server error occurred."}), 500


@app.route('/preview-api-source', methods=['POST'])
@require_mstash_auth
def preview_api_source():
    data = request.get_json(silent=True) or {}
    api_url_template = data.get('apiUrl')
    if not api_url_template:
        return jsonify({"error": "Missing 'apiUrl'"}), 400
    api_url = str(api_url_template).replace("{PAGE}", "1")

    safe_ok, reason = is_safe_external_url(api_url)
    if not safe_ok:
        return jsonify({"error": f"Blocked URL: {reason}"}), 400

    try:
        response = safe_external_get(api_url, headers=build_request_headers(api_url), timeout=15)
        response.raise_for_status()

        try:
            return jsonify(response.json())
        except json.JSONDecodeError:
            return jsonify({"error": "Response was not valid JSON.", "raw_response": response.text[:4000]})

    except requests.exceptions.Timeout:
        return jsonify({"error": "Request timed out after 15 seconds."}), 504
    except requests.exceptions.HTTPError as e:
        error_body = e.response.text[:4000] if e.response is not None else ""
        status_code = e.response.status_code if e.response is not None else 502
        reason_str = e.response.reason if e.response is not None else "Upstream Error"
        return jsonify({"error": f"HTTP Error: {status_code} {reason_str}", "raw_response": error_body}), status_code
    except requests.exceptions.RequestException as e:
        return jsonify({"error": f"Failed to fetch data: {str(e)}"}), 400


@app.route('/analytics/daily-stats', methods=['GET'])
@require_mstash_auth
def get_daily_stats():
    if daily_stats_collection is None:
        return jsonify({"use_local_storage": True})
    date_str = request.args.get('date', datetime.now(timezone.utc).strftime('%Y-%m-%d'))
    stat_doc_id = f"{g.user_key}:{date_str}"
    try:
        final_stats = {
            '_id': date_str, 'date': date_str, 'totalScansStarted': 0, 'totalItemsMatched': 0, 'totalSummariesGenerated': 0,
            'scansBySource': {}, 'matchesByLabel': {}, 'matchesBySourceLabel': {}, 'hourlyActivity': {str(h): 0 for h in range(24)}
        }
        stats_from_db = daily_stats_collection.find_one({'_id': stat_doc_id})
        if stats_from_db:
            final_stats.update({k: stats_from_db.get(k, v) for k, v in final_stats.items()})
            final_stats['_id'] = date_str
            if 'hourlyActivity' in stats_from_db and isinstance(stats_from_db['hourlyActivity'], dict):
                final_stats['hourlyActivity'].update(stats_from_db['hourlyActivity'])
        return jsonify(final_stats)
    except Exception as e:
        logging.error(f"Failed to fetch daily stats: {e}")
        return jsonify({"error": "An error occurred while fetching analytics data."}), 500


@app.route('/matches', methods=['GET'])
@require_mstash_auth
def get_matches():
    if content_collection is None:
        return jsonify({"error": "Database not configured. This feature is unavailable."}), 503

    try:
        page = max(request.args.get('page', 1, type=int), 1)
        per_page = min(max(request.args.get('per_page', 20, type=int), 1), 100)

        allowed_sort_fields = {'time', 'title', 'source_name', 'by', 'matched_label'}
        sort_by = request.args.get('sort_by', 'time', type=str)
        if sort_by not in allowed_sort_fields:
            sort_by = 'time'

        sort_order_str = request.args.get('sort_order', 'desc', type=str).lower()
        sort_direction = DESCENDING if sort_order_str == 'desc' else ASCENDING

        query_filter = {'text': {'$regex': r'\S'}}
        source_name_list = request.args.getlist('source_name')
        if source_name_list:
            query_filter['source_name'] = {'$in': source_name_list}

        search_query = request.args.get('query', type=str)
        if search_query:
            regex_pattern = re.compile(re.escape(search_query[:200]), re.IGNORECASE)
            query_filter['$or'] = [
                {'title': {'$regex': regex_pattern}},
                {'ai_summary': {'$regex': regex_pattern}},
                {'text': {'$regex': regex_pattern}}
            ]

        total_items = content_collection.count_documents(query_filter)
        if total_items == 0:
            return jsonify({
                "pagination": {"page": page, "per_page": per_page, "total_items": 0, "total_pages": 0},
                "data": []
            })

        total_pages = (total_items + per_page - 1) // per_page
        skip_items = (page - 1) * per_page

        cursor = (
            content_collection.find(query_filter, {'content_embedding': 0, 'owner_keys': 0})
            .sort(sort_by, sort_direction)
            .skip(skip_items)
            .limit(per_page)
        )

        results = []
        for doc in cursor:
            doc['id'] = str(doc.pop('_id'))
            if 'time' in doc and isinstance(doc.get('time'), datetime):
                dt_val = doc['time']
                if dt_val.tzinfo is None:
                    dt_val = dt_val.replace(tzinfo=timezone.utc)
                doc['time'] = dt_val.isoformat()
            results.append(doc)

        return jsonify({
            "pagination": {
                "page": page,
                "per_page": per_page,
                "total_items": total_items,
                "total_pages": total_pages
            },
            "data": results
        })

    except OperationFailure as e:
        logging.error(f"Error fetching matches from database: {e.details}")
        return jsonify({"error": f"A database error occurred: {e.details}"}), 500
    except Exception as e:
        logging.error(f"An unexpected error occurred in get_matches: {e}")
        return jsonify({"error": "An unexpected server error occurred."}), 500


def _initialize_seeds_and_indexes():
    global SEED_PATTERNS, SEED_SOURCES
    try:
        SEED_PATTERNS = json.loads(SEARCH_PATTERNS_JSON)
    except json.JSONDecodeError as e:
        logging.error(f"Invalid format for SEARCH_PATTERNS. Using empty list. Error: {e}")
        SEED_PATTERNS = []

    try:
        SEED_SOURCES = json.loads(DEFAULT_API_SOURCES)
    except json.JSONDecodeError as e:
        logging.error(f"Invalid format for DEFAULT_API_SOURCES. Using empty list. Error: {e}")
        SEED_SOURCES = []

    if mongo_client:
        try:
            if content_collection is not None:
                content_collection.create_index([("time", DESCENDING)])
                content_collection.create_index([("source_name", ASCENDING), ("time", DESCENDING)])
            if vault_collection is not None:
                vault_collection.create_index([("owner_key", ASCENDING), ("saved_at", DESCENDING)])
                vault_collection.create_index([("owner_key", ASCENDING), ("source_name", ASCENDING)])
                vault_collection.create_index([("owner_key", ASCENDING), ("matched_label", ASCENDING)])
        except Exception as e:
            logging.warning(f"Could not create standard sorting indexes: {e}")
        threading.Thread(target=create_hybrid_search_indexes, daemon=True).start()
        start_radar_scanner()


# Run initialization at module import so Gunicorn workers get seeds & background index checks too
_initialize_seeds_and_indexes()


if __name__ == '__main__':
    host = os.getenv('FLASK_HOST', '127.0.0.1')
    port = int(os.getenv('PORT', os.getenv('FLASK_PORT', 5001)))

    print("--- The-Eye-Of-Sauron (Generic API Scanner) ---")
    print(f"🚀 Starting server at http://{host}:{port}")
    print("👉 Open the URL in your browser to get started!")
    print("--------------------------------------------------")
    app.run(host=host, port=port, debug=False, threaded=True)
