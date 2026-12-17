package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"bytes"

	"go.mau.fi/whatsmeow"
	waProto "go.mau.fi/whatsmeow/binary/proto"
	waDeviceStore "go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

// ─────────────────────────────────────────────────────────────────────────────
// Codexa integration layer (additive to the upstream lharries/whatsapp-mcp
// bridge). The desktop app supervises this process and drives a REACTIVE
// workspace on top of it, so we surface a structured, line-oriented event
// protocol on stdout plus a few extra REST endpoints — WITHOUT removing or
// changing any of the MCP-facing behaviour (the Python server still reads the
// same SQLite store and posts to the same /api/send + /api/download).
//
//   • Every event is one JSON object on its own line, prefixed with the
//     sentinel "@@WA_EVT@@ " so the parent can pick our events out of
//     whatsmeow's own log chatter.
//   • The REST port is configurable via WA_REST_PORT (default 8080) so the
//     supervisor can pick a free port and avoid collisions.
// ─────────────────────────────────────────────────────────────────────────────

// evtMu serialises event writes so a concurrent emit can never interleave two
// Codexa: event-handler liveness. whatsmeow delivers events through our handler;
// a handler call that blocks (e.g. a network lookup on a wedged socket) stalls
// every later event while keepalives keep the socket looking alive. We track
// in-flight handler calls so the heartbeat can report how long the oldest has
// been busy, and the desktop supervisor can restart a wedged process.
var (
	inflightMu  sync.Mutex
	inflight    = map[int64]int64{}
	inflightSeq int64
	lastEventMs atomic.Int64
)

func handlerEnter() int64 {
	now := time.Now().UnixMilli()
	inflightMu.Lock()
	inflightSeq++
	token := inflightSeq
	inflight[token] = now
	inflightMu.Unlock()
	lastEventMs.Store(now)
	return token
}

func handlerExit(token int64) {
	inflightMu.Lock()
	delete(inflight, token)
	inflightMu.Unlock()
}

func handlerBusyMs() int64 {
	inflightMu.Lock()
	defer inflightMu.Unlock()
	var oldest int64
	for _, start := range inflight {
		if oldest == 0 || start < oldest {
			oldest = start
		}
	}
	if oldest == 0 {
		return 0
	}
	return time.Now().UnixMilli() - oldest
}

// emitConnection reports a whatsmeow connection transition to the desktop app.
// Before this, only Connected/LoggedOut were surfaced, so a dropped, replaced or
// failed connection left the app showing "connected" indefinitely.
func emitConnection(state string, detail string) {
	emitEvent(map[string]interface{}{"type": "connection", "state": state, "detail": detail})
}

// startHeartbeat emits a proof-of-life line every 20s for the whole process
// lifetime: the client's own view of the socket, auth, the last event time and
// how long the oldest in-flight event handler has been busy.
func startHeartbeat(ctx context.Context, client *whatsmeow.Client) {
	go func() {
		ticker := time.NewTicker(20 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				emitEvent(map[string]interface{}{
					"type":            "heartbeat",
					"connected":       client.IsConnected(),
					"logged_in":       client.IsLoggedIn(),
					"last_event_ms":   lastEventMs.Load(),
					"handler_busy_ms": handlerBusyMs(),
				})
			}
		}
	}()
}

// exitForRestart ends the process after the event line has flushed, so the
// desktop supervisor restarts it with backoff. Used where whatsmeow itself does
// NOT reconnect (stream replaced, connect failure): staying alive there means an
// idle process with a live REST port and a dead WhatsApp connection.
func exitForRestart(code int, why string) {
	fmt.Fprintf(os.Stderr, "exiting for supervised restart: %s\n", why)
	time.AfterFunc(750*time.Millisecond, func() { os.Exit(code) })
}

// JSON lines on stdout (each emit is a single newline-terminated Printf).
var evtMu sync.Mutex

// emitEvent writes one structured event line the supervising desktop app parses.
func emitEvent(payload map[string]interface{}) {
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	evtMu.Lock()
	fmt.Printf("@@WA_EVT@@ %s\n", string(b))
	evtMu.Unlock()
}

// codexaPort returns the REST port, honouring WA_REST_PORT (default 8080).
func codexaPort() int {
	if v := strings.TrimSpace(os.Getenv("WA_REST_PORT")); v != "" {
		if p, err := strconv.Atoi(v); err == nil && p > 0 && p <= 65535 {
			return p
		}
	}
	return 8080
}

// resolveStoreDir resolves the SQLite & media store directory from WA_STORE_DIR
// (falling back to "./store" when launched standalone).
func resolveStoreDir() string {
	if v := strings.TrimSpace(os.Getenv("WA_STORE_DIR")); v != "" {
		return filepath.Clean(v)
	}
	return "store"
}

// bridgeAuthToken returns the per-launch bearer secret supplied by the desktop supervisor.
func bridgeAuthToken() string {
	return strings.TrimSpace(os.Getenv("WA_BRIDGE_TOKEN"))
}

// allowedMediaRoots returns the directories from which /api/send is permitted to read media_path.
func allowedMediaRoots(storeDir string) []string {
	roots := []string{}
	if storeDir != "" {
		roots = append(roots, storeDir)
	}
	if staging := strings.TrimSpace(os.Getenv("WA_MEDIA_STAGING_DIR")); staging != "" {
		roots = append(roots, staging)
	}
	if extra := strings.TrimSpace(os.Getenv("WA_ALLOWED_MEDIA_DIRS")); extra != "" {
		for _, part := range filepath.SplitList(extra) {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				roots = append(roots, trimmed)
			}
		}
	}
	return roots
}

// isPathWithinRoot checks whether targetPath stays strictly inside rootDir (following symlinks when present).
func isPathWithinRoot(targetPath, rootDir string) bool {
	rootAbs, err := filepath.Abs(rootDir)
	if err != nil {
		return false
	}
	if realRoot, err := filepath.EvalSymlinks(rootAbs); err == nil {
		rootAbs = realRoot
	}
	targetAbs, err := filepath.Abs(targetPath)
	if err != nil {
		return false
	}
	if realTarget, err := filepath.EvalSymlinks(targetAbs); err == nil {
		targetAbs = realTarget
	} else {
		parent := filepath.Dir(targetAbs)
		if realParent, perr := filepath.EvalSymlinks(parent); perr == nil {
			targetAbs = filepath.Join(realParent, filepath.Base(targetAbs))
		}
	}
	rel, err := filepath.Rel(rootAbs, targetAbs)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// isAllowedMediaPath verifies that mediaPath is an existing regular file confined to an allowed staging root.
func isAllowedMediaPath(mediaPath, storeDir string) bool {
	if strings.TrimSpace(mediaPath) == "" {
		return false
	}
	absPath, err := filepath.Abs(mediaPath)
	if err != nil {
		return false
	}
	realPath, err := filepath.EvalSymlinks(absPath)
	if err != nil {
		return false
	}
	info, err := os.Stat(realPath)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	for _, root := range allowedMediaRoots(storeDir) {
		if isPathWithinRoot(realPath, root) {
			return true
		}
	}
	return false
}

// isAllowedLoopbackHost blocks DNS-rebinding Host headers on the local REST API.
func isAllowedLoopbackHost(host string, port int) bool {
	expectedIP := fmt.Sprintf("127.0.0.1:%d", port)
	expectedLocal := fmt.Sprintf("localhost:%d", port)
	expectedV6 := fmt.Sprintf("[::1]:%d", port)
	return strings.EqualFold(host, expectedIP) ||
		strings.EqualFold(host, expectedLocal) ||
		strings.EqualFold(host, expectedV6)
}

// extractMentions returns the JIDs the message @-mentions (native WhatsApp
// mention metadata), so the desktop app can honour a native @-mention of the
// linked account inside a group even when the text tag is absent.
func extractMentions(msg *waProto.Message) []string {
	if msg == nil {
		return []string{}
	}
	ext := msg.GetExtendedTextMessage()
	if ext == nil {
		return []string{}
	}
	ci := ext.GetContextInfo()
	if ci == nil {
		return []string{}
	}
	m := ci.GetMentionedJID()
	if m == nil {
		return []string{}
	}
	return m
}

// emitConnected publishes the linked account identity so the workspace can show
// "connected as <name>" and route the owner's own echoes correctly.
func emitConnected(client *whatsmeow.Client) {
	jid := ""
	if client.Store.ID != nil {
		jid = client.Store.ID.String()
	}
	// Codexa: the account's privacy id (LID). Groups in LID addressing mode
	// @-mention the account by LID, not by phone number, so the desktop app needs
	// both to recognise "the agent was mentioned".
	lid := ""
	if !client.Store.LID.IsEmpty() {
		lid = client.Store.LID.String()
	}
	emitEvent(map[string]interface{}{
		"type":      "connected",
		"jid":       jid,
		"lid":       lid,
		"push_name": client.Store.PushName,
	})
}

// Message represents a chat message for our client
type Message struct {
	ID           string
	Time         time.Time
	Sender       string
	Content      string
	IsFromMe     bool
	MediaType    string
	Filename     string
	QuotedID     string
	QuotedText   string
	QuotedSender string
	/** This message's current reactions (empty when none). */
	Reactions []Reaction
}

// Database handler for storing message history
type MessageStore struct {
	db *sql.DB
}

// Initialize message store
func NewMessageStore(storeDir string) (*MessageStore, error) {
	// Create directory for database if it doesn't exist (owner-only permissions)
	if err := os.MkdirAll(storeDir, 0700); err != nil {
		return nil, fmt.Errorf("failed to create store directory: %v", err)
	}

	// Open SQLite database for messages. WAL + a busy timeout let the desktop
	// app read this store concurrently (contact list + history backfill) without
	// blocking the bridge's writes or hitting "database is locked".
	dbPath := filepath.Join(storeDir, "messages.db")
	db, err := sql.Open("sqlite3", fmt.Sprintf("file:%s?_foreign_keys=on&_journal_mode=WAL&_busy_timeout=5000", dbPath))
	if err != nil {
		return nil, fmt.Errorf("failed to open message database: %v", err)
	}

	// Create tables if they don't exist
	_, err = db.Exec(`
		CREATE TABLE IF NOT EXISTS chats (
			jid TEXT PRIMARY KEY,
			name TEXT,
			last_message_time TIMESTAMP
		);

		CREATE TABLE IF NOT EXISTS messages (
			id TEXT,
			chat_jid TEXT,
			sender TEXT,
			content TEXT,
			timestamp TIMESTAMP,
			is_from_me BOOLEAN,
			media_type TEXT,
			filename TEXT,
			url TEXT,
			media_key BLOB,
			file_sha256 BLOB,
			file_enc_sha256 BLOB,
			file_length INTEGER,
			-- Codexa (quotes): the message this one replies to (WhatsApp
			-- "reply"), so a reloaded thread shows the quote above the reply.
			-- quoted_sender is the quoted message's sender JID (groups need it
			-- to name who was quoted). NULL/'' on old rows and non-replies.
			quoted_id TEXT,
			quoted_text TEXT,
			quoted_sender TEXT,
			PRIMARY KEY (id, chat_jid),
			FOREIGN KEY (chat_jid) REFERENCES chats(jid)
		);

		-- Codexa (reactions): one row per (message, reacting sender) — a
		-- sender switching emoji overwrites their row, removing it deletes
		-- the row, so the table always holds the CURRENT chips. The desktop
		-- aggregates per emoji at read time. PRIMARY KEY (message_id, sender):
		-- WhatsApp message ids are globally unique, so no chat is needed in
		-- the key; chat_jid is carried for chat-scoped reads/deletes.
		CREATE TABLE IF NOT EXISTS reactions (
			message_id TEXT,
			chat_jid TEXT,
			sender TEXT,
			emoji TEXT,
			timestamp INTEGER,
			PRIMARY KEY (message_id, sender)
		);
	`)
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("failed to create tables: %v", err)
	}

	// Codexa: `origin` records WHO produced a message this device sent through
	// /api/send — "agent" (the Codexa auto-reply agent acting for the owner) or
	// "owner" (the owner typing in the Codexa desktop app). NULL for everything
	// else: inbound messages, and messages the owner typed on his own phone. It is
	// the only durable signal that separates the owner's words from the agent's,
	// because WhatsApp itself marks both as `is_from_me`. Added idempotently — an
	// existing store already has the column and the ALTER simply errors out.
	if _, alterErr := db.Exec(`ALTER TABLE messages ADD COLUMN origin TEXT`); alterErr != nil &&
		!strings.Contains(strings.ToLower(alterErr.Error()), "duplicate column") {
		fmt.Fprintf(os.Stderr, "warning: could not add origin column: %v\n", alterErr)
	}

	// Codexa (quotes): same idempotent pattern as `origin` above — an existing
	// store already has the columns (fresh installs get them from the CREATE
	// TABLE) and the ALTER simply errors out. Old rows read NULL/'' for the
	// quote, so a pre-quotes store opens exactly as before.
	for _, col := range []string{"quoted_id TEXT", "quoted_text TEXT", "quoted_sender TEXT"} {
		if _, alterErr := db.Exec(fmt.Sprintf(`ALTER TABLE messages ADD COLUMN %s`, col)); alterErr != nil &&
			!strings.Contains(strings.ToLower(alterErr.Error()), "duplicate column") {
			fmt.Fprintf(os.Stderr, "warning: could not add %s column: %v\n", col, alterErr)
		}
	}

	return &MessageStore{db: db}, nil
}

