from __future__ import annotations

from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
import json
import os.path
import re
import sqlite3
import sys
from typing import Optional
import requests
import audio

# Codexa: allow the supervising desktop app to point these at a chosen store
# location + REST port (so it can pick a free port and avoid collisions). Falls
# back to the upstream defaults when the env vars are unset.
MESSAGES_DB_PATH = os.environ.get(
    "WHATSAPP_MESSAGES_DB",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'whatsapp-bridge', 'store', 'messages.db'),
)
WHATSAPP_API_BASE_URL = os.environ.get("WHATSAPP_API_BASE_URL", "http://localhost:8080/api")

# Every bridge request carries a timeout (60s, matching the download timeouts
# elsewhere in the stack): without one, a wedged bridge hangs the MCP call
# forever instead of failing.
REQUEST_TIMEOUT_S = 60
SQLITE_TIMEOUT_S = 10.0
MAX_PAGE_LIMIT = 200
MAX_CONTEXT_WINDOW = 50

_HTTP_SESSION = requests.Session()
_GO_MONOTONIC_RE = re.compile(r"\s+m=[+-]?\d+(?:\.\d+)?$")
_NAMED_TZ_RE = re.compile(r"\s+[A-Z]{2,5}$")
_TZ_OFFSET_RE = re.compile(r"\s+([+-]\d{2})(\d{2})$")
_FRAC_SEC_RE = re.compile(r"\.(\d+)")


def _log_err(message: str) -> None:
    """Log exclusively to stderr so stdio JSON-RPC framing on stdout is never corrupted."""
    print(f"[whatsapp-mcp] {message}", file=sys.stderr, flush=True)


def _bridge_headers() -> dict[str, str]:
    token = os.environ.get("WA_BRIDGE_TOKEN", "").strip()
    if token:
        return {"Authorization": f"Bearer {token}"}
    return {}


def _connect_db() -> sqlite3.Connection:
    conn = sqlite3.connect(MESSAGES_DB_PATH, timeout=SQLITE_TIMEOUT_S)
    conn.execute("PRAGMA busy_timeout = 10000")
    return conn


def _clamp_pagination(limit: int, page: int, max_limit: int = MAX_PAGE_LIMIT) -> tuple[int, int]:
    try:
        lim = int(limit)
    except (TypeError, ValueError):
        lim = 20
    try:
        pg = int(page)
    except (TypeError, ValueError):
        pg = 0
    lim = max(1, min(lim, max_limit))
    pg = max(0, pg)
    return lim, pg


def _clamp_context_count(value: int) -> int:
    try:
        v = int(value)
    except (TypeError, ValueError):
        v = 1
    return max(0, min(v, MAX_CONTEXT_WINDOW))


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _parse_timestamp(raw: object) -> Optional[datetime]:
    """Resiliently parse SQLite / Go time.Time / ISO-8601 timestamps."""
    if raw is None:
        return None
    if isinstance(raw, datetime):
        return raw
    if isinstance(raw, (int, float)):
        ts = float(raw)
        if ts > 1e12:
            ts /= 1000.0
        try:
            return datetime.fromtimestamp(ts)
        except (OSError, OverflowError, ValueError):
            return None
    s = str(raw).strip()
    if not s:
        return None
    # Strip Go monotonic clock suffix, e.g. "2025-04-01 12:00:00.123456 +0000 UTC m=+12.34"
    s = _GO_MONOTONIC_RE.sub("", s).strip()
    # Strip trailing timezone abbreviation like " UTC"
    s = _NAMED_TZ_RE.sub("", s).strip()
    # Convert " +0000" / " -0530" to "+00:00" / "-05:30"
    s = _TZ_OFFSET_RE.sub(r"\1:\2", s)
    if s.endswith("Z") or s.endswith("z"):
        s = s[:-1] + "+00:00"
    # Normalize fractional seconds to at most 6 digits for older Python fromisoformat()
    def _norm_frac(match: re.Match[str]) -> str:
        digits = match.group(1)
        if len(digits) > 6:
            return "." + digits[:6]
        return "." + digits.ljust(6, "0")
    s = _FRAC_SEC_RE.sub(_norm_frac, s, count=1)
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
            try:
                return datetime.strptime(s[:19], fmt)
            except ValueError:
                continue
        return None


