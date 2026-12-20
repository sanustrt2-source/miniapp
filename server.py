# -*- coding: utf-8 -*-
"""TURBO RUNNER — сервер мини-приложения и облачного рейтинга.

Что делает сервер:
  * раздаёт файлы игры (index.html, game.js, vendor/three.min.js);
  * отдаёт облачную таблицу лидеров из Supabase (public.tap_scores);
  * принимает результаты игроков и сохраняет только лучший счёт;
  * хранит секретный ключ Supabase только у себя (в .env, не в браузере);
  * проверяет подпись Telegram initData, если в .env задан BOT_TOKEN.

Запуск:
    python server.py
Затем открыть http://127.0.0.1:8080 (хост и порт настраиваются в .env).
Стандартная библиотека Python, дополнительные пакеты не нужны.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
LEADERBOARD_LIMIT = 10
MAX_BODY_BYTES = 16 * 1024
MAX_INIT_DATA_AGE = 7 * 24 * 60 * 60  # 7 суток
CLOCK_SKEW = 5 * 60
SUPABASE_SELECT = "id,telegram_id,name,score,distance,coins,created_at,updated_at"

# Раздаём только эти файлы: .env, server.py, .git и supabase/ наружу не отдаются.
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/game.js": ("game.js", "text/javascript; charset=utf-8"),
    "/vendor/three.min.js": ("vendor/three.min.js", "text/javascript; charset=utf-8"),
}

CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
    "Access-Control-Max-Age": "600",
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-7s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("turbo-server")


def load_env(path: Path) -> None:
    """Простой парсер .env: KEY=VALUE, строки с # игнорируются.
    Уже заданные переменные окружения не перезаписываются."""
    if not path.is_file():
        return
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except OSError as exc:
        log.warning("Не удалось прочитать %s: %s", path.name, exc)
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value


load_env(BASE_DIR / ".env")

SUPABASE_URL = (os.environ.get("SUPABASE_URL") or "").strip().rstrip("/")
SUPABASE_KEY = (
    os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_KEY") or ""
).strip()
BOT_TOKEN = (os.environ.get("BOT_TOKEN") or "").strip()
HOST = (os.environ.get("HOST") or "127.0.0.1").strip()
try:
    PORT = int(os.environ.get("PORT") or "8080")
except ValueError:
    PORT = 8080


class ApiError(Exception):
    """Ошибка, которую можно безопасно показать клиенту."""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


# ------------------------------------------------------------------ Supabase
def supabase_request(method: str, path: str, payload=None) -> tuple[int, str]:
    if not SUPABASE_URL or not SUPABASE_KEY:
        raise ApiError(
            "Сервер не настроен: укажите SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY в .env",
            503,
        )
    data = None
    headers = {
        "apikey": SUPABASE_KEY,
        "Authorization": "Bearer " + SUPABASE_KEY,
        "Accept": "application/json",
    }
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        SUPABASE_URL + path, data=data, headers=headers, method=method
    )
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        return exc.code, body
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        log.error("Supabase %s %s: нет связи (%s)", method, path, exc)
        raise ApiError("Сервис рейтинга временно недоступен", 503) from exc


def fetch_leaderboard(limit: int = LEADERBOARD_LIMIT) -> list[dict]:
    query = urllib.parse.urlencode(
        {
            "select": SUPABASE_SELECT,
            "order": "score.desc,created_at.asc",
            "limit": str(limit),
        }
    )
    status, body = supabase_request("GET", "/rest/v1/tap_scores?" + query)
    if status != 200:
        log.error("Supabase GET tap_scores: status=%s body=%s", status, body[:300])
        raise ApiError("Сервис рейтинга временно недоступен", 502)
    try:
        rows = json.loads(body)
    except ValueError as exc:
        log.error("Supabase GET tap_scores: некорректный JSON")
        raise ApiError("Сервис рейтинга вернул некорректный ответ", 502) from exc
    if not isinstance(rows, list):
        raise ApiError("Сервис рейтинга вернул некорректный ответ", 502)
    return rows


def submit_score(
    telegram_id: int, name: str, score: int, distance: int, coins: int
) -> dict:
    status, body = supabase_request(
        "POST",
        "/rest/v1/rpc/submit_tap_score",
        {
            "p_telegram_id": telegram_id,
            "p_name": name,
            "p_score": score,
            "p_distance": distance,
            "p_coins": coins,
        },
    )
    if status not in (200, 201):
        log.error("Supabase RPC submit_tap_score: status=%s body=%s", status, body[:300])
        raise ApiError("Не удалось сохранить результат в облаке", 502)
    try:
        row = json.loads(body)
    except ValueError as exc:
        raise ApiError("Сервис рейтинга вернул некорректный ответ", 502) from exc
    if isinstance(row, list):
        row = row[0] if row else None
    if not isinstance(row, dict):
        raise ApiError("Сервис рейтинга вернул некорректный ответ", 502)
    return row


# ------------------------------------------------------------------ Telegram
def clean_text(value) -> str:
    if not isinstance(value, str):
        return ""
    value = "".join(ch for ch in value if ch >= " " and ch != "\x7f")
    return " ".join(value.split())


def parse_init_data_user(init_data: str) -> dict | None:
    """Достаёт user из initData. Если задан BOT_TOKEN — проверяет подпись и срок."""
    if not isinstance(init_data, str) or not init_data.strip():
        return None
    try:
        pairs = urllib.parse.parse_qsl(init_data, keep_blank_values=True)
    except ValueError:
        return None
    data = dict(pairs)
    raw_user = data.get("user")
    if not raw_user:
        return None
    try:
        user = json.loads(raw_user)
    except ValueError:
        return None
    if not isinstance(user, dict):
        return None

    if not BOT_TOKEN:
        # Режим разработки: подпись не проверяется (см. предупреждение при запуске).
        return user

    received_hash = data.get("hash", "")
    if not received_hash:
        return None
    check_pairs = sorted((k, v) for k, v in pairs if k != "hash")
    data_check_string = "\n".join(f"{k}={v}" for k, v in check_pairs)
    secret_key = hmac.new(
        b"WebAppData", BOT_TOKEN.encode("utf-8"), hashlib.sha256
    ).digest()
    calculated = hmac.new(
        secret_key, data_check_string.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(calculated, received_hash.lower()):
        return None

    try:
        auth_date = int(data.get("auth_date", ""))
    except ValueError:
        return None
    now = int(time.time())
    if auth_date > now + CLOCK_SKEW or now - auth_date > MAX_INIT_DATA_AGE:
        return None
    return user


def user_telegram_id(user: dict | None) -> int | None:
    if not isinstance(user, dict):
        return None
    raw = user.get("id")
    if isinstance(raw, bool):
        return None
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return None
    if value <= 0 or value > 9_007_199_254_740_991:
        return None
    return value


def telegram_display_name(user: dict) -> str:
    parts = [clean_text(user.get("first_name")), clean_text(user.get("last_name"))]
    name = " ".join(part for part in parts if part)
    if not name:
        name = clean_text(user.get("username"))
    return name or "Игрок"


# ------------------------------------------------------------------ helpers
def to_int(value, default=None):
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        if text and (text.isdigit() or (text[0] == "-" and text[1:].isdigit())):
            try:
                return int(text)
            except ValueError:
                return default
    return default


def public_board(rows: list[dict], me_id: int | None = None) -> list[dict]:
    """Превращает строки Supabase в публичный топ без telegram_id."""
    board: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        score = to_int(row.get("score"))
        if score is None or score <= 0:
            continue
        row_tid = to_int(row.get("telegram_id"))
        distance = to_int(row.get("distance"))
        coins = to_int(row.get("coins"))
        board.append(
            {
                "id": row.get("id"),
                "name": clean_text(row.get("name"))[:64] or "Игрок",
                "score": score,
                "distance": distance if distance is not None else 0,
                "coins": coins if coins is not None else 0,
                "is_me": bool(me_id is not None and row_tid == me_id),
            }
        )
        if len(board) >= LEADERBOARD_LIMIT:
            break
    return board


# ------------------------------------------------------------------ HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "TurboRunner/1.0"

    # ---------- ответы ----------
    def _send_bytes(self, status: int, data: bytes, content_type: str, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        if extra:
            for key, value in extra.items():
                self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _send_json(self, status: int, payload: dict):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        extra = {"Cache-Control": "no-store"}
        if self.path.startswith("/api/"):
            extra.update(CORS_HEADERS)
        self._send_bytes(status, data, "application/json; charset=utf-8", extra)

    def _send_error_json(self, status: int, message: str):
        self._send_json(status, {"ok": False, "error": message})

    def _serve_static(self, route: str) -> bool:
        entry = STATIC_FILES.get(route)
        if not entry:
            return False
        rel_path, content_type = entry
        try:
            data = (BASE_DIR / rel_path).read_bytes()
        except OSError:
            self._send_bytes(404, b"Not found", "text/plain; charset=utf-8")
            return True
        self._send_bytes(
            200, data, content_type, {"Cache-Control": "no-cache, must-revalidate"}
        )
        return True

    def _read_json_body(self) -> dict | None:
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            return None
        if length <= 0 or length > MAX_BODY_BYTES:
            return None
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None
        return payload if isinstance(payload, dict) else None

    # ---------- методы ----------
    def do_OPTIONS(self):
        if self.path.startswith("/api/"):
            self.send_response(204)
            for key, value in CORS_HEADERS.items():
                self.send_header(key, value)
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()

    def do_GET(self):
        route = urllib.parse.urlsplit(self.path).path
        if route == "/healthz":
            self._send_json(200, {"ok": True, "service": "turbo-runner"})
            return
        if self.path.startswith("/api/"):
            try:
                if route == "/api/leaderboard":
                    self._handle_leaderboard()
                elif route == "/api/score":
                    self._send_error_json(405, "Используйте POST для отправки результата")
                else:
                    self._send_error_json(404, "Неизвестный метод API")
            except ApiError as exc:
                self._send_error_json(exc.status, str(exc))
            except Exception:  # noqa: BLE001 — сервер не должен падать от одного запроса
                log.exception("Ошибка обработки GET %s", route)
                self._send_error_json(500, "Внутренняя ошибка сервера")
            return

        if route == "/favicon.ico":
            self._send_bytes(204, b"", "image/x-icon")
            return
        if self._serve_static(route):
            return
        self._send_bytes(404, b"Not found", "text/plain; charset=utf-8")

    def do_HEAD(self):
        route = urllib.parse.urlsplit(self.path).path
        if route == "/healthz":
            self._send_json(200, {"ok": True, "service": "turbo-runner"})
            return
        if route == "/favicon.ico":
            self._send_bytes(204, b"", "image/x-icon")
            return
        if not self._serve_static(route):
            self._send_bytes(404, b"Not found", "text/plain; charset=utf-8")

    def do_POST(self):
        route = urllib.parse.urlsplit(self.path).path
        if not self.path.startswith("/api/"):
            self._send_error_json(404, "Not found")
            return
        try:
            if route == "/api/score":
                self._handle_score()
            else:
                self._send_error_json(404, "Неизвестный метод API")
        except ApiError as exc:
            self._send_error_json(exc.status, str(exc))
        except Exception:  # noqa: BLE001
            log.exception("Ошибка обработки POST %s", route)
            self._send_error_json(500, "Внутренняя ошибка сервера")

    # ---------- API ----------
    def _handle_leaderboard(self):
        init_data = self.headers.get("X-Telegram-Init-Data") or ""
        me_id = user_telegram_id(parse_init_data_user(init_data))
        rows = fetch_leaderboard()
        board = public_board(rows, me_id)
        self._send_json(200, {"ok": True, "leaderboard": board})

    def _handle_score(self):
        payload = self._read_json_body()
        if payload is None:
            self._send_error_json(400, "Некорректный запрос")
            return
        init_data = payload.get("initData")
        if not isinstance(init_data, str) or not init_data.strip():
            self._send_error_json(
                401, "Игра запущена вне Telegram — облачный рейтинг доступен только из Telegram"
            )
            return
        user = parse_init_data_user(init_data)
        telegram_id = user_telegram_id(user)
        if telegram_id is None:
            self._send_error_json(
                401, "Не удалось подтвердить данные Telegram — переоткройте мини-приложение"
            )
            return

        score = to_int(payload.get("score"))
        distance = to_int(payload.get("distance"), 0)
        coins = to_int(payload.get("coins"), 0)
        if score is None or score <= 0 or score > 1_000_000_000:
            self._send_error_json(400, "Некорректный счёт")
            return
        if distance is None or distance < 0 or distance > 100_000_000:
            self._send_error_json(400, "Некорректная дистанция")
            return
        if coins is None or coins < 0 or coins > 10_000_000:
            self._send_error_json(400, "Некорректное число монет")
            return

        name = clean_text(payload.get("name"))[:64].strip() or telegram_display_name(user)
        row = submit_score(telegram_id, name, score, distance, coins)

        rows = fetch_leaderboard()
        board = public_board(rows, telegram_id)
        rank = None
        for index, item in enumerate(board):
            if item["is_me"]:
                rank = index + 1
                break
        best = to_int(row.get("score"), score)
        self._send_json(
            200,
            {
                "ok": True,
                "leaderboard": board,
                "me": {
                    "rank": rank,
                    "in_top": rank is not None,
                    "best": best if best is not None else score,
                },
            },
        )

    # ---------- логи ----------
    def log_message(self, fmt, *args):
        log.info("%s %s", self.address_string(), fmt % args)


def main() -> None:
    if not SUPABASE_URL or not SUPABASE_KEY:
        log.error(
            "Нет SUPABASE_URL или SUPABASE_SERVICE_ROLE_KEY. "
            "Скопируйте .env.example в .env и заполните значения."
        )
        sys.exit(1)
    if not BOT_TOKEN:
        log.warning(
            "BOT_TOKEN не задан: подпись Telegram initData НЕ проверяется "
            "(режим разработки). Перед публикацией добавьте BOT_TOKEN в .env."
        )
    try:
        httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        log.error("Не удалось занять %s:%s — %s", HOST, PORT, exc)
        sys.exit(1)
    httpd.daemon_threads = True
    shown_host = "127.0.0.1" if HOST in ("0.0.0.0", "::") else HOST
    log.info("TURBO RUNNER server: http://%s:%s", shown_host, PORT)
    log.info("Supabase: %s", SUPABASE_URL)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        log.info("Сервер остановлен")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
