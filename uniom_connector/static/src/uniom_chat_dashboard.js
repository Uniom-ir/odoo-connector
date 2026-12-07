/** @odoo-module **/
// Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
// copyright and licensing details.
import { Component, Portal, onMounted, onWillStart, onWillUnmount, proxy, signal } from "@odoo/owl";
import { router, routerBus } from "@web/core/browser/router";
import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";
import { _t } from "@web/core/l10n/translation";
import { ConfirmationDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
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
    "last_message_author",
    "last_message_seen_state",
    "can_delete",
    "last_message_date",
    "last_message_kind",
    "last_message_attachment_id",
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
    "reply_to_uniom_id",
    "reply_to_preview",
    "reply_to_author",
    "reply_to_direction",
    "sender_name",
    "sender_username",
    "is_pinned",
    "entities_json",
    "poll_question",
    "poll_options_json",
];

const ATTACHMENT_FIELDS = ["name", "mimetype", "file_size"];

const CHAT_LIMIT = 150;
const THREAD_PAGE_SIZE = 200;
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
const SIDEBAR_MIN_WIDTH = 280;
const SIDEBAR_MAX_WIDTH = 560;
const SIDEBAR_DEFAULT_WIDTH = 360;
const PRESENCE_REFRESH_MS = 5 * 60 * 1000;
const STATE_SYNC_MS = 60 * 1000;
const SIDEBAR_WIDTH_KEY = "uniom_sidebar_width";
const EMOJI_RECENT_KEY = "uniom_recent_emojis";
const THREAD_CACHE_TTL_MS = 5 * 60 * 1000;
const EMOJI_GROUP_KEYWORDS = {
    smileys: "smile happy sad face laugh cry angry kiss wink cool think",
    people: "hand heart love like thumb pray clap people body",
    nature: "animal tree flower plant nature dog cat bird",
    food: "food fruit drink eat coffee tea pizza cake",
    activity: "sport game ball football trophy music",
    travel: "travel car plane train ship flight road",
    objects: "object phone computer camera light money key",
    symbols: "symbol heart love star check cross warning music",
};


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
    photo: "photo_camera",
    document: "description",
    video: "videocam",
    audio: "volume_up",
    voice: "mic",
    sticker: "sentiment_satisfied",
    location: "location_on",
    contact: "person",
    poll: "bar_chart",
    text: "chat_bubble",
    unknown: "chat_bubble",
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
    static components = { Portal };

    setup() {
        this.orm = useService("orm");
        this.actionService = useService("action");
        this.notificationService = useService("notification");
        this.dialogService = useService("dialog");
        this.busService = useService("bus_service");
        // keep the deep-link chat id across router pushes (back/forward,
        // canonical /odoo/ URLs); unlocked keys are dropped from the URL
        router.addLockedKey("uniom_chat_id");
        router.addLockedKey("uniom_message_id");

        this.threadRef = signal.ref();
        this.composerRef = signal.ref();
        this.messageSearchRef = signal.ref();
        this.fileInputRef = signal.ref();
        this.searchInputRef = signal.ref();

        this._timers = {};
        this._destroyed = false;
        this._chatsSeq = 0;
        this._chatsLoadedOnce = false;
        this._pendingSeq = 0;
        this._polling = false;
        this._lastTypingAt = 0;
        this._lastErrorAt = 0;
        this._lastPresenceAt = 0;
        this._lastStateSyncAt = 0;
        this._dragDepth = 0;
        this._stickToBottom = true;
        this._savedScroll = new Map();
        this._userScrolling = false;
        this._userScrollTimer = null;
        this._objectUrls = [];
        this._stickerMode = false;
        this._voiceMode = false;
        this._mediaRecorder = null;
        this._recordStream = null;
        this._recordChunks = [];
        this._recordTimer = null;
        this._cancelRecording = false;
        this._manualUnread = new Set();
        this._attachmentCache = new Map();
        this._threadCache = new Map();
        this._optionalChatFields = [];
        this._displayNameSearchable = false;
        this._locale = user.lang || "en-US";
        // Odoo only flags the backend with `o_rtl`; it does not set the CSS
        // direction, and our logical properties mirror off `direction`
        this.isRtl = ["ar", "fa", "he", "ur", "ckb"].includes(
            (user.lang || "").slice(0, 2).toLowerCase()
        );

        this.state = proxy({
            chats: [],
            connections: [],
            activeId: null,
            activeChat: null,
            messages: [],
            search: "",
            filter: "all",
            contactsMode: false,
            contacts: [],
            loadingContacts: false,
            contactPreview: null,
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
            lastDirectionByChat: {},
            menu: null,
            forward: null,
            replyTo: null,
            pinnedOpen: false,
            sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
            lightbox: null,
            pendingFiles: [],
            dragActive: false,
            attachMenuOpen: false,
            dialog: null,
            chatMenu: null,
            showScrollDown: false,
            hasComposerText: false,
            emojiOpen: false,
            emojiQuery: "",
            emojiTab: "smileys",
            recentEmojis: [],
            recording: false,
            recordSeconds: 0,
            selectionMode: false,
            selectedMessageIds: [],
            deletingSelection: false,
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
            editing: null,
            confirmDialog: null,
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
                    this.closeLightbox();
                    this.closePinnedPanel();
                    this.cancelReply();
                    this.closeAttachMenu();
                    this.closeEmojiPanel();
                    this.closeChatMenu();
                    this.cancelEdit();
                    this.cancelSelection();
                    this.closeMessageSearch();
                    this.closeConfirmDialog();
                }
                if (this.state.lightbox) {
                    if (ev.key === "ArrowRight") {
                        this.stepLightbox(1);
                    } else if (ev.key === "ArrowLeft") {
                        this.stepLightbox(-1);
                    }
                }
            };
            document.addEventListener("visibilitychange", this._onVisibilityChange);
            document.addEventListener("keydown", this._onKeydown);
            routerBus.addEventListener("ROUTE_CHANGE", this._onRouteChange);
            try {
                const saved = Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY));
                if (saved >= SIDEBAR_MIN_WIDTH && saved <= SIDEBAR_MAX_WIDTH) {
                    this.state.sidebarWidth = saved;
                }
                const recent = JSON.parse(
                    window.localStorage.getItem(EMOJI_RECENT_KEY) || "[]"
                );
                if (Array.isArray(recent)) {
                    this.state.recentEmojis = recent.slice(0, 24);
                }
            } catch {
                // private mode without storage: keep the default width
            }
            const chatId = this.routeChatId();
            if (chatId) {
                this.openChatById(chatId, this.routeMessageId());
            }
        });

        onWillUnmount(() => {
            this._destroyed = true;
            if (this.state.recording) {
                this.stopVoiceRecording(false);
            }
            this.releaseObjectUrls();
            this.stopBus();
            this.stopPolling();
            this.clearTimer("search");
            this.clearTimer("sidebarRefresh");
            this.clearTimer("threadSync");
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
            views: _t("Views"),
            send: _t("Send"),
            sending: _t("Sending..."),
            attach: _t("Attach a file"),
            attachMedia: _t("Photo or video"),
            attachFile: _t("File"),
            uploading: _t("Uploading..."),
            retry: _t("Retry"),
            cancel: _t("Cancel"),
            edit: _t("Edit"),
            delete: _t("Delete"),
            editPrompt: _t("Edit message"),
            editing: _t("Editing message"),
            saveEdit: _t("Save edited message"),
            deleteConfirm: _t("Delete this message from the messenger?"),
            deleteIncomingConfirm: _t("Remove this message from the conversation?"),
            messageMenu: _t("Message actions"),
            copy: _t("Copy text"),
            copyDone: _t("Copied to the clipboard"),
            copyLink: _t("Copy message link"),
            select: _t("Select"),
            selectedMessages: _t("selected messages"),
            deleteSelected: _t("Delete selected"),
            forward: _t("Forward"),
            forwardTitle: _t("Forward to"),
            forwardSearch: _t("Search conversations"),
            selected: _t("selected"),
            forwarded: _t("Message forwarded"),
            you: _t("You"),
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
            privateChats: _t("Private"),
            groupChats: _t("Groups"),
            channelChats: _t("Channels"),
            comingSoon: _t("Coming soon"),
            navigation: _t("Navigation"),
            editChat: _t("Edit"),
            leaveChat: _t("Leave conversation"),
            videoCall: _t("Video call"),
            muteChat: _t("Mute..."),
            selectMessages: _t("Select messages"),
            report: _t("Report"),
            giftPro: _t("Gift A Pro Subscription"),
            blockUser: _t("Block user"),
            deleteChat: _t("Delete chat"),
            contacts: _t("Contacts"),
            contactsEmpty: _t("No contacts found"),
            back: _t("Back"),
            contactId: _t("Uniom ID"),
            openChat: _t("Open chat"),
            bot: _t("Bot"),
            services: _t("Services"),
            account: _t("My account"),
            assistant: _t("Assistant"),
            reply: _t("Reply"),
            repliedMessage: _t("Replied message"),
            pin: _t("Pin"),
            unpin: _t("Unpin"),
            pinnedMessages: _t("Pinned messages"),
            mediaUnavailable: _t("Attachment unavailable"),
            sentByYou: _t("You"),
            viewPhoto: _t("View media"),
            download: _t("Download"),
            previous: _t("Previous"),
            next: _t("Next"),
            dropFiles: _t("Drop files here to attach them"),
            resizeSidebar: _t("Resize the conversation list"),
            attachFile: _t("File"),
            attachSticker: _t("Sticker"),
            attachLocation: _t("Location"),
            attachContact: _t("Contact"),
            attachPoll: _t("Poll"),
            latitude: _t("Latitude"),
            longitude: _t("Longitude"),
            contactName: _t("Name"),
            contactPhone: _t("Phone number"),
            pollQuestion: _t("Question"),
            pollOptions: _t("Answer options"),
            createPoll: _t("Create"),
            addPollOption: _t("Add an option"),
            pollOptionPlaceholder: _t("Option"),
            removePollOption: _t("Remove option"),
            stickerNotSent: _t("The sticker could not be sent."),
            albumNotSent: _t("The album could not be sent."),
            scrollToBottom: _t("Scroll to the latest message"),
            lastSeenAt: _t("Last seen at %s"),
            profileInfo: _t("Profile info"),
            members: _t("Members"),
            noMembers: _t("No members to show"),
            loadMoreMembers: _t("Load more members"),
            memberSearchPlaceholder: _t("Search members"),
            searchInConversation: _t("Search in this conversation"),
            noMessageResults: _t("No messages found"),
            media: _t("Media"),
            files: _t("Files"),
            links: _t("Links"),
            music: _t("Music"),
            voiceMessages: _t("Voice messages"),
            phone: _t("Phone"),
            username: _t("Username"),
            email: _t("Email"),
            noSharedMedia: _t("No shared media yet."),
            emoji: _t("Emoji"),
            searchEmoji: _t("Search emoji"),
            recordingHint: _t("Recording... tap send to stop"),
            sendVoice: _t("Send voice message"),
            recordVoice: _t("Record a voice message"),
        };
    }

    notifyError(error) {
        const message = (error && (error.data?.message || error.message)) || _t("Something went wrong");
        this.notificationService.add(message, { type: "danger" });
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
        } else if (this.state.filter === "private") {
            domain.push(["chat_type", "=", "private"]);
        } else if (this.state.filter === "group") {
            domain.push(["chat_type", "in", ["group", "supergroup"]]);
        } else if (this.state.filter === "channel") {
            domain.push(["chat_type", "=", "channel"]);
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
        if (this.state.profileOpen) {
            this.state.profileOpen = false;
        }
        chatId = Number(chatId);
        if (!chatId) {
            return;
        }
        const isSame = this.state.activeId === chatId;
        if (!isSame && this.state.activeId) {
            this.cacheActiveThread();
        }
        const cached = this._threadCache.get(chatId);
        const usableCache = cached && Date.now() - cached.at < THREAD_CACHE_TTL_MS;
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
                if (this.threadRef()) {
                    this.threadRef().scrollTop = cached.scrollTop || 0;
                }
                this.syncThread().catch(() => {});
            } else {
                this.state.messages = [];
                this.state.hasMoreHistory = true;
                await this.loadThread();
            }
        }
        // clicking the conversation clears a manual "mark unread", exactly
        // like opening a chat in Telegram does
        this._manualUnread.delete(chatId);
        this.markRead(chatId);
        this.syncPinned();
        this.syncThreadStates();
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
            scrollTop: this.threadRef() ? this.threadRef().scrollTop : 0,
            at: Date.now(),
        });
    }

    closeThread() {
        if (this.state.activeId) {
            this.cacheActiveThread();
        }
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
        await this.openChat(chat.id);
        if (messageId) {
            await this.nextFrame();
            this.scrollToMessage({ id: Number(messageId) });
        }
    }

    async loadThread(seed = true) {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        this.state.loadingMessages = true;
        const savedScroll = this._savedScroll.get(chatId);
        this._stickToBottom = savedScroll === undefined;
        this._userScrolling = false;
        try {
            let rows = await this.orm.searchRead(
                "uniom.message",
                [["chat_session_id", "=", chatId]],
                MESSAGE_FIELDS,
                { limit: THREAD_PAGE_SIZE, order: MESSAGE_ORDER }
            );
            if (!rows.length && seed) {
                // A conversation created by getDialogs has no local rows
                // yet; seed the thread from the gateway before showing the
                // empty state.
                await this.fetchGatewayHistory(chatId, 200);
                if (this._destroyed || this.state.activeId !== chatId) {
                    return;
                }
                rows = await this.orm.searchRead(
                    "uniom.message",
                    [["chat_session_id", "=", chatId]],
                    MESSAGE_FIELDS,
                    { limit: THREAD_PAGE_SIZE, order: MESSAGE_ORDER }
                );
            }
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
            if (savedScroll === undefined) {
                this.scrollToBottom();
            } else if (this.threadRef()) {
                this.threadRef().scrollTop = savedScroll;
            }
            // photos load after the first layout and grow the thread; keep a
            // freshly opened conversation glued to the latest message, or
            // restore the exact place the user left this conversation at
            for (const delay of [250, 800]) {
                window.setTimeout(() => {
                    if (this._destroyed || this.state.activeId !== chatId) {
                        return;
                    }
                    if (this._stickToBottom) {
                        this.scrollToBottom();
                    } else if (
                        savedScroll !== undefined &&
                        !this._userScrolling &&
                        this.threadRef()
                    ) {
                        this.threadRef().scrollTop = savedScroll;
                    }
                }, delay);
            }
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
        const threadEl = this.threadRef();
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
            this.state.messages = this.applyGrouping(
                this.applyDayDividers(
                    this.sortMessages([
                        ...merged.values(),
                        ...this.state.messages.filter((message) => message.optimistic),
                    ])
                )
            );
            if (loadedBefore <= THREAD_PAGE_SIZE) {
                this.state.hasMoreHistory = rows.length >= THREAD_PAGE_SIZE;
            }
            this.rememberLastDirection(chatId, this.state.messages);
            this.cacheActiveThread();
            await this.nextFrame();
            if (wasPinned) {
                this.scrollToBottom();
            } else if (this.threadRef()) {
                this.threadRef().scrollTop = previousTop;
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
    onThreadScroll() {
        const element = this.threadRef();
        if (!element) {
            return;
        }
        // Bookkeeping must run even when every message is already loaded;
        // gating it behind hasMoreHistory made the "jump to latest" control
        // and per-chat position tracking silently stop on short threads.
        if (this.state.activeId) {
            // wheel momentum can deliver the last scroll after markUserScroll
            // expired, so save unconditionally
            this._savedScroll.set(this.state.activeId, element.scrollTop);
        }
        if (this._userScrolling) {
            this._stickToBottom = this.isPinnedToBottom();
        }
        this.state.showScrollDown = !this.isPinnedToBottom();
        if (
            this.state.loadingOlder ||
            this.state.loadingMessages ||
            !this.state.hasMoreHistory ||
            !this.state.messages.length
        ) {
            return;
        }
        if (element.scrollTop < 80) {
            this.loadOlder();
        }
    }

    markUserScroll() {
        this._userScrolling = true;
        window.clearTimeout(this._userScrollTimer);
        this._userScrollTimer = window.setTimeout(() => {
            this._userScrolling = false;
        }, 350);
    }

    onThreadImageError(ev) {
        const image = ev && ev.target;
        if (!image) {
            return;
        }
        image.hidden = true;
        const link = image.closest(".o_uniom_photo_link");
        if (link) {
            link.classList.add("o_uniom_media_missing");
            link.disabled = true;
            link.setAttribute("aria-disabled", "true");
        }
    }

    onThreadMediaLoad() {
        // images/thumbnails are not laid out until they decode; without this
        // the "open at the latest message" position drifts upward by the
        // height of every media bubble
        if (this._stickToBottom) {
            this.scrollToBottom();
        } else {
            this.state.showScrollDown = !this.isPinnedToBottom();
        }
    }

    scrollToBottomAndClear() {
        this._stickToBottom = true;
        this.state.showScrollDown = false;
        this.scrollToBottom();
    }

    resetSidebarWidth() {
        this.state.sidebarWidth = SIDEBAR_DEFAULT_WIDTH;
        try {
            window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
        } catch {
            // storage can be disabled
        }
    }

    async fetchGatewayHistory(chatId, limit = 30) {
        try {
            const outcome = await Promise.race([
                this.orm.call("uniom.chat", "action_load_history", [[chatId]], {
                    limit,
                }),
                new Promise((resolve) => window.setTimeout(() => resolve("timeout"), 10000)),
            ]);
            return outcome === "timeout" ? { timeout: true } : { result: outcome };
        } catch (error) {
            return { error };
        }
    }

    async loadHistoryForEmpty() {
        const chatId = this.state.activeId;
        if (!chatId || this.state.loadingOlder) {
            return;
        }
        this.state.loadingOlder = true;
        try {
            const outcome = await this.fetchGatewayHistory(chatId, 200);
            if (outcome && outcome.error) {
                this.notifyError(outcome.error);
            }
            if (!this._destroyed && this.state.activeId === chatId) {
                await this.loadThread(false);
            }
        } finally {
            this.state.loadingOlder = false;
        }
    }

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
        const threadEl = this.threadRef();
        const previousHeight = threadEl ? threadEl.scrollHeight : 0;
        const previousTop = threadEl ? threadEl.scrollTop : 0;
        this.state.loadingOlder = true;
        try {
            const readLocal = () =>
                this.orm.searchRead(
                    "uniom.message",
                    [
                        ["chat_session_id", "=", chatId],
                        "|",
                        ["date_sent", "<", oldest.date_sent],
                        "&",
                        ["date_sent", "=", oldest.date_sent],
                        ["id", "<", oldest.id],
                    ],
                    MESSAGE_FIELDS,
                    {
                        limit: THREAD_PAGE_SIZE,
                        order: MESSAGE_ORDER,
                    }
                );
            const knownIds = new Set(loaded.map((message) => message.id));
            let rows = await readLocal();
            if (!rows.some((row) => !knownIds.has(row.id))) {
                // Only when Odoo has nothing older do we ask the gateway.
                // Bale cannot resolve history cursors outside its bounded
                // window and may leave the RPC hanging; never let that hold
                // the scroll hostage — local rows are already authoritative.
                try {
                    await Promise.race([
                        this.orm.call("uniom.chat", "action_load_history", [[chatId]], {
                            limit: THREAD_PAGE_SIZE,
                            before_uniom_id: oldest.uniom_message_id || null,
                        }),
                        new Promise((resolve) => window.setTimeout(() => resolve(null), 8000)),
                    ]);
                } catch {
                    // gateway cursor errors are non-fatal; use local rows
                }
                rows = await readLocal();
                if (!rows.some((row) => !knownIds.has(row.id))) {
                    if (!this._destroyed && this.state.activeId === chatId) {
                        this.state.hasMoreHistory = false;
                    }
                    return;
                }
            }
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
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
            this.state.messages = this.applyGrouping(
                this.applyDayDividers(
                    this.sortMessages([
                        ...merged.values(),
                        ...this.state.messages.filter((message) => message.optimistic),
                    ])
                )
            );
            this.state.hasMoreHistory = pageRows.length >= THREAD_PAGE_SIZE;
            await this.nextFrame();
            if (this.threadRef()) {
                this.threadRef().scrollTop =
                    this.threadRef().scrollHeight - previousHeight + previousTop;
            }
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.loadingOlder = false;
        }
    }

    async markRead(chatId) {
        if (this._manualUnread.has(chatId)) {
            // the user asked for the badge on purpose; automatic refresh
            // (bus, polling, tab focus) must not clear it again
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

    backgroundPresence() {
        const chatId = this.state.activeId;
        if (!chatId || Date.now() - this._lastPresenceAt < PRESENCE_REFRESH_MS) {
            return;
        }
        this._lastPresenceAt = Date.now();
        this.orm
            .call("uniom.chat", "action_sync_presence", [[chatId]])
            .then(async (fresh) => {
                // the RPC returns the values it just wrote; merge them into
                // the open header as well as the list, otherwise the header
                // keeps the stale "presence unavailable" copy until reopen
                if (
                    fresh &&
                    !this._destroyed &&
                    this.state.activeId === chatId &&
                    this.state.activeChat
                ) {
                    Object.assign(this.state.activeChat, fresh);
                }
                await this.refreshSidebar();
            })
            .catch(() => {});
    }

    backgroundStateSync() {
        const chatId = this.state.activeId;
        if (!chatId || Date.now() - this._lastStateSyncAt < STATE_SYNC_MS) {
            return;
        }
        this._lastStateSyncAt = Date.now();
        this.syncThreadStates();
    }

    syncThreadStates() {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        this.orm
            .call("uniom.message", "action_sync_chat_states", [[chatId]])
            .then(() => this.syncThread())
            .catch(() => {});
    }

    syncPinned() {
        const chatId = this.state.activeId;
        if (!chatId || this._syncingPinned) {
            return;
        }
        this._syncingPinned = true;
        this.orm
            .call("uniom.chat", "action_sync_pinned", [[chatId]])
            .then(() => this.syncThread())
            .catch(() => {})
            .finally(() => {
                this._syncingPinned = false;
            });
    }

    // ------------------------------------------------------------------
    // Reply / pin / lightbox
    // ------------------------------------------------------------------
    replyToMessage(message) {
        this.closeMessageMenu();
        if (!message || message.deleted || message.optimistic) {
            return;
        }
        this.state.replyTo = message;
        this.focusComposer();
    }

    cancelReply() {
        this.state.replyTo = null;
    }

    replyPreviewBody() {
        const message = this.state.replyTo;
        if (!message) {
            return "";
        }
        const body = (message.body || "").trim();
        if (body) {
            return body;
        }
        return this.kindLabel(message.kind || message.message_kind);
    }

    replyPreviewAuthor() {
        const message = this.state.replyTo;
        if (!message) {
            return "";
        }
        return message.direction === "out"
            ? _t("You")
            : this.state.activeChat
              ? this.state.activeChat.display_name
              : "";
    }

    quoteAuthor(message) {
        if (!message) {
            return "";
        }
        if (message.reply_to_direction === "out") {
            return _t("You");
        }
        return message.reply_to_author || this.labels.repliedMessage;
    }

    get pinnedMessages() {
        return this.state.messages.filter((message) => message.is_pinned);
    }

    togglePinnedPanel() {
        this.state.pinnedOpen = !this.state.pinnedOpen;
    }

    closePinnedPanel() {
        this.state.pinnedOpen = false;
    }

    async togglePin(message) {
        this.closeMessageMenu();
        if (!message || !message.uniom_message_id) {
            return;
        }
        try {
            const pinned = await this.orm.call("uniom.message", "action_toggle_pin", [
                [message.id],
            ]);
            message.is_pinned = Boolean(pinned);
            this.notificationService.add(
                pinned ? _t("Message pinned") : _t("Message unpinned"),
                { type: "success" }
            );
            await this.syncThread();
        } catch (error) {
            this.notifyError(error);
        }
    }

    scrollToMessage(target) {
        this.state.pinnedOpen = false;
        let message = target;
        if (typeof target !== "object" && target !== null) {
            message = this.state.messages.find(
                (row) => String(row.uniom_message_id) === String(target)
            );
        }
        if (!message) {
            return;
        }
        const element = document.querySelector(
            `[data-uniom-message-id="${message.id}"]`
        );
        if (element) {
            element.scrollIntoView({ behavior: "smooth", block: "center" });
            element.classList.add("o_uniom_bubble_flash");
            window.setTimeout(() => element.classList.remove("o_uniom_bubble_flash"), 1200);
        }
    }

    openLightbox(attachment, message) {
        const items = [];
        for (const row of this.state.messages) {
            for (const att of row.attachments || []) {
                if (att.isImage || att.isVideo) {
                    items.push({ attachment: att, message: row });
                }
            }
        }
        const index = items.findIndex(
            (item) => item.attachment.id === attachment.id
        );
        this.state.lightbox = {
            items,
            index: index >= 0 ? index : 0,
        };
    }

    closeLightbox() {
        this.state.lightbox = null;
    }

    stepLightbox(delta) {
        const lightbox = this.state.lightbox;
        if (!lightbox || !lightbox.items.length) {
            return;
        }
        const count = lightbox.items.length;
        lightbox.index = (lightbox.index + delta + count) % count;
    }

    lightboxItem() {
        const lightbox = this.state.lightbox;
        if (!lightbox || !lightbox.items.length) {
            return null;
        }
        return lightbox.items[lightbox.index] || null;
    }

    // ------------------------------------------------------------------
    // Entity rendering (Telegram message entities)
    // ------------------------------------------------------------------
    messageTokens(message) {
        let entities = null;
        try {
            entities = message.entities_json ? JSON.parse(message.entities_json) : null;
        } catch {
            entities = null;
        }
        const body = message.body || "";
        if (!Array.isArray(entities) || !entities.length || !body) {
            return null;
        }
        const sorted = entities
            .filter((entity) => entity && Number.isInteger(entity.offset))
            .sort((first, second) => first.offset - second.offset);
        const tokens = [];
        let cursor = 0;
        for (const entity of sorted) {
            const start = entity.offset;
            const end = start + (entity.length || 0);
            if (start < cursor || start < 0 || end > body.length || end <= start) {
                continue;
            }
            if (start > cursor) {
                tokens.push({ text: body.slice(cursor, start), kind: "" });
            }
            const text = body.slice(start, end);
            const type = entity.type || "";
            const token = { text, kind: type, url: "" };
            if (type === "text_link") {
                token.url = this.safeEntityUrl(entity.url);
            } else if (type === "url") {
                token.url = this.safeEntityUrl(text);
            } else if (type === "email") {
                token.url = `mailto:${text}`;
            } else if (type === "phone_number") {
                token.url = `tel:${text.replace(/[^\d+]/g, "")}`;
            }
            tokens.push(token);
            cursor = end;
        }
        if (cursor < body.length) {
            tokens.push({ text: body.slice(cursor), kind: "" });
        }
        return tokens.length ? tokens : null;
    }

    safeEntityUrl(url) {
        if (!url) {
            return "";
        }
        const text = String(url);
        return /^(https?:|tg:|mailto:|tel:)/i.test(text) ? text : "";
    }

    async openMention(token) {
        const username = String(token.text || "").replace(/^@/, "");
        if (!username) {
            return;
        }
        const chat = this.state.activeChat;
        const connectionId = chat && (Array.isArray(chat.connection_id) ? chat.connection_id[0] : chat.connection_id);
        try {
            const rows = await this.orm.searchRead(
                "uniom.chat",
                [["messenger_username", "=ilike", username], ...(connectionId ? [["connection_id", "=", connectionId]] : [])],
                ["id"],
                { limit: 1 }
            );
            if (rows.length) {
                await this.openChatById(rows[0].id);
            } else {
                this.notificationService.add(
                    _t("No conversation found for this username") + ": @" + username,
                    { type: "warning" }
                );
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    searchHashtag(token) {
        this.state.messageSearchOpen = true;
        this.state.messageSearchQuery = token.text || "";
        this.state.messageSearchResults = [];
        this.onMessageSearch({ target: { value: this.state.messageSearchQuery } });
    }

    tokenClass(kind) {
        const map = {
            bold: "o_uniom_entity_bold",
            italic: "o_uniom_entity_italic",
            underline: "o_uniom_entity_underline",
            strikethrough: "o_uniom_entity_strike",
            code: "o_uniom_entity_code",
            pre: "o_uniom_entity_pre",
            spoiler: "o_uniom_entity_spoiler",
            blockquote: "o_uniom_entity_quote",
            expandable_blockquote: "o_uniom_entity_quote",
            mention: "o_uniom_entity_mention",
            hashtag: "o_uniom_entity_hashtag",
            bot_command: "o_uniom_entity_mention",
            cashtag: "o_uniom_entity_mention",
        };
        return map[kind] || "";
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

    get folderTabs() {
        return [
            { key: "all", label: this.labels.all },
            { key: "private", label: this.labels.privateChats },
            { key: "group", label: this.labels.groupChats },
            { key: "channel", label: this.labels.channelChats },
        ];
    }

    get bottomTabs() {
        return [
            { key: "chats", icon: "forum", label: this.labels.conversations, active: !this.state.contactsMode },
            { key: "contacts", icon: "person", label: this.labels.contacts, active: this.state.contactsMode },
            { key: "services", icon: "apps", label: this.labels.services, disabled: true },
            { key: "account", icon: "person", label: this.labels.account },
        ];
    }

    folderUnreadCount(key) {
        const chats = this.state.chats.filter((chat) => (chat.unread_count || 0) > 0);
        if (key === "all") {
            return chats.length;
        }
        if (key === "private") {
            return chats.filter((chat) => chat.chat_type === "private").length;
        }
        if (key === "group") {
            return chats.filter(
                (chat) => chat.chat_type === "group" || chat.chat_type === "supergroup"
            ).length;
        }
        if (key === "channel") {
            return chats.filter((chat) => chat.chat_type === "channel").length;
        }
        return 0;
    }

    folderCount(key) {
        if (key === "all") {
            return this.state.chats.length;
        }
        if (key === "private") {
            return this.state.chats.filter((chat) => chat.chat_type === "private").length;
        }
        if (key === "group") {
            return this.state.chats.filter(
                (chat) => chat.chat_type === "group" || chat.chat_type === "supergroup"
            ).length;
        }
        if (key === "channel") {
            return this.state.chats.filter((chat) => chat.chat_type === "channel").length;
        }
        return 0;
    }

    toggleUnreadFolder() {
        this.setFilter(this.state.filter === "unread" ? "all" : "unread");
    }

    openMessageSearch() {
        this.state.messageSearchOpen = true;
        this.state.messageSearchQuery = "";
        this.state.messageSearchResults = [];
        window.requestAnimationFrame(() => {
            if (this.messageSearchRef()) {
                this.messageSearchRef().focus();
            }
        });
    }

    closeMessageSearch() {
        this.state.messageSearchOpen = false;
        this.state.messageSearchQuery = "";
        this.state.messageSearchResults = [];
    }

    async onMessageSearch(ev) {
        this.state.messageSearchQuery = ev.target.value || "";
        const query = this.state.messageSearchQuery.trim();
        window.clearTimeout(this._messageSearchTimer);
        if (query.length < 2 || !this.state.activeId) {
            this.state.messageSearchResults = [];
            return;
        }
        this._messageSearchTimer = window.setTimeout(async () => {
            this.state.messageSearchLoading = true;
            try {
                const rows = await this.orm.searchRead(
                    "uniom.message",
                    [
                        ["chat_session_id", "=", this.state.activeId],
                        ["body", "ilike", query],
                    ],
                    ["body", "date_sent", "direction", "message_kind"],
                    { limit: 30, order: "date_sent desc, id desc" }
                );
                this.state.messageSearchResults = rows;
            } catch (error) {
                this.notifyError(error);
            } finally {
                this.state.messageSearchLoading = false;
            }
        }, 250);
    }

    jumpToSearchResult(result) {
        this.closeMessageSearch();
        this.scrollToMessage({ id: result.id });
    }

    focusSearch() {
        const input = this.searchInputRef();
        if (input) {
            input.focus();
            input.select();
        }
    }

    async loadContacts() {
        if (this.state.loadingContacts) {
            return;
        }
        this.state.loadingContacts = true;
        try {
            const connection =
                this.state.connections.find((row) => row.id === this.state.connectionId) ||
                this.state.connections[0];
            if (!connection) {
                this.state.contacts = [];
                return;
            }
            this.state.contacts = await this.orm.call(
                "uniom.connection",
                "action_get_contacts",
                [[connection.id]]
            );
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.loadingContacts = false;
        }
    }

    contactName(contact) {
        return contact ? contact.name : "";
    }

    contactInitials(contact) {
        if (!contact) {
            return "";
        }
        return this.chatInitials({ display_name: contact.name || contact.username || contact.id });
    }

    contactChat(contact) {
        if (!contact) {
            return null;
        }
        return this.state.chats.find((chat) => String(chat.chat_id) === String(contact.id));
    }

    openContact(contact) {
        this.state.contactPreview = contact;
    }

    closeContactPreview() {
        this.state.contactPreview = null;
    }

    openContactChat() {
        const contact = this.state.contactPreview;
        const chat = this.contactChat(contact);
        if (chat) {
            this.state.contactsMode = false;
            this.state.contactPreview = null;
            this.openChat(chat.id);
        }
    }

    onBottomTab(key) {
        if (key === "chats") {
            this.state.contactsMode = false;
            this.state.contactPreview = null;
            if (this.state.filter !== "all") {
                this.setFilter("all");
            }
            return;
        }
        if (key === "contacts") {
            this.state.contactsMode = true;
            this.state.contactPreview = null;
            this.loadContacts();
            return;
        }
        if (key === "account") {
            this.openManage();
        }
    }

    ownDisplayName() {
        return user.name || this.labels.sentByYou;
    }

    isChannelThread() {
        return Boolean(this.state.activeChat && this.state.activeChat.chat_type === "channel");
    }

    isGroupThread(chat) {
        return Boolean(
            chat &&
            ["group", "supergroup", "channel"].includes(chat.chat_type)
        );
    }

    senderDisplayName(message) {
        return (
            message.sender_name ||
            (message.sender_username ? `@${message.sender_username}` : "") ||
            this.labels.unknown
        );
    }

    senderInitials(message) {
        const parts = this.senderDisplayName(message)
            .replace(/^@/, "")
            .split(/\s+/)
            .filter(Boolean);
        if (!parts.length) {
            return "?";
        }
        return (
            (parts[0][0] || "") +
            (parts.length > 1 ? parts[parts.length - 1][0] : "")
        ).toUpperCase();
    }

    senderAvatarStyle(message) {
        const key = message.sender_username || message.sender_name || String(message.id);
        let hash = 0;
        for (const character of key) {
            hash = (hash * 31 + character.codePointAt(0)) % 360;
        }
        return `background-image: linear-gradient(180deg, hsl(${hash}, 65%, 72%) -125%, hsl(${hash}, 55%, 46%))`;
    }

    ownInitials() {
        const parts = String(this.ownDisplayName()).trim().split(/\s+/).filter(Boolean);
        if (!parts.length) {
            return "";
        }
        const first = parts[0][0] || "";
        const second = parts.length > 1 ? parts[parts.length - 1][0] : "";
        return (first + second).toUpperCase();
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

    openChatMenu(ev, chat) {
        ev.preventDefault();
        ev.stopPropagation();
        const rect = ev.currentTarget ? ev.currentTarget.getBoundingClientRect() : null;
        const pointX = ev.clientX || (rect && rect.left) || 8;
        const pointY = ev.clientY || (rect && rect.bottom) || 8;
        this.state.chatMenu = {
            chat,
            x: Math.max(8, Math.min(pointX, window.innerWidth - 332)),
            y: Math.max(8, Math.min(pointY, window.innerHeight - 440)),
        };
    }

    closeChatMenu() {
        this.state.chatMenu = null;
    }

    openChatHeaderMenu(ev) {
        if (!this.state.activeChat) {
            return;
        }
        this.openChatMenu(ev, this.state.activeChat);
    }

    get canDeleteChat() {
        const chat = (this.state.chatMenu && this.state.chatMenu.chat) || this.state.activeChat;
        return Boolean(chat && chat.can_delete);
    }

    get canLeaveActiveChat() {
        const chat = (this.state.chatMenu && this.state.chatMenu.chat) || this.state.activeChat;
        return Boolean(chat && ["group", "supergroup", "channel"].includes(chat.chat_type));
    }

    async deleteChatFromMenu() {
        const chat = this.state.chatMenu && this.state.chatMenu.chat;
        if (!chat) {
            return;
        }
        this.closeChatMenu();
        this.dialogService.add(ConfirmationDialog, {
            title: _t("Delete chat"),
            body: _t("Delete this conversation from Odoo and the messenger?"),
            confirmLabel: _t("Delete"),
            cancelLabel: _t("Cancel"),
            confirm: async () => {
                try {
                    await this.orm.call("uniom.chat", "action_delete_chat", [[chat.id]]);
                    if (this.state.activeId === chat.id) {
                        this.state.activeId = null;
                        this.state.activeChat = null;
                        this.state.messages = [];
                        this.updateRoute(null);
                    }
                    await this.refreshSidebar();
                } catch (error) {
                    this.notifyError(error);
                }
            },
        });
    }

    async leaveChatFromMenu() {
        const chat = this.state.chatMenu && this.state.chatMenu.chat;
        if (!chat) {
            return;
        }
        this.closeChatMenu();
        this.dialogService.add(ConfirmationDialog, {
            title: _t("Leave conversation"),
            body: _t("Leave this conversation?"),
            confirmLabel: _t("Leave"),
            cancelLabel: _t("Cancel"),
            confirm: async () => {
                try {
                    await this.orm.call("uniom.chat", "action_leave_chat", [[chat.id]]);
                    if (this.state.activeId === chat.id) {
                        this.state.activeId = null;
                        this.state.activeChat = null;
                        this.state.messages = [];
                        this.updateRoute(null);
                    }
                    await this.refreshSidebar();
                } catch (error) {
                    this.notifyError(error);
                }
            },
        });
    }

    openChatForm() {
        const chat = this.state.chatMenu && this.state.chatMenu.chat;
        if (!chat) {
            return;
        }
        this.closeChatMenu();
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

    chatMenuStyle() {
        const menu = this.state.chatMenu;
        return menu ? `left:${menu.x}px;top:${menu.y}px;` : "";
    }

    async markChatUnreadFromMenu() {
        const menu = this.state.chatMenu;
        this.closeChatMenu();
        if (!menu) {
            return;
        }
        const chat = menu.chat;
        try {
            await this.orm.call("uniom.chat", "action_mark_unread", [[chat.id]]);
        } catch (error) {
            this.notifyError(error);
            return;
        }
        this._manualUnread.add(chat.id);
        const listed = this.state.chats.find((row) => row.id === chat.id);
        if (listed) {
            listed.unread_count = Math.max(1, listed.unread_count || 0);
        }
        this.state.totalUnread += 1;
        this.notificationService.add(this.labels.markedUnread, { type: "info" });
    }

    onAvatarError(chatId) {
        if (!this.state.brokenAvatars.includes(chatId)) {
            this.state.brokenAvatars.push(chatId);
        }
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
            this.state.lastDirectionByChat[chatId] = payload.direction === "out" ? "out" : "in";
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
                this.backgroundPresence();
                this.backgroundStateSync();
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
            this.nextFrame().then(() => this.scrollToMessage({ id: Number(messageId) }));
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
            if (this.composerRef()) {
                this.composerRef().focus();
            }
        });
    }

    onComposerInput(ev) {
        this.autogrow(ev.target);
        this.state.hasComposerText = Boolean(ev.target.value.trim());
        this.sendTypingAction();
    }

    toggleEmojiPanel() {
        this.state.emojiOpen = !this.state.emojiOpen;
        if (!this.state.emojiOpen) {
            this.state.emojiQuery = "";
        }
    }

    closeEmojiPanel() {
        this.state.emojiOpen = false;
        this.state.emojiQuery = "";
    }

    selectEmojiTab(tab) {
        this.state.emojiTab = tab;
        this.state.emojiQuery = "";
    }

    onEmojiSearch(ev) {
        this.state.emojiQuery = (ev.target.value || "").trim();
    }

    insertEmoji(emoji) {
        const input = this.composerRef();
        if (!input) {
            return;
        }
        const start = input.selectionStart || 0;
        const end = input.selectionEnd || 0;
        const value = input.value || "";
        input.value = value.slice(0, start) + emoji + value.slice(end);
        input.selectionStart = input.selectionEnd = start + emoji.length;
        this.state.hasComposerText = Boolean(input.value.trim());
        this.autogrow(input);
        this.rememberEmoji(emoji);
        this.focusComposer();
    }

    rememberEmoji(emoji) {
        const recent = [emoji, ...this.state.recentEmojis.filter((item) => item !== emoji)].slice(0, 24);
        this.state.recentEmojis = recent;
        try {
            window.localStorage.setItem(EMOJI_RECENT_KEY, JSON.stringify(recent));
        } catch {
            // private mode without storage: recents stay session-only
        }
    }

    async onSendOrVoice() {
        if (this.state.editing) {
            if (this.state.hasComposerText) {
                this.saveEdit();
            }
            return;
        }
        if (this.state.recording) {
            this.stopVoiceRecording(true);
            return;
        }
        if (this.state.hasComposerText || this.state.pendingFiles.length) {
            this.sendReply();
            return;
        }
        await this.startVoiceRecording();
    }

    async startVoiceRecording() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
            // Old browser: keep the attachment picker fallback.
            this._voiceMode = true;
            if (this.fileInputRef()) {
                this.fileInputRef().click();
            }
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const mimeType = [
                "audio/webm;codecs=opus",
                "audio/webm",
                "audio/ogg;codecs=opus",
            ].find((type) => MediaRecorder.isTypeSupported(type));
            const recorder = mimeType
                ? new MediaRecorder(stream, { mimeType })
                : new MediaRecorder(stream);
            this._recordStream = stream;
            this._recordChunks = [];
            this._cancelRecording = false;
            recorder.addEventListener("dataavailable", (event) => {
                if (event.data && event.data.size) {
                    this._recordChunks.push(event.data);
                }
            });
            recorder.addEventListener("stop", () => {
                this._finishVoiceRecording(recorder.mimeType || mimeType || "audio/webm");
            });
            this._mediaRecorder = recorder;
            recorder.start();
            this.state.recording = true;
            this.state.recordSeconds = 0;
            this._recordTimer = window.setInterval(() => {
                this.state.recordSeconds += 1;
                if (this.state.recordSeconds >= 300) {
                    this.stopVoiceRecording(true);
                }
            }, 1000);
        } catch (error) {
            this.notificationService.add(
                _t("Microphone access is not available. Pick an audio file instead."),
                { title: _t("Voice message"), type: "warning" }
            );
            this._voiceMode = true;
            if (this.fileInputRef()) {
                this.fileInputRef().click();
            }
        }
    }

    stopVoiceRecording(send = false) {
        this._cancelRecording = !send;
        if (this._mediaRecorder && this._mediaRecorder.state !== "inactive") {
            this._mediaRecorder.stop();
        }
        if (this._recordStream) {
            this._recordStream.getTracks().forEach((track) => track.stop());
        }
        if (this._recordTimer) {
            window.clearInterval(this._recordTimer);
            this._recordTimer = null;
        }
        this.state.recording = false;
        this.state.recordSeconds = 0;
    }

    cancelVoiceRecording() {
        this.stopVoiceRecording(false);
    }

    async _finishVoiceRecording(mimeType) {
        this._mediaRecorder = null;
        this._recordStream = null;
        const shouldCancel = this._cancelRecording;
        this._cancelRecording = false;
        const chunks = this._recordChunks || [];
        this._recordChunks = [];
        if (shouldCancel || !chunks.length) {
            return;
        }
        const baseMime = (mimeType || "audio/webm").split(";")[0];
        const extension = baseMime.includes("ogg") ? "ogg" : "webm";
        const file = new File(chunks, `voice.${extension}`, { type: baseMime });
        await this.sendVoiceFile(file);
    }

    formatRecordDuration() {
        const minutes = Math.floor(this.state.recordSeconds / 60);
        const seconds = this.state.recordSeconds % 60;
        return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
    }

    onComposerKeydown(ev) {
        if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
            ev.preventDefault();
            this.onSendOrVoice();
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
        if (this.composerRef()) {
            this.composerRef().style.height = "";
            this.composerRef().style.overflowY = "";
        }
    }

    clearComposer() {
        if (this.composerRef()) {
            this.composerRef().value = "";
            this.state.hasComposerText = false;
            this.state.emojiOpen = false;
            this.resetComposerHeight();
        }
    }

    restoreComposer(body) {
        if (this.composerRef() && !this.composerRef().value.trim()) {
            this.composerRef().value = body;
            this.state.hasComposerText = true;
            this.autogrow(this.composerRef());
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
        const body = (this.composerRef() ? this.composerRef().value : "").trim();
        const chatId = this.state.activeId;
        const files = this.state.pendingFiles.slice();
        if ((!body && !files.length) || !chatId || this.state.sending || this.state.uploading) {
            return;
        }
        const replyId = this.state.replyTo ? this.state.replyTo.id : null;
        this.state.sending = true;
        this.clearComposer();
        let pending = null;
        if (body) {
            pending = this.makePendingMessage(body);
            this.state.messages = this.applyDayDividers([...this.state.messages, pending]);
            this.state.lastDirectionByChat[chatId] = "out";
            await this.nextFrame();
            this._stickToBottom = true;
            this._savedScroll.delete(chatId);
            this.scrollToBottom();
        }
        try {
            if (files.length) {
                await this.sendFiles(chatId, files, body, replyId);
            } else {
                const result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_reply",
                    [[chatId]],
                    { body, reply_to_message_id: replyId }
                );
                this.handleTextResult(result, body);
            }
            this.state.replyTo = null;
        } catch (error) {
            if (pending) {
                this.removePendingMessage(pending);
            }
            this.restoreComposer(body);
            this.notifyError(error);
        } finally {
            if (pending) {
                this.removePendingMessage(pending);
            }
            this.state.sending = false;
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
            this.focusComposer();
        }
    }

    handleTextResult(result, body) {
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
            this.restoreComposer(body);
        } else if (state !== "sent" || result.error_message) {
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
    }

    handleAttachmentResult(result) {
        const failed = result && ((result.state && result.state !== "sent") || result.error_message);
        if (failed) {
            this.notificationService.add(
                result.error_message || _t("The attachment could not be sent."),
                {
                    title: this.labels.attachmentNotSent,
                    type: "warning",
                    sticky: true,
                }
            );
        }
    }

    async sendFiles(chatId, files, caption, replyId) {
        this.state.uploading = true;
        try {
            const canAlbum =
                files.length > 1 &&
                files.every((item) => item.isImage || item.isVideo);
            if (canAlbum && !replyId) {
                const attachmentIds = [];
                for (const item of files) {
                    const attachment = await this.uploadAttachment(item.file, chatId);
                    attachmentIds.push(attachment.id);
                }
                const result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_album",
                    [[chatId]],
                    { attachment_ids: attachmentIds, caption }
                );
                if (!result || !result.sent) {
                    throw new Error(_t("The album could not be sent."));
                }
                for (const item of files) {
                    this.removePendingFile(item, false);
                }
                return;
            }
            for (let index = 0; index < files.length; index += 1) {
                const item = files[index];
                const action = item.isImage
                    ? "upload_photo"
                    : item.isVideo
                      ? "upload_video"
                      : "upload_document";
                await this.orm
                    .call("uniom.chat", "action_send_chat_action", [[chatId]], { action })
                    .catch(() => {});
                const attachment = await this.uploadAttachment(item.file, chatId);
                const result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_attachment",
                    [[chatId]],
                    {
                        attachment_id: attachment.id,
                        caption: index === 0 ? caption : "",
                        reply_to_message_id: replyId,
                    }
                );
                this.handleAttachmentResult(result);
                this.removePendingFile(item, false);
            }
        } finally {
            this.state.uploading = false;
        }
    }

    get emojiGroups() {
        return [
            {
                key: "smileys",
                label: _t("Smileys"),
                icon: "sentiment_satisfied",
                items: [
                    "😀", "😃", "😄", "😁", "😆", "😅", "😂", "🤣",
                    "😊", "😇", "🙂", "🙃", "😉", "😌", "😍", "🥰",
                    "😘", "😗", "😙", "😚", "😋", "😛", "😝", "😜",
                    "🤪", "🤨", "🧐", "🤓", "😎", "🥳", "😏", "😒",
                    "😞", "😔", "😟", "😕", "🙁", "😣", "😖", "😫",
                    "😩", "🥺", "😢", "😭", "😤", "😠", "😡", "🤬",
                    "🤯", "😳", "🥵", "🥶", "😱", "😨", "😰", "😥",
                    "😓", "🤗", "🤔", "🤭", "🤫", "🤥", "😶", "😐",
                ],
            },
            {
                key: "people",
                label: _t("People"),
                icon: "person",
                items: [
                    "👋", "🤚", "✋", "🖖", "👌", "🤌", "🤏", "✌️",
                    "🤞", "🤟", "🤘", "🤙", "👈", "👉", "👆", "👇",
                    "☝️", "👍", "👎", "✊", "👊", "🤛", "🤜", "👏",
                    "🙌", "👐", "🤲", "🤝", "🙏", "💪", "🦾", "🫶",
                    "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍",
                    "💔", "❣️", "💕", "💞", "💓", "💗", "💖", "💘",
                ],
            },
            {
                key: "nature",
                label: _t("Nature"),
                icon: "eco",
                items: [
                    "🐶", "🐱", "🐭", "🐹", "🐰", "🦊", "🐻", "🐼",
                    "🐨", "🐯", "🦁", "🐮", "🐷", "🐸", "🐵", "🐔",
                    "🐧", "🐦", "🐤", "🦆", "🦅", "🦉", "🦇", "🐺",
                    "🐗", "🐴", "🦄", "🐝", "🐛", "🦋", "🐌", "🐞",
                    "🌵", "🎄", "🌲", "🌳", "🌴", "🌱", "🌿", "☘️",
                    "🍀", "🎍", "🌾", "🌷", "🌹", "🌺", "🌸", "🌼",
                ],
            },
            {
                key: "food",
                label: _t("Food"),
                icon: "restaurant",
                items: [
                    "🍏", "🍎", "🍐", "🍊", "🍋", "🍌", "🍉", "🍇",
                    "🍓", "🫐", "🍈", "🍒", "🍑", "🥭", "🍍", "🥥",
                    "🥝", "🍅", "🍆", "🥑", "🥦", "🥬", "🥒", "🌶️",
                    "🌽", "🥕", "🧄", "🧅", "🥔", "🍠", "🥐", "🍞",
                    "🥖", "🥨", "🧀", "🥚", "🍳", "🧈", "🥞", "🧇",
                    "🥓", "🍔", "🍟", "🍕", "🌭", "🥪", "🌮", "🌯",
                    "☕", "🍵", "🧃", "🥤", "🍺", "🍻", "🍷", "🥂",
                ],
            },
            {
                key: "activity",
                label: _t("Activity"),
                icon: "sports_soccer",
                items: [
                    "⚽", "🏀", "🏈", "⚾", "🥎", "🎾", "🏐", "🏉",
                    "🥏", "🎱", "🪀", "🏓", "🏸", "🏒", "🏑", "🥍",
                    "🏏", "🥅", "⛳", "🪁", "🏹", "🎣", "🤿", "🥊",
                    "🥋", "🎽", "🛹", "🛼", "🛷", "⛸️", "🥌", "🎿",
                    "🎯", "🪃", "🪚", "🎮", "🕹️", "🎲", "🧩", "🎰",
                    "🎳", "🏆", "🥇", "🥈", "🥉", "🎖️", "🎗️", "🎫",
                ],
            },
            {
                key: "travel",
                label: _t("Travel"),
                icon: "flight",
                items: [
                    "🚗", "🚕", "🚙", "🚌", "🚎", "🏎️", "🚓", "🚑",
                    "🚒", "🚐", "🛻", "🚚", "🚛", "🚜", "🦯", "🦽",
                    "🦼", "🛴", "🚲", "🛵", "🏍️", "🛺", "🚨", "🚔",
                    "🚍", "🚘", "🚖", "🚡", "🚠", "🚟", "🚃", "🚋",
                    "🚞", "🚝", "🚄", "🚅", "🚈", "🚂", "🚆", "🚇",
                    "✈️", "🛫", "🛬", "🛩️", "💺", "🛰️", "🚀", "🛸",
                ],
            },
            {
                key: "objects",
                label: _t("Objects"),
                icon: "lightbulb",
                items: [
                    "⌚", "📱", "💻", "⌨️", "🖥️", "🖨️", "🖱️", "🖲️",
                    "🕹️", "🗜️", "💽", "💾", "💿", "📀", "📼", "📷",
                    "📸", "📹", "🎥", "📽️", "🎞️", "📞", "☎️", "📟",
                    "📠", "📺", "📻", "🎙️", "🎚️", "🎛️", "🧭", "⏱️",
                    "⏲️", "⏰", "🕰️", "⌛", "⏳", "📡", "🔋", "🪫",
                    "🔌", "💡", "🔦", "🕯️", "🪔", "🧯", "🛢️", "💸",
                    "💵", "💴", "💶", "💷", "🪙", "💰", "💳", "💎",
                ],
            },
            {
                key: "symbols",
                label: _t("Symbols"),
                icon: "emoji_symbols",
                items: [
                    "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍",
                    "💔", "❣️", "💕", "💞", "💓", "💗", "💖", "💘",
                    "💝", "💟", "☮️", "✝️", "☪️", "🕉️", "☸️", "✡️",
                    "🔯", "🕎", "☯️", "☦️", "🛐", "⛎", "♈", "♉",
                    "♊", "♋", "♌", "♍", "♎", "♏", "♐", "♑",
                    "♒", "♓", "🆔", "⚛️", "🉑", "☢️", "☣️", "📴",
                    "✅", "❌", "❎", "🌐", "💠", "Ⓜ️", "🌀", "💤",
                    "🔔", "🔕", "🎵", "🎶", "➕", "➖", "➗", "✖️",
                ],
            },
        ];
    }

    get emojiItems() {
        const query = this.state.emojiQuery.toLowerCase();
        if (query) {
            const matches = this.emojiGroups.filter((group) =>
                (EMOJI_GROUP_KEYWORDS[group.key] || "").includes(query)
            );
            if (matches.length) {
                return matches.flatMap((group) => group.items);
            }
            return [];
        }
        if (this.state.emojiTab === "recent") {
            return this.state.recentEmojis;
        }
        const group = this.emojiGroups.find((item) => item.key === this.state.emojiTab);
        return group ? group.items : this.emojiGroups[0].items;
    }

    get activeEmojiGroups() {
        return [
            { key: "recent", label: _t("Recent"), icon: "history" },
            ...this.emojiGroups,
        ];
    }

    get timeFormat() {
        // Odoo 20 dropped localization.shortTimeFormat; derive HH:mm from the
        // locale time format (strip the seconds token and keep js/luxon as-is).
        return (localization.timeFormat || "HH:mm:ss")
            .replace(/:s{1,2}/, "")
            .replace(/\s+([aApP])$/, " $1");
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
        if (this.fileInputRef()) {
            this.fileInputRef().click();
        }
    }

    onFilePicked(ev) {
        // copy before resetting: the FileList is live and empties with value
        const files = Array.from(ev.target.files || []);
        ev.target.value = "";
        ev.target.accept = "";
        if (this._stickerMode) {
            this._stickerMode = false;
            if (files.length) {
                this.sendStickerFile(files[0]);
            }
            return;
        }
        if (this._voiceMode) {
            this._voiceMode = false;
            if (files.length) {
                this.sendVoiceFile(files[0]);
            }
            return;
        }
        this.addFiles(files);
    }

    toggleAttachMenu() {
        this.state.attachMenuOpen = !this.state.attachMenuOpen;
    }

    closeAttachMenu() {
        this.state.attachMenuOpen = false;
    }

    chooseAttach(kind) {
        this.closeAttachMenu();
        if (kind === "file" || kind === "media") {
            if (this.fileInputRef()) {
                this.fileInputRef().accept = kind === "media" ? "image/*,video/*" : "";
            }
            this.openFilePicker();
            return;
        }
        if (kind === "sticker") {
            this._stickerMode = true;
            if (this.fileInputRef()) {
                this.fileInputRef().click();
            }
            return;
        }
        this.state.dialog = {
            type: kind,
            lat: "",
            lon: "",
            name: "",
            phone: "",
            question: "",
            options: ["", ""],
            busy: false,
        };
    }

    closeDialog() {
        this.state.dialog = null;
    }

    updatePollOption(index, ev) {
        if (this.state.dialog && this.state.dialog.type === "poll") {
            const options = [...(this.state.dialog.options || [])];
            options[index] = ev.target.value;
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
        return Boolean(dialog.question && dialog.question.trim()) &&
            (dialog.options || []).filter((option) => String(option).trim()).length >= 2;
    }

    updateDialog(field, ev) {
        if (this.state.dialog) {
            this.state.dialog[field] = ev.target.value;
        }
    }

    async sendDialog() {
        const dialog = this.state.dialog;
        const chatId = this.state.activeId;
        if (!dialog || !chatId || dialog.busy) {
            return;
        }
        // close immediately like Telegram; the RPC continues in the
        // background and failures surface as a toast
        this.state.dialog = null;
        try {
            let result = null;
            if (dialog.type === "location") {
                result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_location",
                    [[chatId]],
                    { latitude: dialog.lat, longitude: dialog.lon }
                );
            } else if (dialog.type === "contact") {
                result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_contact",
                    [[chatId]],
                    { name: dialog.name, phone: dialog.phone }
                );
            } else if (dialog.type === "poll") {
                result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_poll",
                    [[chatId]],
                    {
                        question: dialog.question,
                        options: (dialog.options || [])
                            .map((line) => String(line || "").trim())
                            .filter(Boolean),
                    }
                );
            }
            const failed = result && ((result.state && result.state !== "sent") || result.error_message);
            if (failed) {
                this.notificationService.add(
                    result.error_message || _t("The message could not be sent."),
                    { title: this.labels.messageNotSent, type: "warning", sticky: true }
                );
            }
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
        } catch (error) {
            this.notifyError(error);
        }
    }

    async sendVoiceFile(file) {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        this.state.uploading = true;
        try {
            await this.orm
                .call("uniom.chat", "action_send_chat_action", [[chatId]], { action: "upload_voice" })
                .catch(() => {});
            const attachment = await this.uploadAttachment(file, chatId);
            const result = await this.orm.call(
                "uniom.chat",
                "action_send_dashboard_attachment",
                [[chatId]],
                { attachment_id: attachment.id, caption: "", message_kind: "voice" }
            );
            if (result && (result.error_message || (result.state && result.state !== "sent"))) {
                this.notificationService.add(
                    result.error_message || _t("The file could not be sent."),
                    { title: this.labels.messageNotSent, type: "warning", sticky: true }
                );
            }
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.uploading = false;
        }
    }

    async sendStickerFile(file) {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        this.state.uploading = true;
        try {
            await this.orm
                .call("uniom.chat", "action_send_chat_action", [[chatId]], { action: "upload_photo" })
                .catch(() => {});
            const attachment = await this.uploadAttachment(file, chatId);
            const result = await this.orm.call(
                "uniom.chat",
                "action_send_dashboard_sticker",
                [[chatId]],
                { attachment_id: attachment.id }
            );
            if (result && (result.error_message || (result.state && result.state !== "sent"))) {
                this.notificationService.add(
                    result.error_message || _t("The sticker could not be sent."),
                    { title: this.labels.messageNotSent, type: "warning", sticky: true }
                );
            }
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.uploading = false;
        }
    }

    addFiles(fileList) {
        if (!this.state.activeId) {
            return;
        }
        const room = 10 - this.state.pendingFiles.length;
        if (room <= 0) {
            return;
        }
        const accepted = [];
        for (const file of Array.from(fileList || []).slice(0, room)) {
            if (!file) {
                continue;
            }
            const isImage = (file.type || "").startsWith("image/");
            const isVideo = (file.type || "").startsWith("video/");
            const previewUrl = isImage || isVideo ? URL.createObjectURL(file) : "";
            if (previewUrl) {
                this._objectUrls.push(previewUrl);
            }
            accepted.push({
                key: `upload-${++this._pendingSeq}`,
                file,
                name: file.name || _t("Attachment"),
                size: file.size,
                isImage,
                isVideo,
                previewUrl,
            });
        }
        if (!accepted.length) {
            return;
        }
        this.state.pendingFiles = [...this.state.pendingFiles, ...accepted];
        this.state.uploading = false;
        this.sendTypingAction();
    }

    removePendingFile(item, revoke = true) {
        this.state.pendingFiles = this.state.pendingFiles.filter(
            (pending) => pending.key !== item.key
        );
        if (revoke && item.previewUrl) {
            try {
                URL.revokeObjectURL(item.previewUrl);
            } catch {
                // already released
            }
            this._objectUrls = this._objectUrls.filter((url) => url !== item.previewUrl);
        }
    }

    clearPendingFiles() {
        for (const item of this.state.pendingFiles) {
            if (item.previewUrl) {
                try {
                    URL.revokeObjectURL(item.previewUrl);
                } catch {
                    // already released
                }
            }
        }
        this.state.pendingFiles = [];
        this._objectUrls = [];
    }

    releaseObjectUrls() {
        for (const url of this._objectUrls) {
            try {
                URL.revokeObjectURL(url);
            } catch {
                // already released
            }
        }
        this._objectUrls = [];
    }

    pendingPreviewStyle(item) {
        return item.previewUrl ? `background-image:url("${item.previewUrl}")` : "";
    }

    onComposerPaste(ev) {
        const files = ev.clipboardData && ev.clipboardData.files;
        if (files && files.length) {
            ev.preventDefault();
            this.addFiles(files);
        }
    }

    onThreadDragEnter(ev) {
        ev.preventDefault();
        if (!this.state.activeId) {
            return;
        }
        this._dragDepth += 1;
        this.state.dragActive = true;
    }

    onThreadDragOver(ev) {
        ev.preventDefault();
        if (ev.dataTransfer) {
            ev.dataTransfer.dropEffect = "copy";
        }
    }

    onThreadDragLeave(ev) {
        ev.preventDefault();
        this._dragDepth = Math.max(0, this._dragDepth - 1);
        if (!this._dragDepth) {
            this.state.dragActive = false;
        }
    }

    onThreadDrop(ev) {
        ev.preventDefault();
        this._dragDepth = 0;
        this.state.dragActive = false;
        const files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files.length) {
            this.addFiles(files);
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

    async startEditing(message) {
        this.state.editing = { message, original: (message.body || "").trim() };
        this.state.replyTo = null;
        if (this.composerRef()) {
            this.composerRef().value = message.body || "";
            this.autogrow(this.composerRef());
            this.state.hasComposerText = Boolean(this.composerRef().value.trim());
        }
        await this.nextFrame();
        this.focusComposer();
        const input = this.composerRef();
        if (input) {
            input.setSelectionRange(input.value.length, input.value.length);
        }
    }

    cancelEdit() {
        if (!this.state.editing) {
            return;
        }
        this.state.editing = null;
        this.clearComposer();
        this.focusComposer();
    }

    async saveEdit() {
        const editing = this.state.editing;
        if (!editing) {
            return;
        }
        const text = (this.composerRef() ? this.composerRef().value : "").trim();
        if (!text || text === editing.original) {
            this.cancelEdit();
            return;
        }
        this.state.sending = true;
        try {
            await this.orm.call("uniom.message", "action_edit_body", [[editing.message.id]], {
                new_body: text,
            });
            this.state.editing = null;
            this.clearComposer();
        } catch (error) {
            this.notifyError(error);
            return;
        } finally {
            this.state.sending = false;
        }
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
        await this.startEditing(message);
    }

    async deleteMessage(message) {
        this.closeMessageMenu();
        this.openDeleteDialog(message);
    }

    toggleVoice(attachment) {
        const audio = document.getElementById(`uniom_voice_${attachment.id}`);
        if (!audio) {
            return;
        }
        if (!audio.paused) {
            audio.pause();
            this.state.voicePlayingId = null;
            return;
        }
        document.querySelectorAll("audio.o_uniom_voice_native").forEach((element) => {
            if (element.id !== audio.id) {
                element.pause();
            }
        });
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
        this.state.voicePlayingId = null;
    }

    primeVideo(ev) {
        // pull the first frame into view; Chromium keeps a black poster
        // until the media is seeked, which looked like a broken attachment
        const video = ev.target;
        if (!video || video.currentTime) {
            return;
        }
        try {
            video.currentTime = Math.min(0.1, video.duration || 0.1);
        } catch {
            // some codecs refuse seeks before the buffer is ready
        }
    }

    // ------------------------------------------------------------------
    // Telegram-style message menu
    // ------------------------------------------------------------------
    openMessageMenu(ev, message) {
        ev.preventDefault();
        ev.stopPropagation();
        const anchor = ev.currentTarget ? ev.currentTarget.getBoundingClientRect() : null;
        const point = ev.clientX || (anchor && anchor.left) || 0;
        const pointY = ev.clientY || (anchor && anchor.bottom) || 0;
        const canCopy = Boolean((message.body || "").trim()) && !message.deleted;
        const canEdit =
            message.direction === "out" &&
            message.message_kind === "text" &&
            message.state === "sent" &&
            !message.deleted;
        const canDelete = !message.optimistic;
        const canForward = !message.optimistic && !message.deleted;
        const canSelect = !message.optimistic;
        const canReply =
            !message.optimistic && !message.deleted && Boolean(message.uniom_message_id);
        const canPin =
            !message.optimistic && !message.deleted && Boolean(message.uniom_message_id);
        const itemCount =
            1 + Number(canCopy) + Number(canEdit) + Number(canDelete) +
            Number(canForward) + Number(canReply) + Number(canPin) + Number(canSelect);
        const menuHeight = 8 + itemCount * 32;
        this.state.menu = {
            message,
            x: Math.max(8, Math.min(point, window.innerWidth - 188)),
            y: Math.max(8, Math.min(pointY, window.innerHeight - menuHeight - 8)),
            canCopy,
            canEdit,
            canDelete,
            canForward,
            canSelect,
            canReply,
            canPin,
            pinned: Boolean(message.is_pinned),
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
            this.startEditing(menu.message);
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

    replyFromMenu() {
        const menu = this.state.menu;
        this.closeMessageMenu();
        if (menu && menu.canReply) {
            this.replyToMessage(menu.message);
        }
    }

    pinFromMenu() {
        const menu = this.state.menu;
        this.closeMessageMenu();
        if (menu && menu.canPin) {
            this.togglePin(menu.message);
        }
    }

    startSelection(message) {
        this.closeMessageMenu();
        if (!message || message.optimistic) {
            return;
        }
        this.state.selectionMode = true;
        this.state.selectedMessageIds = [message.id];
    }

    toggleMessageSelection(message) {
        if (!this.state.selectionMode) {
            return;
        }
        const selected = this.state.selectedMessageIds || [];
        this.state.selectedMessageIds = selected.includes(message.id)
            ? selected.filter((id) => id !== message.id)
            : [...selected, message.id];
        if (!this.state.selectedMessageIds.length) {
            this.cancelSelection();
        }
    }

    messageSelected(message) {
        return (this.state.selectedMessageIds || []).includes(message.id);
    }

    cancelSelection() {
        this.state.selectionMode = false;
        this.state.selectedMessageIds = [];
    }

    selectedMessages() {
        const ids = new Set(this.state.selectedMessageIds || []);
        return this.state.messages.filter((message) => ids.has(message.id));
    }

    deleteSelectedMessages() {
        const messages = this.selectedMessages();
        if (!messages.length || this.state.deletingSelection) {
            return;
        }
        this.state.confirmDialog = {
            title: this.labels.delete,
            message: `${this.labels.deleteSelected}?`,
            action: async () => {
                if (this.state.deletingSelection) {
                    return;
                }
                this.state.deletingSelection = true;
                try {
                    for (const message of messages) {
                        await this.orm.call("uniom.message", "action_delete_message", [
                            [message.id],
                        ]);
                    }
                } catch (error) {
                    this.notifyError(error);
                    return;
                } finally {
                    this.state.deletingSelection = false;
                }
                this.cancelSelection();
                await Promise.all([this.refreshSidebar(), this.syncThread()]);
            },
        };
    }

    openForwardSelection() {
        const messages = this.selectedMessages();
        if (!messages.length) {
            return;
        }
        this.state.forward = {
            message: messages[0],
            messages,
            busy: false,
            query: "",
            selected: [],
        };
    }

    selectFromMenu() {
        const menu = this.state.menu;
        if (!menu) {
            return;
        }
        this.startSelection(menu.message);
    }

    openForward() {
        const menu = this.state.menu;
        this.closeMessageMenu();
        if (!menu || !menu.canForward) {
            return;
        }
        this.state.forward = {
            message: menu.message,
            messages: [menu.message],
            busy: false,
            query: "",
            selected: [],
        };
    }

    closeForward() {
        this.state.forward = null;
    }

    get forwardPreviewText() {
        const forward = this.state.forward;
        const messages = (forward && forward.messages) || [];
        const text = messages
            .map((message) => (message.body || "").trim())
            .filter(Boolean)
            .join("\n");
        if (!text) {
            return this.labels.forwardTitle;
        }
        return text.length > 140 ? `${text.slice(0, 140)}...` : text;
    }

    get forwardChats() {
        const forward = this.state.forward;
        if (!forward) {
            return [];
        }
        const query = (forward.query || "").toLowerCase();
        if (!query) {
            return this.state.chats;
        }
        return this.state.chats.filter((chat) => {
            return [chat.display_name, chat.chat_id, this.chatPreview(chat)]
                .filter(Boolean)
                .some((value) => String(value).toLowerCase().includes(query));
        });
    }

    onForwardSearch(ev) {
        if (this.state.forward) {
            this.state.forward.query = ev.target.value || "";
        }
    }

    toggleForwardChat(chatId) {
        const forward = this.state.forward;
        if (!forward || forward.busy) {
            return;
        }
        const selected = forward.selected || [];
        forward.selected = selected.includes(chatId)
            ? selected.filter((id) => id !== chatId)
            : [...selected, chatId];
    }

    forwardChatSelected(chatId) {
        const forward = this.state.forward;
        return Boolean(forward && (forward.selected || []).includes(chatId));
    }

    async forwardSelected() {
        const forward = this.state.forward;
        if (!forward || forward.busy || !(forward.selected || []).length) {
            return;
        }
        forward.busy = true;
        const chatIds = [...forward.selected];
        const messages = forward.messages || [forward.message];
        try {
            for (const message of messages) {
                await this.orm.call("uniom.message", "action_forward", [
                    [message.id],
                    chatIds,
                ]);
            }
        } catch (error) {
            forward.busy = false;
            this.notifyError(error);
            return;
        }
        this.state.forward = null;
        this.cancelSelection();
        this.notificationService.add(this.labels.forwarded, { type: "success" });
        await this.refreshSidebar();
        if (chatIds.includes(this.state.activeId)) {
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
        if (this.state.activeChat && this.state.activeChat.id === chatId) {
            this.state.activeChat = {
                ...this.state.activeChat,
                unread_count: Math.max(1, this.state.activeChat.unread_count || 0),
            };
        }
        this.notificationService.add(this.labels.markedUnread, { type: "info" });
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
        const partnerId = Array.isArray(chat.partner_id) ? chat.partner_id[0] : chat.partner_id;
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
        this.closeProfile();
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
        if (this.state.activeChat && ["group", "supergroup", "channel"].includes(this.state.activeChat.chat_type)) {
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
            const result = await this.orm.call("uniom.chat", "action_get_members", [[chat.id]], {
                limit: 100,
                cursor: this.state.profileMembersCursor || false,
                search: this.state.profileMemberQuery || false,
            });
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
        this.loadMembers(true);
    }

    memberName(member) {
        return member.name || member.username || `#${member.id}`;
    }

    memberInitials(member) {
        const words = this.memberName(member).split(" ").filter(Boolean);
        return words.length > 1
            ? (Array.from(words[0])[0] || "") + (Array.from(words[words.length - 1])[0] || "")
            : Array.from(words[0] || "").slice(0, 2).join("");
    }

    profileItems() {
        const items = [];
        for (const message of this.state.messages) {
            for (const attachment of message.attachments || []) {
                if (this.state.profileTab === "media" && (attachment.isImage || attachment.isVideo)) {
                    items.push({ attachment, message });
                } else if (this.state.profileTab === "files" && attachment.isFile) {
                    items.push({ attachment, message });
                } else if (this.state.profileTab === "music" && attachment.isAudio && !attachment.isVoice) {
                    items.push({ attachment, message });
                } else if (this.state.profileTab === "voice" && attachment.isVoice) {
                    items.push({ attachment, message });
                }
            }
            if (this.state.profileTab === "links") {
                for (const token of message.tokens || []) {
                    if (token.url) {
                        items.push({ url: token.url, text: token.text, message });
                    }
                }
            }
        }
        return items;
    }

    profileRowValue(key) {
        const partner = this.state.profilePartner || {};
        const chat = this.state.activeChat || {};
        if (key === "phone") {
            const phone = partner.phone || "";
            return this.isJalali ? this.toFaDigits(phone) : phone;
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
        return this.applyGrouping(
            this.applyDayDividers(this.sortMessages(messages))
        );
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
        const sentAt = this.toDateTime(message.date_sent || message.create_date);
        message.timestamp = sentAt ? sentAt.toMillis() : null;
        message.timeLabel = sentAt ? this.formatClock(sentAt) : "";
        message.dayLabel = sentAt ? this.dayLabel(sentAt) : "";
        message.extra = this.buildExtra(message);
        message.deleted = Boolean(message.deleted_on_messenger);
        message.showBody = !message.deleted && this.shouldShowBody(message);
        message.tokens = message.showBody ? this.messageTokens(message) : null;
        if (message.kind === "sticker" && message.attachments.length) {
            message.attachments[0].isSticker = true;
        }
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
        const mimetype = attachment.mimetype || "";
        return {
            ...attachment,
            name: attachment.name || _t("Attachment"),
            isImage: mimetype.startsWith("image/"),
            isAudio: mimetype.startsWith("audio/"),
            isVideo: mimetype.startsWith("video/"),
            isFile: !!mimetype && !mimetype.startsWith("image/")
                && !mimetype.startsWith("audio/") && !mimetype.startsWith("video/"),
            isVoice: mimetype.includes("ogg") || mimetype.includes("opus"),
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

    applyGrouping(messages) {
        const window = 10 * 60 * 1000;
        const senderKey = (message) => (
            message.direction === "out"
                ? "self"
                : (message.sender_name || message.sender_username || "")
        );
        const sameGroup = (first, second) =>
            first &&
            second &&
            first.direction === second.direction &&
            senderKey(first) === senderKey(second) &&
            first.timestamp != null &&
            second.timestamp != null &&
            Math.abs(second.timestamp - first.timestamp) <= window;
        for (let index = 0; index < messages.length; index += 1) {
            const message = messages[index];
            message.groupStart = !sameGroup(messages[index - 1], message);
            message.groupEnd = !sameGroup(message, messages[index + 1]);
        }
        return messages;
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
            this.state.lastDirectionByChat[chatId] = latest.direction === "in" ? "in" : "out";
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
            let data = null;
            if (message.poll_question) {
                data = {
                    question: message.poll_question,
                    options: this.parseJson(message.poll_options_json) || [],
                };
            } else {
                const raw = this.parseJson(message.body);
                data = raw && raw.poll && typeof raw.poll === "object" ? raw.poll : raw;
            }
            if (data && data.question) {
                const options = (data.options || data.answers || [])
                    .map((option) =>
                        typeof option === "string" ? option : option && option.text
                    )
                    .filter(Boolean);
                return { type: "poll", question: data.question, options };
            }
            const question = this.parsePollLabel(message.body);
            return question ? { type: "poll", question, options: [] } : null;
        }
        return null;
    }

    /** Backend composes a localized "Location: lat, lon" label for media. */
    parseLocationLabel(value) {
        const text = this.labelPayload(value);
        if (!text) {
            return null;
        }
        const match = text.match(/^(-?\d+(?:\.\d+)?)\s*[,،]\s*(-?\d+(?:\.\d+)?)$/);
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

    get isJalali() {
        return (user.lang || "").toLowerCase().startsWith("fa");
    }

    toJalali(gy, gm, gd) {
        const gDaysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        let gy2 = gm > 2 ? gy + 1 : gy;
        let days =
            355666 +
            365 * gy +
            Math.floor((gy2 + 3) / 4) -
            Math.floor((gy2 + 99) / 100) +
            Math.floor((gy2 + 399) / 400) +
            gd +
            gDaysInMonth.slice(0, gm - 1).reduce((sum, n) => sum + n, 0);
        let jy = -1595 + 33 * Math.floor(days / 12053);
        days %= 12053;
        jy += 4 * Math.floor(days / 1461);
        days %= 1461;
        if (days > 365) {
            jy += Math.floor((days - 1) / 365);
            days = (days - 1) % 365;
        }
        const jm = days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
        const jd = 1 + (days < 186 ? days % 31 : (days - 186) % 30);
        return { jy, jm, jd };
    }

    jalaliParts(dateTime) {
        const { jy, jm, jd } = this.toJalali(dateTime.year, dateTime.month, dateTime.day);
        const months = [
            "فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور",
            "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند",
        ];
        return { year: jy, month: jm, day: jd, monthName: months[jm - 1] };
    }

    toFaDigits(value) {
        return String(value).replace(/[0-9]/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);
    }

    formatClock(dateTime) {
        if (!dateTime) {
            return "";
        }
        const text = dateTime.toFormat("HH:mm");
        return this.isJalali ? this.toFaDigits(text) : text;
    }

    /** Splus chat-list stamp: clock today, «دیروز», short date, else full date. */
    listTimestamp(value) {
        const dateTime = this.toDateTime(value);
        if (!dateTime) {
            return "";
        }
        const day = dateTime.startOf("day");
        const today = DateTime.local().startOf("day");
        if (day.equals(today)) {
            return this.formatClock(dateTime);
        }
        if (day.equals(today.minus({ days: 1 }))) {
            return this.labels.yesterday;
        }
        if (!this.isJalali) {
            return day.year === today.year ? day.toFormat("d MMM") : day.toFormat("yyyy/M/d");
        }
        const parts = this.jalaliParts(dateTime);
        if (parts.year === this.jalaliParts(today).year) {
            return `${this.toFaDigits(parts.day)} ${parts.monthName}`;
        }
        return this.toFaDigits(`${parts.year}/${parts.month}/${parts.day}`);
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
        if (!this.isJalali) {
            if (day.equals(today)) {
                return this.labels.today;
            }
            if (day.equals(today.minus({ days: 1 }))) {
                return this.labels.yesterday;
            }
            return formatDate(day);
        }
        // Splus always prints the Jalali date in the sticky divider, even
        // for today («۲۶ اردیبهشت»).
        const parts = this.jalaliParts(dateTime);
        if (parts.year === this.jalaliParts(today).year) {
            return `${this.toFaDigits(parts.day)} ${parts.monthName}`;
        }
        return this.toFaDigits(`${parts.year}/${parts.month}/${parts.day}`);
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

    chatPreviewAuthor(chat) {
        if (!["group", "supergroup"].includes(chat.chat_type)) {
            return "";
        }
        if (chat.last_message_direction === "out") {
            return this.labels.you;
        }
        return chat.last_message_author || "";
    }

    chatPreviewSeen(chat) {
        return ["delivered", "read", "seen"].includes(chat.last_message_seen_state);
    }

    chatPreviewRead(chat) {
        return ["read", "seen"].includes(chat.last_message_seen_state);
    }

    chatPreview(chat) {
        const kind = chat.last_message_kind;
        if (
            ["photo", "video", "document", "location", "contact", "poll", "sticker", "voice", "audio"].includes(
                kind
            )
        ) {
            return chat.last_message_preview || this.kindLabel(kind);
        }
        return chat.last_message_preview || "";
    }

    chatPreviewThumb(chat) {
        if (!["photo", "video", "sticker"].includes(chat.last_message_kind)) {
            return "";
        }
        const value = chat.last_message_attachment_id;
        const id = Array.isArray(value) ? value[0] : value;
        return id ? `/web/content/${id}` : "";
    }

    chatPreviewIsVideo(chat) {
        return chat.last_message_kind === "video";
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
            chat.last_message_direction || this.state.lastDirectionByChat[chat.id] || "";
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
        const hue = this.chatHue(chat);
        return `background-image: linear-gradient(180deg, hsl(${hue}, 65%, 72%) -125%, hsl(${hue}, 55%, 46%))`;
    }

    chatFallbackIcon(chat) {
        const type = chat && chat.chat_type;
        if (type === "group" || type === "supergroup") {
            return "group";
        }
        if (type === "channel") {
            return "campaign";
        }
        return "person";
    }

    /** Initial-letter fallback for direct chats; groups keep their icon. */
    chatAvatarText(chat) {
        if (!chat) {
            return "";
        }
        if (["group", "supergroup", "channel"].includes(chat.chat_type)) {
            return "";
        }
        return this.chatInitials(chat);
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
        if (!label) {
            // never show a scary "unavailable" line for chats the gateway
            // has not answered for yet; the row simply omits presence
            return "";
        }
        if (label === "online") {
            return this.labels.online;
        }
        if (chat.last_seen_is_exact && chat.last_seen_at) {
            const exact = this.listTimestamp(chat.last_seen_at);
            if (exact) {
                return _t("Last seen at %s", exact);
            }
        }
        const map = {
            recently: this.labels.lastSeenRecently,
            last_week: this.labels.lastSeenWeek,
            last_month: this.labels.lastSeenMonth,
            long_ago: this.labels.lastSeenLongAgo,
            offline: this.labels.offline,
        };
        return map[label] || "";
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
    // Sidebar resize
    // ------------------------------------------------------------------
    chatRootStyle() {
        return `--o_uniom_sidebar-w:${this.state.sidebarWidth}px`;
    }

    startResize(ev) {
        ev.preventDefault();
        const startX = ev.clientX;
        const startWidth = this.state.sidebarWidth;
        const direction = this.isRtl ? -1 : 1;
        const move = (event) => {
            const delta = (event.clientX - startX) * direction;
            this.state.sidebarWidth = Math.min(
                SIDEBAR_MAX_WIDTH,
                Math.max(SIDEBAR_MIN_WIDTH, Math.round(startWidth + delta))
            );
        };
        const stop = () => {
            document.removeEventListener("pointermove", move);
            document.removeEventListener("pointerup", stop);
            document.body.classList.remove("o_uniom_resizing");
            try {
                window.localStorage.setItem(
                    SIDEBAR_WIDTH_KEY,
                    String(this.state.sidebarWidth)
                );
            } catch {
                // storage can be disabled
            }
        };
        document.body.classList.add("o_uniom_resizing");
        document.addEventListener("pointermove", move);
        document.addEventListener("pointerup", stop);
    }

    // ------------------------------------------------------------------
    // Scrolling / timers
    // ------------------------------------------------------------------
    isPinnedToBottom() {
        const element = this.threadRef();
        if (!element) {
            return true;
        }
        return (
            element.scrollHeight - element.scrollTop - element.clientHeight <= PIN_TOLERANCE_PX
        );
    }

    scrollToBottom() {
        const apply = () => {
            const element = this.threadRef();
            if (element) {
                element.scrollTop = element.scrollHeight;
            }
        };
        // A single frame can run before the browser has laid out freshly
        // rendered media; the second pass lands on the true end.
        window.requestAnimationFrame(() => {
            apply();
            window.requestAnimationFrame(apply);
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