def _parse_timestamp_or_epoch(raw: object) -> datetime:
    parsed = _parse_timestamp(raw)
    return parsed if parsed is not None else datetime.fromtimestamp(0)


@dataclass
class Message:
    timestamp: datetime
    sender: str
    content: str
    is_from_me: bool
    chat_jid: str
    id: str
    chat_name: Optional[str] = None
    media_type: Optional[str] = None


@dataclass
class Chat:
    jid: str
    name: Optional[str]
    last_message_time: Optional[datetime]
    last_message: Optional[str] = None
    last_sender: Optional[str] = None
    last_is_from_me: Optional[bool] = None

    @property
    def is_group(self) -> bool:
        """Determine if chat is a group based on JID pattern."""
        return self.jid.endswith("@g.us")


@dataclass
class Contact:
    phone_number: str
    name: Optional[str]
    jid: str


@dataclass
class MessageContext:
    message: Message
    before: list[Message]
    after: list[Message]


def _lookup_sender_name(
    cursor: sqlite3.Cursor,
    sender_jid: str,
    sender_cache: Optional[dict[str, str]] = None,
) -> str:
    if sender_cache is not None and sender_jid in sender_cache:
        return sender_cache[sender_jid]

    cursor.execute(
        """
        SELECT name
        FROM chats
        WHERE jid = ?
        LIMIT 1
        """,
        (sender_jid,),
    )
    result = cursor.fetchone()

    if not result:
        phone_part = sender_jid.split('@')[0] if '@' in sender_jid else sender_jid
        escaped = _escape_like(phone_part)
        cursor.execute(
            """
            SELECT name
            FROM chats
            WHERE jid LIKE ? ESCAPE '\\'
            LIMIT 1
            """,
            (f"%{escaped}%",),
        )
        result = cursor.fetchone()

    resolved = result[0] if (result and result[0]) else sender_jid
    if sender_cache is not None:
        sender_cache[sender_jid] = resolved
    return resolved


def get_sender_name(
    sender_jid: str,
    conn: Optional[sqlite3.Connection] = None,
    sender_cache: Optional[dict[str, str]] = None,
) -> str:
    if sender_cache is not None and sender_jid in sender_cache:
        return sender_cache[sender_jid]
    try:
        if conn is not None:
            return _lookup_sender_name(conn.cursor(), sender_jid, sender_cache)
        with closing(_connect_db()) as owned_conn:
            return _lookup_sender_name(owned_conn.cursor(), sender_jid, sender_cache)
    except sqlite3.Error as e:
        _log_err(f"Database error while getting sender name: {e}")
        return sender_jid


def format_message(
    message: Message,
    show_chat_info: bool = True,
    conn: Optional[sqlite3.Connection] = None,
    sender_cache: Optional[dict[str, str]] = None,
) -> str:
    """Format a single message as a readable string."""
    output = ""

    if show_chat_info and message.chat_name:
        output += f"[{message.timestamp:%Y-%m-%d %H:%M:%S}] Chat: {message.chat_name} "
    else:
        output += f"[{message.timestamp:%Y-%m-%d %H:%M:%S}] "

    content_prefix = ""
    if hasattr(message, 'media_type') and message.media_type:
        content_prefix = f"[{message.media_type} - Message ID: {message.id} - Chat JID: {message.chat_jid}] "

    try:
        sender_name = get_sender_name(message.sender, conn=conn, sender_cache=sender_cache) if not message.is_from_me else "Me"
        output += f"From: {sender_name}: {content_prefix}{message.content}\n"
    except Exception as e:
        _log_err(f"Error formatting message: {e}")
    return output


