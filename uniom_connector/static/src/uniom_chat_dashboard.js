/** @odoo-module **/
// Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
// copyright and licensing details.
import { Component, onMounted, onWillStart, onWillUnmount, useRef, useState } from "@odoo/owl";
import { router, routerBus } from "@web/core/browser/router";
import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";
import { _t } from "@web/core/l10n/translation";
import { deserializeDateTime, formatDate } from "@web/core/l10n/dates";
import { localization } from "@web/core/l10n/localization";
import { user } from "@web/core/user";

const { DateTime } = luxon;

// Chat fields guaranteed by the backend contract. `avatar_url` is computed
// server-side from the linked contact or the messenger profile picture.
const CHAT_FIELDS = [
    "display_name",
    "chat_id",
    "chat_type",
    "partner_id",
    "connection_id",
    "messenger_title",
    "messenger_username",
    "messenger_photo_url",
    "avatar_url",
    "last_message_preview",
    "last_message_date",
    "last_message_kind",
    "unread_count",
    "last_seen_label",
    "last_seen_at",
    "last_seen_is_exact",
    "presence_updated_at",
];

// Optional helpers some backends expose; they are only requested when the
// server actually defines them (see `detectOptionalChatFields`).
const OPTIONAL_CHAT_FIELDS = ["last_message_direction", "last_message_state"];

const MESSAGE_FIELDS = [
    "direction",
    "body",
    "message_kind",
    "state",
    "error_message",
    "date_sent",
    "date_edited",
    "edit_count",
    "seen_state",
    "seen_count",
    "views_count",
    "deleted_on_messenger",
    "create_date",
    "uniom_message_id",
    "uniom_update_id",
    "is_read",
    "attachment_ids",
    "chat_session_id",
    "poll_question",
    "poll_options_json",
];

const ATTACHMENT_FIELDS = ["name", "mimetype", "file_size"];

const CHAT_LIMIT = 150;
const THREAD_PAGE_SIZE = 30;
// The thread is chronological by send time, not by local id: history
// backfill inserts old gateway messages with brand-new local ids, so id order
// would put them at the end of the conversation. Unresolved outbound rows have
// no date_sent yet and PostgreSQL sorts NULLs first on DESC, which keeps them
// at the newest end of the thread.
const MESSAGE_ORDER = "date_sent desc, id desc";
const SEARCH_DEBOUNCE_MS = 300;
const POLL_INTERVAL_MS = 8000;
const TYPING_THROTTLE_MS = 5000;
const PIN_TOLERANCE_PX = 48;
const THREAD_CACHE_TTL_MS = 5 * 60 * 1000;
const STATE_SYNC_MS = 60 * 1000;

// Messenger platforms with a bundled official icon, mirroring the `platform`
// selection on uniom.connection. Filenames follow the Uniom frontend assets
// (bale/rubika ship PNG, the rest SVG). Unknown platforms get the dot.
const PLATFORM_ICON_FILES = {
    bale: "bale.png",
    rubika: "rubika.png",
    eitaa: "eitaa.svg",
    soroushplus: "soroushplus.svg",
    telegram: "telegram.svg",
};
const PLATFORM_ICON_BASE = "/uniom_connector/static/img/platforms/";

const KIND_ICONS = {
    photo: "fa-camera",
    document: "fa-file-o",
    video: "fa-video-camera",
    audio: "fa-volume-up",
    voice: "fa-microphone",
    sticker: "fa-smile-o",
    location: "fa-map-marker",
    contact: "fa-user",
    poll: "fa-bar-chart",
    text: "fa-comment-o",
    unknown: "fa-comment-o",
};

/**
 * WhatsApp-style two-pane messenger: conversation list on one side, chat
 * bubbles with a composer on the other. Data lives on uniom.chat /
 * uniom.message; sending goes through the same queued, retried pipeline as
 * every other Uniom message.
 *
 * The list is fetched server-side (debounced search, filter tabs and a
 * per-connection filter); the thread is refreshed by the bus notification
 * `uniom.message/new` with an 8 second polling fallback while the tab is
 * visible. No message body ever crosses the bus — the payload only carries
 * ids, so the client re-reads through the ORM and record rules apply.
 */
export class UniomChatDashboard extends Component {
    setup() {
        this.orm = useService("orm");
        this.actionService = useService("action");
        this.notificationService = useService("notification");
        this.busService = useService("bus_service");
        // keep the deep-link chat id across router pushes (back/forward,
        // canonical /odoo/ URLs); unlocked keys are dropped from the URL
        router.addLockedKey("uniom_chat_id");
        router.addLockedKey("uniom_message_id");

        this.threadRef = useRef("thread");
        this.composerRef = useRef("composer");
        this.messageSearchRef = useRef("messageSearchInput");
        this.fileInputRef = useRef("fileInput");
        this.editInputRef = useRef("editInput");

        this._timers = {};
        this._destroyed = false;
        this._chatsSeq = 0;
        this._chatsLoadedOnce = false;
        this._pendingSeq = 0;
        this._polling = false;
        this._lastTypingAt = 0;
        this._lastErrorAt = 0;
        this._lastStateSyncAt = 0;
        this._messageSearchSeq = 0;
        this._pendingFocusMessageId = null;
        this._manualUnread = new Set();
        this._attachmentCache = new Map();
        this._threadCache = new Map();
        this._lastDirectionByChat = new Map();
        this._stickToBottom = true;
        this._userScrolling = false;
        this._userScrollTimer = null;
        this._optionalChatFields = [];
        this._displayNameSearchable = false;
        this._locale = user.lang || "en-US";
        this.isRtl = ["ar", "fa", "he", "ur", "ckb"].includes(
            (user.lang || "").slice(0, 2).toLowerCase()
        );

        this.state = useState({
            chats: [],
            connections: [],
            activeId: null,
            activeChat: null,
            messages: [],
            search: "",
            filter: "all",
            connectionId: null,
            outgoingSide: "right",
            loadingChats: true,
            loadingMessages: false,
            loadingOlder: false,
            refreshing: false,
            sending: false,
            uploading: false,
            syncingPresence: false,
            totalUnread: 0,
            failedChatIds: [],
            hasMoreHistory: true,
            brokenAvatars: [],
            menu: null,
            forward: null,
            editDialog: null,
            confirmDialog: null,
            dialog: null,
            profileOpen: false,
            profileTab: "media",
            profilePartner: null,
            profileMembers: [],
            profileMembersCursor: false,
            profileMembersLoading: false,
            profileMemberQuery: "",
            messageSearchOpen: false,
            messageSearchQuery: "",
            messageSearchResults: [],
            messageSearchLoading: false,
            voicePlayingId: null,
            voiceDurations: {},
        });

        onWillStart(async () => {
            await this.detectOptionalChatFields();
            await Promise.all([
                this.loadConnections(),
                this.loadOutgoingSide(),
                this.refreshSidebar(),
            ]);
        });

        onMounted(() => {
            this.startBus();
            this.startPolling();
            this._onVisibilityChange = () => this.onVisibilityChange();
            this._onRouteChange = () => this.onRouteChange();
            this._onKeydown = (ev) => {
                if (ev.key === "Escape") {
                    this.closeMessageMenu();
                    this.closeForward();
                    this.closeMessageSearch();
                    this.closeProfile();
                    this.closeDialog();
                }
            };
            document.addEventListener("visibilitychange", this._onVisibilityChange);
            document.addEventListener("keydown", this._onKeydown);
            routerBus.addEventListener("ROUTE_CHANGE", this._onRouteChange);
            const chatId = this.routeChatId();
            if (chatId) {
                this.openChatById(chatId, this.routeMessageId());
            }
        });

        onWillUnmount(() => {
            this._destroyed = true;
            this.stopBus();
            this.stopPolling();
            this.clearTimer("search");
            this.clearTimer("sidebarRefresh");
            this.clearTimer("threadSync");
            window.clearTimeout(this._messageSearchTimer);
            if (this._onVisibilityChange) {
                document.removeEventListener("visibilitychange", this._onVisibilityChange);
            }
            if (this._onKeydown) {
                document.removeEventListener("keydown", this._onKeydown);
            }
            if (this._onRouteChange) {
                routerBus.removeEventListener("ROUTE_CHANGE", this._onRouteChange);
            }
        });
    }