// EnsureChat makes sure a chat row exists (messages reference it) and bumps its
// last-activity time, WITHOUT the delete-and-reinsert of StoreChat's REPLACE —
// so an existing chat keeps its resolved name.
func (store *MessageStore) EnsureChat(jid, fallbackName string, ts time.Time) error {
	_, err := store.db.Exec(
		`INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
		 ON CONFLICT(jid) DO UPDATE SET last_message_time = excluded.last_message_time`,
		jid, fallbackName, ts,
	)
	return err
}

// StoreOwnSend records a message THIS device just sent through /api/send.
// whatsmeow does not echo a device's own sends back as events, so without this
// the store (the history every consumer reads) would silently lack every agent
// reply — and the owner's own phone-typed messages would be the only
// `is_from_me` rows, making the two impossible to tell apart.
func (store *MessageStore) StoreOwnSend(id, chatJID, sender, content string, ts time.Time,
	mediaType, filename, url string, mediaKey, fileSHA256, fileEncSHA256 []byte, fileLength uint64, origin string,
	quotedID, quotedText, quotedSender string) error {
	if origin == "" {
		origin = "agent"
	}
	_, err := store.db.Exec(
		`INSERT INTO messages
		(id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename, url, media_key, file_sha256, file_enc_sha256, file_length, origin, quoted_id, quoted_text, quoted_sender)
		VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id, chat_jid) DO UPDATE SET content = excluded.content, origin = excluded.origin,
			quoted_id = excluded.quoted_id, quoted_text = excluded.quoted_text, quoted_sender = excluded.quoted_sender`,
		id, chatJID, sender, content, ts, mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, origin,
		quotedID, quotedText, quotedSender,
	)
	return err
}

// UpdateContent applies an edit to a stored message.
func (store *MessageStore) UpdateContent(id, chatJID, content string) error {
	_, err := store.db.Exec("UPDATE messages SET content = ? WHERE id = ? AND chat_jid = ?", content, id, chatJID)
	return err
}

// UpdateQuote replaces the stored quote of a message (an edit that re-quotes or
// changes the quote). A quote is only written when quotedID is non-empty: the
// wire does not distinguish "edit removed the quote" from "edit did not carry
// one", so an empty call must never wipe the quote a live message stored.
func (store *MessageStore) UpdateQuote(id, chatJID, quotedID, quotedText, quotedSender string) error {
	if quotedID == "" {
		return nil
	}
	_, err := store.db.Exec(
		"UPDATE messages SET quoted_id = ?, quoted_text = ?, quoted_sender = ? WHERE id = ? AND chat_jid = ?",
		quotedID, quotedText, quotedSender, id, chatJID,
	)
	return err
}

// StoreReaction records one sender's CURRENT reaction to a message (upsert by
// (message_id, sender): switching emoji overwrites the row). Called by the
// reaction event path and by /api/react for our own reactions.
func (store *MessageStore) StoreReaction(messageID, chatJID, sender, emoji string, timestamp int64) error {
	if messageID == "" || sender == "" || emoji == "" {
		return nil
	}
	_, err := store.db.Exec(
		`INSERT INTO reactions (message_id, chat_jid, sender, emoji, timestamp)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(message_id, sender) DO UPDATE SET
			emoji = excluded.emoji, timestamp = excluded.timestamp, chat_jid = excluded.chat_jid`,
		messageID, chatJID, sender, emoji, timestamp,
	)
	return err
}

// DeleteReaction removes one sender's reaction (an empty emoji on the wire is
// WhatsApp's "reaction removed"). A no-op when no such row exists.
func (store *MessageStore) DeleteReaction(messageID, chatJID, sender string) error {
	if messageID == "" || sender == "" {
		return nil
	}
	_, err := store.db.Exec(
		"DELETE FROM reactions WHERE message_id = ? AND chat_jid = ? AND sender = ?",
		messageID, chatJID, sender,
	)
	return err
}

// DeleteMessage removes a revoked ("deleted for everyone") message.
func (store *MessageStore) DeleteMessage(id, chatJID string) error {
	// A revoked message takes its reactions with it: a chip on a message the
	// chat no longer shows is stale, and the id must not carry chips forward
	// if it is ever reused.
	if _, rerr := store.db.Exec("DELETE FROM reactions WHERE message_id = ? AND chat_jid = ?", id, chatJID); rerr != nil {
		return rerr
	}
	_, err := store.db.Exec("DELETE FROM messages WHERE id = ? AND chat_jid = ?", id, chatJID)
	return err
}

// Close the database connection
func (store *MessageStore) Close() error {
	return store.db.Close()
}

// Store a chat in the database
func (store *MessageStore) StoreChat(jid, name string, lastMessageTime time.Time) error {
	_, err := store.db.Exec(
		"INSERT OR REPLACE INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)",
		jid, name, lastMessageTime,
	)
	return err
}

// Store a message in the database
func (store *MessageStore) StoreMessage(id, chatJID, sender, content string, timestamp time.Time, isFromMe bool,
	mediaType, filename, url string, mediaKey, fileSHA256, fileEncSHA256 []byte, fileLength uint64,
	quotedID, quotedText, quotedSender string) error {
	// Only store if there's actual content or media
	if content == "" && mediaType == "" {
		return nil
	}

	// Upsert rather than INSERT OR REPLACE: a REPLACE deletes the row first, which
	// wiped the Codexa `origin` marker whenever history sync re-delivered a message
	// this device had sent — turning every agent reply back into an anonymous
	// "from me" row. The content of an own send is also kept: history sync
	// re-delivers the ORIGINAL body (e.g. the "Thinking…" placeholder), never the
	// edit applied on top of it.
	_, err := store.db.Exec(
		`INSERT INTO messages
		(id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename, url, media_key, file_sha256, file_enc_sha256, file_length, quoted_id, quoted_text, quoted_sender)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id, chat_jid) DO UPDATE SET
			sender = excluded.sender,
			content = CASE WHEN COALESCE(messages.origin, '') != '' AND COALESCE(messages.content, '') != '' THEN messages.content ELSE excluded.content END,
			timestamp = excluded.timestamp,
			is_from_me = excluded.is_from_me,
			media_type = excluded.media_type,
			filename = excluded.filename,
			url = excluded.url,
			media_key = excluded.media_key,
			file_sha256 = excluded.file_sha256,
			file_enc_sha256 = excluded.file_enc_sha256,
			file_length = excluded.file_length,
			-- A re-delivery that carries no quote must NOT wipe the quote a
			-- live arrival stored (history sync re-delivers plain rows for
			-- messages the socket already delivered quoted).
			quoted_id = CASE WHEN excluded.quoted_id != '' THEN excluded.quoted_id ELSE messages.quoted_id END,
			quoted_text = CASE WHEN excluded.quoted_id != '' THEN excluded.quoted_text ELSE messages.quoted_text END,
			quoted_sender = CASE WHEN excluded.quoted_id != '' THEN excluded.quoted_sender ELSE messages.quoted_sender END`,
		id, chatJID, sender, content, timestamp, isFromMe, mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength,
		quotedID, quotedText, quotedSender,
	)
	return err
}

// Reaction is one sender's current reaction to one message.
type Reaction struct {
	MessageID string
	Sender    string
	Emoji     string
	Timestamp int64
}