def format_messages_list(
    messages: list[Message],
    show_chat_info: bool = True,
    conn: Optional[sqlite3.Connection] = None,
    sender_cache: Optional[dict[str, str]] = None,
) -> str:
    if not messages:
        return "No messages to display."

    cache = sender_cache if sender_cache is not None else {}
    if conn is not None:
        return "".join(format_message(message, show_chat_info, conn=conn, sender_cache=cache) for message in messages)

    try:
        with closing(_connect_db()) as shared_conn:
            return "".join(
                format_message(message, show_chat_info, conn=shared_conn, sender_cache=cache)
                for message in messages
            )
    except sqlite3.Error as e:
        _log_err(f"Database error while formatting messages: {e}")
        return "".join(format_message(message, show_chat_info, conn=None, sender_cache=cache) for message in messages)


def list_messages(
    after: Optional[str] = None,
    before: Optional[str] = None,
    sender_phone_number: Optional[str] = None,
    chat_jid: Optional[str] = None,
    query: Optional[str] = None,
    limit: int = 20,
    page: int = 0,
    include_context: bool = True,
    context_before: int = 1,
    context_after: int = 1,
) -> str:
    """Get messages matching the specified criteria with optional context."""
    safe_limit, safe_page = _clamp_pagination(limit, page)
    safe_ctx_before = _clamp_context_count(context_before)
    safe_ctx_after = _clamp_context_count(context_after)

    try:
        with closing(_connect_db()) as conn:
            cursor = conn.cursor()

            query_parts = [
                "SELECT messages.timestamp, messages.sender, chats.name, messages.content, messages.is_from_me, chats.jid, messages.id, messages.media_type FROM messages",
                "JOIN chats ON messages.chat_jid = chats.jid",
            ]
            where_clauses: list[str] = []
            params: list[object] = []

            if after:
                parsed_after = _parse_timestamp(after)
                if parsed_after is None:
                    raise ValueError(f"Invalid date format for 'after': {after}. Please use ISO-8601 format.")
                where_clauses.append("messages.timestamp > ?")
                params.append(parsed_after.isoformat())

            if before:
                parsed_before = _parse_timestamp(before)
                if parsed_before is None:
                    raise ValueError(f"Invalid date format for 'before': {before}. Please use ISO-8601 format.")
                where_clauses.append("messages.timestamp < ?")
                params.append(parsed_before.isoformat())

            if sender_phone_number:
                where_clauses.append("messages.sender = ?")
                params.append(sender_phone_number)

            if chat_jid:
                where_clauses.append("messages.chat_jid = ?")
                params.append(chat_jid)

            if query:
                where_clauses.append("LOWER(messages.content) LIKE LOWER(?) ESCAPE '\\'")
                params.append(f"%{_escape_like(query)}%")

            if where_clauses:
                query_parts.append("WHERE " + " AND ".join(where_clauses))

            offset = safe_page * safe_limit
            query_parts.append("ORDER BY messages.timestamp DESC")
            query_parts.append("LIMIT ? OFFSET ?")
            params.extend([safe_limit, offset])

            cursor.execute(" ".join(query_parts), tuple(params))
            messages = cursor.fetchall()

            result: list[Message] = []
            for msg in messages:
                result.append(
                    Message(
                        timestamp=_parse_timestamp_or_epoch(msg[0]),
                        sender=msg[1] or "",
                        chat_name=msg[2],
                        content=msg[3] or "",
                        is_from_me=bool(msg[4]),
                        chat_jid=msg[5] or "",
                        id=msg[6] or "",
                        media_type=msg[7],
                    )
                )

            sender_cache: dict[str, str] = {}
            if include_context and result:
                messages_with_context: list[Message] = []
                for msg in result:
                    context = get_message_context(msg.id, safe_ctx_before, safe_ctx_after, conn=conn)
                    messages_with_context.extend(context.before)
                    messages_with_context.append(context.message)
                    messages_with_context.extend(context.after)
                return format_messages_list(
                    messages_with_context,
                    show_chat_info=True,
                    conn=conn,
                    sender_cache=sender_cache,
                )

            return format_messages_list(result, show_chat_info=True, conn=conn, sender_cache=sender_cache)

    except sqlite3.Error as e:
        _log_err(f"Database error in list_messages: {e}")
        return ""