    // ------------------------------------------------------------------
    // Static labels (every user-facing string is translated)
    // ------------------------------------------------------------------
    get labels() {
        return {
            conversations: _t("Conversations"),
            searchPlaceholder: _t("Search conversations..."),
            all: _t("All"),
            unread: _t("Unread"),
            failed: _t("Failed"),
            allConnections: _t("All connections"),
            refresh: _t("Refresh"),
            newChat: _t("New conversation"),
            manage: _t("Manage connections"),
            emptyTitle: _t("No conversations yet"),
            emptyHint: _t(
                "Connect your messenger account and the conversations will show up here."
            ),
            emptyFiltered: _t("No conversations match your search or filters."),
            loading: _t("Loading conversations..."),
            failedBadge: _t("Some messages could not be sent"),
            selectChat: _t("Select a conversation to start chatting."),
            noMessages: _t("No messages yet. Say hello!"),
            loadOlder: _t("Load older messages"),
            openPartner: _t("Open contact"),
            linkPartner: _t("Link contact"),
            syncPresence: _t("Sync presence"),
            composerPlaceholder: _t("Type a message"),
            channelComposer: _t("Write a channel post"),
            searchInConversation: _t("Search in this conversation"),
            noMessageResults: _t("No messages found"),
            views: _t("Views"),
            profileInfo: _t("Profile info"),
            editChat: _t("Edit conversation"),
            media: _t("Media"),
            files: _t("Files"),
            links: _t("Links"),
            music: _t("Music"),
            voiceMessages: _t("Voice messages"),
            noSharedMedia: _t("No shared media"),
            members: _t("Members"),
            noMembers: _t("No members to show"),
            loadMoreMembers: _t("Load more members"),
            memberSearchPlaceholder: _t("Search members"),
            copyLink: _t("Copy message link"),
            pollQuestion: _t("Question"),
            pollOptions: _t("Answer options"),
            pollOptionPlaceholder: _t("Option"),
            addPollOption: _t("Add an option"),
            removePollOption: _t("Remove option"),
            createPoll: _t("Create"),
            send: _t("Send"),
            sending: _t("Sending..."),
            attach: _t("Attach a file"),
            uploading: _t("Uploading..."),
            retry: _t("Retry"),
            cancel: _t("Cancel"),
            edit: _t("Edit"),
            delete: _t("Delete"),
            editPrompt: _t("Edit message"),
            deleteConfirm: _t("Delete this message from the messenger?"),
            deleteIncomingConfirm: _t("Remove this message from the conversation?"),
            messageMenu: _t("Message actions"),
            copy: _t("Copy text"),
            copyDone: _t("Copied to the clipboard"),
            forward: _t("Forward"),
            forwardTitle: _t("Forward to"),
            forwarded: _t("Message forwarded"),
            markUnread: _t("Mark as unread"),
            markedUnread: _t("Conversation marked as unread"),
            deletedMessage: _t("This message was deleted"),
            sent: _t("Sent"),
            delivered: _t("Delivered"),
            seen: _t("Seen"),
            read: _t("Read"),
            edited: _t("edited"),
            today: _t("Today"),
            yesterday: _t("Yesterday"),
            online: _t("Online"),
            offline: _t("Offline"),
            presenceUnavailable: _t("Presence unavailable"),
            lastSeenRecently: _t("Last seen recently"),
            lastSeenWeek: _t("Last seen within a week"),
            lastSeenMonth: _t("Last seen within a month"),
            lastSeenLongAgo: _t("Last seen a long time ago"),
            photo: _t("Photo"),
            document: _t("Document"),
            video: _t("Video"),
            audio: _t("Audio"),
            voice: _t("Voice message"),
            sticker: _t("Sticker"),
            location: _t("Location"),
            contact: _t("Contact"),
            poll: _t("Poll"),
            text: _t("Text message"),
            unknown: _t("Message"),
            messageNotSent: _t("Message not sent"),
            failedMessage: _t("Failed"),
            canceled: _t("Canceled"),
            queued: _t("Queued"),
            attachmentNotSent: _t("Attachment not sent"),
            uploadFailed: _t("The file could not be uploaded."),
            chatNotFound: _t("The requested conversation could not be found."),
            genericError: _t("Something went wrong. Please try again."),
            groupChat: _t("Group"),
            supergroupChat: _t("Supergroup"),
            channelChat: _t("Channel"),
        };
    }

    get chatFields() {
        return CHAT_FIELDS.concat(this._optionalChatFields);
    }

    get connectionOptions() {
        return this.state.connections.filter((connection) => connection.active !== false);
    }

    // ------------------------------------------------------------------
    // Data loading
    // ------------------------------------------------------------------
    async detectOptionalChatFields() {
        this._optionalChatFields = [];
        this._displayNameSearchable = false;
        try {
            const fields = await this.orm.call(
                "uniom.chat",
                "fields_get",
                [["display_name"].concat(OPTIONAL_CHAT_FIELDS)],
                { attributes: ["searchable"] }
            );
            this._optionalChatFields = OPTIONAL_CHAT_FIELDS.filter(
                (name) => name in (fields || {})
            );
            // A computed display_name without a search method or store flag
            // is ignored by the ORM; partner_id.name covers that case below.
            this._displayNameSearchable = Boolean(
                fields && fields.display_name && fields.display_name.searchable
            );
        } catch {
            // Contract-only backend: ticks simply have no direction to show.
            this._optionalChatFields = [];
            this._displayNameSearchable = false;
        }
    }

    async loadConnections() {
        try {
            this.state.connections = await this.orm.searchRead(
                "uniom.connection",
                [],
                ["name", "platform", "active"],
                { order: "sequence, id" }
            );
        } catch {
            this.state.connections = [];
        }
    }

    async loadOutgoingSide() {
        try {
            // via uniom.chat: ir.config_parameter is settings-only and
            // regular Uniom users would hit AccessError here
            const side = await this.orm.call("uniom.chat", "get_outgoing_side", []);
            this.state.outgoingSide = side === "left" ? "left" : "right";
        } catch {
            this.state.outgoingSide = "right";
        }
    }

    bubbleSide(direction) {
        // WhatsApp default: own messages right, incoming left; the
        // Settings switch swaps both sides at once
        const outgoingRight = this.state.outgoingSide !== "left";
        if (direction === "out") {
            return outgoingRight ? "out" : "in";
        }
        return outgoingRight ? "in" : "out";
    }

    chatDomain() {
        const domain = [];
        if (this.state.filter === "unread") {
            domain.push(["unread_count", ">", 0]);
        } else if (this.state.filter === "failed") {
            domain.push(["message_ids.state", "=", "error"]);
        }
        if (this.state.connectionId) {
            domain.push(["connection_id", "=", this.state.connectionId]);
        }
        const query = (this.state.search || "").trim();
        if (query) {
            const leaves = [];
            if (this._displayNameSearchable) {
                leaves.push(["display_name", "ilike", query]);
            }
            leaves.push(
                ["partner_id.name", "ilike", query],
                ["chat_id", "ilike", query],
                ["messenger_title", "ilike", query],
                ["last_message_preview", "ilike", query]
            );
            for (let index = 0; index < leaves.length - 1; index += 1) {
                domain.push("|");
            }
            domain.push(...leaves);
        }
        return domain;
    }

    async refreshSidebar() {
        const seq = ++this._chatsSeq;
        if (!this.state.chats.length && !this._chatsLoadedOnce) {
            this.state.loadingChats = true;
        }
        const unreadPromise = this.orm
            .searchRead("uniom.chat", [["unread_count", ">", 0]], ["unread_count"])
            .catch(() => []);
        try {
            const [chats, unreadChats, failedChatIds] = await Promise.all([
                this.orm.searchRead("uniom.chat", this.chatDomain(), this.chatFields, {
                    limit: CHAT_LIMIT,
                    order: "last_message_date desc nulls last, id desc",
                }),
                unreadPromise,
                this.loadFailedChatIds(),
            ]);
            if (this._destroyed || seq !== this._chatsSeq) {
                return;
            }
            this.state.chats = chats;
            this.state.totalUnread = unreadChats.reduce(
                (total, chat) => total + (chat.unread_count || 0),
                0
            );
            this.state.failedChatIds = failedChatIds;
            this.syncActiveChatFromList();
        } catch (error) {
            if (!this._destroyed) {
                this.notifyError(error);
            }
        } finally {
            if (seq === this._chatsSeq) {
                this.state.loadingChats = false;
                this._chatsLoadedOnce = true;
            }
        }
    }

    async loadFailedChatIds() {
        try {
            const ids = await this.orm.call("uniom.message", "get_failed_chat_ids", [], {
                limit: 200,
            });
            return (ids || []).filter(Boolean);
        } catch {
            return [];
        }
    }

    syncActiveChatFromList() {
        if (!this.state.activeId) {
            return;
        }
        const fresh = this.state.chats.find((chat) => chat.id === this.state.activeId);
        if (fresh) {
            this.state.activeChat = { ...(this.state.activeChat || {}), ...fresh };
        }
    }

    async refresh() {
        if (this.state.refreshing) {
            return;
        }
        this.state.refreshing = true;
        try {
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
        } finally {
            this.state.refreshing = false;
        }
    }

    async refreshThread() {
        await this.refresh();
    }

    // ------------------------------------------------------------------
    // Conversations
    // ------------------------------------------------------------------
    async openChat(chatId) {
        chatId = Number(chatId);
        if (!chatId) {
            return;
        }
        if (this.state.profileOpen) {
            this.state.profileOpen = false;
        }
        this.closeMessageSearch();
        this.closeDialog();
        const isSame = this.state.activeId === chatId;
        if (!isSame && this.state.activeId) {
            this.cacheActiveThread();
        }
        const cached = this._threadCache.get(chatId);
        const usableCache = cached && Date.now() - cached.at < THREAD_CACHE_TTL_MS;
        const pendingFocus = Boolean(this._pendingFocusMessageId);
        this.state.activeId = chatId;
        const listed = this.state.chats.find((chat) => chat.id === chatId);
        if (listed) {
            this.state.activeChat = listed;
        }
        this.updateRoute(chatId);
        if (!isSame) {
            this._attachmentCache = new Map();
            if (usableCache) {
                this.state.messages = cached.messages;
                this.state.hasMoreHistory = cached.hasMoreHistory;
                this.state.loadingMessages = false;
                await this.nextFrame();
                if (this.threadRef.el) {
                    this.threadRef.el.scrollTop = cached.scrollTop || 0;
                }
                if (!pendingFocus) {
                    this.syncThread().catch(() => {});
                }
            } else {
                this.state.messages = [];
                this.state.hasMoreHistory = true;
                await this.loadThread();
            }
        }
        this._manualUnread.delete(chatId);
        this.markRead(chatId);
        if (!pendingFocus) {
            this.syncThreadStates();
        }
        this.focusComposer();
    }

    cacheActiveThread() {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        this._threadCache.set(chatId, {
            messages: this.state.messages,
            hasMoreHistory: this.state.hasMoreHistory,
            scrollTop: this.threadRef.el ? this.threadRef.el.scrollTop : 0,
            at: Date.now(),
        });
    }

    closeThread() {
        if (this.state.activeId) {
            this.cacheActiveThread();
        }
        if (this._voiceAudio) {
            this._voiceAudio.pause();
            this._voiceAudio = null;
        }
        this.state.voicePlayingId = null;
        this.closeProfile();
        this.closeMessageSearch();
        this.state.activeId = null;
        this.state.activeChat = null;
        this.state.messages = [];
        this.state.hasMoreHistory = true;
        this.updateRoute(null);
    }