// ReactionsForChat returns every stored reaction in one chat, oldest first.
func (store *MessageStore) ReactionsForChat(chatJID string) ([]Reaction, error) {
	rows, err := store.db.Query(
		"SELECT message_id, sender, emoji, timestamp FROM reactions WHERE chat_jid = ? ORDER BY timestamp ASC",
		chatJID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Reaction
	for rows.Next() {
		var r Reaction
		if err := rows.Scan(&r.MessageID, &r.Sender, &r.Emoji, &r.Timestamp); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, nil
}

// Get messages from a chat
func (store *MessageStore) GetMessages(chatJID string, limit int) ([]Message, error) {
	rows, err := store.db.Query(
		"SELECT id, sender, content, timestamp, is_from_me, media_type, filename, COALESCE(quoted_id, ''), COALESCE(quoted_text, ''), COALESCE(quoted_sender, '') FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT ?",
		chatJID, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var messages []Message
	for rows.Next() {
		var msg Message
		var timestamp time.Time
		err := rows.Scan(&msg.ID, &msg.Sender, &msg.Content, &timestamp, &msg.IsFromMe, &msg.MediaType, &msg.Filename,
			&msg.QuotedID, &msg.QuotedText, &msg.QuotedSender)
		if err != nil {
			return nil, err
		}
		msg.Time = timestamp
		messages = append(messages, msg)
	}

	// Attach this chat's stored reactions (a second query, not a join: one
	// message can carry many reactions and the join would duplicate rows).
	if len(messages) > 0 {
		if all, rerr := store.ReactionsForChat(chatJID); rerr == nil {
			byID := map[string][]Reaction{}
			for _, r := range all {
				byID[r.MessageID] = append(byID[r.MessageID], r)
			}
			for i := range messages {
				if rs := byID[messages[i].ID]; len(rs) > 0 {
					messages[i].Reactions = rs
				}
			}
		}
	}

	return messages, nil
}

// Get all chats
func (store *MessageStore) GetChats() (map[string]time.Time, error) {
	rows, err := store.db.Query("SELECT jid, last_message_time FROM chats ORDER BY last_message_time DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	chats := make(map[string]time.Time)
	for rows.Next() {
		var jid string
		var lastMessageTime time.Time
		err := rows.Scan(&jid, &lastMessageTime)
		if err != nil {
			return nil, err
		}
		chats[jid] = lastMessageTime
	}

	return chats, nil
}

// Extract text content from a message
func extractTextContent(msg *waProto.Message) string {
	if msg == nil {
		return ""
	}
	if unwrapped := unwrapHistoryMessage(msg); unwrapped != nil {
		msg = unwrapped
	}

	// Try to get text content
	if text := msg.GetConversation(); text != "" {
		return text
	} else if extendedText := msg.GetExtendedTextMessage(); extendedText != nil {
		return extendedText.GetText()
	}

	// Codexa: media CAPTIONS are the text of a media message. Upstream dropped
	// them, so a photo sent with "what is this?" reached the agent as a bare
	// image with no question attached.
	if img := msg.GetImageMessage(); img != nil {
		return img.GetCaption()
	}
	if vid := msg.GetVideoMessage(); vid != nil {
		return vid.GetCaption()
	}
	if doc := msg.GetDocumentMessage(); doc != nil {
		return doc.GetCaption()
	}
	if dwc := msg.GetDocumentWithCaptionMessage(); dwc != nil {
		return extractTextContent(dwc.GetMessage())
	}

	return ""
}

// unwrapHistoryMessage peels the envelopes whatsmeow unwraps for live events but
// leaves on history-sync payloads. Returns nil when there is nothing to peel.
func unwrapHistoryMessage(m *waProto.Message) *waProto.Message {
	if m == nil {
		return nil
	}
	peeled := false
	for i := 0; i < 4; i++ {
		switch {
		case m.GetDeviceSentMessage().GetMessage() != nil:
			m = m.GetDeviceSentMessage().GetMessage()
		case m.GetEphemeralMessage().GetMessage() != nil:
			m = m.GetEphemeralMessage().GetMessage()
		case m.GetViewOnceMessage().GetMessage() != nil:
			m = m.GetViewOnceMessage().GetMessage()
		case m.GetViewOnceMessageV2().GetMessage() != nil:
			m = m.GetViewOnceMessageV2().GetMessage()
		case m.GetViewOnceMessageV2Extension().GetMessage() != nil:
			m = m.GetViewOnceMessageV2Extension().GetMessage()
		default:
			if peeled {
				return m
			}
			return nil
		}
		peeled = true
	}
	return m
}

// quotedContext describes the message a reply quotes (WhatsApp "reply to"), so
// the agent sees WHAT a person is answering instead of a context-free line.
// The third value is the quoted message's sender JID (ContextInfo.Participant),
// '' when WhatsApp did not name one — groups need it to say WHO was quoted.
func quotedContext(msg *waProto.Message) (quotedID string, quotedText string, quotedSender string) {
	if msg == nil {
		return "", "", ""
	}
	var ci *waProto.ContextInfo
	switch {
	case msg.GetExtendedTextMessage() != nil:
		ci = msg.GetExtendedTextMessage().GetContextInfo()
	case msg.GetImageMessage() != nil:
		ci = msg.GetImageMessage().GetContextInfo()
	case msg.GetVideoMessage() != nil:
		ci = msg.GetVideoMessage().GetContextInfo()
	case msg.GetDocumentMessage() != nil:
		ci = msg.GetDocumentMessage().GetContextInfo()
	case msg.GetAudioMessage() != nil:
		ci = msg.GetAudioMessage().GetContextInfo()
	case msg.GetStickerMessage() != nil:
		ci = msg.GetStickerMessage().GetContextInfo()
	}
	if ci == nil || ci.GetStanzaID() == "" {
		return "", "", ""
	}
	text := extractTextContent(ci.GetQuotedMessage())
	if text == "" && ci.GetQuotedMessage() != nil {
		if mt, _, _, _, _, _, _ := extractMediaInfo(ci.GetQuotedMessage(), time.Time{}); mt != "" {
			text = "[" + mt + "]"
		}
	}
	return ci.GetStanzaID(), text, ci.GetParticipant()
}

// mentionTokenRe matches an "@<phone number>" token in outgoing text.
var mentionTokenRe = regexp.MustCompile(`@(\d{7,15})\b`)

// mentionedJIDs turns "@<number>" tokens into the mention metadata WhatsApp
// needs to render a real, notifying mention. Plain text with an "@123…" token
// is only decoration — the recipient is never notified — which is why the
// agent's group @-mentions silently did nothing before.
func mentionedJIDs(text string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, m := range mentionTokenRe.FindAllStringSubmatch(text, -1) {
		if len(m) < 2 || seen[m[1]] {
			continue
		}
		seen[m[1]] = true
		out = append(out, types.JID{User: m[1], Server: types.DefaultUserServer}.String())
	}
	return out
}

// SendMessageResponse represents the response for the send message API
type SendMessageResponse struct {
	Success bool   `json:"success"`
	Message string `json:"message"`
	// Id is the WhatsApp message id of the sent (or edited) message. The desktop
	// supervisor uses it to (a) suppress the fromMe echo of its own sends and
	// (b) edit a "thinking" placeholder into the final reply.
	Id string `json:"id,omitempty"`
}

// SendMessageRequest represents the request body for the send message API
type SendMessageRequest struct {
	Recipient string `json:"recipient"`
	Message   string `json:"message"`
	MediaPath string `json:"media_path,omitempty"`
	// EditID, when set, edits an existing text message (identified by this
	// WhatsApp message id) in place instead of sending a new one.
	EditID string `json:"edit_id,omitempty"`
	// Codexa: MediaType overrides the extension-based guess — "image", "video",
	// "gif" (looping muted video), "audio" (a music/audio FILE), "voice" (a
	// push-to-talk voice note), "document" or "sticker" (.webp).
	MediaType string `json:"media_type,omitempty"`
	// Codexa: FileName is the name a document is shown with.
	FileName string `json:"file_name,omitempty"`
	// Codexa: ReplyTo quotes an existing message (WhatsApp "reply"); ReplyToSender
	// is that message's sender JID (needed in groups to address the quote).
	ReplyTo       string `json:"reply_to,omitempty"`
	ReplyToSender string `json:"reply_to_sender,omitempty"`
	// Codexa: Origin tags who produced this send ("agent" or "owner") in the store.
	Origin string `json:"origin,omitempty"`
}

// parseRecipient resolves a phone number or JID string into a JID.
func parseRecipient(recipient string) (types.JID, error) {
	if strings.Contains(recipient, "@") {
		return types.ParseJID(recipient)
	}
	return types.JID{User: recipient, Server: types.DefaultUserServer}, nil
}

// buildContextInfo assembles the quote + mention metadata for an outgoing
// message, or nil when there is neither.
func buildContextInfo(client *whatsmeow.Client, messageStore *MessageStore, chat types.JID, text, replyTo, replyToSender string) *waProto.ContextInfo {
	mentions := mentionedJIDs(text)
	if replyTo == "" && len(mentions) == 0 {
		return nil
	}
	ci := &waProto.ContextInfo{}
	if len(mentions) > 0 {
		ci.MentionedJID = mentions
	}
	if replyTo != "" {
		ci.StanzaID = proto.String(replyTo)
		var qContent, qSender, qMedia string
		var qFromMe bool
		if messageStore != nil {
			_ = messageStore.db.QueryRow(
				"SELECT COALESCE(content, ''), COALESCE(sender, ''), is_from_me, COALESCE(media_type, '') FROM messages WHERE id = ? AND chat_jid = ?",
				replyTo, chat.String(),
			).Scan(&qContent, &qSender, &qFromMe, &qMedia)
		}
		participant := replyToSender
		if participant == "" {
			if qFromMe && client.Store.ID != nil {
				participant = client.Store.ID.ToNonAD().String()
			} else if qSender != "" {
				if strings.Contains(qSender, "@") {
					participant = qSender
				} else if chat.Server == types.GroupServer {
					participant = types.JID{User: qSender, Server: types.DefaultUserServer}.String()
				}
			}
			if participant == "" && chat.Server != types.GroupServer {
				participant = chat.ToNonAD().String()
			}
		}
		if participant != "" {
			ci.Participant = proto.String(participant)
		}
		if qContent == "" && qMedia != "" {
			qContent = "[" + qMedia + "]"
		}
		ci.QuotedMessage = &waProto.Message{Conversation: proto.String(qContent)}
	}
	return ci
}

// quotedForSend reads the quoted message's text + sender for an OWN send, so the
// stored row carries the quote the bridge actually sent (see StoreOwnSend).
// The participant resolution mirrors buildContextInfo above; a media-only
// quoted message reads as "[<kind>]" the same way.
func quotedForSend(client *whatsmeow.Client, messageStore *MessageStore, chat types.JID, replyTo string) (string, string) {
	if messageStore == nil || replyTo == "" {
		return "", ""
	}
	var qContent, qSender, qMedia string
	var qFromMe bool
	if err := messageStore.db.QueryRow(
		"SELECT COALESCE(content, ''), COALESCE(sender, ''), is_from_me, COALESCE(media_type, '') FROM messages WHERE id = ? AND chat_jid = ?",
		replyTo, chat.String(),
	).Scan(&qContent, &qSender, &qFromMe, &qMedia); err != nil {
		return "", ""
	}
	participant := ""
	switch {
	case strings.Contains(qSender, "@"):
		participant = qSender
	case qFromMe && client.Store.ID != nil:
		participant = client.Store.ID.ToNonAD().String()
	case chat.Server == types.GroupServer && qSender != "":
		participant = types.JID{User: qSender, Server: types.DefaultUserServer}.String()
	default:
		participant = chat.ToNonAD().String()
	}
	if qContent == "" && qMedia != "" {
		qContent = "[" + qMedia + "]"
	}
	return qContent, participant
}

// ffmpegConvert runs ffmpeg to transcode a file into an isolated temp file, returning the output path.
func ffmpegConvert(ctx context.Context, in string, ext string, args ...string) (string, error) {
	bin, err := exec.LookPath("ffmpeg")
	if err != nil {
		return "", fmt.Errorf("ffmpeg is not installed")
	}
	tmpFile, err := os.CreateTemp("", "codexa-wa-*"+ext)
	if err != nil {
		return "", fmt.Errorf("failed to create temp output file: %v", err)
	}
	out := tmpFile.Name()
	_ = tmpFile.Close()
	if err := os.Chmod(out, 0600); err != nil {
		_ = os.Remove(out)
		return "", fmt.Errorf("failed to set temp file permissions: %v", err)
	}
	full := append([]string{"-y", "-loglevel", "error", "-i", in}, args...)
	full = append(full, out)
	cmd := exec.CommandContext(ctx, bin, full...)
	if b, err := cmd.CombinedOutput(); err != nil {
		_ = os.Remove(out)
		return "", fmt.Errorf("ffmpeg failed: %v %s", err, strings.TrimSpace(string(b)))
	}
	return out, nil
}

// Function to send a WhatsApp message. Returns (success, statusMessage, sentID).
func sendWhatsAppMessage(ctx context.Context, client *whatsmeow.Client, messageStore *MessageStore, storeDir string, req SendMessageRequest) (bool, string, string) {
	recipient, message, mediaPath, editID := req.Recipient, req.Message, req.MediaPath, req.EditID
	if !client.IsConnected() {
		return false, "Not connected to WhatsApp", ""
	}

	recipientJID, err := parseRecipient(recipient)
	if err != nil {
		return false, fmt.Sprintf("Error parsing JID: %v", err), ""
	}
	ownUser := ""
	if client.Store.ID != nil {
		ownUser = client.Store.ID.User
	}

	// Edit an existing text message in place (no media supported for edits).
	if editID != "" && mediaPath == "" {
		edited := client.BuildEdit(recipientJID, types.MessageID(editID), &waProto.Message{
			Conversation: proto.String(message),
		})
		resp, err := client.SendMessage(ctx, recipientJID, edited)
		if err != nil {
			return false, fmt.Sprintf("Error editing message: %v", err), ""
		}
		// The store holds the ORIGINAL body; apply the edit so history shows what
		// the chat actually shows.
		if messageStore != nil {
			if uerr := messageStore.UpdateContent(editID, recipientJID.String(), message); uerr != nil {
				fmt.Fprintf(os.Stderr, "warning: could not update edited content %s: %v\n", editID, uerr)
			}
			if req.Origin != "" {
				if _, oerr := messageStore.db.Exec("UPDATE messages SET origin = ? WHERE id = ? AND chat_jid = ?", req.Origin, editID, recipientJID.String()); oerr != nil {
					fmt.Fprintf(os.Stderr, "warning: could not update message origin %s: %v\n", editID, oerr)
				}
			}
		}
		return true, fmt.Sprintf("Message edited for %s", recipient), resp.ID
	}

	msg := &waProto.Message{}
	ctxInfo := buildContextInfo(client, messageStore, recipientJID, message, req.ReplyTo, req.ReplyToSender)
	storedMediaType, storedFilename, storedURL := "", "", ""
	var storedKey, storedSHA, storedEncSHA []byte
	var storedLen uint64

	// Check if we have media to send
	if mediaPath != "" {
		if !isAllowedMediaPath(mediaPath, storeDir) {
			return false, "Media path is outside allowed staging directories", ""
		}
		hint := strings.ToLower(strings.TrimSpace(req.MediaType))
		fileExt := strings.ToLower(strings.TrimPrefix(filepath.Ext(mediaPath), "."))

		// A GIF must travel as a looping MP4 — WhatsApp renders a .gif image as a
		// single still frame. A voice note must be Ogg/Opus. Convert when needed.
		if (hint == "gif" || (hint == "" && fileExt == "gif")) && fileExt != "mp4" {
			if out, cerr := ffmpegConvert(ctx, mediaPath, ".mp4", "-movflags", "faststart", "-pix_fmt", "yuv420p",
				"-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-an"); cerr == nil {
				defer os.Remove(out)
				mediaPath, fileExt, hint = out, "mp4", "gif"
			} else if hint == "gif" {
				return false, fmt.Sprintf("Cannot send as a GIF: %v", cerr), ""
			}
		}
		if hint == "voice" && fileExt != "ogg" && fileExt != "opus" {
			out, cerr := ffmpegConvert(ctx, mediaPath, ".ogg", "-c:a", "libopus", "-b:a", "32k", "-ac", "1", "-ar", "48000", "-vn")
			if cerr != nil {
				return false, fmt.Sprintf("Cannot send as a voice note: %v", cerr), ""
			}
			defer os.Remove(out)
			mediaPath, fileExt = out, "ogg"
		}
		if hint == "sticker" && fileExt != "webp" {
			out, cerr := ffmpegConvert(ctx, mediaPath, ".webp", "-vf",
				"scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000", "-vcodec", "libwebp", "-lossless", "0", "-q:v", "80", "-frames:v", "1")
			if cerr != nil {
				return false, fmt.Sprintf("Cannot send as a sticker (needs a .webp): %v", cerr), ""
			}
			defer os.Remove(out)
			mediaPath, fileExt = out, "webp"
		}

		// Read media file
		mediaData, err := os.ReadFile(mediaPath)
		if err != nil {
			return false, fmt.Sprintf("Error reading media file: %v", err), ""
		}

		// Determine media type and mime type based on file extension
		var mediaType whatsmeow.MediaType
		var mimeType string

		// Handle different media types
		switch fileExt {
		// Image types
		case "jpg", "jpeg":
			mediaType = whatsmeow.MediaImage
			mimeType = "image/jpeg"
		case "png":
			mediaType = whatsmeow.MediaImage
			mimeType = "image/png"
		case "gif":
			mediaType = whatsmeow.MediaImage
			mimeType = "image/gif"
		case "webp":
			mediaType = whatsmeow.MediaImage
			mimeType = "image/webp"

		// Audio types
		case "ogg", "opus":
			mediaType = whatsmeow.MediaAudio
			mimeType = "audio/ogg; codecs=opus"
		case "mp3":
			mediaType = whatsmeow.MediaAudio
			mimeType = "audio/mpeg"
		case "m4a", "aac":
			mediaType = whatsmeow.MediaAudio
			mimeType = "audio/mp4"

		// Video types
		case "mp4":
			mediaType = whatsmeow.MediaVideo
			mimeType = "video/mp4"
		case "avi":
			mediaType = whatsmeow.MediaVideo
			mimeType = "video/avi"
		case "mov":
			mediaType = whatsmeow.MediaVideo
			mimeType = "video/quicktime"

		// Document types (for any other file type)
		default:
			mediaType = whatsmeow.MediaDocument
			mimeType = mime.TypeByExtension("." + fileExt)
			if mimeType == "" {
				mimeType = "application/octet-stream"
			}
		}

		// An explicit type wins over the extension guess (a PNG can be sent as a
		// file, an MP4 as a document, a WebP as a sticker).
		switch hint {
		case "document":
			mediaType = whatsmeow.MediaDocument
			if m := mime.TypeByExtension("." + fileExt); m != "" {
				mimeType = m
			}
		case "sticker":
			mediaType = whatsmeow.MediaImage
			mimeType = "image/webp"
		case "gif":
			mediaType = whatsmeow.MediaVideo
			mimeType = "video/mp4"
		case "voice":
			mediaType = whatsmeow.MediaAudio
			mimeType = "audio/ogg; codecs=opus"
		}
		isSticker := hint == "sticker"
		isGif := hint == "gif"
		// Before Codexa every .ogg was a push-to-talk note and anything else audio
		// fell to a document. Keep .ogg → voice note unless "audio" was asked for.
		isVoice := hint == "voice" || (hint == "" && (fileExt == "ogg" || fileExt == "opus"))

		// Upload media to WhatsApp servers
		resp, err := client.Upload(ctx, mediaData, mediaType)
		if err != nil {
			return false, fmt.Sprintf("Error uploading media: %v", err), ""
		}

		fmt.Fprintf(os.Stderr, "Media uploaded (%d bytes)\n", resp.FileLength)
		storedURL, storedKey, storedSHA, storedEncSHA, storedLen = resp.URL, resp.MediaKey, resp.FileSHA256, resp.FileEncSHA256, resp.FileLength
		baseName := filepath.Base(mediaPath)
		if req.FileName != "" {
			baseName = req.FileName
		}
		storedFilename = baseName

		// Create the appropriate message type based on media type
		switch {
		case isSticker:
			storedMediaType = "sticker"
			msg.StickerMessage = &waProto.StickerMessage{
				Mimetype:      proto.String(mimeType),
				URL:           &resp.URL,
				DirectPath:    &resp.DirectPath,
				MediaKey:      resp.MediaKey,
				FileEncSHA256: resp.FileEncSHA256,
				FileSHA256:    resp.FileSHA256,
				FileLength:    &resp.FileLength,
				ContextInfo:   ctxInfo,
			}
		case mediaType == whatsmeow.MediaImage:
			storedMediaType = "image"
			msg.ImageMessage = &waProto.ImageMessage{
				Caption:       proto.String(message),
				Mimetype:      proto.String(mimeType),
				URL:           &resp.URL,
				DirectPath:    &resp.DirectPath,
				MediaKey:      resp.MediaKey,
				FileEncSHA256: resp.FileEncSHA256,
				FileSHA256:    resp.FileSHA256,
				FileLength:    &resp.FileLength,
				ContextInfo:   ctxInfo,
			}
		case mediaType == whatsmeow.MediaAudio:
			storedMediaType = "audio"
			var seconds uint32 = 30 // Default fallback
			var waveform []byte = nil

			if strings.Contains(mimeType, "ogg") {
				analyzedSeconds, analyzedWaveform, err := analyzeOggOpus(mediaData)
				if err == nil {
					seconds = analyzedSeconds
					waveform = analyzedWaveform
				} else if isVoice {
					return false, fmt.Sprintf("Failed to analyze Ogg Opus file: %v", err), ""
				}
			}

			audio := &waProto.AudioMessage{
				Mimetype:      proto.String(mimeType),
				URL:           &resp.URL,
				DirectPath:    &resp.DirectPath,
				MediaKey:      resp.MediaKey,
				FileEncSHA256: resp.FileEncSHA256,
				FileSHA256:    resp.FileSHA256,
				FileLength:    &resp.FileLength,
				PTT:           proto.Bool(isVoice),
				ContextInfo:   ctxInfo,
			}
			if isVoice {
				audio.Seconds = proto.Uint32(seconds)
				audio.Waveform = waveform
			}
			msg.AudioMessage = audio
		case mediaType == whatsmeow.MediaVideo:
			storedMediaType = "video"
			if isGif {
				storedMediaType = "gif"
			}
			msg.VideoMessage = &waProto.VideoMessage{
				Caption:       proto.String(message),
				Mimetype:      proto.String(mimeType),
				URL:           &resp.URL,
				DirectPath:    &resp.DirectPath,
				MediaKey:      resp.MediaKey,
				FileEncSHA256: resp.FileEncSHA256,
				FileSHA256:    resp.FileSHA256,
				FileLength:    &resp.FileLength,
				GifPlayback:   proto.Bool(isGif),
				ContextInfo:   ctxInfo,
			}
		default:
			storedMediaType = "document"
			msg.DocumentMessage = &waProto.DocumentMessage{
				Title:         proto.String(baseName),
				FileName:      proto.String(baseName),
				Caption:       proto.String(message),
				Mimetype:      proto.String(mimeType),
				URL:           &resp.URL,
				DirectPath:    &resp.DirectPath,
				MediaKey:      resp.MediaKey,
				FileEncSHA256: resp.FileEncSHA256,
				FileSHA256:    resp.FileSHA256,
				FileLength:    &resp.FileLength,
				ContextInfo:   ctxInfo,
			}
		}
	} else if ctxInfo != nil {
		// A quote or a real @-mention needs the extended form; plain text stays a
		// plain Conversation so nothing changes for ordinary replies.
		msg.ExtendedTextMessage = &waProto.ExtendedTextMessage{
			Text:        proto.String(message),
			ContextInfo: ctxInfo,
		}
	} else {
		msg.Conversation = proto.String(message)
	}

	// Send message
	sendResp, sendErr := client.SendMessage(ctx, recipientJID, msg)

	if sendErr != nil {
		return false, fmt.Sprintf("Error sending message: %v", sendErr), ""
	}

	// Record the send in the store with its origin (see StoreOwnSend).
	if messageStore != nil {
		ts := sendResp.Timestamp
		if ts.IsZero() {
			ts = time.Now()
		}
		chatJID := recipientJID.String()
		if cerr := messageStore.EnsureChat(chatJID, recipientJID.User, ts); cerr != nil {
			fmt.Fprintf(os.Stderr, "warning: could not ensure chat %s: %v\n", chatJID, cerr)
		}
		content := message
		if storedMediaType == "sticker" {
			content = ""
		}
		// The quote this send carried (see quotedForSend): an own reply must
		// store its quote like any other message, or the thread shows it bare
		// after a restart.
		quotedText, quotedSender := quotedForSend(client, messageStore, recipientJID, req.ReplyTo)
		if err := messageStore.StoreOwnSend(sendResp.ID, chatJID, ownUser, content, ts,
			storedMediaType, storedFilename, storedURL, storedKey, storedSHA, storedEncSHA, storedLen, req.Origin,
			req.ReplyTo, quotedText, quotedSender); err != nil {
			fmt.Fprintf(os.Stderr, "warning: could not record own send %s: %v\n", sendResp.ID, err)
		}
	}

	return true, fmt.Sprintf("Message sent to %s", recipient), sendResp.ID
}

// Extract media info from a message using the message timestamp for fallback filenames.
func extractMediaInfo(msg *waProto.Message, msgTime time.Time) (mediaType string, filename string, url string, mediaKey []byte, fileSHA256 []byte, fileEncSHA256 []byte, fileLength uint64) {
	if msg == nil {
		return "", "", "", nil, nil, nil, 0
	}
	if msgTime.IsZero() {
		msgTime = time.Now()
	}
	stamp := msgTime.Format("20060102_150405")

	if unwrapped := unwrapHistoryMessage(msg); unwrapped != nil {
		msg = unwrapped
	}
	if dwc := msg.GetDocumentWithCaptionMessage(); dwc != nil {
		return extractMediaInfo(dwc.GetMessage(), msgTime)
	}

	// Check for image message
	if img := msg.GetImageMessage(); img != nil {
		u := img.GetDirectPath()
		if u == "" {
			u = img.GetURL()
		}
		return "image", "image_" + stamp + ".jpg",
			u, img.GetMediaKey(), img.GetFileSHA256(), img.GetFileEncSHA256(), img.GetFileLength()
	}

	// Check for video message. A GIF is a looping muted video on the wire.
	if vid := msg.GetVideoMessage(); vid != nil {
		kind := "video"
		if vid.GetGifPlayback() {
			kind = "gif"
		}
		u := vid.GetDirectPath()
		if u == "" {
			u = vid.GetURL()
		}
		return kind, kind + "_" + stamp + ".mp4",
			u, vid.GetMediaKey(), vid.GetFileSHA256(), vid.GetFileEncSHA256(), vid.GetFileLength()
	}

	// Codexa: stickers were silently dropped upstream (no text, no media type),
	// so a sticker reply never reached the store or the agent at all.
	if st := msg.GetStickerMessage(); st != nil {
		u := st.GetDirectPath()
		if u == "" {
			u = st.GetURL()
		}
		return "sticker", "sticker_" + stamp + ".webp",
			u, st.GetMediaKey(), st.GetFileSHA256(), st.GetFileEncSHA256(), st.GetFileLength()
	}

	// Check for audio message
	if aud := msg.GetAudioMessage(); aud != nil {
		u := aud.GetDirectPath()
		if u == "" {
			u = aud.GetURL()
		}
		return "audio", "audio_" + stamp + ".ogg",
			u, aud.GetMediaKey(), aud.GetFileSHA256(), aud.GetFileEncSHA256(), aud.GetFileLength()
	}

	// Check for document message
	if doc := msg.GetDocumentMessage(); doc != nil {
		filename := doc.GetFileName()
		if filename == "" {
			filename = "document_" + stamp
		}
		u := doc.GetDirectPath()
		if u == "" {
			u = doc.GetURL()
		}
		return "document", filename,
			u, doc.GetMediaKey(), doc.GetFileSHA256(), doc.GetFileEncSHA256(), doc.GetFileLength()
	}

	return "", "", "", nil, nil, nil, 0
}

// Handle regular incoming messages with media support
func handleMessage(client *whatsmeow.Client, messageStore *MessageStore, msg *events.Message, logger waLog.Logger) {
	// Save message to database
	chatJID := msg.Info.Chat.String()
	sender := msg.Info.Sender.ToNonAD().String()
	if sender == "" {
		sender = msg.Info.Sender.User
	}

	// Get appropriate chat name (pass nil for conversation since we don't have one for regular messages)
	name := GetChatName(client, messageStore, msg.Info.Chat, chatJID, nil, sender, logger)

	// Update chat in database with the message timestamp (keeps last message time updated)
	err := messageStore.StoreChat(chatJID, name, msg.Info.Timestamp)
	if err != nil {
		logger.Warnf("Failed to store chat: %v", err)
	}

	// Codexa: edits and "delete for everyone" are protocol messages that point at
	// an EARLIER message. Apply them to the stored row so history (and the agent's
	// context) shows what the chat actually shows, then stop — they are not new
	// messages.
	if pm := msg.Message.GetProtocolMessage(); pm != nil {
		key := pm.GetKey()
		if key != nil && key.GetID() != "" {
			switch pm.GetType() {
			case waProto.ProtocolMessage_MESSAGE_EDIT:
				if edited := extractTextContent(pm.GetEditedMessage()); edited != "" {
					if uerr := messageStore.UpdateContent(key.GetID(), chatJID, edited); uerr != nil {
						fmt.Fprintf(os.Stderr, "warning: could not update edited content %s: %v\n", key.GetID(), uerr)
					}
					// An edit can re-quote (or change the quote): keep the stored
					// quote in step with the text. UpdateQuote is a no-op when
					// the edit carries no quote, so a quoteless edit never wipes
					// the quote the live message stored.
					if qID, qText, qSender := quotedContext(pm.GetEditedMessage()); qID != "" {
						if qerr := messageStore.UpdateQuote(key.GetID(), chatJID, qID, qText, qSender); qerr != nil {
							fmt.Fprintf(os.Stderr, "warning: could not update edited quote %s: %v\n", key.GetID(), qerr)
						}
					}
					emitEvent(map[string]interface{}{"type": "message_edit", "id": key.GetID(), "chat_jid": chatJID, "content": edited})
				}
			case waProto.ProtocolMessage_REVOKE:
				if derr := messageStore.DeleteMessage(key.GetID(), chatJID); derr != nil {
					fmt.Fprintf(os.Stderr, "warning: could not delete revoked message %s: %v\n", key.GetID(), derr)
				}
				emitEvent(map[string]interface{}{"type": "message_revoke", "id": key.GetID(), "chat_jid": chatJID})
			}
		}
		return
	}

	// Codexa: reactions are surfaced (not stored as messages) so the workspace can
	// note "Alice reacted 👍" without mistaking an emoji tap for a new message.
	// They ARE persisted (StoreReaction / DeleteReaction) before the event goes
	// out, so the chips survive a restart: an empty emoji is WhatsApp's
	// "reaction removed". The desktop reads them back with the thread.
	if rm := msg.Message.GetReactionMessage(); rm != nil {
		if rm.GetText() == "" {
			if rerr := messageStore.DeleteReaction(rm.GetKey().GetID(), chatJID, msg.Info.Sender.String()); rerr != nil {
				fmt.Fprintf(os.Stderr, "warning: could not delete reaction %s: %v\n", rm.GetKey().GetID(), rerr)
			}
		} else {
			if rerr := messageStore.StoreReaction(rm.GetKey().GetID(), chatJID, msg.Info.Sender.String(), rm.GetText(), msg.Info.Timestamp.UnixMilli()); rerr != nil {
				fmt.Fprintf(os.Stderr, "warning: could not store reaction %s: %v\n", rm.GetKey().GetID(), rerr)
			}
		}
		emitEvent(map[string]interface{}{
			"type":        "reaction",
			"chat_jid":    chatJID,
			"sender":      msg.Info.Sender.String(),
			"sender_name": msg.Info.PushName,
			"is_from_me":  msg.Info.IsFromMe,
			"target_id":   rm.GetKey().GetID(),
			"emoji":       rm.GetText(),
			"timestamp":   msg.Info.Timestamp.UnixMilli(),
		})
		return
	}

	// Extract text content
	content := extractTextContent(msg.Message)
	quotedID, quotedText, quotedSender := quotedContext(msg.Message)

	// Extract media info using the message's actual timestamp
	mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength := extractMediaInfo(msg.Message, msg.Info.Timestamp)

	// Skip if there's no content and no media
	if content == "" && mediaType == "" {
		return
	}

	// Store message in database
	err = messageStore.StoreMessage(
		msg.Info.ID,
		chatJID,
		sender,
		content,
		msg.Info.Timestamp,
		msg.Info.IsFromMe,
		mediaType,
		filename,
		url,
		mediaKey,
		fileSHA256,
		fileEncSHA256,
		fileLength,
		quotedID,
		quotedText,
		quotedSender,
	)

	if err != nil {
		logger.Warnf("Failed to store message: %v", err)
	} else {
		// Log metadata only to stderr (never stdout, never plaintext message bodies)
		timestamp := msg.Info.Timestamp.Format("2006-01-02 15:04:05")
		direction := "<-"
		if msg.Info.IsFromMe {
			direction = "->"
		}
		if mediaType != "" {
			fmt.Fprintf(os.Stderr, "[%s] %s message stored (media=%s chars=%d)\n", timestamp, direction, mediaType, len(content))
		} else if content != "" {
			fmt.Fprintf(os.Stderr, "[%s] %s message stored (chars=%d)\n", timestamp, direction, len(content))
		}
	}

	// Surface the message to the supervising desktop app as a structured event so
	// its reactive workspace (per-JID sessions, allowlist, group @-mention) can
	// decide whether/how to auto-reply. Emitted even on a store failure so an
	// inbound message is never silently dropped from the live path.
	emitEvent(map[string]interface{}{
		"type":        "message",
		"id":          msg.Info.ID,
		"chat_jid":    chatJID,
		"sender":      msg.Info.Sender.String(),
		"sender_user": msg.Info.Sender.User,
		"sender_name": msg.Info.PushName,
		"is_from_me":  msg.Info.IsFromMe,
		"is_group":    msg.Info.Chat.Server == "g.us",
		"chat_name":   name,
		"content":     content,
		"timestamp":   msg.Info.Timestamp.UnixMilli(),
		"media_type":  mediaType,
		"filename":    filename,
		"mentions":    extractMentions(msg.Message),
		"quoted_id":   quotedID,
		"quoted_text": quotedText,
	})
}

// DownloadMediaRequest represents the request body for the download media API
type DownloadMediaRequest struct {
	MessageID string `json:"message_id"`
	ChatJID   string `json:"chat_jid"`
}

// DownloadMediaResponse represents the response for the download media API
type DownloadMediaResponse struct {
	Success  bool   `json:"success"`
	Message  string `json:"message"`
	Filename string `json:"filename,omitempty"`
	Path     string `json:"path,omitempty"`
}

// Store additional media info in the database
func (store *MessageStore) StoreMediaInfo(id, chatJID, url string, mediaKey, fileSHA256, fileEncSHA256 []byte, fileLength uint64) error {
	_, err := store.db.Exec(
		"UPDATE messages SET url = ?, media_key = ?, file_sha256 = ?, file_enc_sha256 = ?, file_length = ? WHERE id = ? AND chat_jid = ?",
		url, mediaKey, fileSHA256, fileEncSHA256, fileLength, id, chatJID,
	)
	return err
}

// Get media info from the database
func (store *MessageStore) GetMediaInfo(id, chatJID string) (string, string, string, []byte, []byte, []byte, uint64, error) {
	var mediaType, filename, url string
	var mediaKey, fileSHA256, fileEncSHA256 []byte
	var fileLength uint64

	err := store.db.QueryRow(
		"SELECT media_type, filename, url, media_key, file_sha256, file_enc_sha256, file_length FROM messages WHERE id = ? AND chat_jid = ?",
		id, chatJID,
	).Scan(&mediaType, &filename, &url, &mediaKey, &fileSHA256, &fileEncSHA256, &fileLength)

	// If not found with exact chatJID, fall back to matching id only (message IDs are globally unique in WhatsApp)
	if err != nil {
		err = store.db.QueryRow(
			"SELECT media_type, filename, url, media_key, file_sha256, file_enc_sha256, file_length FROM messages WHERE id = ?",
			id,
		).Scan(&mediaType, &filename, &url, &mediaKey, &fileSHA256, &fileEncSHA256, &fileLength)
	}

	return mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, err
}

// MediaDownloader implements the whatsmeow.DownloadableMessage interface
type MediaDownloader struct {
	URL           string
	DirectPath    string
	MediaKey      []byte
	FileLength    uint64
	FileSHA256    []byte
	FileEncSHA256 []byte
	MediaType     whatsmeow.MediaType
}

// GetDirectPath implements the DownloadableMessage interface
func (d *MediaDownloader) GetDirectPath() string {
	return d.DirectPath
}

// GetURL implements the DownloadableMessage interface
func (d *MediaDownloader) GetURL() string {
	return d.URL
}

// GetMediaKey implements the DownloadableMessage interface
func (d *MediaDownloader) GetMediaKey() []byte {
	return d.MediaKey
}

// GetFileLength implements the DownloadableMessage interface
func (d *MediaDownloader) GetFileLength() uint64 {
	return d.FileLength
}

// GetFileSHA256 implements the DownloadableMessage interface
func (d *MediaDownloader) GetFileSHA256() []byte {
	return d.FileSHA256
}

// GetFileEncSHA256 implements the DownloadableMessage interface
func (d *MediaDownloader) GetFileEncSHA256() []byte {
	return d.FileEncSHA256
}

// GetMediaType implements the DownloadableMessage interface
func (d *MediaDownloader) GetMediaType() whatsmeow.MediaType {
	return d.MediaType
}

// ── media retry ──────────────────────────────────────────────────────────────
// WhatsApp media is end-to-end encrypted and stored on its CDN only transiently.
// A freshly-linked device (or one that only received the message via history
// sync) frequently gets a 403/404 for the stored direct path, because the blob
// was never uploaded FOR this device. The multi-device protocol recovers by
// sending a "media retry" receipt to the original sender, who re-uploads and
// replies with a fresh direct path in an encrypted notification. These globals
// let the async event handler hand that notification back to the blocked
// /api/download HTTP handler that requested it.
var (
	mediaRetryWaiters   = map[string]chan *events.MediaRetry{}
	mediaRetryWaitersMu sync.Mutex
)

func registerMediaRetryWaiter(id string) chan *events.MediaRetry {
	ch := make(chan *events.MediaRetry, 1)
	mediaRetryWaitersMu.Lock()
	mediaRetryWaiters[id] = ch
	mediaRetryWaitersMu.Unlock()
	return ch
}

func unregisterMediaRetryWaiter(id string) {
	mediaRetryWaitersMu.Lock()
	delete(mediaRetryWaiters, id)
	mediaRetryWaitersMu.Unlock()
}

func deliverMediaRetry(evt *events.MediaRetry) {
	mediaRetryWaitersMu.Lock()
	ch := mediaRetryWaiters[evt.MessageID]
	mediaRetryWaitersMu.Unlock()
	if ch != nil {
		// Non-blocking: the buffered channel holds exactly one notification, and
		// a late/duplicate retry for an already-served id is simply dropped.
		select {
		case ch <- evt:
		default:
		}
	}
}

// tryMediaRetryDownload asks the sender to re-upload a message's media, waits for
// the encrypted retry notification, and downloads from the fresh direct path.
func tryMediaRetryDownload(
	ctx context.Context,
	client *whatsmeow.Client,
	store *MessageStore,
	messageID, chatJID string,
	mediaKey, fileSHA256, fileEncSHA256 []byte,
	fileLength uint64,
	waMediaType whatsmeow.MediaType,
) ([]byte, error) {
	chat, err := types.ParseJID(chatJID)
	if err != nil {
		return nil, fmt.Errorf("bad chat jid: %v", err)
	}
	// The sender/participant + direction are needed to address the receipt (for a
	// group, the sender is the participant who posted; for a DM it is unused).
	var sender string
	var isFromMe bool
	_ = store.db.QueryRow(
		"SELECT sender, is_from_me FROM messages WHERE id = ?",
		messageID,
	).Scan(&sender, &isFromMe)

	info := &types.MessageInfo{
		ID: messageID,
		MessageSource: types.MessageSource{
			Chat:     chat,
			IsFromMe: isFromMe,
			IsGroup:  chat.Server == types.GroupServer,
		},
	}
	if isFromMe && client.Store.ID != nil {
		info.Sender = client.Store.ID.ToNonAD()
	} else if sender != "" {
		if strings.Contains(sender, "@") {
			if sjid, e := types.ParseJID(sender); e == nil {
				info.Sender = sjid
			}
		} else {
			info.Sender = types.NewJID(sender, types.DefaultUserServer)
		}
	}
	if info.Sender.User == "" {
		info.Sender = chat
	}

	ch := registerMediaRetryWaiter(messageID)
	defer unregisterMediaRetryWaiter(messageID)

	if err := client.SendMediaRetryReceipt(ctx, info, mediaKey); err != nil {
		return nil, fmt.Errorf("send retry receipt: %v", err)
	}

	timer := time.NewTimer(25 * time.Second)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return nil, fmt.Errorf("media retry cancelled: %v", ctx.Err())
	case evt := <-ch:
		notif, err := whatsmeow.DecryptMediaRetryNotification(evt, mediaKey)
		if err != nil {
			return nil, fmt.Errorf("decrypt retry notification: %v", err)
		}
		newPath := notif.GetDirectPath()
		if newPath == "" {
			return nil, fmt.Errorf("media retry returned no direct path (media likely unavailable on the sender's phone)")
		}
		// Persist the fresh direct path so the NEXT request for this message succeeds
		// directly instead of paying for another retry round-trip. Best-effort: a
		// write failure must not fail this download, which already has its bytes.
		if _, uerr := store.db.Exec("UPDATE messages SET url = ? WHERE id = ?", newPath, messageID); uerr != nil {
			fmt.Fprintf(os.Stderr, "warning: could not cache retried media url for %s: %v\n", messageID, uerr)
		}
		dl := &MediaDownloader{
			DirectPath:    newPath,
			MediaKey:      mediaKey,
			FileLength:    fileLength,
			FileSHA256:    fileSHA256,
			FileEncSHA256: fileEncSHA256,
			MediaType:     waMediaType,
		}
		return client.Download(ctx, dl)
	case <-timer.C:
		return nil, fmt.Errorf("timed out waiting for media retry")
	}
}

// Function to download media from a message
func downloadMedia(ctx context.Context, client *whatsmeow.Client, messageStore *MessageStore, storeDir string, messageID, chatJID string) (bool, string, string, string, error) {
	// Query the database for the message
	var mediaType, filename, url string
	var mediaKey, fileSHA256, fileEncSHA256 []byte
	var fileLength uint64
	var err error

	// First, resolve authoritative chat_jid from DB if present
	var dbChatJID string
	if dbErr := messageStore.db.QueryRow("SELECT chat_jid FROM messages WHERE id = ?", messageID).Scan(&dbChatJID); dbErr == nil && dbChatJID != "" {
		chatJID = dbChatJID
	}
	// Reject any chatJID containing path separators or traversal segments
	if chatJID == "" || strings.Contains(chatJID, "..") || strings.ContainsAny(chatJID, "/\\") {
		return false, "", "", "", fmt.Errorf("invalid chat_jid")
	}
	safeChatDir := strings.ReplaceAll(chatJID, ":", "_")
	chatDir := filepath.Join(storeDir, safeChatDir)
	if !isPathWithinRoot(chatDir, storeDir) {
		return false, "", "", "", fmt.Errorf("chat directory escapes store root")
	}
	localPath := ""

	// Get media info from the database
	mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength, err = messageStore.GetMediaInfo(messageID, chatJID)

	if err != nil {
		// Try to get basic info if extended info isn't available
		err = messageStore.db.QueryRow(
			"SELECT media_type, filename FROM messages WHERE id = ?",
			messageID,
		).Scan(&mediaType, &filename)

		if err != nil {
			return false, "", "", "", fmt.Errorf("failed to find message: %v", err)
		}
	}

	// Check if this is a media message
	if mediaType == "" {
		return false, "", "", "", fmt.Errorf("not a media message")
	}

	// Create directory for the chat if it doesn't exist (owner-only permissions)
	if err := os.MkdirAll(chatDir, 0700); err != nil {
		return false, "", "", "", fmt.Errorf("failed to create chat directory: %v", err)
	}

	// Generate a local path for the file. Prefixed with the message id: upstream
	// names media by the second it ARRIVED ("image_20260928_140501.jpg"), so two
	// photos in the same second shared one cache path and the second download
	// silently returned the first photo.
	safeID := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			return r
		}
		return '_'
	}, messageID)
	normalizedName := strings.ReplaceAll(filename, "\\", "/")
	baseName := filepath.Base(normalizedName)
	if baseName == "" || baseName == "." || baseName == ".." || baseName == "/" || strings.ContainsAny(baseName, "/\\") {
		ext := ".bin"
		switch mediaType {
		case "image":
			ext = ".jpg"
		case "video":
			ext = ".mp4"
		case "audio":
			ext = ".ogg"
		case "sticker":
			ext = ".webp"
		case "document":
			ext = ".pdf"
		}
		baseName = fmt.Sprintf("%s_%s%s", mediaType, safeID, ext)
	}
	localPath = filepath.Join(chatDir, fmt.Sprintf("%s_%s", safeID, baseName))
	if !isPathWithinRoot(localPath, storeDir) {
		return false, "", "", "", fmt.Errorf("download target escapes store root")
	}

	// Check if any file for this message already exists in chatDir
	if entries, err := os.ReadDir(chatDir); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasPrefix(entry.Name(), safeID+"_") {
				fullExisting := filepath.Join(chatDir, entry.Name())
				if !isPathWithinRoot(fullExisting, storeDir) {
					continue
				}
				if info, statErr := entry.Info(); statErr == nil && info.Size() > 0 {
					if absExisting, absErr := filepath.Abs(fullExisting); absErr == nil {
						return true, mediaType, filename, absExisting, nil
					}
				}
			}
		}
	}

	// Get absolute path
	absPath, err := filepath.Abs(localPath)
	if err != nil {
		return false, "", "", "", fmt.Errorf("failed to get absolute path: %v", err)
	}

	// Check if file already exists
	if _, err := os.Stat(localPath); err == nil {
		// File exists, return it
		return true, mediaType, filename, absPath, nil
	}

	// Extract direct path from URL
	directPath := extractDirectPathFromURL(url)

	// If we don't have all the media info we need, we can't download
	if (url == "" && directPath == "") || len(mediaKey) == 0 || len(fileSHA256) == 0 || len(fileEncSHA256) == 0 || fileLength == 0 {
		return false, "", "", "", fmt.Errorf("incomplete media information for download")
	}

	fmt.Fprintf(os.Stderr, "Attempting to download media for message %s...\n", messageID)

	// Create a downloader that implements DownloadableMessage
	var waMediaType whatsmeow.MediaType
	switch mediaType {
	case "image", "sticker":
		waMediaType = whatsmeow.MediaImage
	case "video", "gif":
		waMediaType = whatsmeow.MediaVideo
	case "audio":
		waMediaType = whatsmeow.MediaAudio
	case "document":
		waMediaType = whatsmeow.MediaDocument
	default:
		return false, "", "", "", fmt.Errorf("unsupported media type: %s", mediaType)
	}

	downloadURL := url
	if strings.HasPrefix(url, "/") {
		downloadURL = "https://mmg.whatsapp.net" + url
	}

	downloader := &MediaDownloader{
		URL:           downloadURL,
		DirectPath:    directPath,
		MediaKey:      mediaKey,
		FileLength:    fileLength,
		FileSHA256:    fileSHA256,
		FileEncSHA256: fileEncSHA256,
		MediaType:     waMediaType,
	}

	// Download the media using whatsmeow client
	mediaData, err := client.Download(ctx, downloader)
	if err != nil {
		// The stored direct path/URL is often stale for history-synced media the
		// CDN no longer serves to this device (403/404). Recover the way the
		// official clients do: ask the sender to re-upload and retry with the
		// fresh direct path.
		fmt.Fprintf(os.Stderr, "Direct download failed for %s (%v); attempting media retry...\n", messageID, err)
		retried, rErr := tryMediaRetryDownload(ctx, client, messageStore, messageID, chatJID, mediaKey, fileSHA256, fileEncSHA256, fileLength, waMediaType)
		if rErr != nil {
			return false, "", "", "", fmt.Errorf("failed to download media: %v; media retry also failed: %v", err, rErr)
		}
		mediaData = retried
	}

	// Save the downloaded media to file (owner-only permissions)
	if err := os.WriteFile(localPath, mediaData, 0600); err != nil {
		return false, "", "", "", fmt.Errorf("failed to save media file: %v", err)
	}

	fmt.Fprintf(os.Stderr, "Successfully downloaded %s media (%d bytes)\n", mediaType, len(mediaData))
	return true, mediaType, filename, absPath, nil
}