def _get_message_context_with_conn(
    conn: sqlite3.Connection,
    message_id: str,
    before: int,
    after: int,
) -> MessageContext:
    safe_before = _clamp_context_count(before)
    safe_after = _clamp_context_count(after)
    cursor = conn.cursor()

    cursor.execute(
        """
        SELECT messages.timestamp, messages.sender, chats.name, messages.content, messages.is_from_me, chats.jid, messages.id, messages.chat_jid, messages.media_type
        FROM messages
        JOIN chats ON messages.chat_jid = chats.jid
        WHERE messages.id = ?
        """,
        (message_id,),
    )
    msg_data = cursor.fetchone()

    if not msg_data:
        raise ValueError(f"Message with ID {message_id} not found")

    target_message = Message(
        timestamp=_parse_timestamp_or_epoch(msg_data[0]),
        sender=msg_data[1] or "",
        chat_name=msg_data[2],
        content=msg_data[3] or "",
        is_from_me=bool(msg_data[4]),
        chat_jid=msg_data[5] or "",
        id=msg_data[6] or "",
        media_type=msg_data[8],
    )

    before_messages: list[Message] = []
    if safe_before > 0:
        cursor.execute(
            """
            SELECT messages.timestamp, messages.sender, chats.name, messages.content, messages.is_from_me, chats.jid, messages.id, messages.media_type
            FROM messages
            JOIN chats ON messages.chat_jid = chats.jid
            WHERE messages.chat_jid = ? AND messages.timestamp < ?
            ORDER BY messages.timestamp DESC
            LIMIT ?
            """,
            (msg_data[7], msg_data[0], safe_before),
        )
        for msg in cursor.fetchall():
            before_messages.append(
                Message(
                    timestamp=_parse_timestamp_or_epoch(msg[0]),
                    sender=msg[1] or "",
                    chat_name=msg[2],
                    content=msg[3] or "",
                    is_from_me=bool(msg[4]),
                    chat_jid=msg[5] or "",
                    id=msg[6] or "",
                    media_type=msg[7],
                )
            )

    after_messages: list[Message] = []
    if safe_after > 0:
        cursor.execute(
            """
            SELECT messages.timestamp, messages.sender, chats.name, messages.content, messages.is_from_me, chats.jid, messages.id, messages.media_type
            FROM messages
            JOIN chats ON messages.chat_jid = chats.jid
            WHERE messages.chat_jid = ? AND messages.timestamp > ?
            ORDER BY messages.timestamp ASC
            LIMIT ?
            """,
            (msg_data[7], msg_data[0], safe_after),
        )
        for msg in cursor.fetchall():
            after_messages.append(
                Message(
                    timestamp=_parse_timestamp_or_epoch(msg[0]),
                    sender=msg[1] or "",
                    chat_name=msg[2],
                    content=msg[3] or "",
                    is_from_me=bool(msg[4]),
                    chat_jid=msg[5] or "",
                    id=msg[6] or "",
                    media_type=msg[7],
                )
            )

    return MessageContext(
        message=target_message,
        before=before_messages,
        after=after_messages,
    )


def get_message_context(
    message_id: str,
    before: int = 5,
    after: int = 5,
    conn: Optional[sqlite3.Connection] = None,
) -> MessageContext:
    """Get context around a specific message."""
    try:
        if conn is not None:
            return _get_message_context_with_conn(conn, message_id, before, after)
        with closing(_connect_db()) as owned_conn:
            return _get_message_context_with_conn(owned_conn, message_id, before, after)
    except sqlite3.Error as e:
        _log_err(f"Database error in get_message_context: {e}")
        raise