    async openChatById(chatId, messageId = null) {
        chatId = Number(chatId);
        if (!chatId) {
            return;
        }
        let chat = this.state.chats.find((item) => item.id === chatId);
        if (!chat) {
            try {
                const records = await this.orm.read("uniom.chat", [chatId], this.chatFields);
                chat = records && records[0];
            } catch (error) {
                this.notifyError(error);
                return;
            }
        }
        if (!chat) {
            this.notificationService.add(this.labels.chatNotFound, {
                title: _t("Uniom"),
                type: "warning",
            });
            return;
        }
        if (!this.state.chats.some((item) => item.id === chat.id)) {
            this.state.chats = [chat, ...this.state.chats];
        }
        this._pendingFocusMessageId = messageId || null;
        try {
            await this.openChat(chat.id);
            if (messageId) {
                await this.nextFrame();
                await this.focusMessage(messageId);
            }
        } finally {
            this._pendingFocusMessageId = null;
        }
        if (messageId) {
            this.syncThreadStates();
        }
    }

    async loadThread() {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        this.state.loadingMessages = true;
        this._stickToBottom = true;
        this._userScrolling = false;
        try {
            const rows = await this.orm.searchRead(
                "uniom.message",
                [["chat_session_id", "=", chatId]],
                MESSAGE_FIELDS,
                { limit: THREAD_PAGE_SIZE, order: MESSAGE_ORDER }
            );
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            const messages = await this.decorateMessages(rows);
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            this.state.messages = messages;
            this.state.hasMoreHistory = rows.length >= THREAD_PAGE_SIZE;
            this.cacheActiveThread();
            this.rememberLastDirection(chatId, messages);
            await this.nextFrame();
            this.scrollToBottom();
            window.setTimeout(() => {
                if (!this._destroyed && this.state.activeId === chatId && this._stickToBottom) {
                    this.scrollToBottom();
                }
            }, 250);
        } catch (error) {
            this.notifyError(error);
        } finally {
            if (this.state.activeId === chatId) {
                this.state.loadingMessages = false;
            }
        }
    }