// Extract direct path from a WhatsApp media URL (preserving query parameters required by WhatsApp MMG CDN)
func extractDirectPathFromURL(url string) string {
	if url == "" {
		return ""
	}
	if strings.HasPrefix(url, "/") {
		return url
	}

	// Find the path part after the domain
	// Example URL: https://mmg.whatsapp.net/v/t62.7118-24/13812002_698058036224062_3424455886509161511_n.enc?ccb=11-4&oh=...
	parts := strings.SplitN(url, ".net/", 2)
	if len(parts) == 2 {
		return "/" + parts[1]
	}

	if idx := strings.Index(url, "://"); idx != -1 {
		rest := url[idx+3:]
		if slash := strings.Index(rest, "/"); slash != -1 {
			return rest[slash:]
		}
	}

	return url
}

// Start a REST API server to expose the WhatsApp client functionality
func startRESTServer(client *whatsmeow.Client, messageStore *MessageStore, storeDir string, port int) *http.Server {
	const maxJSONBodyBytes int64 = 1 << 20 // 1 MiB cap on REST JSON bodies
	expectedToken := bridgeAuthToken()

	writeJSON := func(w http.ResponseWriter, status int, payload interface{}) {
		w.Header().Set("Content-Type", "application/json")
		if status != http.StatusOK {
			w.WriteHeader(status)
		}
		if err := json.NewEncoder(w).Encode(payload); err != nil {
			fmt.Fprintf(os.Stderr, "warning: failed to encode HTTP JSON response: %v\n", err)
		}
	}

	authorize := func(w http.ResponseWriter, r *http.Request) bool {
		if !isAllowedLoopbackHost(r.Host, port) {
			writeJSON(w, http.StatusForbidden, map[string]interface{}{"success": false, "message": "Forbidden host"})
			return false
		}
		if r.Header.Get("Origin") != "" {
			writeJSON(w, http.StatusForbidden, map[string]interface{}{"success": false, "message": "Cross-origin requests are not allowed"})
			return false
		}
		if expectedToken != "" {
			auth := r.Header.Get("Authorization")
			const prefix = "Bearer "
			if !strings.HasPrefix(auth, prefix) {
				writeJSON(w, http.StatusUnauthorized, map[string]interface{}{"success": false, "message": "Unauthorized"})
				return false
			}
			provided := auth[len(prefix):]
			if len(provided) != len(expectedToken) || subtle.ConstantTimeCompare([]byte(provided), []byte(expectedToken)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]interface{}{"success": false, "message": "Unauthorized"})
				return false
			}
		}
		return true
	}

	mux := http.NewServeMux()

	// Handler for sending messages
	mux.HandleFunc("/api/send", func(w http.ResponseWriter, r *http.Request) {
		if !authorize(w, r) {
			return
		}
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"success": false, "message": "Method not allowed"})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)

		var req SendMessageRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "Invalid request format"})
			return
		}
		if req.Recipient == "" {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "Recipient is required"})
			return
		}
		if req.Message == "" && req.MediaPath == "" {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "Message or media path is required"})
			return
		}

		fmt.Fprintf(os.Stderr, "Received /api/send request (has_media=%t, chars=%d)\n", req.MediaPath != "", len(req.Message))

		timeout := 60 * time.Second
		if req.MediaPath != "" {
			timeout = 100 * time.Second
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()

		success, message, sentID := sendWhatsAppMessage(ctx, client, messageStore, storeDir, req)
		if success {
			fmt.Fprintf(os.Stderr, "Message send finished (success=%t)\n", success)
		} else {
			// Log the failure reason too — success=false alone made send
			// failures undebuggable from the bridge stderr stream.
			reason := message
			if len(reason) > 200 {
				reason = reason[:200]
			}
			fmt.Fprintf(os.Stderr, "Message send finished (success=%t, reason=%s)\n", success, reason)
		}

		status := http.StatusOK
		if !success {
			if strings.Contains(message, "outside allowed staging") {
				status = http.StatusForbidden
			} else {
				status = http.StatusInternalServerError
			}
		}
		writeJSON(w, status, SendMessageResponse{
			Success: success,
			Message: message,
			Id:      sentID,
		})
	})

	// Handler for downloading media
	mux.HandleFunc("/api/download", func(w http.ResponseWriter, r *http.Request) {
		if !authorize(w, r) {
			return
		}
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"success": false, "message": "Method not allowed"})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)

		var req DownloadMediaRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "Invalid request format"})
			return
		}
		if req.MessageID == "" || req.ChatJID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "Message ID and Chat JID are required"})
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
		defer cancel()

		success, mediaType, filename, path, err := downloadMedia(ctx, client, messageStore, storeDir, req.MessageID, req.ChatJID)
		if !success || err != nil {
			errMsg := "Unknown error"
			if err != nil {
				errMsg = err.Error()
			}
			status := http.StatusInternalServerError
			if strings.Contains(errMsg, "invalid chat_jid") || strings.Contains(errMsg, "escapes store root") {
				status = http.StatusBadRequest
			}
			writeJSON(w, status, DownloadMediaResponse{
				Success: false,
				Message: fmt.Sprintf("Failed to download media: %s", errMsg),
			})
			return
		}

		writeJSON(w, http.StatusOK, DownloadMediaResponse{
			Success:  true,
			Message:  fmt.Sprintf("Successfully downloaded %s media", mediaType),
			Filename: filename,
			Path:     path,
		})
	})

	// Codexa: group metadata (subject + participant roster) so the desktop
	// workspace can tell the agent who is in a group and @mention them by number.
	mux.HandleFunc("/api/group", func(w http.ResponseWriter, r *http.Request) {
		if !authorize(w, r) {
			return
		}
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"success": false, "message": "Method not allowed"})
			return
		}
		jidStr := r.URL.Query().Get("jid")
		if jidStr == "" {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "jid is required"})
			return
		}
		gjid, err := types.ParseJID(jidStr)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": fmt.Sprintf("bad jid: %v", err)})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		info, err := client.GetGroupInfo(ctx, gjid)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{"success": false, "message": fmt.Sprintf("group info failed: %v", err)})
			return
		}
		participants := make([]map[string]interface{}, 0, len(info.Participants))
		for _, p := range info.Participants {
			pname := p.JID.User
			if contact, cerr := client.Store.Contacts.GetContact(ctx, p.JID); cerr == nil {
				if contact.FullName != "" {
					pname = contact.FullName
				} else if contact.PushName != "" {
					pname = contact.PushName
				}
			}
			participants = append(participants, map[string]interface{}{
				"jid":      p.JID.String(),
				"user":     p.JID.User,
				"name":     pname,
				"is_admin": p.IsAdmin || p.IsSuperAdmin,
			})
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"success":      true,
			"jid":          gjid.String(),
			"subject":      info.Name,
			"count":        len(participants),
			"participants": participants,
		})
	})

	// Codexa: react to a message with an emoji ("" removes the reaction).
	mux.HandleFunc("/api/react", func(w http.ResponseWriter, r *http.Request) {
		if !authorize(w, r) {
			return
		}
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"success": false, "message": "Method not allowed"})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
		var req struct {
			ChatJID   string `json:"chat_jid"`
			MessageID string `json:"message_id"`
			SenderJID string `json:"sender_jid"`
			FromMe    bool   `json:"from_me"`
			Emoji     string `json:"emoji"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ChatJID == "" || req.MessageID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "chat_jid and message_id are required"})
			return
		}
		chat, err := types.ParseJID(req.ChatJID)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": fmt.Sprintf("bad chat jid: %v", err)})
			return
		}
		// The reacted-to message's author: ourselves, the other side of a DM, or
		// (in a group) the participant — looked up from the store when not given.
		sender := types.EmptyJID
		fromMe := req.FromMe
		senderStr := req.SenderJID
		if senderStr == "" {
			var storedSender string
			var storedFromMe bool
			if qerr := messageStore.db.QueryRow("SELECT COALESCE(sender, ''), is_from_me FROM messages WHERE id = ? AND chat_jid = ?", req.MessageID, req.ChatJID).Scan(&storedSender, &storedFromMe); qerr == nil {
				fromMe = fromMe || storedFromMe
				senderStr = storedSender
			}
		}
		if !fromMe {
			switch {
			case senderStr != "" && strings.Contains(senderStr, "@"):
				if sj, perr := types.ParseJID(senderStr); perr == nil {
					sender = sj
				}
			case senderStr != "" && chat.Server == types.GroupServer:
				sender = types.JID{User: senderStr, Server: types.DefaultUserServer}
			default:
				sender = chat
			}
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		resp, err := client.SendMessage(ctx, chat, client.BuildReaction(chat, sender, types.MessageID(req.MessageID), req.Emoji))
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{"success": false, "message": fmt.Sprintf("reaction failed: %v", err)})
			return
		}
		// Persist our own reaction (or its removal) with the store: whatsmeow
		// does not echo our own reaction back as an event, so without this the
		// chip would live only in the desktop's live map until a restart.
		ownSender := ""
		if client.Store.ID != nil {
			ownSender = client.Store.ID.ToNonAD().String()
		}
		if req.Emoji == "" {
			if rerr := messageStore.DeleteReaction(req.MessageID, req.ChatJID, ownSender); rerr != nil {
				fmt.Fprintf(os.Stderr, "warning: could not delete own reaction %s: %v\n", req.MessageID, rerr)
			}
		} else {
			if rerr := messageStore.StoreReaction(req.MessageID, req.ChatJID, ownSender, req.Emoji, time.Now().UnixMilli()); rerr != nil {
				fmt.Fprintf(os.Stderr, "warning: could not store own reaction %s: %v\n", req.MessageID, rerr)
			}
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{"success": true, "message": "reacted", "id": resp.ID})
	})

	// Codexa: delete one of OUR OWN messages for everyone (e.g. a "Thinking…"
	// placeholder a turn ended up not needing).
	mux.HandleFunc("/api/revoke", func(w http.ResponseWriter, r *http.Request) {
		if !authorize(w, r) {
			return
		}
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"success": false, "message": "Method not allowed"})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
		var req struct {
			ChatJID   string `json:"chat_jid"`
			MessageID string `json:"message_id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ChatJID == "" || req.MessageID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "chat_jid and message_id are required"})
			return
		}
		chat, err := types.ParseJID(req.ChatJID)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": fmt.Sprintf("bad chat jid: %v", err)})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		if _, err := client.SendMessage(ctx, chat, client.BuildRevoke(chat, types.EmptyJID, types.MessageID(req.MessageID))); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{"success": false, "message": fmt.Sprintf("revoke failed: %v", err)})
			return
		}
		if derr := messageStore.DeleteMessage(req.MessageID, req.ChatJID); derr != nil {
			fmt.Fprintf(os.Stderr, "warning: could not delete revoked message %s: %v\n", req.MessageID, derr)
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{"success": true, "message": "revoked"})
	})

	// Codexa: ask the owner's phone for OLDER history of one chat (the messages
	// before the oldest one stored). The answer arrives asynchronously as an
	// ON_DEMAND history sync, which handleHistorySync stores like any other.
	mux.HandleFunc("/api/history", func(w http.ResponseWriter, r *http.Request) {
		if !authorize(w, r) {
			return
		}
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"success": false, "message": "Method not allowed"})
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
		var req struct {
			ChatJID string `json:"chat_jid"`
			Count   int    `json:"count"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.ChatJID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": "chat_jid is required"})
			return
		}
		if req.Count <= 0 || req.Count > 500 {
			req.Count = 50
		}
		chat, err := types.ParseJID(req.ChatJID)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"success": false, "message": fmt.Sprintf("bad chat jid: %v", err)})
			return
		}
		var oldestID string
		var oldestFromMe bool
		var oldestTS time.Time
		if err := messageStore.db.QueryRow(
			"SELECT id, is_from_me, timestamp FROM messages WHERE chat_jid = ? ORDER BY timestamp ASC LIMIT 1", req.ChatJID,
		).Scan(&oldestID, &oldestFromMe, &oldestTS); err != nil {
			writeJSON(w, http.StatusNotFound, map[string]interface{}{"success": false, "message": "no stored message to anchor the request on"})
			return
		}
		info := &types.MessageInfo{
			MessageSource: types.MessageSource{Chat: chat, IsFromMe: oldestFromMe, IsGroup: chat.Server == types.GroupServer},
			ID:            types.MessageID(oldestID),
			Timestamp:     oldestTS,
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		if _, err := client.SendPeerMessage(ctx, client.BuildHistorySyncRequest(info, req.Count)); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{"success": false, "message": fmt.Sprintf("history request failed: %v", err)})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{"success": true, "message": "requested", "oldest_id": oldestID})
	})

	// Start the server. LOOPBACK ONLY with strict timeouts and dedicated ServeMux.
	serverAddr := fmt.Sprintf("127.0.0.1:%d", port)
	fmt.Fprintf(os.Stderr, "Starting REST API server on %s...\n", serverAddr)

	srv := &http.Server{
		Addr:              serverAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	// Run server in a goroutine; fatal bind/serve failure must alert supervisor and exit for restart.
	go func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			fmt.Fprintf(os.Stderr, "REST API server error: %v\n", err)
			emitConnection("rest_server_error", err.Error())
			exitForRestart(2, fmt.Sprintf("REST API server failed: %v", err))
		}
	}()
	return srv
}

func main() {
	appCtx, appCancel := context.WithCancel(context.Background())
	defer appCancel()

	// Set up logger. Kept at ERROR to minimise noise; structured "@@WA_EVT@@"
	// lines own stdout exclusively.
	logger := waLog.Stdout("Client", "ERROR", true)
	logger.Infof("Starting WhatsApp client...")

	// Create database connection for storing session data
	dbLog := waLog.Stdout("Database", "ERROR", true)

	storeDir := resolveStoreDir()
	// Create directory for database if it doesn't exist (owner-only permissions)
	if err := os.MkdirAll(storeDir, 0700); err != nil {
		logger.Errorf("Failed to create store directory: %v", err)
		return
	}

	waDbPath := filepath.Join(storeDir, "whatsapp.db")
	container, err := sqlstore.New(appCtx, "sqlite3", fmt.Sprintf("file:%s?_foreign_keys=on", waDbPath), dbLog)
	if err != nil {
		logger.Errorf("Failed to connect to database: %v", err)
		return
	}

	// Get device store - This contains session information
	deviceStore, err := container.GetFirstDevice(appCtx)
	if err != nil {
		if err == sql.ErrNoRows {
			// No device exists, create one
			deviceStore = container.NewDevice()
			logger.Infof("Created new device")
		} else {
			logger.Errorf("Failed to get device: %v", err)
			return
		}
	}

	// Codexa: ask the phone for its FULL history when this device is paired (the
	// default is a short "recent" window, which is why older chats never showed up).
	// Only read at pairing time; an already-linked device keeps what it has and
	// pulls older messages on demand through /api/history.
	waDeviceStore.DeviceProps.RequireFullSync = proto.Bool(true)
	if hs := waDeviceStore.DeviceProps.HistorySyncConfig; hs != nil {
		hs.FullSyncDaysLimit = proto.Uint32(3650)
		hs.FullSyncSizeMbLimit = proto.Uint32(4096)
	}

	// Create client instance
	client := whatsmeow.NewClient(deviceStore, logger)
	if client == nil {
		logger.Errorf("Failed to create WhatsApp client")
		return
	}

	// Initialize message store
	messageStore, err := NewMessageStore(storeDir)
	if err != nil {
		logger.Errorf("Failed to initialize message store: %v", err)
		return
	}
	defer messageStore.Close()

	// Codexa: proof of life for the desktop supervisor, cancelled cleanly on shutdown.
	startHeartbeat(appCtx, client)

	// Setup event handling for messages and history sync
	client.AddEventHandler(func(evt interface{}) {
		token := handlerEnter()
		defer handlerExit(token)
		switch v := evt.(type) {
		case *events.Disconnected:
			// whatsmeow auto-reconnects; the app shows "reconnecting" meanwhile.
			emitConnection("disconnected", "socket closed; auto-reconnecting")

		case *events.KeepAliveTimeout:
			emitConnection("keepalive_timeout", fmt.Sprintf("errors=%d last_success=%s", v.ErrorCount, v.LastSuccess.Format(time.RFC3339)))

		case *events.KeepAliveRestored:
			emitConnection("keepalive_restored", "")

		case *events.StreamReplaced:
			// Another client with THIS device's keys connected (often a leftover
			// bridge process). whatsmeow does not reconnect after this.
			emitConnection("stream_replaced", "another session with the same device keys connected")
			exitForRestart(3, "stream replaced")

		case *events.StreamError:
			emitConnection("stream_error", v.Code)

		case *events.ConnectFailure:
			emitConnection("connect_failure", fmt.Sprintf("%d %s", int(v.Reason), v.Message))
			// Auth, ban and version rejections are not transient: a restart cannot fix
			// them, so the desktop shows the reason instead of looping restarts.
			switch v.Reason {
			case events.ConnectFailureLoggedOut, events.ConnectFailureTempBanned,
				events.ConnectFailureClientOutdated, events.ConnectFailureBadUserAgent:
			default:
				exitForRestart(4, "connect failure")
			}

		case *events.TemporaryBan:
			emitConnection("temporary_ban", v.String())

		case *events.ClientOutdated:
			emitConnection("client_outdated", "WhatsApp rejected this client version — the bridge needs a whatsmeow update")

		case *events.Message:
			// Process regular messages
			handleMessage(client, messageStore, v, logger)

		case *events.HistorySync:
			// Process history sync events
			handleHistorySync(client, messageStore, v, logger)

		case *events.Connected:
			logger.Infof("Connected to WhatsApp")
			emitConnected(client)

		case *events.LoggedOut:
			logger.Warnf("Device logged out, please scan QR code to log in again")
			emitEvent(map[string]interface{}{"type": "logged_out"})

		case *events.MediaRetry:
			// A sender re-uploaded media we requested via a retry receipt —
			// hand the encrypted notification to the waiting /api/download call.
			deliverMediaRetry(v)
		}
	})

	// Create channel to track connection success
	connected := make(chan bool, 1)

	// Connect to WhatsApp
	if client.Store.ID == nil {
		// No ID stored, this is a new client, need to pair with phone
		qrChan, _ := client.GetQRChannel(appCtx)
		err = client.Connect()
		if err != nil {
			logger.Errorf("Failed to connect: %v", err)
			return
		}

		// Emit the QR code so the desktop app can render it in-app for pairing.
		for evt := range qrChan {
			if evt.Event == "code" {
				emitEvent(map[string]interface{}{"type": "qr", "code": evt.Code})
			} else if evt.Event == "success" {
				connected <- true
				break
			}
		}

		// Wait for connection
		select {
		case <-connected:
			fmt.Fprintln(os.Stderr, "Successfully connected and authenticated!")
		case <-time.After(3 * time.Minute):
			logger.Errorf("Timeout waiting for QR code scan")
			emitEvent(map[string]interface{}{"type": "qr_timeout"})
			return
		}
	} else {
		// Already logged in, just connect
		err = client.Connect()
		if err != nil {
			logger.Errorf("Failed to connect: %v", err)
			return
		}
		connected <- true
	}

	// Wait a moment for connection to stabilize
	time.Sleep(2 * time.Second)

	if !client.IsConnected() {
		logger.Errorf("Failed to establish stable connection")
		emitEvent(map[string]interface{}{"type": "disconnected"})
		return
	}

	fmt.Fprintln(os.Stderr, "Connected to WhatsApp!")
	emitConnected(client)

	// Start REST API server
	restSrv := startRESTServer(client, messageStore, storeDir, codexaPort())

	// Create a channel to keep the main goroutine alive
	exitChan := make(chan os.Signal, 1)
	signal.Notify(exitChan, syscall.SIGINT, syscall.SIGTERM)

	fmt.Fprintln(os.Stderr, "REST server is running. Press Ctrl+C to disconnect and exit.")

	// Wait for termination signal
	<-exitChan

	fmt.Fprintln(os.Stderr, "Disconnecting...")
	appCancel()
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
	_ = restSrv.Shutdown(shutCtx)
	shutCancel()
	// Disconnect client
	client.Disconnect()
}

// GetChatName determines the appropriate name for a chat based on JID and other info
func GetChatName(client *whatsmeow.Client, messageStore *MessageStore, jid types.JID, chatJID string, conversation interface{}, sender string, logger waLog.Logger) string {
	// First, check if chat already exists in database with a name
	var existingName string
	err := messageStore.db.QueryRow("SELECT name FROM chats WHERE jid = ?", chatJID).Scan(&existingName)
	if err == nil && existingName != "" {
		// Chat exists with a name, use that
		logger.Infof("Using existing chat name for %s: %s", chatJID, existingName)
		return existingName
	}

	// Need to determine chat name
	var name string

	if jid.Server == "g.us" {
		// This is a group chat
		logger.Infof("Getting name for group: %s", chatJID)

		// Use conversation data if provided (from history sync)
		if conversation != nil {
			// Extract name from conversation if available
			// This uses type assertions to handle different possible types
			var displayName, convName *string
			// Try to extract the fields we care about regardless of the exact type
			v := reflect.ValueOf(conversation)
			if v.Kind() == reflect.Ptr && !v.IsNil() {
				v = v.Elem()

				// Try to find DisplayName field
				if displayNameField := v.FieldByName("DisplayName"); displayNameField.IsValid() && displayNameField.Kind() == reflect.Ptr && !displayNameField.IsNil() {
					dn := displayNameField.Elem().String()
					displayName = &dn
				}

				// Try to find Name field
				if nameField := v.FieldByName("Name"); nameField.IsValid() && nameField.Kind() == reflect.Ptr && !nameField.IsNil() {
					n := nameField.Elem().String()
					convName = &n
				}
			}

			// Use the name we found
			if displayName != nil && *displayName != "" {
				name = *displayName
			} else if convName != nil && *convName != "" {
				name = *convName
			}
		}

		// If we didn't get a name, try group info
		if name == "" {
			groupInfo, err := client.GetGroupInfo(context.Background(), jid)
			if err == nil && groupInfo.Name != "" {
				name = groupInfo.Name
			} else {
				// Fallback name for groups
				name = fmt.Sprintf("Group %s", jid.User)
			}
		}

		logger.Infof("Using group name: %s", name)
	} else {
		// This is an individual contact
		logger.Infof("Getting name for contact: %s", chatJID)

		// Just use contact info (full name)
		contact, err := client.Store.Contacts.GetContact(context.Background(), jid)
		if err == nil && contact.FullName != "" {
			name = contact.FullName
		} else if sender != "" {
			// Fallback to sender
			name = sender
		} else {
			// Last fallback to JID
			name = jid.User
		}

		logger.Infof("Using contact name: %s", name)
	}

	return name
}

// Handle history sync events
func handleHistorySync(client *whatsmeow.Client, messageStore *MessageStore, historySync *events.HistorySync, logger waLog.Logger) {
	fmt.Fprintf(os.Stderr, "Received history sync event with %d conversations\n", len(historySync.Data.Conversations))

	syncedCount := 0
	for _, conversation := range historySync.Data.Conversations {
		// Parse JID from the conversation
		if conversation.ID == nil {
			continue
		}

		chatJID := *conversation.ID

		// Try to parse the JID
		jid, err := types.ParseJID(chatJID)
		if err != nil {
			logger.Warnf("Failed to parse JID %s: %v", chatJID, err)
			continue
		}

		// Get appropriate chat name by passing the history sync conversation directly
		name := GetChatName(client, messageStore, jid, chatJID, conversation, "", logger)

		// Process messages
		messages := conversation.Messages
		if len(messages) > 0 {
			// Update chat with latest message timestamp
			latestMsg := messages[0]
			if latestMsg == nil || latestMsg.Message == nil {
				continue
			}

			// Get timestamp from message info
			timestamp := time.Time{}
			if ts := latestMsg.Message.GetMessageTimestamp(); ts != 0 {
				timestamp = time.Unix(int64(ts), 0)
			} else {
				continue
			}

			if err := messageStore.StoreChat(chatJID, name, timestamp); err != nil {
				logger.Warnf("Failed to store synced chat %s: %v", chatJID, err)
			}

			// Store messages
			for _, msg := range messages {
				if msg == nil || msg.Message == nil {
					continue
				}

				// Get message timestamp first so fallback media filenames use it
				msgTimestamp := time.Time{}
				if ts := msg.Message.GetMessageTimestamp(); ts != 0 {
					msgTimestamp = time.Unix(int64(ts), 0)
				} else {
					continue
				}

				// History-sync messages arrive still wrapped (disappearing-message and
				// view-once envelopes) — unwrap like live events are, or their text and
				// media are lost.
				if inner := unwrapHistoryMessage(msg.Message.Message); inner != nil {
					msg.Message.Message = inner
				}

				// Extract text content (captions included — see extractTextContent)
				var content string
				if msg.Message.Message != nil {
					content = extractTextContent(msg.Message.Message)
				}

				// Extract media info using the message's actual timestamp
				var mediaType, filename, url string
				var mediaKey, fileSHA256, fileEncSHA256 []byte
				var fileLength uint64

				if msg.Message.Message != nil {
					mediaType, filename, url, mediaKey, fileSHA256, fileEncSHA256, fileLength = extractMediaInfo(msg.Message.Message, msgTimestamp)
				}

				// Skip messages with no content and no media
				if content == "" && mediaType == "" {
					continue
				}

				// Determine sender
				var sender string
				isFromMe := false
				if msg.Message.Key != nil {
					if msg.Message.Key.FromMe != nil {
						isFromMe = *msg.Message.Key.FromMe
					}
					if !isFromMe && msg.Message.Key.Participant != nil && *msg.Message.Key.Participant != "" {
						sender = *msg.Message.Key.Participant
					} else if isFromMe && client.Store.ID != nil {
						sender = client.Store.ID.User
					} else {
						sender = jid.User
					}
				} else {
					sender = jid.User
				}

				// Store message
				msgID := ""
				if msg.Message.Key != nil && msg.Message.Key.ID != nil {
					msgID = *msg.Message.Key.ID
				}

				// A synced reply carries its quote in the inner message's
				// ContextInfo, like a live one — store it with the row so a
				// reloaded thread shows the quote above the reply.
				qID, qText, qSender := quotedContext(msg.Message.Message)

				err = messageStore.StoreMessage(
					msgID,
					chatJID,
					sender,
					content,
					msgTimestamp,
					isFromMe,
					mediaType,
					filename,
					url,
					mediaKey,
					fileSHA256,
					fileEncSHA256,
					fileLength,
					qID,
					qText,
					qSender,
				)
				if err != nil {
					logger.Warnf("Failed to store history message: %v", err)
				} else {
					syncedCount++
				}
			}
		}
	}

	fmt.Fprintf(os.Stderr, "History sync complete. Stored %d messages.\n", syncedCount)
	emitEvent(map[string]interface{}{"type": "history_synced", "count": syncedCount})
}

// Request history sync from the server
func requestHistorySync(client *whatsmeow.Client) {
	if client == nil {
		fmt.Fprintln(os.Stderr, "Client is not initialized. Cannot request history sync.")
		return
	}

	if !client.IsConnected() {
		fmt.Fprintln(os.Stderr, "Client is not connected. Please ensure you are connected to WhatsApp first.")
		return
	}

	if client.Store.ID == nil {
		fmt.Fprintln(os.Stderr, "Client is not logged in. Please scan the QR code first.")
		return
	}

	// Build and send a history sync request
	historyMsg := client.BuildHistorySyncRequest(nil, 100)
	if historyMsg == nil {
		fmt.Fprintln(os.Stderr, "Failed to build history sync request.")
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, err := client.SendMessage(ctx, types.JID{
		Server: "s.whatsapp.net",
		User:   "status",
	}, historyMsg)

	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to request history sync: %v\n", err)
	} else {
		fmt.Fprintln(os.Stderr, "History sync requested. Waiting for server response...")
	}
}

// analyzeOggOpus tries to extract duration and generate a simple waveform from an Ogg Opus file
func analyzeOggOpus(data []byte) (duration uint32, waveform []byte, err error) {
	// Try to detect if this is a valid Ogg file by checking for the "OggS" signature
	// at the beginning of the file
	if len(data) < 4 || string(data[0:4]) != "OggS" {
		return 0, nil, fmt.Errorf("not a valid Ogg file (missing OggS signature)")
	}

	// Parse Ogg pages to find the last page with a valid granule position
	var lastGranule uint64
	var sampleRate uint32 = 48000 // Default Opus sample rate
	var preSkip uint16 = 0
	var foundOpusHead bool

	// Scan through the file looking for Ogg pages
	for i := 0; i < len(data); {
		// Check if we have enough data to read Ogg page header
		if i+27 >= len(data) {
			break
		}

		// Verify Ogg page signature
		if string(data[i:i+4]) != "OggS" {
			// Skip until next potential page
			i++
			continue
		}

		// Extract header fields
		granulePos := binary.LittleEndian.Uint64(data[i+6 : i+14])
		pageSeqNum := binary.LittleEndian.Uint32(data[i+18 : i+22])
		numSegments := int(data[i+26])

		// Extract segment table
		if i+27+numSegments >= len(data) {
			break
		}
		segmentTable := data[i+27 : i+27+numSegments]

		// Calculate page size
		pageSize := 27 + numSegments
		for _, segLen := range segmentTable {
			pageSize += int(segLen)
		}

		// Check if we're looking at an OpusHead packet (should be in first few pages)
		if !foundOpusHead && pageSeqNum <= 1 && i+pageSize <= len(data) {
			// Look for "OpusHead" marker in this page
			pageData := data[i : i+pageSize]
			headPos := bytes.Index(pageData, []byte("OpusHead"))
			if headPos >= 0 && headPos+24 <= len(pageData) {
				// Found OpusHead, extract sample rate and pre-skip
				// OpusHead format: Magic(8) + Version(1) + Channels(1) + PreSkip(2) + SampleRate(4) + ...
				headPos += 8 // Skip "OpusHead" marker
				preSkip = binary.LittleEndian.Uint16(pageData[headPos+2 : headPos+4])
				sampleRate = binary.LittleEndian.Uint32(pageData[headPos+4 : headPos+8])
				if sampleRate == 0 {
					sampleRate = 48000
				}
				foundOpusHead = true
				fmt.Fprintf(os.Stderr, "Found OpusHead: sampleRate=%d, preSkip=%d\n", sampleRate, preSkip)
			}
		}

		// Keep track of last valid granule position
		if granulePos != 0 {
			lastGranule = granulePos
		}

		// Move to next page
		i += pageSize
	}

	if !foundOpusHead {
		fmt.Fprintln(os.Stderr, "Warning: OpusHead not found, using default values")
	}

	// Calculate duration based on granule position
	if lastGranule > uint64(preSkip) {
		// Formula for duration: (lastGranule - preSkip) / sampleRate
		durationSeconds := float64(lastGranule-uint64(preSkip)) / float64(sampleRate)
		duration = uint32(math.Ceil(durationSeconds))
		fmt.Fprintf(os.Stderr, "Calculated Opus duration from granule: %f seconds (lastGranule=%d)\n",
			durationSeconds, lastGranule)
	} else {
		// Fallback to rough estimation if granule position not found
		fmt.Fprintln(os.Stderr, "Warning: No valid granule position found, using estimation")
		durationEstimate := float64(len(data)) / 2000.0 // Very rough approximation
		duration = uint32(durationEstimate)
	}

	// Make sure we have a reasonable duration (at least 1 second, at most 300 seconds)
	if duration < 1 {
		duration = 1
	} else if duration > 300 {
		duration = 300
	}

	// Generate waveform
	waveform = placeholderWaveform(duration)

	fmt.Fprintf(os.Stderr, "Ogg Opus analysis: size=%d bytes, calculated duration=%d sec, waveform=%d bytes\n",
		len(data), duration, len(waveform))

	return duration, waveform, nil
}

// min returns the smaller of x or y
func min(x, y int) int {
	if x < y {
		return x
	}
	return y
}

// placeholderWaveform generates a synthetic waveform for WhatsApp voice messages
// using crypto/rand jitter rather than weak math/rand global state.
func placeholderWaveform(duration uint32) []byte {
	// WhatsApp expects a 64-byte waveform for voice messages
	const waveformLength = 64
	waveform := make([]byte, waveformLength)
	jitter := make([]byte, waveformLength)
	if _, err := rand.Read(jitter); err != nil {
		fmt.Fprintf(os.Stderr, "warning: crypto/rand waveform jitter failed: %v\n", err)
	}

	// Base amplitude and frequency - longer messages get faster frequency
	baseAmplitude := 35.0
	frequencyFactor := float64(min(int(duration), 120)) / 30.0

	for i := range waveform {
		pos := float64(i) / float64(waveformLength)
		val := baseAmplitude * math.Sin(pos*math.Pi*frequencyFactor*8)
		val += (baseAmplitude / 2) * math.Sin(pos*math.Pi*frequencyFactor*16)
		val += ((float64(jitter[i]) / 255.0) - 0.5) * 15
		fadeInOut := math.Sin(pos * math.Pi)
		val = val * (0.7 + 0.3*fadeInOut)
		val = val + 50
		if val < 0 {
			val = 0
		} else if val > 100 {
			val = 100
		}
		waveform[i] = byte(val)
	}

	return waveform
}