def list_chats(
    query: Optional[str] = None,
    limit: int = 20,
    page: int = 0,
    include_last_message: bool = True,
    sort_by: str = "last_active",
) -> list[Chat]:
    """Get chats matching the specified criteria."""
    safe_limit, safe_page = _clamp_pagination(limit, page)
    try:
        with closing(_connect_db()) as conn:
            cursor = conn.cursor()

            if include_last_message:
                query_parts = [
                    """
                    SELECT
                        chats.jid,
                        chats.name,
                        chats.last_message_time,
                        messages.content as last_message,
                        messages.sender as last_sender,
                        messages.is_from_me as last_is_from_me
                    FROM chats
                    LEFT JOIN messages ON chats.jid = messages.chat_jid
                        AND chats.last_message_time = messages.timestamp
                    """
                ]
            else:
                query_parts = [
                    """
                    SELECT
                        chats.jid,
                        chats.name,
                        chats.last_message_time,
                        NULL as last_message,
                        NULL as last_sender,
                        NULL as last_is_from_me
                    FROM chats
                    """
                ]

            where_clauses: list[str] = []
            params: list[object] = []

            if query:
                escaped = f"%{_escape_like(query)}%"
                where_clauses.append("(LOWER(chats.name) LIKE LOWER(?) ESCAPE '\\' OR chats.jid LIKE ? ESCAPE '\\')")
                params.extend([escaped, escaped])

            if where_clauses:
                query_parts.append("WHERE " + " AND ".join(where_clauses))

            order_by = "chats.last_message_time DESC" if sort_by == "last_active" else "chats.name"
            query_parts.append(f"ORDER BY {order_by}")

            offset = safe_page * safe_limit
            query_parts.append("LIMIT ? OFFSET ?")
            params.extend([safe_limit, offset])

            cursor.execute(" ".join(query_parts), tuple(params))
            chats = cursor.fetchall()

            result: list[Chat] = []
            for chat_data in chats:
                result.append(
                    Chat(
                        jid=chat_data[0],
                        name=chat_data[1],
                        last_message_time=_parse_timestamp(chat_data[2]),
                        last_message=chat_data[3],
                        last_sender=chat_data[4],
                        last_is_from_me=chat_data[5],
                    )
                )
            return result

    except sqlite3.Error as e:
        _log_err(f"Database error in list_chats: {e}")
        return []


def search_contacts(query: str) -> list[Contact]:
    """Search contacts by name or phone number."""
    try:
        with closing(_connect_db()) as conn:
            cursor = conn.cursor()
            search_pattern = f"%{_escape_like(query)}%"

            cursor.execute(
                """
                SELECT DISTINCT
                    jid,
                    name
                FROM chats
                WHERE
                    (LOWER(name) LIKE LOWER(?) ESCAPE '\\' OR LOWER(jid) LIKE LOWER(?) ESCAPE '\\')
                    AND jid NOT LIKE '%@g.us'
                ORDER BY name, jid
                LIMIT 50
                """,
                (search_pattern, search_pattern),
            )

            contacts = cursor.fetchall()
            result: list[Contact] = []
            for contact_data in contacts:
                result.append(
                    Contact(
                        phone_number=contact_data[0].split('@')[0],
                        name=contact_data[1],
                        jid=contact_data[0],
                    )
                )
            return result

    except sqlite3.Error as e:
        _log_err(f"Database error in search_contacts: {e}")
        return []


def get_contact_chats(jid: str, limit: int = 20, page: int = 0) -> list[Chat]:
    """Get all chats involving the contact."""
    safe_limit, safe_page = _clamp_pagination(limit, page)
    try:
        with closing(_connect_db()) as conn:
            cursor = conn.cursor()

            cursor.execute(
                """
                SELECT DISTINCT
                    c.jid,
                    c.name,
                    c.last_message_time,
                    m.content as last_message,
                    m.sender as last_sender,
                    m.is_from_me as last_is_from_me
                FROM chats c
                JOIN messages m ON c.jid = m.chat_jid
                WHERE m.sender = ? OR c.jid = ?
                ORDER BY c.last_message_time DESC
                LIMIT ? OFFSET ?
                """,
                (jid, jid, safe_limit, safe_page * safe_limit),
            )

            chats = cursor.fetchall()
            result: list[Chat] = []
            for chat_data in chats:
                result.append(
                    Chat(
                        jid=chat_data[0],
                        name=chat_data[1],
                        last_message_time=_parse_timestamp(chat_data[2]),
                        last_message=chat_data[3],
                        last_sender=chat_data[4],
                        last_is_from_me=chat_data[5],
                    )
                )
            return result

    except sqlite3.Error as e:
        _log_err(f"Database error in get_contact_chats: {e}")
        return []