    /**
     * Re-read the newest page of the thread and merge it with everything the
     * user already loaded. Merging by record id (and re-sorting by send time)
     * keeps backfilled history in place while picking up state changes and new
     * messages. The viewport is preserved unless the user was pinned to the
     * bottom.
     */
    async syncThread() {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        const threadEl = this.threadRef.el;
        const wasPinned = threadEl ? this.isPinnedToBottom() : true;
        const previousTop = threadEl ? threadEl.scrollTop : 0;
        const loadedBefore = this.state.messages.filter((message) => !message.optimistic).length;
        try {
            const rows = await this.orm.searchRead(
                "uniom.message",
                [["chat_session_id", "=", chatId]],
                MESSAGE_FIELDS,
                { limit: THREAD_PAGE_SIZE, order: MESSAGE_ORDER }
            );
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            const messages = await this.decorateMessages(rows);
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            const merged = new Map();
            for (const message of this.state.messages) {
                if (!message.optimistic) {
                    merged.set(message.id, message);
                }
            }
            for (const message of messages) {
                merged.set(message.id, message);
            }
            this.state.messages = this.applyDayDividers(
                this.sortMessages([
                    ...merged.values(),
                    ...this.state.messages.filter((message) => message.optimistic),
                ])
            );
            if (loadedBefore <= THREAD_PAGE_SIZE) {
                this.state.hasMoreHistory = rows.length >= THREAD_PAGE_SIZE;
            }
            this.rememberLastDirection(chatId, this.state.messages);
            this.cacheActiveThread();
            await this.nextFrame();
            if (wasPinned) {
                this.scrollToBottom();
            } else if (this.threadRef.el) {
                this.threadRef.el.scrollTop = previousTop;
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    /**
     * Backfill from the gateway through `action_load_history`, then read the
     * page of dated messages immediately older than the oldest loaded one.
     * Paging by date_sent (not local id) is what makes backfilled history
     * land in the right place: the inserted rows carry new local ids.
     */
    async loadOlder() {
        const chatId = this.state.activeId;
        if (!chatId || this.state.loadingOlder || !this.state.hasMoreHistory) {
            return;
        }
        const loaded = this.state.messages.filter((message) => !message.optimistic);
        const dated = loaded.filter((message) => message.date_sent);
        if (!dated.length) {
            this.state.hasMoreHistory = false;
            return;
        }
        const oldest = dated.reduce(
            (candidate, message) =>
                message.timestamp < candidate.timestamp ? message : candidate,
            dated[0]
        );
        const sameDateCount = dated.filter(
            (message) => message.date_sent === oldest.date_sent
        ).length;
        const threadEl = this.threadRef.el;
        const previousHeight = threadEl ? threadEl.scrollHeight : 0;
        const previousTop = threadEl ? threadEl.scrollTop : 0;
        this.state.loadingOlder = true;
        try {
            await this.orm.call("uniom.chat", "action_load_history", [[chatId]], {
                limit: THREAD_PAGE_SIZE,
                before_uniom_id: oldest.uniom_message_id || null,
            });
            const rows = await this.orm.searchRead(
                "uniom.message",
                [
                    ["chat_session_id", "=", chatId],
                    ["date_sent", "<=", oldest.date_sent],
                ],
                MESSAGE_FIELDS,
                {
                    limit: THREAD_PAGE_SIZE + sameDateCount,
                    order: MESSAGE_ORDER,
                }
            );
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            const knownIds = new Set(loaded.map((message) => message.id));
            const pageRows = rows
                .filter((row) => !knownIds.has(row.id))
                .slice(0, THREAD_PAGE_SIZE);
            const messages = await this.decorateMessages(pageRows);
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            const merged = new Map(loaded.map((message) => [message.id, message]));
            for (const message of messages) {
                merged.set(message.id, message);
            }
            this.state.messages = this.applyDayDividers(
                this.sortMessages([
                    ...merged.values(),
                    ...this.state.messages.filter((message) => message.optimistic),
                ])
            );
            this.state.hasMoreHistory = pageRows.length >= THREAD_PAGE_SIZE;
            await this.nextFrame();
            if (this.threadRef.el) {
                this.threadRef.el.scrollTop =
                    this.threadRef.el.scrollHeight - previousHeight + previousTop;
            }
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.loadingOlder = false;
        }
    }

    async markRead(chatId) {
        if (this._manualUnread.has(chatId)) {
            return;
        }
        try {
            await this.orm.call("uniom.chat", "action_mark_read", [[chatId]]);
        } catch {
            return;
        }
        const listed = this.state.chats.find((chat) => chat.id === chatId);
        if (listed) {
            listed.unread_count = 0;
        }
        if (this.state.activeChat && this.state.activeChat.id === chatId) {
            this.state.activeChat = { ...this.state.activeChat, unread_count: 0 };
        }
        try {
            const unreadChats = await this.orm.searchRead(
                "uniom.chat",
                [["unread_count", ">", 0]],
                ["unread_count"]
            );
            this.state.totalUnread = unreadChats.reduce(
                (total, chat) => total + (chat.unread_count || 0),
                0
            );
        } catch {
            // The pill is cosmetic; leave the previous total.
        }
    }

    syncThreadStates() {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        this._lastStateSyncAt = Date.now();
        this.orm
            .call("uniom.message", "action_sync_chat_states", [chatId])
            .then(() => this.syncThread())
            .catch(() => {});
    }

    async syncPresence() {
        if (!this.state.activeId || this.state.syncingPresence) {
            return;
        }
        this.state.syncingPresence = true;
        try {
            await this.orm.call("uniom.chat", "action_sync_presence", [[this.state.activeId]]);
            await this.refreshSidebar();
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.syncingPresence = false;
        }
    }

    // ------------------------------------------------------------------
    // Sidebar interactions
    // ------------------------------------------------------------------
    onSearchInput(ev) {
        this.state.search = ev.target.value;
        this.clearTimer("search");
        this._timers.search = window.setTimeout(
            () => this.refreshSidebar(),
            SEARCH_DEBOUNCE_MS
        );
    }

    setFilter(filter) {
        if (this.state.filter === filter) {
            return;
        }
        this.state.filter = filter;
        this.refreshSidebar();
    }

    onConnectionChange(ev) {
        const value = ev.target.value;
        this.state.connectionId = value ? Number(value) : null;
        this.refreshSidebar();
    }

    onChatKeydown(ev, chatId) {
        if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            this.openChat(chatId);
        }
    }

    onAvatarError(chatId) {
        if (!this.state.brokenAvatars.includes(chatId)) {
            this.state.brokenAvatars.push(chatId);
        }
    }

    // ------------------------------------------------------------------
    // In-conversation search + message targeting
    // ------------------------------------------------------------------
    openMessageSearch() {
        if (!this.state.activeId) {
            return;
        }
        this.state.messageSearchOpen = true;
        this.state.messageSearchQuery = "";
        this.state.messageSearchResults = [];
        window.requestAnimationFrame(() => {
            if (this.messageSearchRef.el) {
                this.messageSearchRef.el.focus();
            }
        });
    }

    closeMessageSearch() {
        window.clearTimeout(this._messageSearchTimer);
        this._messageSearchSeq += 1;
        this.state.messageSearchOpen = false;
        this.state.messageSearchQuery = "";
        this.state.messageSearchResults = [];
        this.state.messageSearchLoading = false;
    }

    onMessageSearch(ev) {
        this.state.messageSearchQuery = ev.target.value || "";
        const query = this.state.messageSearchQuery.trim();
        const chatId = this.state.activeId;
        const seq = ++this._messageSearchSeq;
        window.clearTimeout(this._messageSearchTimer);
        if (query.length < 2 || !chatId) {
            this.state.messageSearchResults = [];
            this.state.messageSearchLoading = false;
            return;
        }
        this._messageSearchTimer = window.setTimeout(async () => {
            if (seq !== this._messageSearchSeq) {
                return;
            }
            this.state.messageSearchLoading = true;
            try {
                const rows = await this.orm.searchRead(
                    "uniom.message",
                    [
                        ["chat_session_id", "=", chatId],
                        ["body", "ilike", query],
                    ],
                    ["body", "date_sent", "direction", "message_kind"],
                    { limit: 30, order: "date_sent desc, id desc" }
                );
                if (
                    this._destroyed ||
                    seq !== this._messageSearchSeq ||
                    this.state.activeId !== chatId
                ) {
                    return;
                }
                this.state.messageSearchResults = rows;
            } catch (error) {
                if (seq === this._messageSearchSeq) {
                    this.notifyError(error);
                }
            } finally {
                if (seq === this._messageSearchSeq) {
                    this.state.messageSearchLoading = false;
                }
            }
        }, 250);
    }

    jumpToSearchResult(result) {
        this.closeMessageSearch();
        this.focusMessage(result.id);
    }

    /**
     * Show the bubble with this local id, loading a page around it when the
     * target is older than the current thread page. This is what makes
     * /odoo/action-uniom.chat_dashboard?uniom_message_id=... land on the
     * copied message even though the dashboard pages 30 rows at a time.
     */
    async focusMessage(messageId) {
        const id = Number(messageId);
        const chatId = this.state.activeId;
        if (!id || !chatId || this._destroyed) {
            return;
        }
        let message = this.state.messages.find((row) => Number(row.id) === id);
        if (!message) {
            try {
                const rows = await this.orm.read("uniom.message", [id], MESSAGE_FIELDS);
                if (this._destroyed || this.state.activeId !== chatId) {
                    return;
                }
                const row = rows && rows[0];
                if (!row) {
                    return;
                }
                const rowChatId = Array.isArray(row.chat_session_id)
                    ? row.chat_session_id[0]
                    : row.chat_session_id;
                if (Number(rowChatId) !== chatId) {
                    return;
                }
                let contextRows = [row];
                if (row.date_sent) {
                    const page = await this.orm.searchRead(
                        "uniom.message",
                        [
                            ["chat_session_id", "=", chatId],
                            ["date_sent", "<=", row.date_sent],
                        ],
                        MESSAGE_FIELDS,
                        { limit: THREAD_PAGE_SIZE, order: MESSAGE_ORDER }
                    );
                    if (page && page.length) {
                        contextRows = page;
                    }
                }
                if (this._destroyed || this.state.activeId !== chatId) {
                    return;
                }
                const messages = await this.decorateMessages(contextRows);
                if (this._destroyed || this.state.activeId !== chatId) {
                    return;
                }
                const merged = new Map(
                    this.state.messages.map((current) => [current.id, current])
                );
                for (const current of messages) {
                    merged.set(current.id, current);
                }
                this.state.messages = this.applyDayDividers(
                    this.sortMessages([...merged.values()])
                );
                this.state.hasMoreHistory = true;
                this._stickToBottom = false;
                this.cacheActiveThread();
                message = this.state.messages.find((current) => Number(current.id) === id);
            } catch (error) {
                this.notifyError(error);
                return;
            }
        }
        if (!message) {
            return;
        }
        await this.nextFrame();
        this.scrollToMessage({ id });
    }

    scrollToMessage(target) {
        let message = target;
        if (typeof target !== "object" || target === null) {
            message = this.state.messages.find(
                (row) => String(row.id) === String(target)
            );
        }
        if (!message) {
            return;
        }
        const element = document.querySelector(
            `[data-uniom-message-id="${Number(message.id)}"]`
        );
        if (!element) {
            return;
        }
        element.scrollIntoView({ behavior: "smooth", block: "center" });
        element.classList.add("o_uniom_bubble_flash");
        window.setTimeout(() => element.classList.remove("o_uniom_bubble_flash"), 1200);
    }

    // ------------------------------------------------------------------
    // Bus + polling
    // ------------------------------------------------------------------
    startBus() {
        this._onBusMessage = (payload) => this.onBusMessage(payload);
        try {
            this.busService.subscribe("uniom.message/new", this._onBusMessage);
        } catch {
            // The polling fallback still keeps the dashboard fresh.
        }
        try {
            const started = this.busService.start();
            if (started && typeof started.catch === "function") {
                started.catch(() => {});
            }
        } catch {
            // Bus unavailable (worker blocked); polling covers it.
        }
    }

    stopBus() {
        if (!this._onBusMessage) {
            return;
        }
        try {
            this.busService.unsubscribe("uniom.message/new", this._onBusMessage);
        } catch {
            // nothing to do
        }
    }

    onBusMessage(payload) {
        if (!payload || this._destroyed) {
            return;
        }
        const chatId = Number(payload.chat_id);
        if (chatId) {
            this._lastDirectionByChat.set(chatId, payload.direction === "out" ? "out" : "in");
        }
        this.scheduleSidebarRefresh();
        if (chatId && chatId === this.state.activeId) {
            this.scheduleThreadSync();
            if (payload.direction === "in" && payload.state !== "outgoing" && !document.hidden) {
                this.markRead(chatId);
            }
        }
    }

    scheduleSidebarRefresh() {
        this.clearTimer("sidebarRefresh");
        this._timers.sidebarRefresh = window.setTimeout(() => {
            this.refreshSidebar();
        }, 250);
    }

    scheduleThreadSync() {
        this.clearTimer("threadSync");
        this._timers.threadSync = window.setTimeout(() => {
            this.syncThread();
        }, 120);
    }

    startPolling() {
        this.stopPolling();
        this._pollTimer = window.setInterval(() => {
            if (document.hidden) {
                return;
            }
            this.pollRefresh();
        }, POLL_INTERVAL_MS);
    }

    stopPolling() {
        if (this._pollTimer) {
            window.clearInterval(this._pollTimer);
            this._pollTimer = null;
        }
    }

    async pollRefresh() {
        if (this._polling || this._destroyed || document.hidden) {
            return;
        }
        this._polling = true;
        try {
            await this.refreshSidebar();
            if (this.state.activeId) {
                await this.syncThread();
                if (Date.now() - this._lastStateSyncAt > STATE_SYNC_MS) {
                    this.syncThreadStates();
                }
            }
        } finally {
            this._polling = false;
        }
    }

    onVisibilityChange() {
        if (document.hidden) {
            this.stopPolling();
            return;
        }
        this.startPolling();
        this.pollRefresh();
        if (this.state.activeId) {
            this.markRead(this.state.activeId);
        }
    }

    onRouteChange() {
        const chatId = this.routeChatId();
        const messageId = this.routeMessageId();
        if (chatId && chatId !== this.state.activeId) {
            this.openChatById(chatId, messageId);
        } else if (chatId && messageId) {
            this.nextFrame().then(() => this.focusMessage(messageId));
        }
    }

    routeChatId() {
        const routed = Number(router.current.uniom_chat_id);
        if (Number.isInteger(routed) && routed > 0) {
            return routed;
        }
        // legacy /web# URLs carry the id in the hash
        const match = (window.location.hash || "").match(/uniom_chat_id=(\d+)/);
        return match ? Number(match[1]) : null;
    }

    routeMessageId() {
        const routed = Number(router.current.uniom_message_id);
        if (Number.isInteger(routed) && routed > 0) {
            return routed;
        }
        // legacy /web# URLs carry the id in the hash
        const match = (window.location.hash || "").match(/uniom_message_id=(\d+)/);
        return match ? Number(match[1]) : null;
    }

    updateRoute(chatId) {
        try {
            if (Number(router.current.uniom_chat_id) !== chatId) {
                router.replaceState({ uniom_chat_id: chatId });
            }
        } catch {
            // The route is a convenience only.
        }
    }

    // ------------------------------------------------------------------
    // Composer
    // ------------------------------------------------------------------
    focusComposer() {
        window.requestAnimationFrame(() => {
            if (this.composerRef.el) {
                this.composerRef.el.focus();
            }
        });
    }

    onComposerInput(ev) {
        this.autogrow(ev.target);
        this.sendTypingAction();
    }

    onComposerKeydown(ev) {
        if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
            ev.preventDefault();
            this.sendReply();
        }
    }

    autogrow(el) {
        if (!el) {
            return;
        }
        el.style.height = "auto";
        const styles = window.getComputedStyle(el);
        const lineHeight = parseFloat(styles.lineHeight) || 20;
        const maxHeight = Math.round(lineHeight * 5);
        el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
        el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
    }

    resetComposerHeight() {
        if (this.composerRef.el) {
            this.composerRef.el.style.height = "";
            this.composerRef.el.style.overflowY = "";
        }
    }

    clearComposer() {
        if (this.composerRef.el) {
            this.composerRef.el.value = "";
            this.resetComposerHeight();
        }
    }

    restoreComposer(body) {
        if (this.composerRef.el && !this.composerRef.el.value.trim()) {
            this.composerRef.el.value = body;
            this.autogrow(this.composerRef.el);
            this.focusComposer();
        }
    }

    sendTypingAction() {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        const now = Date.now();
        if (now - this._lastTypingAt < TYPING_THROTTLE_MS) {
            return;
        }
        this._lastTypingAt = now;
        this.orm
            .call("uniom.chat", "action_send_chat_action", [[chatId]], { action: "typing" })
            .catch(() => {});
    }

    async sendReply() {
        const body = (this.composerRef.el ? this.composerRef.el.value : "").trim();
        const chatId = this.state.activeId;
        if (!body || !chatId || this.state.sending || this.state.uploading) {
            return;
        }
        this.state.sending = true;
        this.clearComposer();
        const pending = this.makePendingMessage(body);
        this.state.messages = this.applyDayDividers([...this.state.messages, pending]);
        this._lastDirectionByChat.set(chatId, "out");
        await this.nextFrame();
        this.scrollToBottom();

        let result = null;
        try {
            result = await this.orm.call("uniom.chat", "action_send_dashboard_reply", [[chatId]], {
                body,
            });
        } catch (error) {
            this.removePendingMessage(pending);
            this.restoreComposer(body);
            this.state.sending = false;
            this.notifyError(error);
            return;
        }
        this.removePendingMessage(pending);
        this.state.sending = false;
        const state = result && result.state;
        if (!result || state === "error" || state === "canceled") {
            this.notificationService.add(
                (result && result.error_message) || _t("The message could not be sent."),
                {
                    title: this.labels.messageNotSent,
                    type: "danger",
                    sticky: true,
                }
            );
        } else if (state !== "sent" || result.error_message) {
            // Queued for an automatic retry, or the gateway outcome is
            // unknown (HTTP 504): warn without pretending it failed.
            this.notificationService.add(
                result.error_message ||
                    _t("The message is queued and will be retried automatically."),
                {
                    title: this.labels.messageNotSent,
                    type: "warning",
                    sticky: true,
                }
            );
        }
        await Promise.all([this.refreshSidebar(), this.syncThread()]);
        this.focusComposer();
    }

    makePendingMessage(body) {
        const now = DateTime.local();
        return {
            id: `pending-${++this._pendingSeq}`,
            optimistic: true,
            direction: "out",
            body,
            showBody: true,
            kind: "text",
            message_kind: "text",
            state: "outgoing",
            attachments: [],
            extra: null,
            timestamp: now.toMillis(),
            timeLabel: now.toFormat(this.timeFormat),
            dayLabel: this.dayLabel(now),
            showDay: false,
            error_message: "",
        };
    }

    removePendingMessage(pending) {
        this.state.messages = this.applyDayDividers(
            this.state.messages.filter((message) => message.id !== pending.id)
        );
    }

    openFilePicker() {
        if (this.state.uploading || !this.state.activeId) {
            return;
        }
        if (this.fileInputRef.el) {
            this.fileInputRef.el.click();
        }
    }

    openPollDialog() {
        if (!this.state.activeId || this.state.sending || this.state.uploading) {
            return;
        }
        this.state.dialog = {
            type: "poll",
            question: "",
            options: ["", ""],
            busy: false,
        };
    }

    closeDialog() {
        this.state.dialog = null;
    }

    updatePollQuestion(ev) {
        if (this.state.dialog && this.state.dialog.type === "poll") {
            this.state.dialog.question = ev.target.value || "";
        }
    }

    updatePollOption(index, ev) {
        if (this.state.dialog && this.state.dialog.type === "poll") {
            const options = [...(this.state.dialog.options || [])];
            options[index] = ev.target.value || "";
            this.state.dialog.options = options;
        }
    }

    addPollOption() {
        if (!this.state.dialog || this.state.dialog.type !== "poll") {
            return;
        }
        if ((this.state.dialog.options || []).length >= 10) {
            return;
        }
        this.state.dialog.options = [...(this.state.dialog.options || []), ""];
    }

    removePollOption(index) {
        if (!this.state.dialog || this.state.dialog.type !== "poll") {
            return;
        }
        const options = [...(this.state.dialog.options || [])];
        if (options.length <= 2) {
            return;
        }
        options.splice(index, 1);
        this.state.dialog.options = options;
    }

    get pollCanSend() {
        const dialog = this.state.dialog;
        if (!dialog || dialog.type !== "poll") {
            return false;
        }
        const filled = (dialog.options || []).filter((option) =>
            String(option || "").trim()
        ).length;
        return Boolean((dialog.question || "").trim()) && filled >= 2;
    }

    async sendPoll() {
        const dialog = this.state.dialog;
        if (!dialog || dialog.type !== "poll" || dialog.busy || !this.pollCanSend) {
            return;
        }
        dialog.busy = true;
        try {
            const result = await this.orm.call(
                "uniom.chat",
                "action_send_dashboard_poll",
                [[this.state.activeId]],
                {
                    question: dialog.question,
                    options: (dialog.options || [])
                        .map((option) => String(option || "").trim())
                        .filter(Boolean),
                }
            );
            const failed =
                result &&
                ((result.state && result.state !== "sent") || result.error_message);
            if (failed) {
                dialog.busy = false;
                this.notificationService.add(
                    result.error_message || _t("The poll could not be sent."),
                    {
                        title: this.labels.messageNotSent,
                        type: "warning",
                        sticky: true,
                    }
                );
                return;
            }
            this.state.dialog = null;
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
        } catch (error) {
            dialog.busy = false;
            this.notifyError(error);
        }
    }

    async onFilePicked(ev) {
        const file = ev.target.files && ev.target.files[0];
        ev.target.value = "";
        if (!file || !this.state.activeId || this.state.uploading) {
            return;
        }
        const chatId = this.state.activeId;
        const caption = (this.composerRef.el ? this.composerRef.el.value : "").trim();
        this.state.uploading = true;
        try {
            const attachment = await this.uploadAttachment(file, chatId);
            const result = await this.orm.call(
                "uniom.chat",
                "action_send_dashboard_attachment",
                [[chatId]],
                { attachment_id: attachment.id, caption }
            );
            const failed =
                result &&
                ((result.state && result.state !== "sent") || result.error_message);
            if (failed) {
                this.notificationService.add(
                    result.error_message || _t("The attachment could not be sent."),
                    {
                        title: this.labels.attachmentNotSent,
                        type: "warning",
                        sticky: true,
                    }
                );
            } else if (this.state.activeId === chatId) {
                this.clearComposer();
            }
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.uploading = false;
        }
    }

    async uploadAttachment(file, chatId) {
        const formData = new FormData();
        formData.append("csrf_token", odoo.csrf_token);
        formData.append("model", "uniom.chat");
        formData.append("id", String(chatId));
        formData.append("ufile", file);
        const response = await fetch("/web/binary/upload_attachment", {
            method: "POST",
            body: formData,
            credentials: "same-origin",
        });
        if (!response.ok) {
            throw new Error(_t("Upload failed (HTTP %s).", response.status));
        }
        const payload = await response.json();
        const attachment = Array.isArray(payload) ? payload[0] : payload;
        if (!attachment || attachment.error || !attachment.id) {
            throw new Error((attachment && attachment.error) || this.labels.uploadFailed);
        }
        return attachment;
    }

    async retryMessage(message) {
        try {
            await this.orm.call("uniom.message", "action_send_now", [[message.id]]);
        } catch (error) {
            this.notifyError(error);
            return;
        }
        await Promise.all([this.refreshSidebar(), this.syncThread()]);
    }

    async cancelMessage(message) {
        try {
            // one server action for both states: it knows which are
            // cancellable, so the dashboard never bypasses the ORM contract
            await this.orm.call("uniom.message", "action_cancel", [[message.id]]);
        } catch (error) {
            this.notifyError(error);
            return;
        }
        await Promise.all([this.refreshSidebar(), this.syncThread()]);
    }

    async openEditDialog(message) {
        this.state.editDialog = { message, value: (message.body || "").trim() };
        await this.nextFrame();
        if (this.editInputRef.el) {
            this.editInputRef.el.focus();
            this.editInputRef.el.select();
        }
    }

    closeEditDialog() {
        this.state.editDialog = null;
    }

    async saveEditDialog() {
        const dialog = this.state.editDialog;
        if (!dialog) {
            return;
        }
        const text = (this.editInputRef.el ? this.editInputRef.el.value : "").trim();
        if (!text || text === (dialog.message.body || "").trim()) {
            this.closeEditDialog();
            return;
        }
        try {
            await this.orm.call("uniom.message", "action_edit_body", [[dialog.message.id]], {
                new_body: text,
            });
        } catch (error) {
            this.notifyError(error);
            return;
        }
        this.closeEditDialog();
        await Promise.all([this.refreshSidebar(), this.syncThread()]);
    }

    openDeleteDialog(message) {
        this.state.confirmDialog = {
            title: this.labels.delete,
            message:
                message.direction === "out"
                    ? this.labels.deleteConfirm
                    : this.labels.deleteIncomingConfirm,
            action: async () => {
                try {
                    await this.orm.call("uniom.message", "action_delete_message", [[message.id]]);
                } catch (error) {
                    this.notifyError(error);
                    return;
                }
                await Promise.all([this.refreshSidebar(), this.syncThread()]);
            },
        };
    }

    closeConfirmDialog() {
        this.state.confirmDialog = null;
    }

    async confirmDialogAction() {
        const dialog = this.state.confirmDialog;
        this.state.confirmDialog = null;
        if (dialog && dialog.action) {
            await dialog.action();
        }
    }

    async editMessage(message) {
        await this.openEditDialog(message);
    }

    async deleteMessage(message) {
        this.closeMessageMenu();
        this.openDeleteDialog(message);
    }

    openMessageMenu(ev, message) {
        ev.preventDefault();
        ev.stopPropagation();
        const anchor = ev.currentTarget ? ev.currentTarget.getBoundingClientRect() : null;
        const point = ev.clientX || (anchor && anchor.left) || 0;
        const pointY = ev.clientY || (anchor && anchor.bottom) || 0;
        this.state.menu = {
            message,
            x: Math.max(8, Math.min(point, window.innerWidth - 292)),
            y: Math.max(8, Math.min(pointY, window.innerHeight - 360 - 8)),
            canCopy: Boolean((message.body || "").trim()) && !message.deleted,
            canCopyLink: !message.optimistic,
            canEdit:
                message.direction === "out" &&
                message.message_kind === "text" &&
                message.state === "sent" &&
                !message.deleted,
            canDelete: !message.optimistic,
            canForward: !message.optimistic && !message.deleted,
            canMarkUnread: Boolean(this.state.activeId),
        };
    }

    closeMessageMenu() {
        this.state.menu = null;
    }

    menuStyle() {
        const menu = this.state.menu;
        if (!menu) {
            return "";
        }
        return `left:${menu.x}px;top:${menu.y}px;`;
    }

    async copyMessage() {
        const menu = this.state.menu;
        const text = ((menu && menu.message && menu.message.body) || "").trim();
        this.closeMessageMenu();
        if (!text) {
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
        } catch {
            const area = document.createElement("textarea");
            area.value = text;
            area.style.position = "fixed";
            area.style.opacity = "0";
            document.body.appendChild(area);
            area.select();
            try {
                document.execCommand("copy");
            } finally {
                area.remove();
            }
        }
        this.notificationService.add(this.labels.copyDone, { type: "success" });
    }

    async copyMessageLink() {
        const menu = this.state.menu;
        this.closeMessageMenu();
        if (!menu || !menu.message) {
            return;
        }
        const chatId = this.state.activeId;
        const messageId = menu.message.id;
        const url = new URL(window.location.href);
        url.pathname = "/odoo/action-uniom.chat_dashboard";
        url.search = `?uniom_chat_id=${encodeURIComponent(chatId)}&uniom_message_id=${encodeURIComponent(messageId)}`;
        const link = url.toString();
        try {
            await navigator.clipboard.writeText(link);
        } catch {
            const area = document.createElement("textarea");
            area.value = link;
            area.style.position = "fixed";
            area.style.opacity = "0";
            document.body.appendChild(area);
            area.select();
            try {
                document.execCommand("copy");
            } finally {
                area.remove();
            }
        }
        this.notificationService.add(this.labels.copyDone, { type: "success" });
    }

    editFromMenu() {
        const menu = this.state.menu;
        this.closeMessageMenu();
        if (menu && menu.canEdit) {
            this.openEditDialog(menu.message);
        }
    }

    deleteFromMenu() {
        const menu = this.state.menu;
        if (!menu) {
            return;
        }
        const message = menu.message;
        this.closeMessageMenu();
        this.openDeleteDialog(message);
    }

    openForward() {
        const menu = this.state.menu;
        this.closeMessageMenu();
        if (!menu || !menu.canForward) {
            return;
        }
        this.state.forward = { message: menu.message, busy: false };
    }

    closeForward() {
        this.state.forward = null;
    }

    async doForward(chatId) {
        const forward = this.state.forward;
        if (!forward || forward.busy) {
            return;
        }
        forward.busy = true;
        try {
            await this.orm.call("uniom.message", "action_forward", [
                [forward.message.id],
                [chatId],
            ]);
        } catch (error) {
            forward.busy = false;
            this.notifyError(error);
            return;
        }
        this.state.forward = null;
        this.notificationService.add(this.labels.forwarded, { type: "success" });
        await this.refreshSidebar();
        if (chatId === this.state.activeId) {
            await this.syncThread();
        }
    }

    async markUnread() {
        const chatId = this.state.activeId;
        this.closeMessageMenu();
        if (!chatId) {
            return;
        }
        this._manualUnread.add(chatId);
        try {
            await this.orm.call("uniom.chat", "action_mark_unread", [[chatId]]);
        } catch (error) {
            this._manualUnread.delete(chatId);
            this.notifyError(error);
            return;
        }
        const listed = this.state.chats.find((chat) => chat.id === chatId);
        if (listed) {
            listed.unread_count = Math.max(1, listed.unread_count || 0);
        }
        this.notificationService.add(this.labels.markedUnread, { type: "info" });
    }

    // ------------------------------------------------------------------
    // Voice player
    // ------------------------------------------------------------------
    toggleVoice(attachment) {
        const audio = document.getElementById(`uniom_voice_${attachment.id}`);
        if (!audio) {
            return;
        }
        if (!audio.paused) {
            audio.pause();
            this._voiceAudio = null;
            this.state.voicePlayingId = null;
            return;
        }
        document.querySelectorAll("audio.o_uniom_voice_native").forEach((element) => {
            if (element.id !== audio.id) {
                element.pause();
            }
        });
        this._voiceAudio = audio;
        audio.play();
        this.state.voicePlayingId = attachment.id;
    }

    onVoiceMetadata(attachment, ev) {
        const duration = Number(ev.target.duration);
        if (!Number.isFinite(duration)) {
            return;
        }
        const minutes = Math.floor(duration / 60);
        const seconds = Math.round(duration % 60);
        this.state.voiceDurations = {
            ...this.state.voiceDurations,
            [attachment.id]: `${minutes}:${String(seconds).padStart(2, "0")}`,
        };
    }

    onVoiceEnded() {
        this._voiceAudio = null;
        this.state.voicePlayingId = null;
    }

    isChannelThread() {
        return Boolean(
            this.state.activeChat && this.state.activeChat.chat_type === "channel"
        );
    }

    isGroupThread(chat) {
        return Boolean(
            chat && ["group", "supergroup", "channel"].includes(chat.chat_type)
        );
    }

    primeVideo(ev) {
        const video = ev.target;
        if (!video || video.currentTime) {
            return;
        }
        try {
            video.currentTime = Math.min(0.1, video.duration || 0.1);
        } catch {
            // codecs may refuse a seek before the buffer is ready
        }
    }

    // ------------------------------------------------------------------
    // Header actions
    // ------------------------------------------------------------------
    async openPartner() {
        const chat = this.state.activeChat;
        if (!chat) {
            return;
        }
        if (!chat.partner_id) {
            // unlinked thread: open the conversation form focused on the
            // contact field instead of dead-ending on a warning
            this.actionService.doAction({
                type: "ir.actions.act_window",
                name: this.labels.linkPartner,
                res_model: "uniom.chat",
                res_id: chat.id,
                view_mode: "form",
                views: [[false, "form"]],
                target: "new",
            });
            return;
        }
        try {
            const action = await this.orm.call("uniom.chat", "action_open_partner", [[chat.id]]);
            if (action) {
                this.actionService.doAction(action);
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    // ------------------------------------------------------------------
    // Profile panel (media, files, links, voice, group members)
    // ------------------------------------------------------------------
    async openProfile() {
        const chat = this.state.activeChat;
        if (!chat) {
            return;
        }
        this.state.profileOpen = true;
        this.state.profileTab = "media";
        this.state.profilePartner = null;
        this.state.profileMembers = [];
        this.state.profileMembersCursor = false;
        this.state.profileMemberQuery = "";
        const partnerId = Array.isArray(chat.partner_id)
            ? chat.partner_id[0]
            : chat.partner_id;
        if (!partnerId) {
            return;
        }
        try {
            const rows = await this.orm.read(
                "res.partner",
                [partnerId],
                ["name", "phone", "email", "function"]
            );
            if (this.state.activeChat && this.state.activeChat.id === chat.id) {
                this.state.profilePartner = rows && rows.length ? rows[0] : null;
            }
        } catch {
            if (this.state.activeChat && this.state.activeChat.id === chat.id) {
                this.state.profilePartner = null;
            }
        }
    }

    closeProfile() {
        this.state.profileOpen = false;
    }

    openActiveChatForm() {
        const chat = this.state.activeChat;
        if (!chat) {
            return;
        }
        this.state.profileOpen = false;
        this.actionService.doAction({
            type: "ir.actions.act_window",
            name: this.labels.editChat,
            res_model: "uniom.chat",
            res_id: chat.id,
            view_mode: "form",
            views: [[false, "form"]],
            target: "new",
        });
    }

    onIdentityKeydown(ev) {
        if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            this.openProfile();
        }
    }

    setProfileTab(key) {
        this.state.profileTab = key;
        if (key === "members") {
            this.loadMembers(true);
        }
    }

    get profileTabs() {
        const tabs = [
            { key: "media", label: this.labels.media },
            { key: "files", label: this.labels.files },
            { key: "links", label: this.labels.links },
            { key: "music", label: this.labels.music },
            { key: "voice", label: this.labels.voiceMessages },
        ];
        if (this.isGroupThread(this.state.activeChat)) {
            tabs.push({ key: "members", label: this.labels.members });
        }
        return tabs;
    }

    async loadMembers(reset = false) {
        const chat = this.state.activeChat;
        if (!chat || this.state.profileMembersLoading) {
            return;
        }
        if (reset) {
            this.state.profileMembers = [];
            this.state.profileMembersCursor = false;
        }
        this.state.profileMembersLoading = true;
        try {
            const result = await this.orm.call(
                "uniom.chat",
                "action_get_members",
                [[chat.id]],
                {
                    limit: 100,
                    cursor: this.state.profileMembersCursor || false,
                    search: this.state.profileMemberQuery || false,
                }
            );
            const known = new Set(this.state.profileMembers.map((member) => member.id));
            const members = (result.members || []).filter(
                (member) => member.id && !known.has(member.id)
            );
            this.state.profileMembers = [...this.state.profileMembers, ...members];
            this.state.profileMembersCursor = result.next_cursor || false;
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.profileMembersLoading = false;
        }
    }

    onMemberSearch(ev) {
        this.state.profileMemberQuery = ev.target.value || "";
        window.clearTimeout(this._memberSearchTimer);
        this._memberSearchTimer = window.setTimeout(() => this.loadMembers(true), 300);
    }

    memberName(member) {
        return member.name || member.username || `#${member.id}`;
    }

    memberInitials(member) {
        const words = this.memberName(member).split(" ").filter(Boolean);
        return words.length > 1
            ? (Array.from(words[0])[0] || "") +
                  (Array.from(words[words.length - 1])[0] || "")
            : Array.from(words[0] || "").slice(0, 2).join("");
    }

    profileItems() {
        const tab = this.state.profileTab;
        const items = [];
        const seenUrls = new Set();
        for (const message of this.state.messages) {
            for (const attachment of message.attachments || []) {
                if (tab === "media" && (attachment.isImage || attachment.isVideo)) {
                    items.push({ attachment, message });
                } else if (tab === "files" && attachment.isFile) {
                    items.push({ attachment, message });
                } else if (tab === "music" && attachment.isAudio && !attachment.isVoice) {
                    items.push({ attachment, message });
                } else if (tab === "voice" && attachment.isVoice) {
                    items.push({ attachment, message });
                }
            }
            if (tab === "links" && message.body) {
                const matches =
                    String(message.body).match(/https?:\/\/[^\s<>"']+/g) || [];
                for (const url of matches) {
                    if (seenUrls.has(url)) {
                        continue;
                    }
                    seenUrls.add(url);
                    items.push({ url, text: url, message });
                }
            }
        }
        return items;
    }

    profileRowValue(key) {
        const partner = this.state.profilePartner || {};
        const chat = this.state.activeChat || {};
        if (key === "phone") {
            return partner.phone || "";
        }
        if (key === "email") {
            return partner.email || "";
        }
        if (key === "username") {
            return chat.messenger_username ? `@${chat.messenger_username}` : "";
        }
        return "";
    }

    openNewChat() {
        this.actionService.doAction(
            {
                type: "ir.actions.act_window",
                name: this.labels.newChat,
                res_model: "uniom.send.wizard",
                view_mode: "form",
                views: [[false, "form"]],
                target: "new",
            },
            {
                onClose: () => this.refresh(),
            }
        );
    }

    openManage() {
        this.actionService.doAction("uniom_connector.action_uniom_connection");
    }

    // ------------------------------------------------------------------
    // Thread / message decoration
    // ------------------------------------------------------------------
    async decorateMessages(rows) {
        const attachmentMap = await this.resolveAttachments(rows);
        const messages = rows.map((row) => this.decorateMessage(row, attachmentMap));
        return this.applyDayDividers(this.sortMessages(messages));
    }

    decorateMessage(row, attachmentMap) {
        const message = { ...row };
        const attachmentIds = Array.isArray(message.attachment_ids)
            ? message.attachment_ids
            : [];
        message.attachments = attachmentIds
            .map((item) => {
                if (item && typeof item === "object") {
                    return item;
                }
                const id = Number(item);
                if (!Number.isFinite(id) || id <= 0) {
                    return null;
                }
                return attachmentMap.get(id) || { id };
            })
            .filter((attachment) => attachment && attachment.id)
            .map((attachment) => this.decorateAttachment(attachment));
        message.kind = message.message_kind || this.inferKind(message);
        if (message.kind === "voice") {
            // the gateway does not always ship an audio/* mimetype: trust the
            // message kind and keep the file out of the document branch
            for (const attachment of message.attachments) {
                attachment.isImage = false;
                attachment.isVideo = false;
                attachment.isAudio = true;
                attachment.isVoice = true;
                attachment.isFile = false;
            }
        }
        const sentAt = this.toDateTime(message.date_sent || message.create_date);
        message.timestamp = sentAt ? sentAt.toMillis() : null;
        message.timeLabel = sentAt ? sentAt.toFormat(this.timeFormat) : "";
        message.dayLabel = sentAt ? this.dayLabel(sentAt) : "";
        message.extra = this.buildExtra(message);
        message.deleted = Boolean(message.deleted_on_messenger);
        message.showBody = !message.deleted && this.shouldShowBody(message);
        return message;
    }

    /**
     * Media-only rows carry a generated label as body ("Photo",
     * "Document: file.pdf", ...). Do not print it twice under the attachment;
     * real captions still show. Location/contact/poll render as cards.
     */
    shouldShowBody(message) {
        if (!message.body || message.extra) {
            return false;
        }
        if (!message.attachments.length || message.kind === "text") {
            return true;
        }
        const body = message.body.trim();
        const labels = this.labels;
        const plainLabels = [
            labels.photo,
            labels.video,
            labels.audio,
            labels.voice,
            labels.sticker,
        ];
        if (plainLabels.includes(body)) {
            return false;
        }
        if (body === labels.document || body.startsWith(`${labels.document}:`)) {
            return false;
        }
        if (body.startsWith(`${labels.audio}:`)) {
            return false;
        }
        return true;
    }

    async resolveAttachments(rows) {
        const ids = new Set();
        for (const row of rows) {
            if (!Array.isArray(row.attachment_ids)) {
                continue;
            }
            for (const item of row.attachment_ids) {
                if (item && typeof item === "object" && item.id) {
                    this._attachmentCache.set(item.id, item);
                } else if (item !== false && item !== null && item !== undefined) {
                    const id = Number(item);
                    if (Number.isFinite(id) && id > 0) {
                        ids.add(id);
                    }
                }
            }
        }
        const missing = [...ids].filter((id) => !this._attachmentCache.has(id));
        if (missing.length) {
            try {
                const records = await this.orm.read("ir.attachment", missing, ATTACHMENT_FIELDS);
                for (const record of records || []) {
                    this._attachmentCache.set(record.id, record);
                }
            } catch {
                // Unreadable attachments keep a generic download chip below.
            }
        }
        return this._attachmentCache;
    }

    decorateAttachment(attachment) {
        const mimetype = (attachment.mimetype || "").toLowerCase();
        const isImage = mimetype.startsWith("image/");
        // Some gateways label OGG/Opus voice notes as application/ogg, and
        // MediaRecorder uploads as video/webm. Treat the audio carry-alls as
        // audio so the waveform player (not a video tag) renders them.
        const isAudio =
            mimetype.startsWith("audio/") ||
            [
                "application/ogg",
                "application/x-ogg",
                "application/x-opus+ogg",
            ].includes(mimetype);
        const isVideo = mimetype.startsWith("video/");
        return {
            ...attachment,
            name: attachment.name || _t("Attachment"),
            isImage,
            isAudio,
            isVideo,
            isVoice: false,
            isFile: !(isImage || isAudio || isVideo),
            contentUrl: `/web/content/${attachment.id}`,
            downloadUrl: `/web/content/${attachment.id}?download=true`,
            sizeLabel: this.formatFileSize(attachment.file_size),
        };
    }

    inferKind(message) {
        if (message.attachments && message.attachments.length) {
            const first = message.attachments[0];
            if (first.isImage) {
                return "photo";
            }
            if (first.isAudio) {
                return "voice";
            }
            if (first.isVideo) {
                return "video";
            }
            return "document";
        }
        return "text";
    }

    applyDayDividers(messages) {
        let previousDay = null;
        for (const message of messages) {
            message.showDay = Boolean(message.dayLabel) && message.dayLabel !== previousDay;
            if (message.dayLabel) {
                previousDay = message.dayLabel;
            }
        }
        return messages;
    }

    /**
     * Chronological order (oldest first). Rows with no date_sent yet (queued
     * or failed outbound) are the newest ones, matching the gateway thread.
     */
    compareMessages(first, second) {
        const firstTime = first.timestamp;
        const secondTime = second.timestamp;
        if (firstTime === null || firstTime === undefined) {
            if (secondTime === null || secondTime === undefined) {
                return Number(first.id) - Number(second.id);
            }
            return 1;
        }
        if (secondTime === null || secondTime === undefined) {
            return -1;
        }
        if (firstTime !== secondTime) {
            return firstTime - secondTime;
        }
        return Number(first.id) - Number(second.id);
    }

    sortMessages(messages) {
        const regular = messages.filter((message) => !message.optimistic);
        const optimistic = messages.filter((message) => message.optimistic);
        regular.sort((first, second) => this.compareMessages(first, second));
        optimistic.sort(
            (first, second) => (first.timestamp || 0) - (second.timestamp || 0)
        );
        return [...regular, ...optimistic];
    }

    /**
     * The sidebar preview tick needs the direction of the last message. The
     * contract does not expose it on uniom.chat, so remember it whenever a
     * thread is loaded/updated (the bus also carries it on live changes).
     */
    rememberLastDirection(chatId, messages) {
        const latest = [...messages].reverse().find((message) => !message.optimistic);
        if (latest && chatId) {
            this._lastDirectionByChat.set(chatId, latest.direction === "in" ? "in" : "out");
        }
    }

    buildExtra(message) {
        if (message.kind === "location") {
            const data = this.parseJson(message.body);
            const source = data && data.location && typeof data.location === "object"
                ? data.location
                : data;
            const parsed = source || this.parseLocationLabel(message.body);
            if (!parsed) {
                return null;
            }
            const latitude = parsed.latitude !== undefined ? parsed.latitude : parsed.lat;
            const longitude = parsed.longitude !== undefined ? parsed.longitude : parsed.lng;
            if (latitude === undefined || longitude === undefined) {
                return null;
            }
            return {
                type: "location",
                latitude,
                longitude,
                url: `https://www.google.com/maps?q=${encodeURIComponent(
                    latitude
                )},${encodeURIComponent(longitude)}`,
            };
        }
        if (message.kind === "contact") {
            const data = this.parseJson(message.body);
            const source = data && data.contact && typeof data.contact === "object"
                ? data.contact
                : data;
            const parsed = source || this.parseContactLabel(message.body);
            if (!parsed) {
                return null;
            }
            const phone = parsed.phone_number || parsed.phone || "";
            const name =
                parsed.name ||
                [parsed.first_name, parsed.last_name].filter(Boolean).join(" ").trim();
            if (!phone && !name) {
                return null;
            }
            return {
                type: "contact",
                name,
                phone,
                phoneUrl: phone ? `tel:${String(phone).replace(/[^\d+]/g, "")}` : "",
            };
        }
        if (message.kind === "poll") {
            let question = (message.poll_question || "").trim();
            let options = [];
            if (message.poll_options_json) {
                const stored = this.parseJson(message.poll_options_json);
                if (Array.isArray(stored)) {
                    options = stored
                        .map((option) =>
                            typeof option === "string" ? option : option && option.text
                        )
                        .filter(Boolean);
                }
            }
            const raw = this.parseJson(message.body);
            const data = raw && raw.poll && typeof raw.poll === "object" ? raw.poll : raw;
            if (!question && data && data.question) {
                question = data.question;
                const parsed = (data.options || data.answers || [])
                    .map((option) =>
                        typeof option === "string" ? option : option && option.text
                    )
                    .filter(Boolean);
                if (!options.length) {
                    options = parsed;
                }
            }
            if (!question) {
                question = this.parsePollLabel(message.body);
            }
            return question ? { type: "poll", question, options } : null;
        }
        return null;
    }

    /** Backend composes a localized "Location: lat, lon" label for media. */
    parseLocationLabel(value) {
        const text = this.labelPayload(value);
        if (!text) {
            return null;
        }
        const match = text.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
        if (!match) {
            return null;
        }
        return { latitude: match[1], longitude: match[2] };
    }

    /** Backend composes a localized "Contact: name +phone" label. */
    parseContactLabel(value) {
        const text = this.labelPayload(value);
        if (!text) {
            return null;
        }
        const match = text.match(/^(.*?)\s*(\+?\d[\d\s()\-]*)$/);
        if (!match) {
            return null;
        }
        return { name: match[1].trim(), phone: match[2].trim() };
    }

    /** Backend composes a localized "Poll: question" label. */
    parsePollLabel(value) {
        const text = this.labelPayload(value);
        return text || null;
    }

    /**
     * Strip the localized kind prefix ("Location: ", "Contact: ", ...) from a
     * human-readable body. The prefix is translated, so only the delimiter is
     * assumed.
     */
    labelPayload(value) {
        if (typeof value !== "string") {
            return "";
        }
        const text = value.trim();
        const colon = text.indexOf(":");
        return colon >= 0 ? text.slice(colon + 1).trim() : text;
    }

    parseJson(value) {
        if (typeof value !== "string") {
            return null;
        }
        const text = value.trim();
        if (!text || (text[0] !== "{" && text[0] !== "[")) {
            return null;
        }
        try {
            const parsed = JSON.parse(text);
            return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
            return null;
        }
    }

    // ------------------------------------------------------------------
    // Formatting helpers
    // ------------------------------------------------------------------
    get timeFormat() {
        // Odoo 18/19 localization exposes timeFormat (HH:mm:ss); trim the
        // seconds so bubbles read like a messenger
        return (localization.timeFormat || "HH:mm:ss")
            .replace(/:ss?$/, "")
            .replace(/s$/, "");
    }

    toDateTime(value) {
        if (!value) {
            return null;
        }
        try {
            if (value.isLuxonDateTime) {
                return value.isValid ? value : null;
            }
            const dateTime =
                value instanceof Date
                    ? DateTime.fromJSDate(value)
                    : deserializeDateTime(String(value));
            return dateTime && dateTime.isValid ? dateTime : null;
        } catch {
            return null;
        }
    }

    relativeTime(value) {
        const dateTime = this.toDateTime(value);
        if (!dateTime) {
            return "";
        }
        try {
            return dateTime.setLocale(this._locale).toRelative() || "";
        } catch {
            return "";
        }
    }

    dayLabel(value) {
        const dateTime = this.toDateTime(value);
        if (!dateTime) {
            return "";
        }
        const day = dateTime.startOf("day");
        const today = DateTime.local().startOf("day");
        if (day.equals(today)) {
            return this.labels.today;
        }
        if (day.equals(today.minus({ days: 1 }))) {
            return this.labels.yesterday;
        }
        return formatDate(day);
    }

    formatUnread(value) {
        const count = Number(value) || 0;
        return count > 99 ? _t("99+") : String(count);
    }

    seenTitle(msg) {
        if (msg.error_message) {
            return msg.error_message;
        }
        const map = {
            read: this.labels.read,
            seen: this.labels.seen,
            delivered: this.labels.delivered,
        };
        return map[msg.seen_state] || this.labels.sent;
    }

    formatFileSize(size) {
        const bytes = Number(size) || 0;
        if (!bytes) {
            return "";
        }
        const units = ["B", "KB", "MB", "GB"];
        let value = bytes;
        let index = 0;
        while (value >= 1024 && index < units.length - 1) {
            value /= 1024;
            index += 1;
        }
        const printed = index === 0 ? String(value) : value.toFixed(1);
        return _t("%(size)s %(unit)s", { size: printed, unit: units[index] });
    }

    kindIcon(kind) {
        return KIND_ICONS[kind] || KIND_ICONS.unknown;
    }

    kindLabel(kind) {
        const labels = this.labels;
        const map = {
            photo: labels.photo,
            document: labels.document,
            video: labels.video,
            audio: labels.audio,
            voice: labels.voice,
            sticker: labels.sticker,
            location: labels.location,
            contact: labels.contact,
            poll: labels.poll,
            text: labels.text,
            unknown: labels.unknown,
        };
        return map[kind] || labels.unknown;
    }

    lastKindIcon(chat) {
        const kind = chat.last_message_kind;
        if (!kind || kind === "text" || kind === "unknown") {
            return "";
        }
        return this.kindIcon(kind);
    }

    lastKindLabel(chat) {
        return this.kindLabel(chat.last_message_kind || "text");
    }

    lastDirectionIsOut(chat) {
        const direction =
            chat.last_message_direction || this._lastDirectionByChat.get(chat.id) || "";
        return direction === "out";
    }

    isChatFailed(chat) {
        if (this.state.failedChatIds.includes(chat.id)) {
            return true;
        }
        return chat.last_message_state === "error";
    }

    // ------------------------------------------------------------------
    // Avatar / connection / presence helpers
    // ------------------------------------------------------------------
    /**
     * Avatar URL computed server-side (messenger photo, else contact
     * photo when present, else "" → initial-letter avatar in template).
     */
    chatAvatarUrl(chat) {
        // server decides: messenger photo, else contact photo (only when
        // the contact actually has one), else "" → initial-letter avatar
        return chat.avatar_url || "";
    }

    chatInitials(chat) {
        const candidates = [
            chat.display_name,
            chat.messenger_title,
            chat.messenger_username,
        ].map((value) => (value || "").replace(/\s+/g, " ").trim());
        // prefer a real name; a bare numeric chat id ("1269001975") would
        // render as meaningless digits — fall through to the chat icon
        const name = candidates.find(
            (value) => value && !/^[\d\s+@-]+$/.test(value)
        );
        if (!name) {
            return "";
        }
        const words = name.split(" ").filter(Boolean);
        if (words.length === 1) {
            return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
        }
        const first = Array.from(words[0])[0] || "";
        const last = Array.from(words[words.length - 1])[0] || "";
        return (first + last).toUpperCase();
    }

    chatHue(chat) {
        return this.hashHue(chat.display_name || chat.chat_id || "");
    }

    chatAvatarStyle(chat) {
        return `background-color: hsl(${this.chatHue(chat)}, 45%, 45%)`;
    }

    connectionStyle(chat) {
        return `background-color: hsl(${this.connectionHue(chat)}, 55%, 45%)`;
    }

    /**
     * Static badge for a messenger platform. Returns "" when the platform has
     * no bundled icon so templates keep the colored-dot fallback.
     */
    platformIconUrl(platform) {
        const file = PLATFORM_ICON_FILES[platform];
        if (!file) {
            return "";
        }
        return `${PLATFORM_ICON_BASE}${file}`;
    }

    /** Raw platform key of the chat's connection ("" when unavailable). */
    connectionPlatformKey(chat) {
        const connection = this.connectionOf(chat);
        return (connection && connection.platform) || "";
    }

    connectionOf(chat) {
        if (!chat || !chat.connection_id) {
            return null;
        }
        const connectionId = Array.isArray(chat.connection_id)
            ? chat.connection_id[0]
            : chat.connection_id;
        return this.state.connections.find((connection) => connection.id === connectionId) || null;
    }

    connectionName(chat) {
        const connection = this.connectionOf(chat);
        if (connection) {
            return connection.name;
        }
        return Array.isArray(chat.connection_id) ? chat.connection_id[1] : "";
    }

    connectionPlatform(chat) {
        const connection = this.connectionOf(chat);
        return connection ? this.platformLabel(connection.platform) : "";
    }

    connectionHue(chat) {
        return this.hashHue(this.connectionName(chat) || "connection");
    }

    platformLabel(platform) {
        if (!platform) {
            return "";
        }
        const map = {
            bale: _t("Bale"),
            rubika: _t("Rubika"),
            eitaa: _t("Eitaa"),
            soroushplus: _t("Soroush+"),
            telegram: _t("Telegram"),
            other: _t("Other"),
        };
        return map[platform] || platform;
    }

    connectionOptionLabel(connection) {
        const platform = this.platformLabel(connection.platform);
        return platform ? `${connection.name} (${platform})` : connection.name;
    }

    hashHue(value) {
        const text = String(value || "");
        let hash = 0;
        for (const character of text) {
            hash = (hash * 31 + character.codePointAt(0)) % 360;
        }
        return Math.abs(hash) % 360;
    }

    chatTypeLabel(chat) {
        const map = {
            group: this.labels.groupChat,
            supergroup: this.labels.supergroupChat,
            channel: this.labels.channelChat,
        };
        return map[chat.chat_type] || "";
    }

    presenceText(chat) {
        if (!chat) {
            return "";
        }
        const label = chat.last_seen_label || "";
        if (label === "online") {
            return this.labels.online;
        }
        if (chat.last_seen_is_exact && chat.last_seen_at) {
            const relative = this.relativeTime(chat.last_seen_at);
            if (relative) {
                return _t("Last seen %s", relative);
            }
        }
        const map = {
            recently: this.labels.lastSeenRecently,
            last_week: this.labels.lastSeenWeek,
            last_month: this.labels.lastSeenMonth,
            long_ago: this.labels.lastSeenLongAgo,
            offline: this.labels.offline,
        };
        return map[label] || this.labels.presenceUnavailable;
    }

    presenceClass(chat) {
        const label = chat && chat.last_seen_label;
        if (label === "online") {
            return "o_uniom_presence_online";
        }
        if (label === "recently") {
            return "o_uniom_presence_recent";
        }
        if (label) {
            return "o_uniom_presence_offline";
        }
        return "o_uniom_presence_unknown";
    }

    presenceTooltip(chat) {
        if (!chat || !chat.presence_updated_at) {
            return "";
        }
        const relative = this.relativeTime(chat.presence_updated_at);
        return relative ? _t("Presence updated %s", relative) : "";
    }

    // ------------------------------------------------------------------
    // Scrolling / timers
    // ------------------------------------------------------------------

    markUserScroll() {
        this._userScrolling = true;
        window.clearTimeout(this._userScrollTimer);
        this._userScrollTimer = window.setTimeout(() => {
            this._userScrolling = false;
        }, 350);
    }

    onThreadScroll() {
        if (this._userScrolling) {
            this._stickToBottom = this.isPinnedToBottom();
        }
    }

    onThreadMediaLoad() {
        if (this._stickToBottom) {
            this.scrollToBottom();
        }
    }

    isPinnedToBottom() {
        const element = this.threadRef.el;
        if (!element) {
            return true;
        }
        return (
            element.scrollHeight - element.scrollTop - element.clientHeight <= PIN_TOLERANCE_PX
        );
    }

    scrollToBottom() {
        window.requestAnimationFrame(() => {
            const element = this.threadRef.el;
            if (element) {
                element.scrollTop = element.scrollHeight;
            }
        });
    }

    nextFrame() {
        return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
    }

    clearTimer(name) {
        if (this._timers[name]) {
            window.clearTimeout(this._timers[name]);
            delete this._timers[name];
        }
    }

    // ------------------------------------------------------------------
    // Errors
    // ------------------------------------------------------------------
    errorMessage(error) {
        if (error && error.data && error.data.message) {
            return error.data.message;
        }
        if (error && error.message) {
            return error.message;
        }
        return this.labels.genericError;
    }

    notifyError(error) {
        // Poll failures would otherwise pop a toast every 8 seconds while the
        // network is down; keep the first one and stay quiet for a while.
        const now = Date.now();
        if (now - this._lastErrorAt < 5000) {
            return;
        }
        this._lastErrorAt = now;
        this.notificationService.add(this.errorMessage(error), {
            title: _t("Uniom"),
            type: "danger",
            sticky: false,
        });
    }
}

UniomChatDashboard.template = "uniom_connector.ChatDashboard";
registry.category("actions").add("uniom.chat_dashboard", UniomChatDashboard);