def get_last_interaction(jid: str) -> Optional[str]:
    """Get most recent message involving the contact."""
    try:
        with closing(_connect_db()) as conn:
            cursor = conn.cursor()

            cursor.execute(
                """
                SELECT
                    m.timestamp,
                    m.sender,
                    c.name,
                    m.content,
                    m.is_from_me,
                    c.jid,
                    m.id,
                    m.media_type
                FROM messages m
                JOIN chats c ON m.chat_jid = c.jid
                WHERE m.sender = ? OR c.jid = ?
                ORDER BY m.timestamp DESC
                LIMIT 1
                """,
                (jid, jid),
            )

            msg_data = cursor.fetchone()
            if not msg_data:
                return None

            message = Message(
                timestamp=_parse_timestamp_or_epoch(msg_data[0]),
                sender=msg_data[1] or "",
                chat_name=msg_data[2],
                content=msg_data[3] or "",
                is_from_me=bool(msg_data[4]),
                chat_jid=msg_data[5] or "",
                id=msg_data[6] or "",
                media_type=msg_data[7],
            )
            return format_message(message, conn=conn)

    except sqlite3.Error as e:
        _log_err(f"Database error in get_last_interaction: {e}")
        return None


def get_chat(chat_jid: str, include_last_message: bool = True) -> Optional[Chat]:
    """Get chat metadata by JID."""
    try:
        with closing(_connect_db()) as conn:
            cursor = conn.cursor()

            if include_last_message:
                query = """
                    SELECT
                        c.jid,
                        c.name,
                        c.last_message_time,
                        m.content as last_message,
                        m.sender as last_sender,
                        m.is_from_me as last_is_from_me
                    FROM chats c
                    LEFT JOIN messages m ON c.jid = m.chat_jid
                        AND c.last_message_time = m.timestamp
                    WHERE c.jid = ?
                """
            else:
                query = """
                    SELECT
                        c.jid,
                        c.name,
                        c.last_message_time,
                        NULL as last_message,
                        NULL as last_sender,
                        NULL as last_is_from_me
                    FROM chats c
                    WHERE c.jid = ?
                """

            cursor.execute(query, (chat_jid,))
            chat_data = cursor.fetchone()
            if not chat_data:
                return None

            return Chat(
                jid=chat_data[0],
                name=chat_data[1],
                last_message_time=_parse_timestamp(chat_data[2]),
                last_message=chat_data[3],
                last_sender=chat_data[4],
                last_is_from_me=chat_data[5],
            )

    except sqlite3.Error as e:
        _log_err(f"Database error in get_chat: {e}")
        return None


def get_direct_chat_by_contact(sender_phone_number: str) -> Optional[Chat]:
    """Get chat metadata by sender phone number."""
    try:
        with closing(_connect_db()) as conn:
            cursor = conn.cursor()

            cursor.execute(
                """
                SELECT
                    c.jid,
                    c.name,
                    c.last_message_time,
                    m.content as last_message,
                    m.sender as last_sender,
                    m.is_from_me as last_is_from_me
                FROM chats c
                LEFT JOIN messages m ON c.jid = m.chat_jid
                    AND c.last_message_time = m.timestamp
                WHERE c.jid LIKE ? ESCAPE '\\' AND c.jid NOT LIKE '%@g.us'
                LIMIT 1
                """,
                (f"%{_escape_like(sender_phone_number)}%",),
            )

            chat_data = cursor.fetchone()
            if not chat_data:
                return None

            return Chat(
                jid=chat_data[0],
                name=chat_data[1],
                last_message_time=_parse_timestamp(chat_data[2]),
                last_message=chat_data[3],
                last_sender=chat_data[4],
                last_is_from_me=chat_data[5],
            )

    except sqlite3.Error as e:
        _log_err(f"Database error in get_direct_chat_by_contact: {e}")
        return None


def send_message(recipient: str, message: str) -> tuple[bool, str]:
    response = None
    try:
        if not recipient:
            return False, "Recipient must be provided"

        url = f"{WHATSAPP_API_BASE_URL}/send"
        payload = {
            "recipient": recipient,
            "message": message,
        }

        response = _HTTP_SESSION.post(
            url,
            json=payload,
            headers=_bridge_headers(),
            timeout=REQUEST_TIMEOUT_S,
        )

        if response.status_code == 200:
            result = response.json()
            return bool(result.get("success", False)), str(result.get("message", "Unknown response"))
        return False, f"Error: HTTP {response.status_code} - {response.text}"

    except requests.RequestException as e:
        return False, f"Request error: {str(e)}"
    except json.JSONDecodeError:
        text = response.text if response is not None else ""
        return False, f"Error parsing response: {text}"
    except Exception as e:
        return False, f"Unexpected error: {str(e)}"


def send_file(recipient: str, media_path: str) -> tuple[bool, str]:
    response = None
    try:
        if not recipient:
            return False, "Recipient must be provided"

        if not media_path:
            return False, "Media path must be provided"

        if not os.path.isfile(media_path):
            return False, f"Media file not found: {media_path}"

        url = f"{WHATSAPP_API_BASE_URL}/send"
        payload = {
            "recipient": recipient,
            "media_path": media_path,
        }

        response = _HTTP_SESSION.post(
            url,
            json=payload,
            headers=_bridge_headers(),
            timeout=REQUEST_TIMEOUT_S,
        )

        if response.status_code == 200:
            result = response.json()
            return bool(result.get("success", False)), str(result.get("message", "Unknown response"))
        return False, f"Error: HTTP {response.status_code} - {response.text}"

    except requests.RequestException as e:
        return False, f"Request error: {str(e)}"
    except json.JSONDecodeError:
        text = response.text if response is not None else ""
        return False, f"Error parsing response: {text}"
    except Exception as e:
        return False, f"Unexpected error: {str(e)}"


def send_audio_message(recipient: str, media_path: str) -> tuple[bool, str]:
    response = None
    temp_converted: Optional[str] = None
    try:
        if not recipient:
            return False, "Recipient must be provided"

        if not media_path:
            return False, "Media path must be provided"

        if not os.path.isfile(media_path):
            return False, f"Media file not found: {media_path}"

        if not media_path.endswith(".ogg"):
            try:
                temp_converted = audio.convert_to_opus_ogg_temp(media_path)
                media_path = temp_converted
            except Exception as e:
                return False, f"Error converting audio to opus ogg: {str(e)}"

        url = f"{WHATSAPP_API_BASE_URL}/send"
        payload = {
            "recipient": recipient,
            "media_path": media_path,
        }

        response = _HTTP_SESSION.post(
            url,
            json=payload,
            headers=_bridge_headers(),
            timeout=REQUEST_TIMEOUT_S,
        )

        if response.status_code == 200:
            result = response.json()
            return bool(result.get("success", False)), str(result.get("message", "Unknown response"))
        return False, f"Error: HTTP {response.status_code} - {response.text}"

    except requests.RequestException as e:
        return False, f"Request error: {str(e)}"
    except json.JSONDecodeError:
        text = response.text if response is not None else ""
        return False, f"Error parsing response: {text}"
    except Exception as e:
        return False, f"Unexpected error: {str(e)}"
    finally:
        if temp_converted:
            audio.cleanup_temp_file(temp_converted)


def download_media(message_id: str, chat_jid: str) -> Optional[str]:
    """Download media from a message and return the local file path."""
    response = None
    try:
        url = f"{WHATSAPP_API_BASE_URL}/download"
        payload = {
            "message_id": message_id,
            "chat_jid": chat_jid,
        }

        response = _HTTP_SESSION.post(
            url,
            json=payload,
            headers=_bridge_headers(),
            timeout=REQUEST_TIMEOUT_S,
        )

        if response.status_code == 200:
            result = response.json()
            if result.get("success", False):
                path = result.get("path")
                _log_err(f"Media downloaded successfully: {path}")
                return path
            _log_err(f"Download failed: {result.get('message', 'Unknown error')}")
            return None
        _log_err(f"Error: HTTP {response.status_code} - {response.text}")
        return None

    except requests.RequestException as e:
        _log_err(f"Request error: {str(e)}")
        return None
    except json.JSONDecodeError:
        text = response.text if response is not None else ""
        _log_err(f"Error parsing response: {text}")
        return None
    except Exception as e:
        _log_err(f"Unexpected error: {str(e)}")
        return None
