/** @odoo-module **/
// Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
// copyright and licensing details.
import { Component, Portal, onMounted, onPatched, onWillStart, onWillUnmount, proxy, signal } from "@odoo/owl";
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
    "last_message_attachment_mime",
    "last_message_thumbnail",
    "unread_count",
    "last_seen_label",
    "last_seen_at",
    "last_seen_is_exact",
    "presence_updated_at",
];

// Optional helpers some backends expose; they are only requested when the
// server actually defines them (see `detectOptionalChatFields`).
const OPTIONAL_CHAT_FIELDS = [
    "last_message_direction",
    "last_message_state",
    "is_pinned",
    "is_muted",
    "is_archived",
    "messenger_bio",
    "member_count",
    "can_post",
];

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
    "forward_from_name",
    "is_pinned",
    "entities_json",
    "parse_mode",
    "poll_question",
    "poll_options_json",
    "poll_id",
    "poll_is_closed",
    "poll_total_voters",
    "reactions_json",
];

const ATTACHMENT_FIELDS = ["name", "mimetype", "file_size", "checksum"];

const CHAT_LIMIT = 150;
const THREAD_PAGE_SIZE = 60;
const ATTACHMENT_CACHE_MAX = 500;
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
const SETTINGS_KEY = "uniom_splus_settings";
const DRAFTS_KEY = "uniom_chat_drafts";
const CHATS_SESSION_CACHE_KEY = "uniom_chats_snapshot_v1";
const IDB_NAME = "uniom_chat_cache_v1";
const IDB_STORE = "snapshots";
const IDB_KEY = "workspace";
const THREAD_CACHE_TTL_MS = 15 * 60 * 1000;
const THREAD_CACHE_MAX = 25;
const THREAD_CACHE_MSG_CAP = 250;
const THREAD_SYNC_FRESH_MS = 30 * 1000;
const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;
const PROFILE_CACHE_MAX = 15;
const CONTACTS_CACHE_TTL_MS = 5 * 60 * 1000;
const CHAT_META_SYNC_COOLDOWN_MS = 4 * 60 * 1000;
const GLOBAL_SEARCH_CACHE_MAX = 30;
const CHAT_RENDER_CHUNK = 40;
const PROFILE_PAGE_SIZE = 36;
const VIDEO_PLAYBACK_RATES = [0.5, 1, 1.25, 1.5, 2];

// Module-level persistent singleton store (survives Odoo menu navigation / remounts
// with 0ms instant restore, matching Splus global state behavior).
const UNIOM_STORE = {
    chats: [],
    archivedChatsList: [],
    allChatsSnapshot: [],
    folderCounts: { all: 0, private: 0, group: 0, channel: 0, unread: 0, archived: 0 },
    folderUnreadCounts: { all: 0, private: 0, group: 0, channel: 0 },
    totalUnread: 0,
    failedChatIds: [],
    ownUserIds: {},
    accountProfiles: [],
    gatewayCapabilities: {},
    chatsLoadedAt: 0,
    connections: [],
    connectionsLoadedAt: 0,
    optionalChatFields: [],
    optionalFieldsDetected: false,
    displayNameSearchable: false,
    outgoingSide: "right",
    outgoingSideLoaded: false,
    threadCache: new Map(),
    attachmentCache: new Map(),
    profileCache: new Map(),
    chatUiState: new Map(),
    savedScroll: new Map(),
    folderScrollTop: new Map(),
    mainSidebarScrollTop: 0,
    contacts: [],
    contactsLoadedAt: 0,
    globalSearchCache: new Map(),
    mediaDims: new Map(),
    voiceDurations: new Map(),
    lastPinnedSyncAt: new Map(),
    lastStatesSyncAt: new Map(),
    gatewayHistoryExhausted: new Set(),
    repairedChats: new Set(),
    warmedPreviewChats: new Set(),
    lastDirectionByChat: {},
    lastActiveId: null,
    lastFilter: "all",
    lastArchivedOpen: false,
    idbHydrated: false,
};

const UniomIDB = {
    _dbPromise: null,
    _open() {
        if (this._dbPromise) {
            return this._dbPromise;
        }
        if (typeof window === "undefined" || !window.indexedDB) {
            return Promise.resolve(null);
        }
        this._dbPromise = new Promise((resolve) => {
            try {
                const req = window.indexedDB.open(IDB_NAME, 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(IDB_STORE)) {
                        db.createObjectStore(IDB_STORE);
                    }
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
        return this._dbPromise;
    },
    async read() {
        const db = await this._open();
        if (!db) {
            return null;
        }
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(IDB_STORE, "readonly");
                const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            } catch {
                resolve(null);
            }
        });
    },
    async write(payload) {
        const db = await this._open();
        if (!db) {
            return;
        }
        return new Promise((resolve) => {
            try {
                const tx = db.transaction(IDB_STORE, "readwrite");
                tx.objectStore(IDB_STORE).put(payload, IDB_KEY);
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            } catch {
                resolve();
            }
        });
    },
};

// Exact Splus 7-color peer palette (light / dark) from web-latest
const SPLUS_PEER_COLORS = [
    { light: "#F04438", dark: "#F04E42" },
    { light: "#FFBC39", dark: "#FFBC39" },
    { light: "#987AC8", dark: "#C5ADEB" },
    { light: "#10A760", dark: "#19B06A" },
    { light: "#37383E", dark: "#C2C4CD" },
    { light: "#1765DA", dark: "#6CA5F5" },
    { light: "#E77DA5", dark: "#E77DA5" },
];

// Splus 12 wallpaper color presets from SettingsGeneralBackground.tsx
const SPLUS_WALLPAPERS = [
    "#d3dce3",
    "#e6ebee",
    "#b2cee1",
    "#008dd0",
    "#c6e7cb",
    "#c4e1a6",
    "#60b16e",
    "#ccd0af",
    "#a6a997",
    "#7a7072",
    "#fdd7af",
    "#fdb76e",
];

// Splus 12 dark-mode wallpaper color presets
const SPLUS_DARK_WALLPAPERS = [
    "#0f0f0f",
    "#131922",
    "#141e26",
    "#0d2137",
    "#12241c",
    "#1a2518",
    "#1b2a22",
    "#23211a",
    "#1f1c24",
    "#261a1e",
    "#241d15",
    "#1a1f2b",
];

const DEFAULT_AUTO_DOWNLOAD = {
    photos: { contacts: true, private: true, groups: true, channels: true },
    videos: { contacts: true, private: true, groups: false, channels: false },
    files: { contacts: true, private: true, groups: false, channels: false },
    max_size_mb: 5,
};

const DEFAULT_SETTINGS = {
    theme: "light", // "light" | "dark" | "auto"
    wallpaper: "#d3dce3",
    darkWallpaper: "#0f0f0f",
    showPattern: true,
    fontSize: 15, // 12..20 px
    bubbleSide: "auto", // "auto" | "right" | "left"
    sendKey: "enter", // "enter" | "ctrl-enter"
    density: "comfortable", // "comfortable" | "compact"
    animations: true,
    autoplayMedia: false,
    soundEnabled: true,
    desktopNotifications: false,
    showMessagePreview: true,
    showFolderCounts: true,
    autoLoadHistory: true,
    autoDownload: {
        photos: { ...DEFAULT_AUTO_DOWNLOAD.photos },
        videos: { ...DEFAULT_AUTO_DOWNLOAD.videos },
        files: { ...DEFAULT_AUTO_DOWNLOAD.files },
        max_size_mb: DEFAULT_AUTO_DOWNLOAD.max_size_mb,
    },
};

// Patterns matching localized service messages stored as plain text (e.g. Rubika)
const SERVICE_TEXT_PATTERNS = [
    /^یک پیام سنجاق شد\.?$/,
    /^\d+\s*عضو جدید به گروه افزوده شد\.?$/,
    /^\d+\s*عضو از گروه حذف شد\.?$/,
    /^آواتار تغییر کرد\.?$/,
    /^نام به .+ تغییر یافت\.?$/,
    /^کانال .+ ایجاد شد\.?$/,
    /^گروه .+ ایجاد شد\.?$/,
    /^.+ به گروه پیوست\.?$/,
    /^.+ گروه را ترک کرد\.?$/,
    /^(Pinned a message|Channel created|Group created|Chat photo changed)$/i,
];
const EMOJI_GROUP_KEYWORDS = {
    smileys: "smile happy sad face laugh cry angry kiss wink cool think خنده لبخند گریه ناراحت عصبانی بوسه چشمک صورتک ایموجی شاد غمگین",
    people: "hand like thumb pray clap people body دست لایک سلام تشکر دعا کف زدن مردم آدم",
    nature: "animal tree flower plant nature dog cat bird طبیعت گل درخت حیوان سگ گربه پرنده برگ گیاه",
    food: "food fruit drink eat coffee tea pizza cake غذا میوه نوشیدنی قهوه چای پیتزا کیک سیب خوراکی",
    activity: "sport game ball football trophy music ورزش بازی توپ فوتبال جام موسیقی جایزه",
    travel: "travel car plane train ship flight road سفر ماشین هواپیما قطار کشتی پرواز جاده موشک",
    objects: "object phone computer camera light money key گوشی موبایل کامپیوتر دوربین چراغ پول کلید ساعت کتاب",
    symbols: "symbol heart love star check cross warning music نماد قلب ستاره تیک ضربدر هشدار موزیک زنگ علامت",
};

const EMOJI_TAG_GROUPS = [
    {
        tags: "heart love قلب عشق محبت دوست",
        emojis: ["❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "🤎", "💔", "❣️", "💕", "💞", "💓", "💗", "💖", "💘", "💝", "💟", "😍", "🥰", "😘"],
    },
    {
        tags: "smile happy grin joy لبخند خنده شاد خوشحال",
        emojis: ["😀", "😃", "😄", "😁", "😆", "😅", "🤣", "😂", "🙂", "🙃", "😉", "😊", "😇", "🥰", "😍", "🤩", "😋", "😛", "😜", "🤪"],
    },
    {
        tags: "laugh lol haha خنده قهقهه",
        emojis: ["😂", "🤣", "😆", "😁", "😄", "😅"],
    },
    {
        tags: "cry sad tear گریه ناراحت غمگین اشک",
        emojis: ["😢", "😭", "😥", "😓", "😔", "😞", "😟", "🙁", "☹️", "🥺", "💔"],
    },
    {
        tags: "angry mad rage عصبانی خشم",
        emojis: ["😠", "😡", "🤬", "😤", "👿", "💢"],
    },
    {
        tags: "kiss love بوسه بوس",
        emojis: ["😘", "😗", "😙", "😚", "💋"],
    },
    {
        tags: "wink چشمک",
        emojis: ["😉", "😜"],
    },
    {
        tags: "cool sunglasses باحال عینک",
        emojis: ["😎", "🤓", "🧐"],
    },
    {
        tags: "think hmm فکر تعجب",
        emojis: ["🤔", "🤨", "🧐", "😮", "😲", "🤯"],
    },
    {
        tags: "thumb like ok good yes لایک عالی تایید خوب بله",
        emojis: ["👍", "👌", "🙌", "👏", "✅", "💯", "🔥", "🎉", "🌟"],
    },
    {
        tags: "dislike bad no نه بد",
        emojis: ["👎", "❌", "❎", "🚫"],
    },
    {
        tags: "pray thanks please ممنون تشکر دعا خواهش سلام",
        emojis: ["🙏", "🤝", "👋", "💐", "🌹", "❤️"],
    },
    {
        tags: "hand wave clap دست سلام کف",
        emojis: ["👋", "🤚", "✋", "👏", "🙌", "🤝", "🙏", "✌️", "🤞", "👍", "👎", "👌"],
    },
    {
        tags: "fire hot lit آتش داغ",
        emojis: ["🔥", "💥", "✨", "⚡", "🌟", "💫"],
    },
    {
        tags: "star sparkle ستاره درخشان",
        emojis: ["⭐", "🌟", "✨", "💫", "🌠"],
    },
    {
        tags: "party celebrate congrats تبریک جشن تولد",
        emojis: ["🎉", "🎊", "🎈", "🎁", "🎂", "🥳", "🥂", "🏆", "💐"],
    },
    {
        tags: "flower rose گل رز",
        emojis: ["🌹", "🌷", "🌸", "🌺", "🌻", "🌼", "💐", "🥀"],
    },
    {
        tags: "check done tick تیک انجام",
        emojis: ["✅", "☑️", "✔️", "💯"],
    },
    {
        tags: "warning alert stop هشدار خطر توجه",
        emojis: ["⚠️", "🚨", "❗", "‼️", "❓", "🛑", "🚫"],
    },
    {
        tags: "coffee tea food pizza cake قهوه چای غذا پیتزا کیک",
        emojis: ["☕", "🍵", "🍕", "🍔", "🍟", "🎂", "🍰", "🍎", "🍉", "🍓"],
    },
    {
        tags: "money cash dollar پول دلار سکه",
        emojis: ["💰", "💵", "💳", "💎", "📈"],
    },
    {
        tags: "phone call mail message گوشی تلفن پیام ایمیل",
        emojis: ["📱", "☎️", "📞", "💬", "📩", "📧", "🔔"],
    },
    {
        tags: "car plane rocket travel ماشین هواپیما موشک سفر",
        emojis: ["🚗", "🚕", "✈️", "🚀", "🚆", "🚢", "🏠", "🌍"],
    },
    {
        tags: "music song note موسیقی آهنگ موزیک",
        emojis: ["🎵", "🎶", "🎧", "🎤", "🎸", "🎹"],
    },
];

const COMMON_SLASH_COMMANDS = [
    { command: "/start", description: "Start conversation" },
    { command: "/help", description: "Show help" },
    { command: "/settings", description: "Open settings" },
    { command: "/cancel", description: "Cancel current action" },
    { command: "/status", description: "Check status" },
];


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
        this.chatListRef = signal.ref();
        this.profileScrollRef = signal.ref();
        this.topSentinelRef = signal.ref();
        this.lightboxVideoRef = signal.ref();
        this.lightboxStageRef = signal.ref();
        this.lightboxVpShellRef = signal.ref();
        this.attachCaptionRef = signal.ref();

        this._timers = {};
        this._destroyed = false;
        this._chatsSeq = 0;
        this._threadSeq = 0;
        this._syncingThreads = new Set();
        this._syncingPinnedChats = new Set();
        this._syncingStateChats = new Set();
        this._markReadInFlight = new Set();
        this._brokenMediaThumbs = new Set();
        this._intersectingThumbIds = new Set();
        this._thumbDrainTimer = null;
        this.quickReactions = ["👍", "❤️", "🔥", "😂", "👏", "😢", "🙏"];
        this._chatsLoadedOnce = UNIOM_STORE.chatsLoadedAt > 0;
        this._pendingSeq = 0;
        this._polling = false;
        this._lastTypingAt = 0;
        this._lastErrorAt = 0;
        this._lastPresenceAt = 0;
        this._lastStateSyncAt = 0;
        this._dragDepth = 0;
        this._stickToBottom = true;
        this._restoringScroll = false;
        this._pendingScrollRestore = null;
        this._pendingSidebarScrollRestore = null;
        this._savedScroll = UNIOM_STORE.savedScroll;
        this._userScrolling = false;
        this._userScrollTimer = null;
        this._objectUrls = [];
        this._stickerMode = false;
        this._voiceMode = false;
        this._attachPreferCompress = true;
        this._activeUploads = new Map();
        this._mediaRecorder = null;
        this._recordStream = null;
        this._recordChunks = [];
        this._recordTimer = null;
        this._recordStartedAt = 0;
        this._audioCtx = null;
        this._analyser = null;
        this._amplitudeRaf = null;
        this._recordActionTimer = null;
        this._cancelRecording = false;
        this._manualUnread = new Set();
        this._attachmentCache = UNIOM_STORE.attachmentCache;
        this._threadCache = UNIOM_STORE.threadCache;
        this._profileCache = UNIOM_STORE.profileCache;
        this._chatUiState = UNIOM_STORE.chatUiState;
        this._globalSearchCache = UNIOM_STORE.globalSearchCache;
        this._prefetchInFlight = new Set();
        this._hoverPrefetchTimer = null;
        this._topObserver = null;
        this._videoObserver = null;
        this._vpHideTimer = null;
        this._vpPulseTimer = null;
        this._vpSeekTimer = null;
        this._vpScrubbing = false;
        this._vpScrubEl = null;
        this._vpClickTimer = null;
        this._profileHistoryPulling = false;
        this._idleWarmupTimer = null;
        this._idbSaveTimer = null;
        this._gatewayHistoryExhausted = UNIOM_STORE.gatewayHistoryExhausted;
        this._repairedChats = UNIOM_STORE.repairedChats;
        this._warmedPreviewChats = UNIOM_STORE.warmedPreviewChats;
        this._warmingPreviews = false;
        this._activeAudioEl = null;
        this._optionalChatFields = UNIOM_STORE.optionalChatFields;
        this._displayNameSearchable = UNIOM_STORE.displayNameSearchable;
        this._locale = user.lang || "en-US";
        // Odoo only flags the backend with `o_rtl`; it does not set the CSS
        // direction, and our logical properties mirror off `direction`
        this.isRtl = ["ar", "fa", "he", "ur", "ckb"].includes(
            (user.lang || "").slice(0, 2).toLowerCase()
        );

        this.state = proxy({
            chats: [],
            allChatsSnapshot: [],
            archivedChatsList: [],
            folderCounts: { all: 0, private: 0, group: 0, channel: 0, unread: 0, archived: 0 },
            folderUnreadCounts: { all: 0, private: 0, group: 0, channel: 0 },
            archivedOpen: false,
            settingsOpen: false,
            settingsView: "home",
            syncingDialogs: false,
            settings: {
                ...DEFAULT_SETTINGS,
                autoDownload: {
                    photos: { ...DEFAULT_AUTO_DOWNLOAD.photos },
                    videos: { ...DEFAULT_AUTO_DOWNLOAD.videos },
                    files: { ...DEFAULT_AUTO_DOWNLOAD.files },
                    max_size_mb: DEFAULT_AUTO_DOWNLOAD.max_size_mb,
                },
            },
            drafts: {},
            systemPrefersDark: false,
            isThreadScrolling: false,
            connections: [],
            accountProfiles: [],
            ownUserIds: {},
            gatewayCapabilities: { ...(UNIOM_STORE.gatewayCapabilities || {}) },
            visibleThumbIds: {},
            activeId: null,
            activeChat: null,
            messages: [],
            historyError: "",
            downloadingMediaIds: [],
            pinnedList: [],
            pinnedIndex: 0,
            search: "",
            globalSearchOpen: false,
            globalSearchTab: "chats",
            globalSearchItems: [],
            globalSearchLoading: false,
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
            hasMoreNewer: false,
            brokenAvatars: [],
            brokenThumbs: [],
            chatRenderLimit: CHAT_RENDER_CHUNK,
            lastDirectionByChat: {},
            menu: null,
            forward: null,
            replyTo: null,
            pinnedOpen: false,
            sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
            lightbox: null,
            pendingFiles: [],
            attachModal: null,
            dragActive: false,
            dragMode: "document",
            dragTargetHover: "",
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
            recordTenths: 0,
            recordLevels: [18, 28, 42, 34, 52, 26, 40, 22, 36, 48, 30, 20],
            recordAmplitude: 0,
            silentBroadcast: false,
            composerFormatToolbar: null,
            composerContextMenu: null,
            composerLinkInput: null,
            composerEntities: [],
            autocomplete: null,
            selectionMode: false,
            selectedMessageIds: [],
            deletingSelection: false,
            profileOpen: false,
            profileTab: "media",
            profilePartner: null,
            profileMembers: [],
            profileMembersCursor: false,
            profileMembersLoading: false,
            profileMembersError: "",
            profileMemberQuery: "",
            profileServerItems: {},
            profileTabMeta: {},
            profileServerLoading: false,
            messageSearchOpen: false,
            messageSearchQuery: "",
            messageSearchResults: [],
            messageSearchIndex: -1,
            messageSearchLoading: false,
            voicePlayingId: null,
            voiceDurations: {},
            voiceCurrentTimes: {},
            voiceProgress: {},
            voiceRate: 1,
            audioMiniPlayer: null,
            videoDurations: {},
            videoDims: {},
            vp: {
                playing: false,
                loading: false,
                error: false,
                muted: false,
                volume: 1,
                currentTime: 0,
                duration: 0,
                buffered: 0,
                rate: 1,
                controlsVisible: true,
                pulseIcon: "",
                seekFlash: "",
                hoverTime: "",
                hoverPct: 0,
                fullscreen: false,
                pipSupported: false,
            },
            docPreview: null,
            editing: null,
            confirmDialog: null,
        });

        onWillStart(async () => {
            const hasWarmStore = this.hydrateFromStore();
            if (!hasWarmStore) {
                this.hydrateChatsSessionCache();
            }
            if (this.state.chats.length) {
                // Instant non-blocking mount when warm cache exists; revalidate silently after paint
                this.detectOptionalChatFields().catch(() => {});
                this.loadConnections().catch(() => {});
                this.loadOutgoingSide().catch(() => {});
                this.refreshSidebar(true).catch(() => {});
                return;
            }
            await this.detectOptionalChatFields();
            await Promise.all([
                this.loadConnections(),
                this.loadOutgoingSide(),
                this.refreshSidebar(false),
            ]);
        });

        onPatched(() => {
            if (this._pendingSidebarScrollRestore !== null && !this.state.settingsOpen && !this.state.contactsMode && !this.state.globalSearchOpen) {
                const listEl = this.chatListRef();
                if (listEl) {
                    const targetTop = this._pendingSidebarScrollRestore;
                    this._pendingSidebarScrollRestore = null;
                    listEl.scrollTop = targetTop;
                }
            }
            const pending = this._pendingScrollRestore;
            if (pending && pending.chatId === this.state.activeId) {
                const el = this.threadRef();
                if (el) {
                    this._pendingScrollRestore = null;
                    if (pending.stickToBottom || pending.bottomOffset === null || pending.bottomOffset === undefined) {
                        el.scrollTop = el.scrollHeight;
                        this._stickToBottom = true;
                    } else {
                        el.scrollTop = Math.max(0, el.scrollHeight - pending.bottomOffset);
                        this._stickToBottom = this.isPinnedToBottom();
                    }
                    this.state.showScrollDown = Boolean(this.state.hasMoreNewer) || !this._stickToBottom;
                    window.requestAnimationFrame(() => {
                        if (this._destroyed || this.state.activeId !== pending.chatId) {
                            return;
                        }
                        const cur = this.threadRef();
                        if (cur) {
                            if (this._stickToBottom) {
                                cur.scrollTop = cur.scrollHeight;
                            } else if (pending.bottomOffset !== null && pending.bottomOffset !== undefined) {
                                cur.scrollTop = Math.max(0, cur.scrollHeight - pending.bottomOffset);
                            }
                        }
                        this._restoringScroll = false;
                        this.setupThreadObservers();
                    });
                }
            }
            this.observeThreadVideos();
        });

        onMounted(() => {
            this.startBus();
            this.startPolling();
            this._onVisibilityChange = () => this.onVisibilityChange();
            this._onRouteChange = () => this.onRouteChange();
            this._mediaDarkQuery =
                window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
            this._onDarkSchemeChange = () => {
                this.state.systemPrefersDark = Boolean(
                    this._mediaDarkQuery && this._mediaDarkQuery.matches
                );
            };
            this._onDarkSchemeChange();
            if (this._mediaDarkQuery && this._mediaDarkQuery.addEventListener) {
                this._mediaDarkQuery.addEventListener("change", this._onDarkSchemeChange);
            }
            this._onPointerDown = (ev) => this.onGlobalPointerDown(ev);
            this._onKeydown = (ev) => this.onGlobalKeydown(ev);
            document.addEventListener("visibilitychange", this._onVisibilityChange);
            document.addEventListener("keydown", this._onKeydown);
            document.addEventListener("pointerdown", this._onPointerDown);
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
                const savedSettings = JSON.parse(
                    window.localStorage.getItem(SETTINGS_KEY) || "null"
                );
                if (savedSettings && typeof savedSettings === "object") {
                    const savedAuto = savedSettings.autoDownload || {};
                    this.state.settings = {
                        ...DEFAULT_SETTINGS,
                        ...savedSettings,
                        autoDownload: {
                            photos: { ...DEFAULT_AUTO_DOWNLOAD.photos, ...(savedAuto.photos || {}) },
                            videos: { ...DEFAULT_AUTO_DOWNLOAD.videos, ...(savedAuto.videos || {}) },
                            files: { ...DEFAULT_AUTO_DOWNLOAD.files, ...(savedAuto.files || {}) },
                            max_size_mb: Number(savedAuto.max_size_mb) || DEFAULT_AUTO_DOWNLOAD.max_size_mb,
                        },
                    };
                }
                const savedDrafts = JSON.parse(
                    window.localStorage.getItem(DRAFTS_KEY) || "null"
                );
                if (savedDrafts && typeof savedDrafts === "object") {
                    this.state.drafts = savedDrafts;
                }
            } catch {
                // private mode without storage: keep the default settings
            }
            const chatId = this.routeChatId() || UNIOM_STORE.lastActiveId;
            if (chatId) {
                this.openChatById(chatId, this.routeMessageId());
            }
            if (UNIOM_STORE.mainSidebarScrollTop && this.chatListRef()) {
                this.chatListRef().scrollTop = UNIOM_STORE.mainSidebarScrollTop;
            }
            this.hydrateFromIndexedDB();
            this._onFullscreenChange = () => {
                this.state.vp.fullscreen = Boolean(document.fullscreenElement);
            };
            document.addEventListener("fullscreenchange", this._onFullscreenChange);
            this._idleWarmupTimer = window.setTimeout(() => {
                this.prefetchTopChats();
            }, 1200);
        });

        onWillUnmount(() => {
            this._destroyed = true;
            if (this.state.activeId) {
                this.saveActiveDraft();
                this.saveChatUiState(this.state.activeId);
                this.cacheActiveThread();
                if (this.state.profileOpen) {
                    this.putProfileCache(this.state.activeId);
                }
            }
            if (this.chatListRef() && !this.state.settingsOpen && !this.state.globalSearchOpen && !this.state.contactsMode) {
                UNIOM_STORE.mainSidebarScrollTop = this.chatListRef().scrollTop || 0;
            }
            UNIOM_STORE.lastActiveId = this.state.activeId;
            UNIOM_STORE.lastFilter = this.state.filter;
            UNIOM_STORE.lastArchivedOpen = this.state.archivedOpen;
            this.disconnectThreadObservers();
            window.clearTimeout(this._hoverPrefetchTimer);
            window.clearTimeout(this._idleWarmupTimer);
            window.clearTimeout(this._idbSaveTimer);
            window.clearTimeout(this._vpHideTimer);
            window.clearTimeout(this._vpPulseTimer);
            window.clearTimeout(this._vpSeekTimer);
            window.clearTimeout(this._vpClickTimer);
            if (this._onFullscreenChange) {
                document.removeEventListener("fullscreenchange", this._onFullscreenChange);
            }
            if (this.state.recording) {
                this.stopVoiceRecording(false);
            }
            this.destroyManagedAudio();
            for (const entry of this._activeUploads.values()) {
                entry.cancelled = true;
                if (entry.xhr) {
                    try {
                        entry.xhr.abort();
                    } catch {
                        // ignore
                    }
                }
            }
            this._activeUploads.clear();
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
            if (this._onPointerDown) {
                document.removeEventListener("pointerdown", this._onPointerDown);
            }
            if (this._mediaDarkQuery && this._mediaDarkQuery.removeEventListener) {
                this._mediaDarkQuery.removeEventListener("change", this._onDarkSchemeChange);
            }
            window.clearTimeout(this._scrollIdleTimer);
            window.clearTimeout(this._memberSearchTimer);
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
            chatActions: _t("Conversation actions"),
            close: _t("Close"),
            searchContacts: _t("Search contacts..."),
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
            dropQuickDesc: _t("Send compressed media"),
            dropFileDesc: _t("Send without compression"),
            dropAddMore: _t("Drop to add more"),
            addCaption: _t("Add a caption..."),
            compressMedia: _t("Compress media"),
            sendWithoutCompression: _t("Send without compression"),
            groupItems: _t("Group items"),
            addMoreFiles: _t("Add"),
            sendPhoto: _t("Send photo"),
            sendPhotos: _t("Send %s photos"),
            sendVideo: _t("Send video"),
            sendVideos: _t("Send %s videos"),
            sendAudio: _t("Send audio"),
            sendAudios: _t("Send %s audio files"),
            sendFile: _t("Send file"),
            sendFiles: _t("Send %s files"),
            cancelUpload: _t("Cancel upload"),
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
            settings: _t("Settings"),
            theme: _t("Theme"),
            themeLight: _t("Light"),
            themeDark: _t("Dark"),
            themeAuto: _t("Auto"),
            wallpaper: _t("Chat wallpaper"),
            wallpaperPattern: _t("Show pattern overlay"),
            textSize: _t("Message text size"),
            bubbleSideLabel: _t("Own message side"),
            bubbleSideAuto: _t("Default"),
            bubbleSideRight: _t("Right"),
            bubbleSideLeft: _t("Left"),
            sendKeyLabel: _t("Send message shortcut"),
            sendByEnter: _t("Enter (Shift+Enter for new line)"),
            sendByCtrlEnter: _t("Ctrl+Enter (Enter for new line)"),
            densityLabel: _t("Density"),
            densityComfortable: _t("Comfortable"),
            densityCompact: _t("Compact"),
            animationsLabel: _t("Smooth animations"),
            soundLabel: _t("Notification sound"),
            desktopNotifLabel: _t("Desktop notifications"),
            manageConnections: _t("Manage connections"),
            pinChat: _t("Pin conversation"),
            unpinChat: _t("Unpin conversation"),
            muteChatAction: _t("Mute notifications"),
            unmuteChatAction: _t("Unmute notifications"),
            archiveChat: _t("Archive conversation"),
            unarchiveChat: _t("Unarchive conversation"),
            archivedChats: _t("Archived chats"),
            draftPrefix: _t("Draft"),
            forwardedFrom: _t("Forwarded from"),
            bio: _t("Bio"),
            notificationsLabel: _t("Notifications"),
            subscribers: _t("subscribers"),
            membersCount: _t("members"),
            copiedToClipboard: _t("Copied to clipboard"),
            zoomIn: _t("Zoom in"),
            zoomOut: _t("Zoom out"),
            resetZoom: _t("Reset zoom"),
            ownerBadge: _t("Owner"),
            adminBadge: _t("Admin"),
            quickReply: _t("Reply"),
            toggleInfo: _t("Conversation info"),
            pinnedMessageNum: _t("Pinned message"),
            unpinConfirm: _t("Unpin this message from the conversation?"),
            muteChannel: _t("Mute"),
            unmuteChannel: _t("Unmute"),
            silentSendOn: _t("Broadcast silently (no notification)"),
            silentSendOff: _t("Broadcast with notification"),
            chatsTab: _t("Chats"),
            messagesTab: _t("Messages"),
            forwardCommentPlaceholder: _t("Add an optional message..."),
            savedMessages: _t("Saved Messages"),
            openInNewTab: _t("Open in new tab"),
            documentPreview: _t("Document preview"),
            previewUnavailable: _t("Preview is not available for this file type. Download it to view."),
            chatIdLabel: _t("Chat ID"),
            platformLabel: _t("Messenger"),
            membersUnavailable: _t("Member list is not available for this conversation."),
            formatBold: _t("Bold"),
            formatItalic: _t("Italic"),
            formatUnderline: _t("Underline"),
            formatStrike: _t("Strikethrough"),
            formatMono: _t("Monospace"),
            formatSpoiler: _t("Spoiler"),
            formatLink: _t("Create link"),
            enterLinkUrl: _t("Enter URL (https://...)"),
            clearFormatting: _t("Clear formatting"),
            applyLink: _t("Apply"),
            formattingMenu: _t("Formatting"),
            linkMessengerAccount: _t("Link Messenger Account"),
            connectApiKey: _t("Connect with API Key"),
            unreadFilter: _t("Unread conversations"),
            clearSearch: _t("Clear search"),
            openDiscuss: _t("Open in Discuss"),
            hideSenderName: _t("Hide sender name"),
            stopPoll: _t("Stop poll"),
            pollClosed: _t("Final results"),
            votesLabel: _t("votes"),
            streamPlay: _t("Play"),
            saveToDevice: _t("Save to device"),
            downloadMedia: _t("Download"),
            downloading: _t("Downloading..."),
            retryDownload: _t("Retry download"),
            videoLoadError: _t("Could not play this video"),
            retryPlay: _t("Retry"),
            audioPlayError: _t("Could not play this audio"),
            inviteLinkLabel: _t("Invite Link"),
            infoLabel: _t("Info"),
            historyLoadError: _t("Could not load conversation history right now."),
            historyLoadTimeout: _t("Loading history took longer than expected. Click to retry."),
            startChat: _t("Start chat"),
            settingsChatMenu: _t("Chat Settings"),
            settingsAnimationsMenu: _t("Animations and Performance"),
            settingsNotifMenu: _t("Notifications and Sounds"),
            settingsDataMenu: _t("Data and Storage"),
            settingsFoldersMenu: _t("Folders and Display"),
            settingsConnectionsMenu: _t("Accounts and Connections"),
            autoDownloadPhotos: _t("Photos"),
            autoDownloadVideos: _t("Videos and GIFs"),
            autoDownloadFiles: _t("Files and Music"),
            scopeContacts: _t("Contacts"),
            scopePrivate: _t("Private chats"),
            scopeGroups: _t("Group chats"),
            scopeChannels: _t("Channels"),
            autoDownloadMaxSize: _t("Max auto-download file size"),
            autoLoadHistoryLabel: _t("Auto-load conversation history"),
            autoplayMediaLabel: _t("Auto-play videos and GIFs"),
            showMessagePreviewLabel: _t("Show message preview in chat list"),
            showFolderCountsLabel: _t("Show unread counts on tabs"),
            syncDialogsNowLabel: _t("Sync conversations from messengers"),
            onlineLabel: _t("Online"),
            phoneNumberLabel: _t("Phone number"),
        };
    }

    get chatFields() {
        return CHAT_FIELDS.concat(this._optionalChatFields);
    }

    get connectionOptions() {
        return this.state.connections.filter((connection) => connection.active !== false);
    }

    // ------------------------------------------------------------------
    // Data loading + Module Store / IndexedDB Hydration
    // ------------------------------------------------------------------
    hydrateFromStore() {
        if (!UNIOM_STORE.chatsLoadedAt || !UNIOM_STORE.allChatsSnapshot.length) {
            return false;
        }
        this.state.chats = UNIOM_STORE.chats;
        this.state.archivedChatsList = UNIOM_STORE.archivedChatsList;
        this.state.allChatsSnapshot = UNIOM_STORE.allChatsSnapshot;
        this.state.folderCounts = { ...UNIOM_STORE.folderCounts };
        this.state.folderUnreadCounts = { ...UNIOM_STORE.folderUnreadCounts };
        this.state.totalUnread = UNIOM_STORE.totalUnread;
        this.state.failedChatIds = UNIOM_STORE.failedChatIds;
        this.state.ownUserIds = UNIOM_STORE.ownUserIds;
        this.state.accountProfiles = UNIOM_STORE.accountProfiles;
        this.state.connections = UNIOM_STORE.connections;
        this.state.outgoingSide = UNIOM_STORE.outgoingSide;
        this.state.contacts = UNIOM_STORE.contacts;
        this.state.filter = UNIOM_STORE.lastFilter || "all";
        this.state.archivedOpen = Boolean(UNIOM_STORE.lastArchivedOpen);
        this.state.lastDirectionByChat = { ...UNIOM_STORE.lastDirectionByChat };
        if (UNIOM_STORE.voiceDurations.size) {
            const vd = {};
            for (const [k, v] of UNIOM_STORE.voiceDurations.entries()) {
                vd[k] = v;
            }
            this.state.voiceDurations = vd;
        }
        this.state.loadingChats = false;
        this._chatsLoadedOnce = true;
        return true;
    }

    async hydrateFromIndexedDB() {
        if (UNIOM_STORE.idbHydrated || this._destroyed) {
            return;
        }
        UNIOM_STORE.idbHydrated = true;
        try {
            const snap = await UniomIDB.read();
            if (!snap || this._destroyed || Date.now() - (snap.at || 0) > 24 * 60 * 60 * 1000) {
                return;
            }
            if (Array.isArray(snap.attachments)) {
                for (const att of snap.attachments) {
                    if (att && att.id && !this._attachmentCache.has(att.id)) {
                        this.putAttachmentCache(att.id, att);
                    }
                }
            }
            if (snap.mediaDims && typeof snap.mediaDims === "object") {
                for (const [k, v] of Object.entries(snap.mediaDims)) {
                    const id = Number(k);
                    if (id && v && v.w && v.h && !UNIOM_STORE.mediaDims.has(id)) {
                        UNIOM_STORE.mediaDims.set(id, v);
                    }
                }
            }
            if (Array.isArray(snap.contacts) && !UNIOM_STORE.contacts.length) {
                UNIOM_STORE.contacts = snap.contacts;
                UNIOM_STORE.contactsLoadedAt = snap.contactsLoadedAt || snap.at || 0;
                this.state.contacts = snap.contacts;
            }
            if (snap.threads && typeof snap.threads === "object") {
                for (const [cidStr, entry] of Object.entries(snap.threads)) {
                    const cid = Number(cidStr);
                    if (!cid || this._threadCache.has(cid) || !entry || !Array.isArray(entry.rows)) {
                        continue;
                    }
                    const decorated = entry.rows.map((r) => this.decorateMessage(r, this._attachmentCache));
                    const messages = this.applyGrouping(this.applyDayDividers(this.sortMessages(decorated)));
                    this.putThreadCache(cid, {
                        messages,
                        pinnedList: [],
                        hasMoreHistory: !this._gatewayHistoryExhausted.has(cid),
                        bottomOffset: entry.bottomOffset ?? null,
                        stickToBottom: entry.stickToBottom !== false,
                        emptyVerified: Boolean(entry.emptyVerified),
                        lastMessageDate: entry.lastMessageDate || null,
                        syncedAt: 0,
                        stale: true,
                    });
                }
            }
        } catch {
            // IndexedDB hydration is best-effort
        }
    }

    scheduleIdbPersist() {
        window.clearTimeout(this._idbSaveTimer);
        this._idbSaveTimer = window.setTimeout(() => {
            this.persistToIndexedDB();
        }, 1200);
    }

    persistToIndexedDB() {
        try {
            const threads = {};
            const entries = Array.from(this._threadCache.entries()).slice(-10);
            for (const [cid, entry] of entries) {
                if (!entry) {
                    continue;
                }
                const compactRows = (entry.messages || [])
                    .filter((m) => m && !m.optimistic)
                    .slice(-40)
                    .map((m) => ({
                        id: m.id,
                        direction: m.direction,
                        body: m.body,
                        message_kind: m.message_kind,
                        state: m.state,
                        error_message: m.error_message,
                        date_sent: m.date_sent,
                        date_edited: m.date_edited,
                        edit_count: m.edit_count,
                        seen_state: m.seen_state,
                        seen_count: m.seen_count,
                        views_count: m.views_count,
                        deleted_on_messenger: m.deleted_on_messenger,
                        create_date: m.create_date,
                        uniom_message_id: m.uniom_message_id,
                        is_read: m.is_read,
                        attachment_id: m.attachment_id,
                        attachment_ids: m.attachment_ids,
                        media_file_id: m.media_file_id,
                        media_file_name: m.media_file_name,
                        media_file_size: m.media_file_size,
                        media_mime_type: m.media_mime_type,
                        media_download_state: m.media_download_state,
                        media_width: m.media_width,
                        media_height: m.media_height,
                        media_duration: m.media_duration,
                        media_thumbnail: m.media_thumbnail && m.media_thumbnail.length < 16384 ? m.media_thumbnail : false,
                        reply_to_uniom_id: m.reply_to_uniom_id,
                        reply_to_preview: m.reply_to_preview,
                        reply_to_author: m.reply_to_author,
                        reply_to_direction: m.reply_to_direction,
                        sender_name: m.sender_name,
                        sender_username: m.sender_username,
                        forward_from_name: m.forward_from_name,
                        is_pinned: m.is_pinned,
                        entities_json: m.entities_json,
                        parse_mode: m.parse_mode,
                        poll_question: m.poll_question,
                        poll_options_json: m.poll_options_json,
                        poll_id: m.poll_id,
                        poll_is_closed: m.poll_is_closed,
                        poll_total_voters: m.poll_total_voters,
                        reactions_json: m.reactions_json,
                        latitude: m.latitude,
                        longitude: m.longitude,
                        contact_name: m.contact_name,
                        contact_phone: m.contact_phone,
                    }));
                threads[cid] = {
                    rows: compactRows,
                    bottomOffset: entry.bottomOffset ?? null,
                    stickToBottom: entry.stickToBottom !== false,
                    emptyVerified: Boolean(entry.emptyVerified),
                    lastMessageDate: entry.lastMessageDate || null,
                };
            }
            const attachments = Array.from(this._attachmentCache.values()).slice(-250);
            const mediaDims = {};
            for (const [k, v] of Array.from(UNIOM_STORE.mediaDims.entries()).slice(-200)) {
                mediaDims[k] = v;
            }
            UniomIDB.write({
                at: Date.now(),
                attachments,
                mediaDims,
                contacts: (UNIOM_STORE.contacts || []).slice(0, 200),
                contactsLoadedAt: UNIOM_STORE.contactsLoadedAt || 0,
                threads,
            });
        } catch {
            // ignore IDB write errors
        }
    }

    async detectOptionalChatFields() {
        if (UNIOM_STORE.optionalFieldsDetected) {
            this._optionalChatFields = UNIOM_STORE.optionalChatFields;
            this._displayNameSearchable = UNIOM_STORE.displayNameSearchable;
            return;
        }
        this._optionalChatFields = [];
        this._displayNameSearchable = false;
        try {
            const fields = await this.silentOrm.call(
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
            UNIOM_STORE.optionalChatFields = this._optionalChatFields;
            UNIOM_STORE.displayNameSearchable = this._displayNameSearchable;
            UNIOM_STORE.optionalFieldsDetected = true;
        } catch {
            // Contract-only backend: ticks simply have no direction to show.
            this._optionalChatFields = [];
            this._displayNameSearchable = false;
        }
    }

    async loadConnections() {
        if (UNIOM_STORE.connections.length && Date.now() - UNIOM_STORE.connectionsLoadedAt < 5 * 60 * 1000) {
            this.state.connections = UNIOM_STORE.connections;
            return;
        }
        try {
            const rows = await this.silentOrm.searchRead(
                "uniom.connection",
                [],
                ["name", "platform", "active"],
                { order: "sequence, id" }
            );
            this.state.connections = rows;
            UNIOM_STORE.connections = rows;
            UNIOM_STORE.connectionsLoadedAt = Date.now();
        } catch {
            this.state.connections = [];
        }
    }

    async loadOutgoingSide() {
        if (UNIOM_STORE.outgoingSideLoaded) {
            this.state.outgoingSide = UNIOM_STORE.outgoingSide;
            return;
        }
        try {
            // via uniom.chat: ir.config_parameter is settings-only and
            // regular Uniom users would hit AccessError here
            const side = await this.silentOrm.call("uniom.chat", "get_outgoing_side", []);
            this.state.outgoingSide = side === "left" ? "left" : "right";
            UNIOM_STORE.outgoingSide = this.state.outgoingSide;
            UNIOM_STORE.outgoingSideLoaded = true;
        } catch {
            this.state.outgoingSide = "right";
        }
    }

    bubbleSide(direction) {
        // Respect per-user Settings override if set, else system outgoing_side
        const pref = this.state.settings && this.state.settings.bubbleSide;
        const effectiveSide =
            pref === "left" || pref === "right" ? pref : this.state.outgoingSide;
        const outgoingRight = effectiveSide !== "left";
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

    get silentOrm() {
        return this.orm.silent || this.orm;
    }

    putAttachmentCache(id, record) {
        if (!id || !record) {
            return;
        }
        if (this._attachmentCache.has(id)) {
            this._attachmentCache.delete(id);
        }
        this._attachmentCache.set(id, record);
        if (this._attachmentCache.size > ATTACHMENT_CACHE_MAX) {
            const oldestKey = this._attachmentCache.keys().next().value;
            this._attachmentCache.delete(oldestKey);
        }
    }

    ingestInlineAttachments(attachmentsMap) {
        if (!attachmentsMap || typeof attachmentsMap !== "object") {
            return;
        }
        for (const [key, rec] of Object.entries(attachmentsMap)) {
            const id = Number(rec && rec.id ? rec.id : key);
            if (Number.isFinite(id) && id > 0 && rec) {
                this.putAttachmentCache(id, { id, ...rec });
            }
        }
    }

    async refreshSidebar(silent = false) {
        const seq = ++this._chatsSeq;
        if (!this.state.chats.length && !this._chatsLoadedOnce) {
            this.state.loadingChats = true;
        }
        const ormClient = silent ? this.silentOrm : this.orm;
        try {
            const snapshot = await ormClient.call(
                "uniom.chat",
                "get_sidebar_snapshot",
                [],
                {
                    connection_id: false,
                    filter_key: "all",
                    search: "",
                    limit: CHAT_LIMIT,
                }
            );
            if (this._destroyed || seq !== this._chatsSeq) {
                return;
            }
            const activeChats = (snapshot && snapshot.chats) || [];
            const archived = (snapshot && snapshot.archived_chats) || [];
            this.state.chats = activeChats;
            this.state.archivedChatsList = archived;
            this.state.allChatsSnapshot = [...activeChats, ...archived];
            if (snapshot && snapshot.counts) {
                this.state.folderCounts = snapshot.counts;
            }
            if (snapshot && snapshot.unread_counts) {
                this.state.folderUnreadCounts = snapshot.unread_counts;
            }
            this.state.totalUnread = Number((snapshot && snapshot.total_unread) || 0);
            this.state.failedChatIds = (snapshot && snapshot.failed_chat_ids) || [];
            if (snapshot && snapshot.own_user_ids) {
                this.state.ownUserIds = snapshot.own_user_ids;
            }
            if (snapshot && Array.isArray(snapshot.account_profiles)) {
                this.state.accountProfiles = snapshot.account_profiles;
            }
            if (snapshot && snapshot.gateway_capabilities) {
                this.state.gatewayCapabilities = snapshot.gateway_capabilities;
                UNIOM_STORE.gatewayCapabilities = snapshot.gateway_capabilities;
            }
            // Mirror unfiltered snapshot to module singleton store for 0ms remounts & client-side folder filtering
            UNIOM_STORE.chats = activeChats;
            UNIOM_STORE.archivedChatsList = archived;
            UNIOM_STORE.allChatsSnapshot = this.state.allChatsSnapshot;
            UNIOM_STORE.folderCounts = { ...this.state.folderCounts };
            UNIOM_STORE.folderUnreadCounts = { ...this.state.folderUnreadCounts };
            UNIOM_STORE.totalUnread = this.state.totalUnread;
            UNIOM_STORE.failedChatIds = this.state.failedChatIds;
            UNIOM_STORE.ownUserIds = this.state.ownUserIds;
            UNIOM_STORE.accountProfiles = this.state.accountProfiles;
            UNIOM_STORE.chatsLoadedAt = Date.now();
            this.syncActiveChatFromList();
            this.persistChatsSessionCache();
            this.warmMissingPreviews();
        } catch (error) {
            if (!this._destroyed && !silent) {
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
            const activeId = this.state.activeId;
            if (activeId) {
                await this.fetchGatewayHistory(activeId, 30);
            }
            await Promise.all([this.refreshSidebar(), this.syncThread()]);
        } finally {
            this.state.refreshing = false;
        }
    }

    async refreshThread() {
        await this.refresh();
    }

    hydrateChatsSessionCache() {
        try {
            const raw = window.sessionStorage.getItem(CHATS_SESSION_CACHE_KEY);
            if (!raw) {
                return;
            }
            const parsed = JSON.parse(raw);
            if (!parsed || !Array.isArray(parsed.chats) || Date.now() - (parsed.at || 0) > 10 * 60 * 1000) {
                return;
            }
            this.state.chats = parsed.chats;
            this.state.archivedChatsList = parsed.archived || [];
            this.state.allChatsSnapshot = [...this.state.chats, ...this.state.archivedChatsList];
            if (parsed.counts) {
                this.state.folderCounts = parsed.counts;
            }
            if (parsed.unreadCounts) {
                this.state.folderUnreadCounts = parsed.unreadCounts;
            }
            this.state.totalUnread = Number(parsed.totalUnread || 0);
            this.state.loadingChats = false;
        } catch {
            // sessionStorage unavailable or corrupted
        }
    }

    persistChatsSessionCache() {
        if (this.state.search || this.state.connectionId || this.state.filter !== "all") {
            return;
        }
        try {
            // Strip large data-URI thumbnails from sessionStorage to stay tiny & fast
            const compact = (list) =>
                (list || []).slice(0, 60).map((c) => {
                    const copy = { ...c };
                    if (copy.last_message_thumbnail && copy.last_message_thumbnail.length > 2048) {
                        copy.last_message_thumbnail = false;
                    }
                    return copy;
                });
            window.sessionStorage.setItem(
                CHATS_SESSION_CACHE_KEY,
                JSON.stringify({
                    at: Date.now(),
                    chats: compact(this.state.chats),
                    archived: compact(this.state.archivedChatsList),
                    counts: this.state.folderCounts,
                    unreadCounts: this.state.folderUnreadCounts,
                    totalUnread: this.state.totalUnread,
                })
            );
        } catch {
            // quota or private mode
        }
    }

    getThreadCache(chatId) {
        const entry = this._threadCache.get(chatId);
        if (!entry) {
            return null;
        }
        if (Date.now() - entry.at > THREAD_CACHE_TTL_MS) {
            this._threadCache.delete(chatId);
            return null;
        }
        // LRU promote
        this._threadCache.delete(chatId);
        this._threadCache.set(chatId, entry);
        return entry;
    }

    putThreadCache(chatId, entry) {
        if (!chatId || !entry) {
            return;
        }
        if (this._threadCache.has(chatId)) {
            this._threadCache.delete(chatId);
        }
        const msgs = Array.isArray(entry.messages)
            ? entry.messages.slice(-THREAD_CACHE_MSG_CAP)
            : [];
        this._threadCache.set(chatId, { ...entry, messages: msgs, at: Date.now() });
        while (this._threadCache.size > THREAD_CACHE_MAX) {
            const oldestKey = this._threadCache.keys().next().value;
            this._threadCache.delete(oldestKey);
        }
    }

    onChatHover(chatId) {
        chatId = Number(chatId);
        if (!chatId || chatId === this.state.activeId || this.getThreadCache(chatId)) {
            return;
        }
        window.clearTimeout(this._hoverPrefetchTimer);
        this._hoverPrefetchTimer = window.setTimeout(() => {
            this.prefetchChatThread(chatId);
        }, 140);
    }

    onChatHoverLeave() {
        window.clearTimeout(this._hoverPrefetchTimer);
    }

    async prefetchChatThread(chatId) {
        chatId = Number(chatId);
        if (
            this._destroyed ||
            !chatId ||
            chatId === this.state.activeId ||
            this._prefetchInFlight.has(chatId) ||
            this.getThreadCache(chatId)
        ) {
            return;
        }
        this._prefetchInFlight.add(chatId);
        try {
            const page = await this.silentOrm.call("uniom.chat", "get_thread_page", [[chatId]], {
                limit: 40,
            });
            if (this._destroyed || !page || !Array.isArray(page.messages)) {
                return;
            }
            this.ingestInlineAttachments(page.attachments);
            const messages = await this.decorateMessages(page.messages);
            if (this._destroyed || this.getThreadCache(chatId)) {
                return;
            }
            const lastMsg = messages.length ? messages[messages.length - 1] : null;
            this.putThreadCache(chatId, {
                messages,
                pinnedList: this.decoratePinnedList(page.pinned_messages),
                hasMoreHistory: !this._gatewayHistoryExhausted.has(chatId),
                bottomOffset: null,
                stickToBottom: true,
                emptyVerified: messages.length === 0,
                lastMessageDate: (page.chat && page.chat.last_message_date) || (lastMsg && lastMsg.date_sent) || null,
                syncedAt: Date.now(),
                stale: false,
            });
        } catch {
            // background prefetch is strictly best-effort
        } finally {
            this._prefetchInFlight.delete(chatId);
        }
    }

    prefetchTopChats() {
        if (this._destroyed) {
            return;
        }
        const candidates = (this.state.chats || [])
            .filter((c) => c && c.id !== this.state.activeId && !c.is_archived && !this.getThreadCache(c.id))
            .slice(0, 3);
        let delay = 0;
        for (const chat of candidates) {
            window.setTimeout(() => {
                if (!this._destroyed) {
                    this.prefetchChatThread(chat.id);
                }
            }, delay);
            delay += 350;
        }
    }

    onChatListScroll(ev) {
        const el = (ev && ev.target) || this.chatListRef();
        if (!el) {
            return;
        }
        const total = this.allVisibleChats.length;
        if (this.state.chatRenderLimit >= total) {
            return;
        }
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 320) {
            this.state.chatRenderLimit = Math.min(total, this.state.chatRenderLimit + CHAT_RENDER_CHUNK);
        }
    }

    // ------------------------------------------------------------------
    // Conversations (Splus-style zero-reload switching + per-chat UI state)
    // ------------------------------------------------------------------
    saveChatUiState(chatId) {
        if (!chatId) {
            return;
        }
        this._chatUiState.set(chatId, {
            replyTo: this.state.replyTo || null,
            editing: this.state.editing || null,
            composerEntities: Array.isArray(this.state.composerEntities)
                ? [...this.state.composerEntities]
                : [],
            pendingFiles: Array.isArray(this.state.pendingFiles)
                ? [...this.state.pendingFiles]
                : [],
            silentBroadcast: Boolean(this.state.silentBroadcast),
            messageSearchOpen: Boolean(this.state.messageSearchOpen),
            messageSearchQuery: this.state.messageSearchQuery || "",
            messageSearchResults: Array.isArray(this.state.messageSearchResults)
                ? [...this.state.messageSearchResults]
                : [],
            messageSearchIndex: this.state.messageSearchIndex ?? -1,
        });
    }

    restoreChatUiState(chatId) {
        const saved = (chatId && this._chatUiState.get(chatId)) || null;
        this.state.replyTo = saved ? saved.replyTo : null;
        this.state.editing = saved ? saved.editing : null;
        this.state.composerEntities = saved ? [...saved.composerEntities] : [];
        this.state.pendingFiles = saved ? [...saved.pendingFiles] : [];
        this.state.silentBroadcast = saved ? Boolean(saved.silentBroadcast) : false;
        this.state.messageSearchOpen = saved ? Boolean(saved.messageSearchOpen) : false;
        this.state.messageSearchQuery = saved ? saved.messageSearchQuery : "";
        this.state.messageSearchResults = saved ? [...saved.messageSearchResults] : [];
        this.state.messageSearchIndex = saved ? saved.messageSearchIndex : -1;
        this.state.selectionMode = false;
        this.state.selectedMessageIds = [];
        this.state.pinnedOpen = false;
        this.state.menu = null;
        this.state.composerFormatToolbar = null;
        this.state.composerContextMenu = null;
        this.state.composerLinkInput = null;
        this.state.autocomplete = null;
    }

    async openChat(chatId) {
        chatId = Number(chatId);
        if (!chatId) {
            return;
        }
        const prevId = this.state.activeId;
        const isSame = prevId === chatId;
        if (!isSame && prevId) {
            if (this.state.profileOpen) {
                this.putProfileCache(prevId);
                this.state.profileOpen = false;
            }
            this.saveActiveDraft();
            this.saveChatUiState(prevId);
            this.cacheActiveThread();
        }
        const cached = this.getThreadCache(chatId);
        this.state.activeId = chatId;
        UNIOM_STORE.lastActiveId = chatId;
        const listed =
            this.state.chats.find((chat) => chat.id === chatId) ||
            this.state.allChatsSnapshot.find((chat) => chat.id === chatId);
        if (listed) {
            this.state.activeChat = listed;
        }
        this.updateRoute(chatId);
        if (!isSame) {
            this.state.pinnedList = [];
            this.state.pinnedIndex = 0;
            this.state.hasMoreNewer = false;
            this.state.historyError = "";
            this.restoreChatUiState(chatId);
            if (cached && (cached.messages.length || cached.emptyVerified)) {
                // Guard scroll & top observer until onPatched positions scrollTop pre-paint
                this._restoringScroll = true;
                this.disconnectThreadObservers();
                this._pendingScrollRestore = {
                    chatId,
                    stickToBottom: cached.stickToBottom !== false,
                    bottomOffset: cached.bottomOffset ?? null,
                };
                this.state.messages = cached.messages;
                this.state.pinnedList = cached.pinnedList || [];
                this.state.hasMoreHistory = !this._gatewayHistoryExhausted.has(chatId);
                this.state.hasMoreNewer = false;
                this.state.loadingMessages = false;
                const listedDate = listed && listed.last_message_date;
                const dateChanged = Boolean(listedDate && cached.lastMessageDate && listedDate !== cached.lastMessageDate);
                const needsSync =
                    Boolean(cached.stale) ||
                    dateChanged ||
                    Date.now() - (cached.syncedAt || 0) > THREAD_SYNC_FRESH_MS;
                if (needsSync) {
                    this.syncThread(true).catch(() => {});
                }
            } else {
                this._restoringScroll = false;
                this._pendingScrollRestore = null;
                this.state.messages = [];
                this.state.hasMoreHistory = !this._gatewayHistoryExhausted.has(chatId);
                this.state.hasMoreNewer = false;
                await this.loadThread();
            }
            this.restoreDraft(chatId);
        }
        // clicking the conversation clears a manual "mark unread", exactly
        // like opening a chat in Telegram does — only hit the gateway when
        // there are unread messages or a manual unread flag.
        const hadManualUnread = this._manualUnread.delete(chatId);
        const activeUnread = Number(
            (this.state.activeChat && this.state.activeChat.unread_count) || 0
        );
        if (hadManualUnread || activeUnread > 0) {
            this.markRead(chatId);
        }
        this.syncPinned();
        this.syncThreadStates();
        this.focusComposer();
    }

    cacheActiveThread() {
        const chatId = this.state.activeId;
        if (!chatId || this.state.hasMoreNewer) {
            return;
        }
        const el = this.threadRef();
        const stickToBottom = el ? this.isPinnedToBottom() : Boolean(this._stickToBottom);
        const bottomOffset =
            el && !stickToBottom ? Math.max(0, el.scrollHeight - el.scrollTop) : null;
        const msgs = this.state.messages || [];
        const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
        const prev = this._threadCache.get(chatId);
        this.putThreadCache(chatId, {
            messages: msgs,
            pinnedList: this.state.pinnedList,
            hasMoreHistory: this.state.hasMoreHistory,
            bottomOffset,
            stickToBottom,
            emptyVerified: msgs.length === 0,
            lastMessageDate:
                (this.state.activeChat && this.state.activeChat.last_message_date) ||
                (lastMsg && lastMsg.date_sent) ||
                (prev && prev.lastMessageDate) ||
                null,
            syncedAt: (prev && prev.syncedAt) || Date.now(),
            stale: false,
        });
        this.scheduleIdbPersist();
    }

    closeThread() {
        if (this.state.activeId) {
            this.cacheActiveThread();
        }
        this.state.activeId = null;
        this.state.activeChat = null;
        this.state.messages = [];
        this.state.hasMoreHistory = true;
        this.state.hasMoreNewer = false;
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

    decoratePinnedList(pinnedRows) {
        return (pinnedRows || []).map((row) => this.decorateMessage(row, this._attachmentCache));
    }

    async _fetchThreadPage(chatId, kwargs, { silent = false } = {}) {
        const client = silent ? this.silentOrm : this.orm;
        try {
            return await client.call("uniom.chat", "get_thread_page", [[chatId]], kwargs);
        } catch (error) {
            if (!this._destroyed && this.state.activeId === chatId && this.isConnectionInterrupted(error)) {
                await new Promise((resolve) => window.setTimeout(resolve, 450));
                if (this._destroyed || this.state.activeId !== chatId) {
                    return null;
                }
                return await this.silentOrm.call("uniom.chat", "get_thread_page", [[chatId]], kwargs);
            }
            throw error;
        }
    }

    async loadThread(seed = true, aroundMessageId = null) {
        const chatId = this.state.activeId;
        if (!chatId) {
            return;
        }
        const seq = ++this._threadSeq;
        this.state.loadingMessages = true;
        const savedScroll = aroundMessageId ? undefined : this._savedScroll.get(chatId);
        this._stickToBottom = !aroundMessageId && savedScroll === undefined;
        this._userScrolling = false;
        try {
            let page = await this._fetchThreadPage(chatId, {
                limit: THREAD_PAGE_SIZE,
                around_message_id: aroundMessageId || false,
            });
            if (!page || this._destroyed || this.state.activeId !== chatId || seq !== this._threadSeq) {
                return;
            }
            let rows = (page && page.messages) || [];
            this.state.historyError = "";
            if (!rows.length && seed && !aroundMessageId) {
                // A conversation created by getDialogs has no local rows
                // yet; seed the thread from the gateway before showing the
                // empty state. Use a fast page size (40) so media never times out.
                const outcome = await this.fetchGatewayHistory(chatId, 40);
                if (this._destroyed || this.state.activeId !== chatId || seq !== this._threadSeq) {
                    return;
                }
                if (outcome && outcome.error) {
                    this.state.historyError = this.errorMessage(outcome.error);
                } else if (outcome && outcome.timeout) {
                    this.state.historyError = this.labels.historyLoadTimeout;
                }
                page = await this._fetchThreadPage(
                    chatId,
                    { limit: THREAD_PAGE_SIZE },
                    { silent: true }
                );
                if (!page || this._destroyed || this.state.activeId !== chatId || seq !== this._threadSeq) {
                    return;
                }
                rows = (page && page.messages) || [];
                if (rows.length) {
                    this.state.historyError = "";
                }
            }
            if (this._destroyed || this.state.activeId !== chatId || seq !== this._threadSeq) {
                return;
            }
            this.ingestInlineAttachments(page && page.attachments);
            if (page && page.chat) {
                this.state.activeChat = { ...(this.state.activeChat || {}), ...page.chat };
            }
            // When viewing a detached historical window (via around_message_id),
            // do not splice the latest 60 messages on top of it unless this call
            // itself is an explicit jump to another aroundMessageId!
            if (!aroundMessageId && this.state.hasMoreNewer) {
                this.state.pinnedList = this.decoratePinnedList(page && page.pinned_messages);
                if (this.state.pinnedIndex >= this.state.pinnedList.length) {
                    this.state.pinnedIndex = 0;
                }
                return;
            }
            const messages = await this.decorateMessages(rows);
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            this.state.messages = messages;
            this.state.pinnedList = this.decoratePinnedList(page && page.pinned_messages);
            if (this.state.pinnedIndex >= this.state.pinnedList.length) {
                this.state.pinnedIndex = 0;
            }
            this.state.hasMoreHistory = !this._gatewayHistoryExhausted.has(chatId);
            this.state.hasMoreNewer = Boolean(page && page.has_more_newer);
            if (this.state.hasMoreNewer) {
                this.state.showScrollDown = true;
            }
            this.cacheActiveThread();
            this.rememberLastDirection(chatId, messages);
            // Non-blocking background repair for chats whose recent rows lack
            // downloaded media or were imported before own_user_id was hydrated.
            if (rows.length && seed && !aroundMessageId && !this._repairedChats.has(chatId)) {
                const connId =
                    this.state.activeChat &&
                    (Array.isArray(this.state.activeChat.connection_id)
                        ? this.state.activeChat.connection_id[0]
                        : this.state.activeChat.connection_id);
                const missingOwnId = connId && !(this.state.ownUserIds && this.state.ownUserIds[connId]);
                const hasMissingMedia = messages.some(
                    (m) => m.pendingMedia && m.media_download_state !== "failed"
                );
                if (missingOwnId || hasMissingMedia) {
                    this._repairedChats.add(chatId);
                    this.repairChatHistory(chatId);
                }
            }
            await this.nextFrame();
            if (aroundMessageId) {
                this._highlightMessageElement(aroundMessageId);
            } else if (savedScroll === undefined) {
                this.scrollToBottom();
            } else if (this.threadRef()) {
                this.threadRef().scrollTop = savedScroll;
            }
            this.setupThreadObservers();
            // Short threads that don't fill the viewport yet automatically fetch
            // one older page so scrolling up works seamlessly from the first moment.
            if (
                !aroundMessageId &&
                seed &&
                this.state.hasMoreHistory &&
                this.state.settings.autoLoadHistory !== false &&
                rows.length > 0 &&
                rows.length < 18 &&
                this.threadRef() &&
                this.threadRef().scrollHeight <= this.threadRef().clientHeight + 80
            ) {
                window.setTimeout(() => {
                    if (
                        !this._destroyed &&
                        this.state.activeId === chatId &&
                        this.state.hasMoreHistory &&
                        !this.state.loadingOlder
                    ) {
                        this.loadOlder();
                    }
                }, 180);
            }
            if (!aroundMessageId) {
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
            }
        } catch (error) {
            if (!this._destroyed && this.state.activeId === chatId && seq === this._threadSeq) {
                this.notifyError(error);
            }
        } finally {
            if (this.state.activeId === chatId && seq === this._threadSeq) {
                this.state.loadingMessages = false;
            }
        }
    }

    messageRowSignature(row) {
        if (!row) {
            return "";
        }
        const att = Array.isArray(row.attachment_id) ? row.attachment_id[0] : (row.attachment_id || 0);
        const attCount = Array.isArray(row.attachment_ids) ? row.attachment_ids.length : 0;
        return [
            row.id,
            row.direction || "",
            row.state || "",
            row.seen_state || "",
            row.edit_count || 0,
            row.date_edited || "",
            row.deleted_on_messenger ? 1 : 0,
            row.is_pinned ? 1 : 0,
            row.views_count || 0,
            att,
            attCount,
            row.media_download_state || "",
            row.media_thumbnail ? 1 : 0,
            row.body || "",
        ].join("|");
    }

    /**
     * Re-read the newest page of the thread, prune rows deleted inside that
     * page window, and merge with any older history already loaded — preserving
     * existing message object references so unchanged bubbles never flicker.
     */
    async syncThread(silent = false) {
        const chatId = this.state.activeId;
        if (!chatId || this._syncingThreads.has(chatId)) {
            return;
        }
        this._syncingThreads.add(chatId);
        const ormClient = silent ? this.silentOrm : this.orm;
        try {
            const page = await ormClient.call(
                "uniom.chat",
                "get_thread_page",
                [[chatId]],
                { limit: THREAD_PAGE_SIZE }
            );
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            const rows = (page && page.messages) || [];
            this.ingestInlineAttachments(page && page.attachments);
            if (page && page.chat) {
                this.state.activeChat = { ...(this.state.activeChat || {}), ...page.chat };
            }
            // When viewing a detached historical window (via around_message_id),
            // do not splice the latest 60 messages on top of it (which would
            // create a silent gap in the middle). Refresh metadata & pins only.
            if (this.state.hasMoreNewer) {
                this.state.pinnedList = this.decoratePinnedList(page && page.pinned_messages);
                if (this.state.pinnedIndex >= this.state.pinnedList.length) {
                    this.state.pinnedIndex = 0;
                }
                return;
            }
            const existingById = new Map(
                (this.state.messages || []).filter((m) => !m.optimistic).map((m) => [m.id, m])
            );
            const freshIds = new Set(rows.map((r) => r.id));
            const freshRowsToDecorate = [];
            let anyChanged = false;
            for (const row of rows) {
                const prev = existingById.get(row.id);
                if (!prev || this.messageRowSignature(prev) !== this.messageRowSignature(row)) {
                    freshRowsToDecorate.push(row);
                    anyChanged = true;
                }
            }
            // Check whether any existing row inside the newest page window was deleted on server
            const rowTimestamps = rows
                .map((r) => {
                    const dt = this.toDateTime(r.date_sent || r.create_date);
                    return dt ? dt.toMillis() : null;
                })
                .filter((t) => t !== null);
            const windowFloor =
                rows.length < THREAD_PAGE_SIZE
                    ? -Infinity
                    : (rowTimestamps.length ? Math.min(...rowTimestamps) : -Infinity);
            let prunedCount = 0;
            for (const prev of existingById.values()) {
                const ts = prev.timestamp;
                const insideWindow =
                    windowFloor === -Infinity ||
                    ts === null ||
                    ts === undefined ||
                    ts >= windowFloor;
                if (insideWindow && !freshIds.has(prev.id)) {
                    prunedCount += 1;
                    anyChanged = true;
                }
            }
            const newPinned = this.decoratePinnedList(page && page.pinned_messages);
            const pinsChanged =
                newPinned.length !== (this.state.pinnedList || []).length ||
                newPinned.some((p, idx) => !this.state.pinnedList[idx] || this.state.pinnedList[idx].id !== p.id);
            if (pinsChanged) {
                this.state.pinnedList = newPinned;
                if (this.state.pinnedIndex >= this.state.pinnedList.length) {
                    this.state.pinnedIndex = 0;
                }
            }
            const cacheEntry = this._threadCache.get(chatId);
            if (cacheEntry) {
                cacheEntry.syncedAt = Date.now();
                cacheEntry.stale = false;
                if (page && page.chat && page.chat.last_message_date) {
                    cacheEntry.lastMessageDate = page.chat.last_message_date;
                }
            }
            // Structural no-op fast path: zero changes -> do NOT touch messages array or scrollTop!
            if (!anyChanged && !prunedCount) {
                return;
            }
            const decoratedFresh = freshRowsToDecorate.length
                ? await this.decorateMessages(freshRowsToDecorate)
                : [];
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            // Only animate genuinely brand-new live messages arriving into a non-empty thread
            const hadExisting = existingById.size > 0;
            for (const m of decoratedFresh) {
                if (hadExisting && !existingById.has(m.id)) {
                    m.justAdded = true;
                }
            }
            // Capture scroll state RIGHT BEFORE mutating state (after RPC resolved!)
            const threadEl = this.threadRef();
            const wasPinned = this._restoringScroll
                ? this._stickToBottom
                : (threadEl ? this.isPinnedToBottom() : true);
            const prevBottomOffset =
                threadEl && !wasPinned ? Math.max(0, threadEl.scrollHeight - threadEl.scrollTop) : null;

            const merged = new Map();
            for (const message of this.state.messages) {
                if (message.optimistic) {
                    continue;
                }
                const ts = message.timestamp;
                const insideWindow =
                    windowFloor === -Infinity ||
                    ts === null ||
                    ts === undefined ||
                    ts >= windowFloor;
                if (insideWindow && !freshIds.has(message.id)) {
                    continue;
                }
                merged.set(message.id, message);
            }
            for (const message of decoratedFresh) {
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
            this.state.hasMoreHistory = !this._gatewayHistoryExhausted.has(chatId);
            this.rememberLastDirection(chatId, this.state.messages);
            this.cacheActiveThread();
            if (this._threadCache.has(chatId)) {
                this._threadCache.get(chatId).syncedAt = Date.now();
            }
            await this.nextFrame();
            if (this._destroyed || this.state.activeId !== chatId || this._userScrolling) {
                return;
            }
            const curEl = this.threadRef();
            if (wasPinned) {
                this.scrollToBottom();
            } else if (curEl && prevBottomOffset !== null) {
                curEl.scrollTop = Math.max(0, curEl.scrollHeight - prevBottomOffset);
            }
            this.observeThreadVideos();
        } catch (error) {
            if (!silent && !this._destroyed && this.state.activeId === chatId) {
                this.notifyError(error);
            }
        } finally {
            this._syncingThreads.delete(chatId);
        }
    }

    /**
     * Backfill from the gateway through `action_load_history`, then read the
     * page of dated messages immediately older than the oldest loaded one.
     * Paging by date_sent (not local id) is what makes backfilled history
     * land in the right place: the inserted rows carry new local ids.
     */
    disconnectThreadObservers() {
        if (this._topObserver) {
            this._topObserver.disconnect();
            this._topObserver = null;
        }
        if (this._videoObserver) {
            this._videoObserver.disconnect();
            this._videoObserver = null;
        }
        if (this._thumbObserver) {
            this._thumbObserver.disconnect();
            this._thumbObserver = null;
        }
        window.clearTimeout(this._thumbDrainTimer);
        this._intersectingThumbIds.clear();
    }

    setupThreadObservers() {
        this.disconnectThreadObservers();
        const threadEl = this.threadRef();
        if (!threadEl || typeof window.IntersectionObserver !== "function") {
            return;
        }
        const sentinel = this.topSentinelRef();
        if (sentinel) {
            this._topObserver = new window.IntersectionObserver(
                (entries) => {
                    const hit = entries.some((entry) => entry.isIntersecting);
                    if (
                        hit &&
                        !this._destroyed &&
                        !this._restoringScroll &&
                        this.state.activeId &&
                        this.state.hasMoreHistory &&
                        !this.state.loadingOlder &&
                        !this.state.loadingMessages &&
                        this.state.messages.length &&
                        this.state.settings.autoLoadHistory !== false &&
                        threadEl.scrollTop <= 420
                    ) {
                        this.loadOlder();
                    }
                },
                { root: threadEl, rootMargin: "320px 0px 0px 0px", threshold: 0 }
            );
            this._topObserver.observe(sentinel);
        }
        this._videoObserver = new window.IntersectionObserver(
            (entries) => {
                const autoPlay = Boolean(this.state.settings && this.state.settings.autoplayMedia);
                for (const entry of entries) {
                    const video = entry.target;
                    if (!video || video.tagName !== "VIDEO") {
                        continue;
                    }
                    if (!entry.isIntersecting) {
                        if (!video.paused) {
                            video.pause();
                        }
                    } else if (autoPlay && video.dataset.uniomAutoplay === "1") {
                        const p = video.play();
                        if (p && typeof p.catch === "function") {
                            p.catch(() => {});
                        }
                    }
                }
            },
            { root: threadEl, rootMargin: "120px 0px", threshold: 0.25 }
        );
        this._thumbObserver = new window.IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    const id = Number(
                        entry.target && entry.target.dataset && entry.target.dataset.thumbMsgId
                    );
                    if (!id) {
                        continue;
                    }
                    if (entry.isIntersecting) {
                        this._intersectingThumbIds.add(id);
                    } else {
                        this._intersectingThumbIds.delete(id);
                    }
                }
                window.clearTimeout(this._thumbDrainTimer);
                this._thumbDrainTimer = window.setTimeout(() => {
                    if (this._destroyed || this._restoringScroll) {
                        return;
                    }
                    // Prioritize newest visible items first (max 4 queued per viewport settle)
                    const candidates = [...this._intersectingThumbIds]
                        .filter((id) => !this.state.visibleThumbIds[id] && !this._brokenMediaThumbs.has(id))
                        .sort((a, b) => b - a)
                        .slice(0, 4);
                    if (candidates.length) {
                        const next = { ...this.state.visibleThumbIds };
                        for (const id of candidates) {
                            next[id] = true;
                        }
                        this.state.visibleThumbIds = next;
                    }
                }, 180);
            },
            { root: threadEl, rootMargin: "80px 0px", threshold: 0.05 }
        );
        this.observeThreadVideos();
    }

    observeThreadVideos() {
        const threadEl = this.threadRef();
        if (!threadEl) {
            return;
        }
        if (this._videoObserver) {
            for (const video of threadEl.querySelectorAll("video.o_uniom_video")) {
                this._videoObserver.observe(video);
            }
        }
        if (this._thumbObserver) {
            for (const card of threadEl.querySelectorAll(".o_uniom_media_preview_card[data-thumb-msg-id]")) {
                const id = Number(card.dataset.thumbMsgId);
                if (id && !this.state.visibleThumbIds[id]) {
                    this._thumbObserver.observe(card);
                }
            }
        }
    }

    onThreadWheel(ev) {
        this.markUserScroll();
        const element = this.threadRef();
        if (
            ev &&
            ev.deltaY < 0 &&
            element &&
            element.scrollTop <= 24 &&
            this.state.hasMoreHistory &&
            !this.state.loadingOlder &&
            !this.state.loadingMessages &&
            this.state.messages.length
        ) {
            this.loadOlder();
        }
    }

    onThreadScroll() {
        const element = this.threadRef();
        if (!element || this._restoringScroll) {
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
        this._stickToBottom = this.isPinnedToBottom();
        this.state.showScrollDown = Boolean(this.state.hasMoreNewer) || !this.isPinnedToBottom();
        this.state.isThreadScrolling = true;
        window.clearTimeout(this._scrollIdleTimer);
        this._scrollIdleTimer = window.setTimeout(() => {
            this.state.isThreadScrolling = false;
        }, 1200);
        if (
            this.state.loadingOlder ||
            this.state.loadingMessages ||
            !this.state.hasMoreHistory ||
            !this.state.messages.length
        ) {
            return;
        }
        if (element.scrollTop <= 360) {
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

    onThreadImageLoad(att, ev) {
        const img = ev && ev.target;
        if (att && att.id && img && img.naturalWidth > 0 && img.naturalHeight > 0) {
            UNIOM_STORE.mediaDims.set(att.id, {
                w: img.naturalWidth,
                h: img.naturalHeight,
            });
        }
        this.onThreadMediaLoad();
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
            this.state.showScrollDown = Boolean(this.state.hasMoreNewer) || !this.isPinnedToBottom();
        this.state.isThreadScrolling = true;
        window.clearTimeout(this._scrollIdleTimer);
        this._scrollIdleTimer = window.setTimeout(() => {
            this.state.isThreadScrolling = false;
        }, 1200);
        }
    }

    async scrollToBottomAndClear() {
        this._stickToBottom = true;
        this.state.showScrollDown = false;
        if (this.state.hasMoreNewer && this.state.activeId) {
            this.state.hasMoreNewer = false;
            this._savedScroll.delete(this.state.activeId);
            await this.loadThread(false);
            return;
        }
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

    async warmMissingPreviews() {
        if (this._destroyed || this._warmingPreviews) {
            return;
        }
        const candidates = (this.state.chats || [])
            .filter((c) => !c.last_message_date && !this._warmedPreviewChats.has(c.id))
            .slice(0, 10)
            .map((c) => c.id);
        if (!candidates.length) {
            return;
        }
        this._warmingPreviews = true;
        for (const cid of candidates) {
            this._warmedPreviewChats.add(cid);
        }
        try {
            const res = await this.silentOrm.call(
                "uniom.chat",
                "action_warm_previews",
                [],
                { chat_ids: candidates, limit: candidates.length }
            );
            if (!this._destroyed && res && res.warmed > 0) {
                await this.refreshSidebar(true);
            }
        } catch {
            // background preview warm-up is strictly best effort
        } finally {
            this._warmingPreviews = false;
        }
    }

    async fetchGatewayHistory(chatId, limit = 40, beforeUniomId = null) {
        try {
            const kwargs = {
                limit,
                auto_download: (this.state.settings && this.state.settings.autoDownload) || DEFAULT_AUTO_DOWNLOAD,
            };
            if (beforeUniomId) {
                kwargs.before_uniom_id = beforeUniomId;
            }
            const outcome = await Promise.race([
                this.silentOrm.call("uniom.chat", "action_load_history", [[chatId]], kwargs),
                new Promise((resolve) => window.setTimeout(() => resolve("timeout"), 15000)),
            ]);
            return outcome === "timeout" ? { timeout: true } : { result: outcome };
        } catch (error) {
            return { error };
        }
    }

    async repairChatHistory(chatId) {
        try {
            const outcome = await this.fetchGatewayHistory(chatId, 40);
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            const res = outcome && outcome.result;
            if (res && (res.loaded || res.fixed)) {
                await this.syncThread(true);
                await this.refreshSidebar(true);
            }
        } catch {
            // background repair is best effort
        }
    }

    async loadHistoryForEmpty() {
        const chatId = this.state.activeId;
        if (!chatId || this.state.loadingOlder) {
            return;
        }
        this.state.loadingOlder = true;
        this.state.historyError = "";
        try {
            const outcome = await this.fetchGatewayHistory(chatId, 40);
            if (outcome && outcome.error) {
                this.state.historyError = this.errorMessage(outcome.error);
                this.notifyError(outcome.error);
            } else if (outcome && outcome.timeout) {
                this.state.historyError = this.labels.historyLoadTimeout;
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
        const datedWithGateway = dated.filter((message) => Boolean(message.uniom_message_id));
        const oldestGateway = datedWithGateway.length
            ? datedWithGateway.reduce(
                  (candidate, message) =>
                      message.timestamp < candidate.timestamp ? message : candidate,
                  datedWithGateway[0]
              )
            : oldest;
        const threadEl = this.threadRef();
        const previousHeight = threadEl ? threadEl.scrollHeight : 0;
        const previousTop = threadEl ? threadEl.scrollTop : 0;
        const anchorId = oldest.id;
        const anchorEl =
            threadEl && threadEl.querySelector(`[data-uniom-message-id="${anchorId}"]`);
        const anchorOffset =
            anchorEl && threadEl
                ? anchorEl.getBoundingClientRect().top - threadEl.getBoundingClientRect().top
                : null;
        this._stickToBottom = false;
        this._userScrolling = true;
        this.state.loadingOlder = true;
        try {
            const knownIds = new Set(loaded.map((message) => message.id));
            const sameDateKnownIds = loaded
                .filter((m) => m.date_sent === oldest.date_sent)
                .map((m) => m.id);
            const readLocalPage = (afterBackfill = false) =>
                this.silentOrm.call("uniom.chat", "get_thread_page", [[chatId]], {
                    limit: THREAD_PAGE_SIZE,
                    before_id: oldest.id,
                    before_date: oldest.date_sent,
                    exclude_ids: afterBackfill ? sameDateKnownIds : false,
                });
            let page = await readLocalPage(false);
            let rows = (page && page.messages) || [];
            let gatewayExhausted = false;
            if (!rows.some((row) => !knownIds.has(row.id))) {
                const outcome = await this.fetchGatewayHistory(
                    chatId,
                    50,
                    oldestGateway.uniom_message_id || null
                );
                if (outcome && outcome.result && outcome.result.exhausted) {
                    gatewayExhausted = true;
                }
                page = await readLocalPage(true);
                rows = (page && page.messages) || [];
                if (!rows.some((row) => !knownIds.has(row.id))) {
                    const timedOut = Boolean(outcome && outcome.timeout);
                    const hadError = Boolean(outcome && outcome.error);
                    if (!this._destroyed && this.state.activeId === chatId) {
                        if (hadError) {
                            this.notifyError(outcome.error);
                        } else if (!timedOut) {
                            this._gatewayHistoryExhausted.add(chatId);
                            this.state.hasMoreHistory = false;
                        }
                    }
                    return;
                }
            }
            if (this._destroyed || this.state.activeId !== chatId) {
                return;
            }
            this.ingestInlineAttachments(page && page.attachments);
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
            if (gatewayExhausted) {
                this._gatewayHistoryExhausted.add(chatId);
                this.state.hasMoreHistory = false;
            } else {
                this.state.hasMoreHistory = !this._gatewayHistoryExhausted.has(chatId);
            }
            await this.nextFrame();
            await this.nextFrame();
            if (this.threadRef()) {
                const el = this.threadRef();
                const nextAnchor = el.querySelector(`[data-uniom-message-id="${anchorId}"]`);
                if (nextAnchor && anchorOffset !== null) {
                    const nextOffset =
                        nextAnchor.getBoundingClientRect().top - el.getBoundingClientRect().top;
                    el.scrollTop = Math.max(0, el.scrollTop + (nextOffset - anchorOffset));
                } else {
                    el.scrollTop = Math.max(0, el.scrollHeight - previousHeight + previousTop);
                }
                this._stickToBottom = false;
                this.state.showScrollDown = !this.isPinnedToBottom();
                this.observeThreadVideos();
                this.cacheActiveThread();
            }
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.loadingOlder = false;
            this._userScrolling = false;
            const el = this.threadRef();
            if (
                !this._destroyed &&
                this.state.activeId === chatId &&
                this.state.hasMoreHistory &&
                el &&
                el.scrollTop <= 140 &&
                el.scrollHeight > el.clientHeight
            ) {
                window.setTimeout(() => {
                    const cur = this.threadRef();
                    if (
                        !this._destroyed &&
                        this.state.activeId === chatId &&
                        this.state.hasMoreHistory &&
                        !this.state.loadingOlder &&
                        cur &&
                        cur.scrollTop <= 140
                    ) {
                        this.loadOlder();
                    }
                }, 140);
            }
        }
    }

    scheduleMarkRead(chatId) {
        if (!chatId || this._manualUnread.has(chatId)) {
            return;
        }
        this.clearTimer("markRead");
        this._timers.markRead = window.setTimeout(() => {
            if (!this._destroyed && this.state.activeId === chatId) {
                this.markRead(chatId);
            }
        }, 450);
    }

    async markRead(chatId) {
        if (!chatId || this._manualUnread.has(chatId) || this._markReadInFlight.has(chatId)) {
            return;
        }
        this._markReadInFlight.add(chatId);
        try {
            await this.silentOrm.call("uniom.chat", "action_mark_read", [[chatId]]);
        } catch {
            return;
        } finally {
            this._markReadInFlight.delete(chatId);
        }
        const listed = this.state.chats.find((chat) => chat.id === chatId);
        if (listed) {
            listed.unread_count = 0;
        }
        if (this.state.activeChat && this.state.activeChat.id === chatId) {
            this.state.activeChat = { ...this.state.activeChat, unread_count: 0 };
        }
        this.scheduleSidebarRefresh();
    }

    backgroundPresence() {
        const chatId = this.state.activeId;
        if (!chatId || Date.now() - this._lastPresenceAt < PRESENCE_REFRESH_MS) {
            return;
        }
        this._lastPresenceAt = Date.now();
        this.silentOrm
            .call("uniom.chat", "action_sync_presence", [[chatId]])
            .then(async (fresh) => {
                if (
                    fresh &&
                    !this._destroyed &&
                    this.state.activeId === chatId &&
                    this.state.activeChat
                ) {
                    Object.assign(this.state.activeChat, fresh);
                }
                await this.refreshSidebar(true);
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

    syncThreadStates(force = false) {
        const chatId = this.state.activeId;
        if (!chatId || this._syncingStateChats.has(chatId)) {
            return;
        }
        const lastAt = UNIOM_STORE.lastStatesSyncAt.get(chatId) || 0;
        if (!force && Date.now() - lastAt < CHAT_META_SYNC_COOLDOWN_MS) {
            return;
        }
        UNIOM_STORE.lastStatesSyncAt.set(chatId, Date.now());
        this._syncingStateChats.add(chatId);
        this.silentOrm
            .call("uniom.message", "action_sync_chat_states", [chatId])
            .then((res) => {
                if (!this._destroyed && this.state.activeId === chatId && res && res.changed) {
                    this.syncThread(true);
                }
            })
            .catch(() => {})
            .finally(() => {
                this._syncingStateChats.delete(chatId);
            });
    }

    syncPinned(force = false) {
        const chatId = this.state.activeId;
        if (!chatId || this._syncingPinnedChats.has(chatId)) {
            return;
        }
        const lastAt = UNIOM_STORE.lastPinnedSyncAt.get(chatId) || 0;
        if (!force && Date.now() - lastAt < CHAT_META_SYNC_COOLDOWN_MS) {
            return;
        }
        UNIOM_STORE.lastPinnedSyncAt.set(chatId, Date.now());
        this._syncingPinnedChats.add(chatId);
        this.silentOrm
            .call("uniom.chat", "action_sync_pinned", [[chatId]])
            .then((res) => {
                if (this._destroyed || this.state.activeId !== chatId) {
                    return;
                }
                if (res && typeof res === "object" && this.state.activeChat) {
                    const patch = {};
                    for (const key of [
                        "can_post",
                        "chat_type",
                        "display_name",
                        "messenger_title",
                        "messenger_username",
                        "messenger_bio",
                        "invite_link",
                        "member_count",
                    ]) {
                        if (key in res && res[key] !== undefined) {
                            patch[key] = key === "can_post" ? Boolean(res[key]) : res[key];
                        }
                    }
                    if (Object.keys(patch).length) {
                        this.state.activeChat = {
                            ...this.state.activeChat,
                            ...patch,
                        };
                    }
                }
                if (res && res.meta_changed) {
                    this.scheduleSidebarRefresh();
                }
                if (res && res.changed) {
                    this.syncThread(true);
                }
            })
            .catch(() => {})
            .finally(() => {
                this._syncingPinnedChats.delete(chatId);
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
        if (message.direction === "out") {
            return _t("You");
        }
        return (
            message.sender_name ||
            (this.state.activeChat ? this.state.activeChat.display_name : "")
        );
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
        if (this.state.pinnedList && this.state.pinnedList.length) {
            return this.state.pinnedList;
        }
        return this.state.messages.filter((message) => message.is_pinned);
    }

    get currentPinnedMessage() {
        const list = this.pinnedMessages;
        if (!list.length) {
            return null;
        }
        const idx = Math.max(0, Math.min(this.state.pinnedIndex || 0, list.length - 1));
        return list[idx];
    }

    cyclePinnedMessage() {
        const list = this.pinnedMessages;
        if (!list.length) {
            return;
        }
        const idx = Math.max(0, Math.min(this.state.pinnedIndex || 0, list.length - 1));
        const target = list[idx];
        this.scrollToMessage(target);
        if (list.length > 1) {
            this.state.pinnedIndex = (idx + 1) % list.length;
        }
    }

    confirmUnpin(message) {
        if (!message) {
            return;
        }
        this.state.confirmDialog = {
            title: this.labels.unpin,
            message: this.labels.unpinConfirm,
            confirmLabel: this.labels.unpin,
            confirmClass: "btn-primary",
            action: async () => {
                await this.togglePin(message);
            },
        };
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
            await this.syncThread(true);
        } catch (error) {
            this.notifyError(error);
        }
    }

    _highlightMessageElement(messageId) {
        const element = document.querySelector(`[data-uniom-message-id="${messageId}"]`);
        if (element) {
            element.scrollIntoView({ behavior: "smooth", block: "center" });
            element.classList.remove("o_uniom_bubble_flash");
            void element.offsetWidth;
            element.classList.add("o_uniom_bubble_flash");
            window.setTimeout(() => element.classList.remove("o_uniom_bubble_flash"), 1600);
            return true;
        }
        return false;
    }

    async scrollToMessage(target) {
        this.state.pinnedOpen = false;
        let message = target;
        let localId = null;
        if (typeof target !== "object" && target !== null) {
            message = this.state.messages.find(
                (row) => String(row.uniom_message_id) === String(target)
            );
            if (!message && this.state.activeId) {
                try {
                    const found = await this.silentOrm.searchRead(
                        "uniom.message",
                        [
                            ["chat_session_id", "=", this.state.activeId],
                            ["uniom_message_id", "=", String(target)],
                        ],
                        ["id"],
                        { limit: 1 }
                    );
                    if (found && found[0]) {
                        localId = found[0].id;
                    }
                } catch {
                    // ignore
                }
            }
        } else if (target && target.id) {
            localId = Number(target.id);
        }
        const targetId = (message && message.id) || localId;
        if (!targetId) {
            return;
        }
        if (this._highlightMessageElement(targetId)) {
            return;
        }
        // Off-page jump: fetch page centered around targetId via server-side around_message_id
        if (this.state.activeId) {
            await this.loadThread(false, targetId);
        }
    }

    onLightboxWheel(ev) {
        if (!this.state.lightbox) {
            return;
        }
        const item = this.lightboxItem();
        if (!item || (item.attachment && item.attachment.isVideo)) {
            return;
        }
        ev.preventDefault();
        this.zoomLightbox(ev.deltaY < 0 ? 0.25 : -0.25);
    }

    lightboxZoomPercent() {
        return `${Math.round(((this.state.lightbox && this.state.lightbox.zoom) || 1) * 100)}%`;
    }

    hasGatewayCap(capName, chat = null) {
        const target = chat || this.state.activeChat;
        const connId =
            target && (Array.isArray(target.connection_id) ? target.connection_id[0] : target.connection_id);
        if (!connId) {
            return false;
        }
        const caps = this.state.gatewayCapabilities && this.state.gatewayCapabilities[connId];
        return Boolean(caps && caps[capName]);
    }

    mediaThumbUrl(msg, requireVisible = false) {
        if (!msg) {
            return "";
        }
        if (msg.media_thumbnail) {
            return msg.media_thumbnail;
        }
        const id = msg.id;
        if (!id || typeof id !== "number" || this._brokenMediaThumbs.has(id)) {
            return "";
        }
        if (requireVisible && !this.state.visibleThumbIds[id]) {
            return "";
        }
        const kind = msg.kind || msg.message_kind || "";
        const mime = String(msg.media_mime_type || "").toLowerCase();
        const isVisual =
            kind === "video" ||
            kind === "photo" ||
            mime.startsWith("video/") ||
            mime.startsWith("image/");
        if (!isVisual || (!msg.media_file_id && !(msg.attachments && msg.attachments.length))) {
            return "";
        }
        return `/uniom/media/${id}/thumb`;
    }

    onPendingThumbError(msg, ev) {
        if (msg && msg.id) {
            this._brokenMediaThumbs.add(msg.id);
        }
        if (ev && ev.currentTarget) {
            ev.currentTarget.style.display = "none";
        }
    }

    mediaStreamUrl(msg, download = false) {
        if (!msg || typeof msg.id !== "number") {
            return "";
        }
        return `/uniom/media/${msg.id}${download ? "?download=1" : ""}`;
    }

    makeStreamingAttachment(msg) {
        if (!msg || typeof msg.id !== "number") {
            return null;
        }
        const pm = msg.pendingMedia || {};
        const mime = pm.mime || msg.media_mime_type || "application/octet-stream";
        const isVideo = Boolean(pm.isVideo || msg.kind === "video" || mime.startsWith("video/"));
        const isImage = Boolean(pm.isImage || msg.kind === "photo" || mime.startsWith("image/"));
        const isVoice = Boolean(pm.isVoice || msg.kind === "voice");
        const isAudio = Boolean(pm.isAudio || msg.kind === "audio" || mime.startsWith("audio/"));
        return {
            id: `stream-${msg.id}`,
            name: pm.name || msg.media_file_name || (isVideo ? "video.mp4" : isImage ? "photo.jpg" : "media"),
            mimetype: mime,
            sizeLabel: pm.sizeLabel || "",
            isVideo,
            isImage,
            isVoice,
            isAudio,
            isStreaming: true,
            contentUrl: this.mediaStreamUrl(msg, false),
            downloadUrl: this.mediaStreamUrl(msg, true),
            poster: this.mediaThumbUrl(msg),
        };
    }

    openPendingMediaInLightbox(msg) {
        const att = this.makeStreamingAttachment(msg);
        if (!att) {
            return;
        }
        this.openLightbox(att, msg);
    }

    playPendingAudio(msg) {
        const att = this.makeStreamingAttachment(msg);
        if (!att) {
            return;
        }
        this.toggleVoice(att, msg);
    }

    onPendingAudioScrubStart(msg, ev) {
        const att = this.makeStreamingAttachment(msg);
        if (!att) {
            return;
        }
        this.onAudioScrubStart(att, ev);
    }

    openLightbox(attachment, message) {
        const items = [];
        const seen = new Set();
        const pushSource = (list) => {
            for (const row of list || []) {
                if (row.attachments && row.attachments.length) {
                    for (const att of row.attachments) {
                        if ((att.isImage || att.isVideo) && !seen.has(att.id)) {
                            seen.add(att.id);
                            items.push({ attachment: att, message: row });
                        }
                    }
                } else if (
                    row.pendingMedia &&
                    (row.pendingMedia.isImage || row.pendingMedia.isVideo) &&
                    typeof row.id === "number"
                ) {
                    const streamAtt = this.makeStreamingAttachment(row);
                    if (streamAtt && !seen.has(streamAtt.id)) {
                        seen.add(streamAtt.id);
                        items.push({ attachment: streamAtt, message: row });
                    }
                }
            }
        };
        if (this.state.profileOpen && this.state.profileTab === "media") {
            pushSource(this.state.profileServerItems && this.state.profileServerItems.media);
        }
        pushSource(this.state.messages);
        let index = items.findIndex((item) => item.attachment.id === attachment.id);
        if (index < 0) {
            items.unshift({ attachment, message });
            index = 0;
        }
        this.state.lightbox = {
            items,
            index,
            zoom: 1,
        };
        this.resetVideoPlayer(attachment && attachment.isVideo);
    }

    closeLightbox() {
        const video = this.lightboxVideoRef();
        if (video) {
            try {
                video.pause();
            } catch {
                // ignore
            }
        }
        if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        }
        window.clearTimeout(this._vpHideTimer);
        window.clearTimeout(this._vpPulseTimer);
        window.clearTimeout(this._vpSeekTimer);
        window.clearTimeout(this._vpClickTimer);
        this.state.lightbox = null;
    }

    stepLightbox(delta) {
        const lightbox = this.state.lightbox;
        if (!lightbox || !lightbox.items.length) {
            return;
        }
        const count = lightbox.items.length;
        lightbox.index = (lightbox.index + delta + count) % count;
        lightbox.zoom = 1;
        const nextItem = this.lightboxItem();
        this.resetVideoPlayer(Boolean(nextItem && nextItem.attachment && nextItem.attachment.isVideo));
    }

    resetVideoPlayer(isVideo = false) {
        window.clearTimeout(this._vpHideTimer);
        window.clearTimeout(this._vpPulseTimer);
        window.clearTimeout(this._vpSeekTimer);
        this._vpUserPaused = false;
        this.state.vp = {
            playing: false,
            loading: Boolean(isVideo),
            error: false,
            muted: Boolean(this.state.vp && this.state.vp.muted),
            volume: this.state.vp && typeof this.state.vp.volume === "number" ? this.state.vp.volume : 1,
            currentTime: 0,
            duration: 0,
            buffered: 0,
            rate: (this.state.vp && this.state.vp.rate) || 1,
            controlsVisible: true,
            pulseIcon: "",
            seekFlash: "",
            hoverTime: "",
            hoverPct: 0,
            fullscreen: Boolean(document.fullscreenElement),
            pipSupported: Boolean(document.pictureInPictureEnabled),
        };
        if (isVideo) {
            this.vpScheduleHideControls();
        }
    }

    vpScheduleHideControls() {
        window.clearTimeout(this._vpHideTimer);
        this.state.vp.controlsVisible = true;
        if (!this.state.vp.playing || this._vpScrubbing) {
            return;
        }
        this._vpHideTimer = window.setTimeout(() => {
            if (this.state.vp.playing && !this._vpScrubbing) {
                this.state.vp.controlsVisible = false;
            }
        }, 2600);
    }

    vpShowControls() {
        this.vpScheduleHideControls();
    }

    vpFlashPulse(icon) {
        this.state.vp.pulseIcon = icon;
        window.clearTimeout(this._vpPulseTimer);
        this._vpPulseTimer = window.setTimeout(() => {
            this.state.vp.pulseIcon = "";
        }, 480);
    }

    vpFlashSeek(text) {
        this.state.vp.seekFlash = text;
        window.clearTimeout(this._vpSeekTimer);
        this._vpSeekTimer = window.setTimeout(() => {
            this.state.vp.seekFlash = "";
        }, 620);
    }

    vpOnLoadStart() {
        this.state.vp.loading = true;
        this.state.vp.error = false;
    }

    vpOnWaiting() {
        this.state.vp.loading = true;
    }

    vpOnCanPlay(ev) {
        const video = ev && ev.target;
        this.state.vp.loading = false;
        this.state.vp.error = false;
        if (!video) {
            return;
        }
        if (!this._vpUserPaused && video.paused) {
            const p = video.play();
            if (p && typeof p.catch === "function") {
                p.catch(() => {
                    this.state.vp.playing = false;
                    this.state.vp.controlsVisible = true;
                });
            }
        }
    }

    vpOnPlaying() {
        this.state.vp.playing = true;
        this.state.vp.loading = false;
        this.state.vp.error = false;
        this.vpScheduleHideControls();
    }

    vpOnError() {
        this.state.vp.playing = false;
        this.state.vp.loading = false;
        this.state.vp.error = true;
        window.clearTimeout(this._vpHideTimer);
        this.state.vp.controlsVisible = true;
    }

    vpRetryVideo() {
        const video = this.lightboxVideoRef();
        if (!video) {
            return;
        }
        this._vpUserPaused = false;
        this.state.vp.error = false;
        this.state.vp.loading = true;
        try {
            video.load();
            const p = video.play();
            if (p && typeof p.catch === "function") {
                p.catch(() => {
                    this.state.vp.playing = false;
                });
            }
        } catch {
            this.state.vp.loading = false;
            this.state.vp.error = true;
        }
    }

    vpOnLoadedMetadata(ev) {
        const video = ev && ev.target;
        if (!video) {
            return;
        }
        const dur = Number(video.duration);
        if (Number.isFinite(dur) && dur > 0) {
            this.state.vp.duration = dur;
        }
        video.muted = Boolean(this.state.vp.muted);
        video.volume = Math.max(0, Math.min(1, Number(this.state.vp.volume ?? 1)));
        video.playbackRate = Number(this.state.vp.rate) || 1;
        this.state.vp.playing = !video.paused;
        this.state.vp.error = false;
        this.vpOnProgress(ev);
    }

    vpOnPlay() {
        this._vpUserPaused = false;
        this.state.vp.playing = true;
        this.state.vp.error = false;
        this.vpScheduleHideControls();
    }

    vpOnPause(ev) {
        const video = ev && ev.target;
        if (video && !video.ended) {
            this._vpUserPaused = true;
        }
        this.state.vp.playing = false;
        this.state.vp.loading = false;
        window.clearTimeout(this._vpHideTimer);
        this.state.vp.controlsVisible = true;
    }

    vpOnTimeUpdate(ev) {
        const video = ev && ev.target;
        if (!video || this._vpScrubbing) {
            return;
        }
        const cur = Number(video.currentTime);
        const dur = Number(video.duration);
        if (Number.isFinite(cur) && cur >= 0) {
            this.state.vp.currentTime = cur;
        }
        if (Number.isFinite(dur) && dur > 0) {
            this.state.vp.duration = dur;
        }
        this.vpOnProgress(ev);
    }

    vpOnProgress(ev) {
        const video = ev && ev.target;
        if (!video) {
            return;
        }
        const dur = Number(video.duration);
        if (!Number.isFinite(dur) || dur <= 0 || !video.buffered || !video.buffered.length) {
            return;
        }
        try {
            const end = video.buffered.end(video.buffered.length - 1);
            this.state.vp.buffered = Math.max(0, Math.min(100, (end / dur) * 100));
        } catch {
            // ignore buffered range error
        }
    }

    vpOnEnded() {
        this.state.vp.playing = false;
        this.state.vp.controlsVisible = true;
    }

    vpTogglePlay() {
        const video = this.lightboxVideoRef();
        if (!video) {
            return;
        }
        if (video.paused || video.ended) {
            const p = video.play();
            if (p && typeof p.catch === "function") {
                p.catch(() => {});
            }
            this.vpFlashPulse("play_arrow");
        } else {
            video.pause();
            this.vpFlashPulse("pause");
        }
        this.vpScheduleHideControls();
    }

    vpOnVideoClick() {
        // Defer single click slightly so double-click seek doesn't toggle play/pause
        window.clearTimeout(this._vpClickTimer);
        this._vpClickTimer = window.setTimeout(() => {
            this.vpTogglePlay();
        }, 180);
    }

    vpOnVideoDblClick(ev) {
        window.clearTimeout(this._vpClickTimer);
        const video = this.lightboxVideoRef();
        if (!video) {
            return;
        }
        const rect = video.getBoundingClientRect();
        const relX = (ev.clientX - rect.left) / Math.max(1, rect.width);
        if (relX < 0.35) {
            this.vpSeekBy(-10);
        } else if (relX > 0.65) {
            this.vpSeekBy(10);
        } else {
            this.vpToggleFullscreen();
        }
    }

    vpSeekBy(deltaSeconds) {
        const video = this.lightboxVideoRef();
        if (!video) {
            return;
        }
        const dur = Number(video.duration);
        if (!Number.isFinite(dur) || dur <= 0) {
            return;
        }
        const next = Math.max(0, Math.min(dur, (Number(video.currentTime) || 0) + deltaSeconds));
        try {
            video.currentTime = next;
            this.state.vp.currentTime = next;
        } catch {
            // ignore seek error
        }
        this.vpFlashSeek(deltaSeconds > 0 ? `+${deltaSeconds}s` : `${deltaSeconds}s`);
        this.vpScheduleHideControls();
    }

    vpScrubAtClientX(barEl, clientX) {
        const video = this.lightboxVideoRef();
        if (!barEl || !video) {
            return;
        }
        const dur = Number(video.duration) || Number(this.state.vp.duration);
        if (!Number.isFinite(dur) || dur <= 0) {
            return;
        }
        const rect = barEl.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        const nextTime = ratio * dur;
        this.state.vp.currentTime = nextTime;
        try {
            video.currentTime = nextTime;
        } catch {
            // ignore
        }
    }

    vpScrubStart(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        const barEl = ev.currentTarget;
        this._vpScrubbing = true;
        this._vpScrubEl = barEl;
        this.vpScrubAtClientX(barEl, ev.clientX);
        const onMove = (moveEv) => {
            if (this._vpScrubbing) {
                this.vpScrubAtClientX(barEl, moveEv.clientX);
            }
        };
        const onUp = () => {
            this._vpScrubbing = false;
            this._vpScrubEl = null;
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            this.vpScheduleHideControls();
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    }

    vpScrubHover(ev) {
        const barEl = ev.currentTarget;
        const dur = Number(this.state.vp.duration);
        if (!barEl || !Number.isFinite(dur) || dur <= 0) {
            return;
        }
        const rect = barEl.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        this.state.vp.hoverPct = Math.round(ratio * 1000) / 10;
        this.state.vp.hoverTime = this.formatMediaSeconds(ratio * dur);
    }

    vpScrubLeave() {
        this.state.vp.hoverTime = "";
    }

    vpToggleMute() {
        const video = this.lightboxVideoRef();
        const nextMuted = !this.state.vp.muted;
        this.state.vp.muted = nextMuted;
        if (video) {
            video.muted = nextMuted;
            if (!nextMuted && video.volume === 0) {
                video.volume = 0.7;
                this.state.vp.volume = 0.7;
            }
        }
        this.vpScheduleHideControls();
    }

    vpSetVolume(ev) {
        const val = Math.max(0, Math.min(1, Number(ev.target.value)));
        this.state.vp.volume = val;
        this.state.vp.muted = val === 0;
        const video = this.lightboxVideoRef();
        if (video) {
            video.volume = val;
            video.muted = val === 0;
        }
        this.vpScheduleHideControls();
    }

    vpCycleRate() {
        const idx = VIDEO_PLAYBACK_RATES.indexOf(this.state.vp.rate);
        const next = VIDEO_PLAYBACK_RATES[(idx + 1) % VIDEO_PLAYBACK_RATES.length];
        this.state.vp.rate = next;
        const video = this.lightboxVideoRef();
        if (video) {
            video.playbackRate = next;
        }
        this.vpScheduleHideControls();
    }

    async vpTogglePip() {
        const video = this.lightboxVideoRef();
        if (!video || !document.pictureInPictureEnabled) {
            return;
        }
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else {
                await video.requestPictureInPicture();
            }
        } catch {
            // PiP blocked by browser policy
        }
    }

    async vpToggleFullscreen() {
        const host = this.lightboxVpShellRef() || this.lightboxStageRef() || this.lightboxVideoRef();
        if (!host) {
            return;
        }
        try {
            if (document.fullscreenElement) {
                await document.exitFullscreen();
            } else if (host.requestFullscreen) {
                await host.requestFullscreen();
            }
        } catch {
            // fullscreen blocked
        }
    }

    vpPlayedPercent() {
        const dur = Number(this.state.vp.duration);
        if (!Number.isFinite(dur) || dur <= 0) {
            return 0;
        }
        return Math.max(0, Math.min(100, (Number(this.state.vp.currentTime || 0) / dur) * 100));
    }

    vpTimeLabel() {
        const cur = this.formatMediaSeconds(this.state.vp.currentTime || 0);
        const dur = this.formatMediaSeconds(this.state.vp.duration || 0);
        return `${cur} / ${dur}`;
    }

    zoomLightbox(delta) {
        const lightbox = this.state.lightbox;
        if (!lightbox) {
            return;
        }
        if (delta === 0) {
            lightbox.zoom = 1;
        } else {
            lightbox.zoom = Math.max(0.5, Math.min(3, Math.round(((lightbox.zoom || 1) + delta) * 4) / 4));
        }
    }

    toggleLightboxZoom() {
        const lightbox = this.state.lightbox;
        if (!lightbox) {
            return;
        }
        lightbox.zoom = (lightbox.zoom || 1) > 1 ? 1 : 2;
    }

    forwardFromLightbox() {
        const item = this.lightboxItem();
        if (!item || !item.message) {
            return;
        }
        this.closeLightbox();
        this.state.forward = {
            message: item.message,
            messages: [item.message],
            busy: false,
            query: "",
            selected: [],
        };
    }

    lightboxItem() {
        const lightbox = this.state.lightbox;
        if (!lightbox || !lightbox.items.length) {
            return null;
        }
        return lightbox.items[lightbox.index] || null;
    }

    // ------------------------------------------------------------------
    // Entity & Markdown rendering (Telegram / Splus / Bale rich text)
    // ------------------------------------------------------------------
    parseInlineMarkdownToEntities(raw) {
        if (!raw || typeof raw !== "string") {
            return null;
        }
        // Fast bail-out if no markdown syntax characters exist
        if (!/[*_~`[|>\\]/.test(raw)) {
            return null;
        }
        const safeUrl = (u) => this.safeEntityUrl(u);
        const isAsciiWord = (ch) => !!ch && /[A-Za-z0-9]/.test(ch);

        // Parse inline markdown (links, inline code, bold, italic, underline, strike, spoiler)
        const parseInline = (src, baseOffset) => {
            let out = "";
            const ents = [];
            let i = 0;
            const n = src.length;

            const findClosing = (marker, fromIdx, allowNewline = false) => {
                const mLen = marker.length;
                let j = fromIdx;
                while (j <= n - mLen) {
                    const ch = src[j];
                    if (ch === "\\") {
                        j += 2;
                        continue;
                    }
                    if (!allowNewline && ch === "\n") {
                        return -1;
                    }
                    if (allowNewline && ch === "\n" && src[j + 1] === "\n") {
                        return -1;
                    }
                    if (src.slice(j, j + mLen) === marker) {
                        // Closing marker must not be preceded by whitespace
                        if (j > fromIdx && !/\s/.test(src[j - 1])) {
                            return j;
                        }
                    }
                    j += 1;
                }
                return -1;
            };

            while (i < n) {
                const ch = src[i];

                // 1. Backslash escape
                if (ch === "\\" && i + 1 < n && /[*_~`[\]()|>\\]/.test(src[i + 1])) {
                    out += src[i + 1];
                    i += 2;
                    continue;
                }

                // 2. Inline code: `...`
                if (ch === "`" && src[i + 1] !== "`") {
                    const close = src.indexOf("`", i + 1);
                    if (close > i + 1 && !src.slice(i + 1, close).includes("\n")) {
                        const codeText = src.slice(i + 1, close);
                        const startOff = baseOffset + out.length;
                        out += codeText;
                        ents.push({ type: "code", offset: startOff, length: codeText.length });
                        i = close + 1;
                        continue;
                    }
                }

                // 3. Markdown link: [label](url)
                if (ch === "[") {
                    let closeBracket = -1;
                    let depth = 1;
                    for (let j = i + 1; j < n; j += 1) {
                        if (src[j] === "\\") {
                            j += 1;
                            continue;
                        }
                        if (src[j] === "\n") {
                            break;
                        }
                        if (src[j] === "[") {
                            depth += 1;
                        } else if (src[j] === "]") {
                            depth -= 1;
                            if (depth === 0) {
                                closeBracket = j;
                                break;
                            }
                        }
                    }
                    if (closeBracket > i + 1 && src[closeBracket + 1] === "(") {
                        let closeParen = -1;
                        let pDepth = 1;
                        for (let j = closeBracket + 2; j < n; j += 1) {
                            if (src[j] === "\n" || /\s/.test(src[j])) {
                                break;
                            }
                            if (src[j] === "(") {
                                pDepth += 1;
                            } else if (src[j] === ")") {
                                pDepth -= 1;
                                if (pDepth === 0) {
                                    closeParen = j;
                                    break;
                                }
                            }
                        }
                        if (closeParen > closeBracket + 2) {
                            const rawUrl = src.slice(closeBracket + 2, closeParen).trim();
                            const validUrl = safeUrl(rawUrl);
                            if (validUrl) {
                                const labelRaw = src.slice(i + 1, closeBracket);
                                const startOff = baseOffset + out.length;
                                const inner = parseInline(labelRaw, startOff);
                                if (inner.text) {
                                    out += inner.text;
                                    ents.push(...inner.entities);
                                    ents.push({
                                        type: "text_link",
                                        offset: startOff,
                                        length: inner.text.length,
                                        url: validUrl,
                                    });
                                    i = closeParen + 1;
                                    continue;
                                }
                            }
                        }
                    }
                }

                // 4. Two-character delimiters: ||spoiler||, **bold**, __underline__, ~~strike~~
                const two = src.slice(i, i + 2);
                const twoMap = {
                    "||": "spoiler",
                    "**": "bold",
                    "__": "underline",
                    "~~": "strikethrough",
                };
                if (twoMap[two] && i + 2 < n && !/\s/.test(src[i + 2])) {
                    const close = findClosing(two, i + 2, true);
                    if (close > i + 2) {
                        const startOff = baseOffset + out.length;
                        const inner = parseInline(src.slice(i + 2, close), startOff);
                        if (inner.text) {
                            out += inner.text;
                            ents.push(...inner.entities);
                            ents.push({
                                type: twoMap[two],
                                offset: startOff,
                                length: inner.text.length,
                            });
                            i = close + 2;
                            continue;
                        }
                    }
                }

                // 5. Single-char *bold* (Telegram Markdown v1 / Bale / WhatsApp) & ~strike~
                if ((ch === "*" || ch === "~") && src[i + 1] !== ch && i + 1 < n && !/\s/.test(src[i + 1])) {
                    const prevCh = i > 0 ? src[i - 1] : "";
                    const close = findClosing(ch, i + 1, false);
                    if (close > i + 1) {
                        const afterClose = close + 1 < n ? src[close + 1] : "";
                        // Avoid math like 2*3*4 where alphanumeric chars touch both sides
                        if (!(isAsciiWord(prevCh) && isAsciiWord(afterClose))) {
                            const startOff = baseOffset + out.length;
                            const inner = parseInline(src.slice(i + 1, close), startOff);
                            if (inner.text) {
                                out += inner.text;
                                ents.push(...inner.entities);
                                ents.push({
                                    type: ch === "*" ? "bold" : "strikethrough",
                                    offset: startOff,
                                    length: inner.text.length,
                                });
                                i = close + 1;
                                continue;
                            }
                        }
                    }
                }

                // 6. Single-char _italic_ (never trigger inside snake_case_identifiers)
                if (ch === "_" && src[i + 1] !== "_" && i + 1 < n && !/\s/.test(src[i + 1])) {
                    const prevCh = i > 0 ? src[i - 1] : "";
                    if (!isAsciiWord(prevCh) && prevCh !== "_") {
                        let searchFrom = i + 1;
                        let close = -1;
                        while (searchFrom < n) {
                            const cand = findClosing("_", searchFrom, false);
                            if (cand < 0) {
                                break;
                            }
                            const afterClose = cand + 1 < n ? src[cand + 1] : "";
                            if (!isAsciiWord(afterClose) && afterClose !== "_") {
                                close = cand;
                                break;
                            }
                            searchFrom = cand + 1;
                        }
                        if (close > i + 1) {
                            const startOff = baseOffset + out.length;
                            const inner = parseInline(src.slice(i + 1, close), startOff);
                            if (inner.text) {
                                out += inner.text;
                                ents.push(...inner.entities);
                                ents.push({
                                    type: "italic",
                                    offset: startOff,
                                    length: inner.text.length,
                                });
                                i = close + 1;
                                continue;
                            }
                        }
                    }
                }

                out += ch;
                i += 1;
            }
            return { text: out, entities: ents };
        };

        // Block-level pass: fenced ```code``` blocks and > blockquotes
        const lines = raw.split("\n");
        let outText = "";
        const allEntities = [];
        let li = 0;

        const appendLineSep = () => {
            if (outText.length > 0) {
                outText += "\n";
            }
        };

        while (li < lines.length) {
            const line = lines[li];
            const fenceMatch = line.match(/^```([a-zA-Z0-9_+#.-]*)\s*$/);
            if (fenceMatch) {
                let endFence = -1;
                for (let j = li + 1; j < lines.length; j += 1) {
                    if (/^```\s*$/.test(lines[j])) {
                        endFence = j;
                        break;
                    }
                }
                if (endFence > li) {
                    appendLineSep();
                    const codeBody = lines.slice(li + 1, endFence).join("\n");
                    const startOff = outText.length;
                    outText += codeBody;
                    if (codeBody.length > 0) {
                        allEntities.push({
                            type: "pre",
                            offset: startOff,
                            length: codeBody.length,
                            language: fenceMatch[1] || "",
                        });
                    }
                    li = endFence + 1;
                    continue;
                }
            }

            // Consecutive > quote lines
            if (/^>\s?/.test(line)) {
                const quoteLines = [];
                let expandable = false;
                while (li < lines.length && /^>\s?/.test(lines[li])) {
                    if (lines[li].startsWith(">>")) {
                        expandable = true;
                        quoteLines.push(lines[li].replace(/^>>\s?/, ""));
                    } else {
                        quoteLines.push(lines[li].replace(/^>\s?/, ""));
                    }
                    li += 1;
                }
                appendLineSep();
                const startOff = outText.length;
                const parsedQuote = parseInline(quoteLines.join("\n"), startOff);
                outText += parsedQuote.text;
                allEntities.push(...parsedQuote.entities);
                if (parsedQuote.text.length > 0) {
                    allEntities.push({
                        type: expandable ? "expandable_blockquote" : "blockquote",
                        offset: startOff,
                        length: parsedQuote.text.length,
                    });
                }
                continue;
            }

            appendLineSep();
            const startOff = outText.length;
            const parsedLine = parseInline(line, startOff);
            outText += parsedLine.text;
            allEntities.push(...parsedLine.entities);
            li += 1;
        }

        if (!allEntities.length) {
            return null;
        }
        return { text: outText, entities: allEntities };
    }

    parseTelegramHtmlToEntities(raw) {
        if (!raw || typeof raw !== "string" || !raw.includes("<")) {
            return null;
        }
        if (typeof DOMParser === "undefined") {
            return null;
        }
        let doc;
        try {
            doc = new DOMParser().parseFromString(raw, "text/html");
        } catch {
            return null;
        }
        if (!doc || !doc.body) {
            return null;
        }
        let out = "";
        const entities = [];
        const walk = (node) => {
            if (!node) {
                return;
            }
            if (node.nodeType === 3) {
                out += node.nodeValue || "";
                return;
            }
            if (node.nodeType !== 1) {
                return;
            }
            const tag = (node.tagName || "").toLowerCase();
            if (tag === "br") {
                out += "\n";
                return;
            }
            const start = out.length;
            for (const child of node.childNodes) {
                walk(child);
            }
            const length = out.length - start;
            if (length <= 0) {
                return;
            }
            if (tag === "b" || tag === "strong") {
                entities.push({ type: "bold", offset: start, length });
            } else if (tag === "i" || tag === "em") {
                entities.push({ type: "italic", offset: start, length });
            } else if (tag === "u" || tag === "ins") {
                entities.push({ type: "underline", offset: start, length });
            } else if (tag === "s" || tag === "strike" || tag === "del") {
                entities.push({ type: "strikethrough", offset: start, length });
            } else if (tag === "code") {
                const parentTag = (node.parentElement && node.parentElement.tagName || "").toLowerCase();
                if (parentTag !== "pre") {
                    entities.push({ type: "code", offset: start, length });
                }
            } else if (tag === "pre") {
                const codeChild = node.querySelector && node.querySelector("code");
                const cls = (codeChild && codeChild.className) || "";
                const langMatch = cls.match(/language-([a-zA-Z0-9_+#.-]+)/);
                entities.push({
                    type: "pre",
                    offset: start,
                    length,
                    language: langMatch ? langMatch[1] : "",
                });
            } else if (tag === "blockquote") {
                const expandable = node.hasAttribute && node.hasAttribute("expandable");
                entities.push({
                    type: expandable ? "expandable_blockquote" : "blockquote",
                    offset: start,
                    length,
                });
            } else if (
                tag === "tg-spoiler" ||
                (tag === "span" && (node.className || "").includes("tg-spoiler"))
            ) {
                entities.push({ type: "spoiler", offset: start, length });
            } else if (tag === "a") {
                const href = this.safeEntityUrl(node.getAttribute("href") || "");
                if (href) {
                    entities.push({ type: "text_link", offset: start, length, url: href });
                }
            }
        };
        walk(doc.body);
        if (!entities.length) {
            return null;
        }
        return { text: out, entities };
    }

    stripMarkdownForPreview(text) {
        if (!text || typeof text !== "string") {
            return text || "";
        }
        let result = text;
        // Strip Telegram HTML tags if present in preview
        if (/<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a|blockquote|tg-spoiler)\b/i.test(result)) {
            const parsedHtml = this.parseTelegramHtmlToEntities(result);
            if (parsedHtml && parsedHtml.text) {
                result = parsedHtml.text;
            }
        }
        const parsed = this.parseInlineMarkdownToEntities(result);
        if (parsed && parsed.text) {
            result = parsed.text;
        }
        // Clean truncated previews where closing marker or link URL was cut off at ~60 chars
        result = result
            .replace(/\[([^\]\n]{1,80})\]\((?:https?:\/\/|tg:\/\/|mailto:|tel:)[^\s)]*$/i, "$1")
            .replace(/^(\*\*|\*|__|~~|~|\|\||`)(?=\S)/, "")
            .replace(/(\*\*|\*|__|~~|~|\|\||`)$/, "");
        return result;
    }

    groupRichTokens(flatTokens) {
        if (!flatTokens || !flatTokens.length) {
            return flatTokens;
        }
        const grouped = [];
        let i = 0;
        while (i < flatTokens.length) {
            const tok = flatTokens[i];
            if (tok.preId !== undefined && tok.preId !== null) {
                const pid = tok.preId;
                const lang = tok.language || "";
                let codeText = "";
                while (i < flatTokens.length && flatTokens[i].preId === pid) {
                    codeText += flatTokens[i].text;
                    i += 1;
                }
                grouped.push({
                    block: "pre",
                    language: lang,
                    text: codeText,
                    kind: "pre",
                    kinds: ["pre"],
                    url: "",
                });
                // Consume a single separating newline immediately after a block element
                if (i < flatTokens.length && !flatTokens[i].block && flatTokens[i].text === "\n") {
                    i += 1;
                } else if (i < flatTokens.length && !flatTokens[i].block && flatTokens[i].text.startsWith("\n")) {
                    flatTokens[i] = { ...flatTokens[i], text: flatTokens[i].text.slice(1) };
                }
                continue;
            }
            if (tok.quoteId !== undefined && tok.quoteId !== null) {
                const qid = tok.quoteId;
                const expandable = Boolean(tok.quoteExpandable);
                const children = [];
                while (i < flatTokens.length && flatTokens[i].quoteId === qid) {
                    const child = flatTokens[i];
                    const cleanKinds = (child.kinds || []).filter(
                        (k) => k !== "blockquote" && k !== "expandable_blockquote"
                    );
                    const cleanKind =
                        child.kind === "blockquote" || child.kind === "expandable_blockquote"
                            ? cleanKinds[0] || ""
                            : child.kind;
                    children.push({
                        ...child,
                        kind: cleanKind,
                        kinds: cleanKinds,
                    });
                    i += 1;
                }
                grouped.push({
                    block: "blockquote",
                    expandable,
                    children,
                    text: "",
                    kind: expandable ? "expandable_blockquote" : "blockquote",
                    kinds: [expandable ? "expandable_blockquote" : "blockquote"],
                    url: "",
                });
                if (i < flatTokens.length && !flatTokens[i].block && flatTokens[i].text === "\n") {
                    i += 1;
                } else if (i < flatTokens.length && !flatTokens[i].block && flatTokens[i].text.startsWith("\n")) {
                    flatTokens[i] = { ...flatTokens[i], text: flatTokens[i].text.slice(1) };
                }
                continue;
            }
            grouped.push(tok);
            i += 1;
        }
        return grouped;
    }

    messageTokens(message) {
        let entities = null;
        try {
            entities = message.entities_json ? JSON.parse(message.entities_json) : null;
        } catch {
            entities = null;
        }
        let body = message.body || "";
        if (!body) {
            return null;
        }
        // Platform-agnostic formatting fallback:
        // 1. HTML templates/messages (parse_mode === 'HTML') when no entities_json exists.
        // 2. Inline Telegram/Bale/WhatsApp Markdown (*bold*, [Label](url), `code`, etc.)
        //    whenever no explicit formatting entities were supplied by the gateway.
        const richFormattingTypes = new Set([
            "bold",
            "italic",
            "underline",
            "strikethrough",
            "code",
            "pre",
            "spoiler",
            "blockquote",
            "expandable_blockquote",
            "text_link",
        ]);
        const hasExplicitFormatting =
            Array.isArray(entities) &&
            entities.some((e) => e && richFormattingTypes.has(e.type));

        if (!hasExplicitFormatting) {
            let parsedFromHtml = false;
            if (
                (!Array.isArray(entities) || !entities.length) &&
                message.parse_mode === "HTML" &&
                body.includes("<")
            ) {
                const htmlParsed = this.parseTelegramHtmlToEntities(body);
                if (htmlParsed) {
                    body = htmlParsed.text;
                    entities = htmlParsed.entities;
                    parsedFromHtml = true;
                }
            }
            if (!parsedFromHtml) {
                const md = this.parseInlineMarkdownToEntities(body);
                if (md) {
                    body = md.text;
                    entities = md.entities;
                } else if (!Array.isArray(entities) || !entities.length) {
                    return this.autoLinkifyText(body);
                }
            }
        }
        // Interval-splitting supports nested/overlapping Telegram entities (e.g. bold + text_link)
        const valid = entities
            .filter(
                (entity) =>
                    entity &&
                    Number.isInteger(entity.offset) &&
                    Number.isInteger(entity.length) &&
                    entity.length > 0
            )
            .map((entity, idx) => ({
                idx,
                start: Math.max(0, Math.min(entity.offset, body.length)),
                end: Math.max(0, Math.min(entity.offset + entity.length, body.length)),
                type: entity.type || "",
                url: entity.url || "",
                language: entity.language || "",
                user: entity.user || null,
            }))
            .filter((entity) => entity.end > entity.start);
        if (!valid.length) {
            return this.autoLinkifyText(body);
        }
        const pointSet = new Set([0, body.length]);
        for (const entity of valid) {
            pointSet.add(entity.start);
            pointSet.add(entity.end);
        }
        const points = [...pointSet].sort((a, b) => a - b);
        const flatTokens = [];
        for (let i = 0; i < points.length - 1; i += 1) {
            const start = points[i];
            const end = points[i + 1];
            if (end <= start) {
                continue;
            }
            const text = body.slice(start, end);
            const active = valid.filter((e) => e.start <= start && e.end >= end);
            if (!active.length) {
                flatTokens.push(
                    ...(this.autoLinkifyText(text) || [{ block: "", text, kind: "", kinds: [], url: "" }])
                );
                continue;
            }
            const kinds = [...new Set(active.map((e) => e.type).filter(Boolean))];
            let url = "";
            let primaryKind = kinds[0] || "";
            let preId = null;
            let language = "";
            let quoteId = null;
            let quoteExpandable = false;
            let mentionUsername = "";

            for (const e of active) {
                if (e.type === "pre") {
                    preId = e.idx;
                    language = e.language || language;
                    primaryKind = "pre";
                } else if (e.type === "blockquote" || e.type === "expandable_blockquote") {
                    quoteId = e.idx;
                    if (e.type === "expandable_blockquote") {
                        quoteExpandable = true;
                    }
                }
            }
            for (const e of active) {
                if (e.type === "text_link" && e.url) {
                    url = this.safeEntityUrl(e.url);
                    primaryKind = "text_link";
                } else if (e.type === "url" && !url) {
                    const rawUrl = body.slice(e.start, e.end).trim();
                    url = this.safeEntityUrl(/^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`);
                    primaryKind = "url";
                } else if (e.type === "email" && !url) {
                    url = `mailto:${body.slice(e.start, e.end).trim()}`;
                    primaryKind = "email";
                } else if (e.type === "phone_number" && !url) {
                    url = `tel:${body.slice(e.start, e.end).replace(/[^\d+]/g, "")}`;
                    primaryKind = "phone_number";
                } else if (e.type === "text_mention" && e.user && e.user.username) {
                    mentionUsername = e.user.username;
                    primaryKind = "mention";
                } else if (
                    ["mention", "hashtag", "cashtag", "bot_command", "spoiler", "code", "pre"].includes(
                        e.type
                    ) &&
                    !url
                ) {
                    primaryKind = e.type;
                }
            }

            // If this span is purely stylistic (bold/italic/underline/strike/blockquote/spoiler)
            // without an explicit link/code/mention entity, auto-linkify URLs, @mentions, #hashtags inside it!
            const hasExplicitInteractive =
                Boolean(url) ||
                kinds.some((k) =>
                    ["code", "pre", "mention", "text_mention", "hashtag", "cashtag", "bot_command"].includes(k)
                );
            if (!hasExplicitInteractive) {
                const subTokens = this.autoLinkifyText(text);
                if (subTokens && subTokens.length) {
                    for (const sub of subTokens) {
                        const mergedKinds = [...new Set([...kinds, ...(sub.kind ? [sub.kind] : [])])];
                        let subPrimary = sub.kind || primaryKind;
                        if (kinds.includes("spoiler") && !sub.url) {
                            subPrimary = "spoiler";
                        }
                        flatTokens.push({
                            block: "",
                            text: sub.text,
                            kind: subPrimary,
                            kinds: mergedKinds,
                            url: sub.url || "",
                            preId,
                            language,
                            quoteId,
                            quoteExpandable,
                        });
                    }
                    continue;
                }
            }

            flatTokens.push({
                block: "",
                text,
                kind: primaryKind,
                kinds,
                url,
                preId,
                language,
                quoteId,
                quoteExpandable,
                mentionUsername,
            });
        }
        const grouped = this.groupRichTokens(flatTokens);
        return grouped && grouped.length ? grouped : null;
    }

    autoLinkifyText(text) {
        if (!text) {
            return null;
        }
        // Match URLs, case-insensitive bare domains (Rubika.ir/..., t.me/..., www....), emails,
        // phone numbers, @mentions, #hashtags, /bot_commands (platform-agnostic)
        const regex =
            /(https?:\/\/[^\s<>"']+|mailto:[^\s<>"']+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|(?<![\w/.@])(?:www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|(?:[a-z0-9-]+\.)+(?:ir|com|org|net|io|ai|me|co|app|dev)\/)[^\s<>"']*|(?<![\w@])@[a-zA-Z][a-zA-Z0-9_]{2,}|(?<![\w#])#[\p{L}\p{N}_]+|(?<![\w/])\/[a-zA-Z][a-zA-Z0-9_]{1,31}(?:@[a-zA-Z0-9_]+)?|(?<![\d+])\+\d{8,15}(?!\d))/giu;
        const tokens = [];
        let lastIndex = 0;
        let match;
        while ((match = regex.exec(text)) !== null) {
            const start = match.index;
            if (start > lastIndex) {
                tokens.push({ block: "", text: text.slice(lastIndex, start), kind: "", kinds: [], url: "" });
            }
            const raw = match[0];
            if (/^https?:\/\//i.test(raw)) {
                const trimmed = raw.replace(/[.,;:!?)]+$/, "");
                const trail = raw.slice(trimmed.length);
                tokens.push({
                    block: "",
                    text: trimmed,
                    kind: "url",
                    kinds: ["url"],
                    url: this.safeEntityUrl(trimmed),
                });
                if (trail) {
                    tokens.push({ block: "", text: trail, kind: "", kinds: [], url: "" });
                }
            } else if (raw.startsWith("mailto:")) {
                tokens.push({ block: "", text: raw, kind: "email", kinds: ["email"], url: raw });
            } else if (raw.includes("@") && !raw.startsWith("@") && !raw.startsWith("/")) {
                tokens.push({ block: "", text: raw, kind: "email", kinds: ["email"], url: `mailto:${raw}` });
            } else if (raw.startsWith("@")) {
                tokens.push({ block: "", text: raw, kind: "mention", kinds: ["mention"], url: "" });
            } else if (raw.startsWith("#")) {
                tokens.push({ block: "", text: raw, kind: "hashtag", kinds: ["hashtag"], url: "" });
            } else if (raw.startsWith("/")) {
                tokens.push({ block: "", text: raw, kind: "bot_command", kinds: ["bot_command"], url: "" });
            } else if (raw.startsWith("+")) {
                tokens.push({
                    block: "",
                    text: raw,
                    kind: "phone_number",
                    kinds: ["phone_number"],
                    url: `tel:${raw.replace(/[^\d+]/g, "")}`,
                });
            } else if (/^(?:www\.|[a-z0-9-]+\.)/i.test(raw)) {
                const trimmed = raw.replace(/[.,;:!?)]+$/, "");
                const trail = raw.slice(trimmed.length);
                tokens.push({
                    block: "",
                    text: trimmed,
                    kind: "url",
                    kinds: ["url"],
                    url: this.safeEntityUrl(`https://${trimmed}`),
                });
                if (trail) {
                    tokens.push({ block: "", text: trail, kind: "", kinds: [], url: "" });
                }
            } else {
                tokens.push({ block: "", text: raw, kind: "", kinds: [], url: "" });
            }
            lastIndex = start + raw.length;
        }
        if (!tokens.length) {
            return null;
        }
        if (lastIndex < text.length) {
            tokens.push({ block: "", text: text.slice(lastIndex), kind: "", kinds: [], url: "" });
        }
        return tokens;
    }

    async copyCodeText(text) {
        const value = String(text || "");
        if (!value) {
            return;
        }
        try {
            await navigator.clipboard.writeText(value);
        } catch {
            const area = document.createElement("textarea");
            area.value = value;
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
        this.notificationService.add(this.labels.copiedToClipboard, { type: "info" });
    }

    toggleExpandableQuote(ev) {
        const quote = ev.currentTarget && ev.currentTarget.closest(".o_uniom_entity_quote");
        if (quote) {
            quote.classList.toggle("o_expanded");
        }
    }

    onBotCommandClick(token) {
        const cmd = (token && token.text) || "";
        if (!cmd || !this.composerRef()) {
            return;
        }
        this.composerRef().value = cmd + " ";
        this.state.hasComposerText = true;
        this.focusComposer();
    }

    toggleSpoiler(ev) {
        ev.currentTarget.classList.toggle("o_revealed");
    }

    onRichLinkClick(ev, token) {
        if (token && token.kinds && token.kinds.includes("spoiler")) {
            const el = ev.currentTarget;
            if (el && !el.classList.contains("o_revealed")) {
                ev.preventDefault();
                ev.stopPropagation();
                el.classList.add("o_revealed");
            }
        }
    }

    isServiceMessage(msg) {
        if (!msg) {
            return false;
        }
        if (msg.message_kind === "service") {
            return true;
        }
        const text = (msg.body || "").trim();
        if (!text || (msg.attachments && msg.attachments.length)) {
            return false;
        }
        return SERVICE_TEXT_PATTERNS.some((pattern) => pattern.test(text));
    }

    safeEntityUrl(url) {
        if (!url) {
            return "";
        }
        const text = String(url);
        return /^(https?:|tg:|mailto:|tel:)/i.test(text) ? text : "";
    }

    async openMention(token) {
        const username = String(
            (token && (token.mentionUsername || token.text)) || ""
        )
            .replace(/^@/, "")
            .trim();
        if (!username) {
            return;
        }
        const chat = this.state.activeChat;
        const connectionId = chat && (Array.isArray(chat.connection_id) ? chat.connection_id[0] : chat.connection_id);
        try {
            const res = await this.silentOrm.call(
                "uniom.chat",
                "action_resolve_username",
                [],
                {
                    connection_id: connectionId || false,
                    username,
                }
            );
            if (res && res.chat_id) {
                if (res.chat_id === this.state.activeId) {
                    if (this.state.activeChat && !this.state.activeChat.messenger_username) {
                        this.state.activeChat = {
                            ...this.state.activeChat,
                            messenger_username: username,
                        };
                    }
                    await this.openProfile();
                } else {
                    if (res.created) {
                        await this.refreshSidebar(true);
                    }
                    await this.openChatById(res.chat_id);
                }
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

    tokenClass(kindOrToken) {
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
        if (kindOrToken && typeof kindOrToken === "object") {
            const list = (kindOrToken.kinds && kindOrToken.kinds.length)
                ? kindOrToken.kinds
                : [kindOrToken.kind];
            return list.map((k) => map[k] || "").filter(Boolean).join(" ");
        }
        return map[kindOrToken] || "";
    }

    // ------------------------------------------------------------------
    // Sidebar interactions & Splus Global LeftSearch
    // ------------------------------------------------------------------
    onSearchFocus() {
        if (this.state.contactsMode) {
            return;
        }
        if (!this.state.globalSearchOpen && this.chatListRef()) {
            UNIOM_STORE.mainSidebarScrollTop = this.chatListRef().scrollTop || 0;
        }
        this.state.globalSearchOpen = true;
        this.runGlobalSearch();
    }

    closeGlobalSearch() {
        this._pendingSidebarScrollRestore = UNIOM_STORE.mainSidebarScrollTop || 0;
        this.state.globalSearchOpen = false;
        this.state.search = "";
        this.state.globalSearchItems = [];
        this.state.globalSearchTab = "chats";
        if (this.searchInputRef()) {
            this.searchInputRef().value = "";
            this.searchInputRef().blur();
        }
    }

    clearSidebarSearch() {
        this.state.search = "";
        this.state.globalSearchItems = [];
        if (this.searchInputRef()) {
            this.searchInputRef().value = "";
            this.searchInputRef().focus();
        }
        if (this.state.globalSearchOpen) {
            this.runGlobalSearch();
        }
    }

    get globalSearchTabs() {
        return [
            { key: "chats", label: this.labels.chatsTab },
            { key: "messages", label: this.labels.messagesTab },
            { key: "media", label: this.labels.media },
            { key: "files", label: this.labels.files },
            { key: "links", label: this.labels.links },
        ];
    }

    setGlobalSearchTab(tab) {
        this.state.globalSearchTab = tab;
        this.runGlobalSearch();
    }

    async runGlobalSearch() {
        const tab = this.state.globalSearchTab || "chats";
        const query = (this.state.search || "").trim();
        const cacheKey = `${query}::${tab}::${this.state.connectionId || 0}`;
        // Instant local matches for empty or chat-only queries (0 skeletons, 0ms!)
        if (tab === "chats" && !query) {
            const localChats = (this.state.allChatsSnapshot || this.state.chats || []).slice(0, 40);
            this.state.globalSearchItems = localChats;
            this.state.globalSearchLoading = false;
            return;
        }
        const cached = this._globalSearchCache.get(cacheKey);
        if (cached && Date.now() - cached.at < 60 * 1000) {
            this.state.globalSearchItems = cached.items;
            this.state.globalSearchLoading = false;
            return;
        }
        this.state.globalSearchLoading = true;
        try {
            const res = await this.silentOrm.call("uniom.chat", "search_global", [], {
                query,
                tab,
                connection_id: this.state.connectionId || false,
                limit: 40,
            });
            const items = (res && res.items) || [];
            if (this._globalSearchCache.size >= GLOBAL_SEARCH_CACHE_MAX) {
                const oldest = this._globalSearchCache.keys().next().value;
                this._globalSearchCache.delete(oldest);
            }
            this._globalSearchCache.set(cacheKey, { items, at: Date.now() });
            if (!this._destroyed && this.state.globalSearchTab === tab && (this.state.search || "").trim() === query) {
                this.state.globalSearchItems = items;
            }
        } catch {
            if (!this._destroyed) {
                this.state.globalSearchItems = [];
            }
        } finally {
            this.state.globalSearchLoading = false;
        }
    }

    async openGlobalSearchItem(item) {
        if (!item) {
            return;
        }
        if (this.state.globalSearchTab === "chats") {
            await this.openChatById(item.id);
            return;
        }
        const chatId = Array.isArray(item.chat_session_id)
            ? item.chat_session_id[0]
            : (item.chat && item.chat.id);
        if (chatId) {
            await this.openChatById(chatId, item.id);
        }
    }

    highlightParts(text, query) {
        const src = String(text || "");
        const q = String(query || "").trim();
        if (!q || !src) {
            return [{ text: src, match: false }];
        }
        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(${escaped})`, "gi");
        const parts = src.split(re);
        const lowerQ = q.toLowerCase();
        return parts
            .filter((p) => p.length > 0)
            .map((p) => ({ text: p, match: p.toLowerCase() === lowerQ }));
    }

    onSearchInput(ev) {
        this.state.search = ev.target.value;
        if (this.state.contactsMode) {
            return;
        }
        this.clearTimer("search");
        this._timers.search = window.setTimeout(() => {
            if (this.state.globalSearchOpen) {
                this.runGlobalSearch();
            } else {
                this.refreshSidebar();
            }
        }, SEARCH_DEBOUNCE_MS);
    }

    get filteredContacts() {
        const list = this.state.contacts || [];
        const q = (this.state.search || "").trim().toLowerCase();
        if (!q) {
            return list;
        }
        return list.filter((contact) => {
            const hay = [
                contact.name,
                contact.username,
                contact.phone,
                contact.connection_name,
            ]
                .filter(Boolean)
                .join(" ")
                .toLowerCase();
            return hay.includes(q);
        });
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
            { key: "chats", icon: "forum", label: this.labels.conversations, active: !this.state.contactsMode && !this.state.settingsOpen },
            { key: "contacts", icon: "person", label: this.labels.contacts, active: this.state.contactsMode && !this.state.settingsOpen },
            { key: "account", icon: "settings", label: this.labels.settings, active: this.state.settingsOpen },
        ];
    }

    get allVisibleChats() {
        let base = this.state.archivedOpen
            ? (this.state.archivedChatsList || [])
            : (this.state.chats || []).filter((chat) => !chat.is_archived);
        if (this.state.connectionId) {
            base = base.filter((chat) => {
                const cid = Array.isArray(chat.connection_id) ? chat.connection_id[0] : chat.connection_id;
                return Number(cid) === Number(this.state.connectionId);
            });
        }
        if (!this.state.archivedOpen) {
            const f = this.state.filter || "all";
            if (f === "private") {
                base = base.filter((c) => c.chat_type === "private");
            } else if (f === "group") {
                base = base.filter((c) => c.chat_type === "group" || c.chat_type === "supergroup");
            } else if (f === "channel") {
                base = base.filter((c) => c.chat_type === "channel");
            } else if (f === "unread") {
                base = base.filter((c) => (Number(c.unread_count) || 0) > 0);
            }
        }
        return base;
    }

    get visibleChats() {
        const all = this.allVisibleChats;
        const limit = this.state.chatRenderLimit || CHAT_RENDER_CHUNK;
        return all.length > limit ? all.slice(0, limit) : all;
    }

    get archivedChats() {
        return this.state.archivedChatsList || [];
    }

    get archivedUnreadCount() {
        return this.archivedChats.reduce((sum, chat) => sum + (chat.unread_count || 0), 0);
    }

    toggleArchivedList() {
        this.state.archivedOpen = !this.state.archivedOpen;
    }

    folderUnreadCount(key) {
        const counts = this.state.folderUnreadCounts || {};
        return Number(counts[key] || 0);
    }

    folderCount(key) {
        const counts = this.state.folderCounts || {};
        return Number(counts[key] || 0);
    }

    toggleUnreadFolder() {
        this.setFilter(this.state.filter === "unread" ? "all" : "unread");
    }

    openMessageSearch() {
        this.state.messageSearchOpen = true;
        this.state.messageSearchQuery = "";
        this.state.messageSearchResults = [];
        this.state.messageSearchIndex = -1;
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
        this.state.messageSearchIndex = -1;
    }

    clearMessageSearch() {
        this.state.messageSearchQuery = "";
        this.state.messageSearchResults = [];
        this.state.messageSearchIndex = -1;
        if (this.messageSearchRef()) {
            this.messageSearchRef().value = "";
            this.messageSearchRef().focus();
        }
    }

    async onMessageSearch(ev) {
        this.state.messageSearchQuery = ev.target.value || "";
        const query = this.state.messageSearchQuery.trim();
        window.clearTimeout(this._messageSearchTimer);
        if (query.length < 2 || !this.state.activeId) {
            this.state.messageSearchResults = [];
            this.state.messageSearchIndex = -1;
            return;
        }
        this._messageSearchTimer = window.setTimeout(async () => {
            this.state.messageSearchLoading = true;
            try {
                const rows = await this.silentOrm.searchRead(
                    "uniom.message",
                    [
                        ["chat_session_id", "=", this.state.activeId],
                        ["deleted_on_messenger", "=", false],
                        ["body", "ilike", query],
                    ],
                    ["body", "date_sent", "direction", "message_kind"],
                    { limit: 50, order: "date_sent desc, id desc" }
                );
                this.state.messageSearchResults = rows;
                this.state.messageSearchIndex = rows.length ? 0 : -1;
            } catch (error) {
                this.notifyError(error);
            } finally {
                this.state.messageSearchLoading = false;
            }
        }, 250);
    }

    onMessageSearchKeydown(ev) {
        if (ev.key === "Enter" && this.state.messageSearchResults.length) {
            ev.preventDefault();
            this.stepMessageSearch(ev.shiftKey ? -1 : 1);
        }
    }

    async stepMessageSearch(delta) {
        const results = this.state.messageSearchResults || [];
        if (!results.length) {
            return;
        }
        const total = results.length;
        const current = this.state.messageSearchIndex < 0 ? 0 : this.state.messageSearchIndex;
        const next = (current + delta + total) % total;
        this.state.messageSearchIndex = next;
        await this.scrollToMessage({ id: results[next].id });
    }

    async jumpToSearchResult(result, index = 0) {
        this.state.messageSearchIndex = index;
        await this.scrollToMessage({ id: result.id });
    }

    focusSearch() {
        const input = this.searchInputRef();
        if (input) {
            input.focus();
            input.select();
        }
    }

    async loadContacts(force = false) {
        if (this.state.loadingContacts) {
            return;
        }
        if (
            !force &&
            UNIOM_STORE.contacts.length &&
            Date.now() - UNIOM_STORE.contactsLoadedAt < CONTACTS_CACHE_TTL_MS
        ) {
            this.state.contacts = UNIOM_STORE.contacts;
            return;
        }
        this.state.loadingContacts = true;
        try {
            const activeConns = this.connectionOptions;
            const targets = this.state.connectionId
                ? activeConns.filter((row) => row.id === this.state.connectionId)
                : activeConns;
            if (!targets.length) {
                this.state.contacts = [];
                return;
            }
            const settled = await Promise.allSettled(
                targets.map(async (conn) => {
                    const rows = await this.silentOrm.call(
                        "uniom.connection",
                        "action_get_contacts",
                        [[conn.id]]
                    );
                    return (rows || []).map((c) => ({
                        ...c,
                        connection_id: conn.id,
                        platform: conn.platform || "",
                        connection_name: conn.name || "",
                    }));
                })
            );
            const merged = [];
            const seen = new Set();
            for (const entry of settled) {
                if (entry.status !== "fulfilled") {
                    continue;
                }
                for (const contact of entry.value) {
                    const key = `${contact.connection_id}:${contact.id}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        merged.push(contact);
                    }
                }
            }
            this.state.contacts = merged;
            UNIOM_STORE.contacts = merged;
            UNIOM_STORE.contactsLoadedAt = Date.now();
            this.scheduleIdbPersist();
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
        const source = this.state.allChatsSnapshot.length
            ? this.state.allChatsSnapshot
            : this.state.chats;
        return source.find(
            (chat) =>
                String(chat.chat_id) === String(contact.id) &&
                (!contact.connection_id ||
                    (Array.isArray(chat.connection_id)
                        ? chat.connection_id[0]
                        : chat.connection_id) === contact.connection_id)
        );
    }

    openContact(contact) {
        this.state.contactPreview = contact;
    }

    closeContactPreview() {
        this.state.contactPreview = null;
    }

    async openContactChat() {
        const contact = this.state.contactPreview;
        if (!contact) {
            return;
        }
        const existing = this.contactChat(contact);
        if (existing) {
            this.state.contactsMode = false;
            this.state.contactPreview = null;
            await this.openChat(existing.id);
            return;
        }
        const connId =
            contact.connection_id ||
            this.state.connectionId ||
            (this.connectionOptions[0] && this.connectionOptions[0].id);
        if (!connId) {
            return;
        }
        try {
            const res = await this.orm.call(
                "uniom.chat",
                "action_open_or_create_contact_chat",
                [],
                {
                    connection_id: connId,
                    contact_id: contact.id,
                    name: contact.name || "",
                    username: contact.username || "",
                    phone: contact.phone || "",
                }
            );
            if (res && res.chat_id) {
                this.state.contactsMode = false;
                this.state.contactPreview = null;
                await this.refreshSidebar(true);
                await this.openChatById(res.chat_id);
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    onBottomTab(key) {
        const wasMain = !this.state.settingsOpen && !this.state.contactsMode && !this.state.globalSearchOpen;
        if (wasMain && key !== "chats" && this.chatListRef()) {
            UNIOM_STORE.mainSidebarScrollTop = this.chatListRef().scrollTop || 0;
        }
        if (key === "chats") {
            const alreadyInChats = wasMain;
            if (!alreadyInChats) {
                this._pendingSidebarScrollRestore = UNIOM_STORE.mainSidebarScrollTop || 0;
            }
            this.state.settingsOpen = false;
            this.state.contactsMode = false;
            this.state.contactPreview = null;
            this.state.globalSearchOpen = false;
            if (alreadyInChats) {
                this.state.archivedOpen = false;
                if (this.state.filter !== "all") {
                    this.setFilter("all");
                } else if (this.chatListRef()) {
                    this.chatListRef().scrollTo({ top: 0, behavior: "smooth" });
                }
            }
            return;
        }
        if (key === "contacts") {
            this.state.settingsOpen = false;
            this.state.globalSearchOpen = false;
            this.state.contactsMode = true;
            this.state.contactPreview = null;
            if (this.chatListRef()) {
                this.chatListRef().scrollTop = 0;
            }
            this.loadContacts(false);
            return;
        }
        if (key === "account") {
            this.state.settingsOpen = !this.state.settingsOpen;
            if (this.state.settingsOpen) {
                this.state.contactsMode = false;
                this.state.globalSearchOpen = false;
                if (this.chatListRef()) {
                    this.chatListRef().scrollTop = 0;
                }
            } else {
                this._pendingSidebarScrollRestore = UNIOM_STORE.mainSidebarScrollTop || 0;
            }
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
        return this.peerAvatarStyle(key);
    }

    senderNameStyle(message) {
        const key = message.sender_username || message.sender_name || String(message.id);
        return `color: ${this.peerColor(key)};`;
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
        const listEl = this.chatListRef();
        if (listEl) {
            UNIOM_STORE.folderScrollTop.set(this.state.filter || "all", listEl.scrollTop || 0);
        }
        this.state.filter = filter;
        UNIOM_STORE.lastFilter = filter;
        this.state.chatRenderLimit = CHAT_RENDER_CHUNK;
        this._pendingSidebarScrollRestore = UNIOM_STORE.folderScrollTop.get(filter) || 0;
    }

    onConnectionChange(ev) {
        const value = ev.target.value;
        this.state.connectionId = value ? Number(value) : null;
        this.state.chatRenderLimit = CHAT_RENDER_CHUNK;
        if (this.state.contactsMode) {
            this.loadContacts(true);
        }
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

    async togglePinChatFromMenu() {
        const chat = this.state.chatMenu && this.state.chatMenu.chat;
        this.closeChatMenu();
        if (!chat) {
            return;
        }
        try {
            const res = await this.orm.call("uniom.chat", "action_toggle_pin_chat", [[chat.id]]);
            chat.is_pinned = Boolean(res && res.is_pinned);
            await this.refreshSidebar();
        } catch (error) {
            this.notifyError(error);
        }
    }

    async toggleMuteChat(chat) {
        if (!chat) {
            return;
        }
        try {
            const res = await this.orm.call("uniom.chat", "action_toggle_mute_chat", [[chat.id]]);
            const muted = Boolean(res && res.is_muted);
            chat.is_muted = muted;
            if (this.state.activeChat && this.state.activeChat.id === chat.id) {
                this.state.activeChat.is_muted = muted;
            }
            await this.refreshSidebar();
        } catch (error) {
            this.notifyError(error);
        }
    }

    async toggleMuteChatFromMenu() {
        const chat = this.state.chatMenu && this.state.chatMenu.chat;
        this.closeChatMenu();
        await this.toggleMuteChat(chat);
    }

    async toggleArchiveChatFromMenu() {
        const chat = this.state.chatMenu && this.state.chatMenu.chat;
        this.closeChatMenu();
        if (!chat) {
            return;
        }
        try {
            const res = await this.orm.call("uniom.chat", "action_toggle_archive_chat", [[chat.id]]);
            chat.is_archived = Boolean(res && res.is_archived);
            await this.refreshSidebar();
        } catch (error) {
            this.notifyError(error);
        }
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

    async openDiscussFromMenu() {
        const chat = (this.state.chatMenu && this.state.chatMenu.chat) || this.state.activeChat;
        this.closeChatMenu();
        if (!chat) {
            return;
        }
        try {
            const action = await this.orm.call("uniom.chat", "action_open_discuss", [[chat.id]]);
            if (action) {
                this.actionService.doAction(action);
            }
        } catch (error) {
            this.notifyError(error);
        }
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
            this._profileCache.delete(chatId);
            if (chatId !== this.state.activeId && this._threadCache.has(chatId)) {
                this._threadCache.get(chatId).stale = true;
            }
        }
        this.scheduleSidebarRefresh();
        if (payload.direction === "in" && payload.state !== "outgoing") {
            const listed =
                this.state.allChatsSnapshot.find((c) => c.id === chatId) ||
                this.state.chats.find((c) => c.id === chatId);
            const isMuted = Boolean(listed && listed.is_muted);
            if (!isMuted && (document.hidden || chatId !== this.state.activeId)) {
                this.playNotificationSound();
                this.showDesktopNotification(listed, payload);
            }
        }
        if (chatId && chatId === this.state.activeId) {
            this.scheduleThreadSync();
            if (payload.direction === "in" && payload.state !== "outgoing" && !document.hidden) {
                this.scheduleMarkRead(chatId);
            }
        }
    }

    playNotificationSound() {
        if (!this.state.settings || !this.state.settings.soundEnabled) {
            return;
        }
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) {
                return;
            }
            const ctx = new AudioCtx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(880, ctx.currentTime);
            osc.frequency.exponentialRampToValueAtTime(1174, ctx.currentTime + 0.08);
            gain.gain.setValueAtTime(0.06, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.23);
            window.setTimeout(() => ctx.close().catch(() => {}), 300);
        } catch {
            // AudioContext blocked before user gesture
        }
    }

    showDesktopNotification(chat, payload) {
        if (!this.state.settings || !this.state.settings.desktopNotifications || !document.hidden) {
            return;
        }
        if (typeof window.Notification === "undefined" || window.Notification.permission !== "granted") {
            return;
        }
        try {
            const title = (chat && chat.display_name) || _t("New message");
            const body = (payload && payload.preview) || _t("New message received");
            const notif = new window.Notification(title, { body });
            notif.onclick = () => {
                window.focus();
                if (chat && chat.id) {
                    this.openChat(chat.id);
                }
                notif.close();
            };
        } catch {
            // ignore notification errors
        }
    }

    scheduleSidebarRefresh() {
        this.clearTimer("sidebarRefresh");
        this._timers.sidebarRefresh = window.setTimeout(() => {
            this.refreshSidebar(true);
        }, 300);
    }

    scheduleThreadSync() {
        this.clearTimer("threadSync");
        this._timers.threadSync = window.setTimeout(() => {
            this.syncThread(true);
        }, 180);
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
            await this.refreshSidebar(true);
            if (this.state.activeId) {
                await this.syncThread(true);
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
        const prev = this._lastComposerValue || "";
        const val = ev.target.value || "";
        this._adjustComposerEntities(prev, val);
        this._lastComposerValue = val;
        this.state.hasComposerText = Boolean(val.trim());
        this.saveActiveDraft(val);
        this.updateComposerAutocomplete(ev.target);
        this.updateComposerFormatToolbar(ev.target);
        this.sendTypingAction();
    }

    _adjustComposerEntities(prev, next) {
        if (!this.state.composerEntities || !this.state.composerEntities.length) {
            return;
        }
        if (prev === next) {
            return;
        }
        if (!next.trim()) {
            this.state.composerEntities = [];
            return;
        }
        // Compute common prefix & suffix to detect single edit range [prefix, prevEnd) -> [prefix, nextEnd)
        let prefix = 0;
        const minLen = Math.min(prev.length, next.length);
        while (prefix < minLen && prev[prefix] === next[prefix]) {
            prefix += 1;
        }
        let prevSuffix = prev.length;
        let nextSuffix = next.length;
        while (
            prevSuffix > prefix &&
            nextSuffix > prefix &&
            prev[prevSuffix - 1] === next[nextSuffix - 1]
        ) {
            prevSuffix -= 1;
            nextSuffix -= 1;
        }
        const delta = next.length - prev.length;
        const adjusted = [];
        for (const ent of this.state.composerEntities) {
            let s = ent.offset;
            let e = ent.offset + ent.length;
            if (e <= prefix) {
                // Entirely before the edit
            } else if (s >= prevSuffix) {
                // Entirely after the edit
                s += delta;
                e += delta;
            } else {
                // Overlaps edit range: adjust boundaries safely
                if (s >= prefix) {
                    s = Math.min(s, nextSuffix);
                }
                if (e >= prevSuffix) {
                    e += delta;
                } else {
                    e = Math.min(e, nextSuffix);
                }
            }
            s = Math.max(0, Math.min(s, next.length));
            e = Math.max(s, Math.min(e, next.length));
            if (e > s) {
                adjusted.push({ ...ent, offset: s, length: e - s });
            }
        }
        this.state.composerEntities = adjusted;
    }

    normalizeComposerEntities(rawVal, body, entities) {
        if (!entities || !entities.length || !body) {
            return [];
        }
        const leadingTrim = rawVal.length - rawVal.trimStart().length;
        const normalized = [];
        for (const ent of entities) {
            const start = Math.max(0, ent.offset - leadingTrim);
            const end = Math.min(body.length, ent.offset + ent.length - leadingTrim);
            if (end > start) {
                normalized.push({ ...ent, offset: start, length: end - start });
            }
        }
        return normalized;
    }

    onComposerMouseDown(ev) {
        if (ev.button === 2) {
            const el = this.composerRef();
            if (el && el.selectionEnd > el.selectionStart) {
                this._rightClickSelection = {
                    start: el.selectionStart,
                    end: el.selectionEnd,
                };
            } else {
                this._rightClickSelection = null;
            }
        }
    }

    onComposerContextMenu(ev) {
        const el = this.composerRef();
        if (!el || this.state.recording) {
            return;
        }
        let start = el.selectionStart || 0;
        let end = el.selectionEnd || 0;
        if (end <= start && this._rightClickSelection) {
            start = this._rightClickSelection.start;
            end = this._rightClickSelection.end;
        }
        if (end <= start && this.state.composerFormatToolbar) {
            start = this.state.composerFormatToolbar.start;
            end = this.state.composerFormatToolbar.end;
        }
        this._rightClickSelection = null;
        const val = el.value || "";
        if (end <= start || end > val.length || !val.slice(start, end).trim()) {
            return;
        }
        ev.preventDefault();
        const menuW = 224;
        const menuH = 310;
        const x = Math.max(12, Math.min(ev.clientX, window.innerWidth - menuW - 12));
        const y = Math.max(12, Math.min(ev.clientY, window.innerHeight - menuH - 12));
        this.state.composerContextMenu = { x, y, start, end };
        this.state.composerFormatToolbar = { start, end };
    }

    closeComposerContextMenu() {
        this.state.composerContextMenu = null;
    }

    clearComposerFormatting() {
        this.state.composerEntities = [];
        this.state.composerContextMenu = null;
        this.state.composerFormatToolbar = null;
        this.state.composerLinkInput = null;
        this.focusComposer();
    }

    onComposerSelectionChange() {
        const el = this.composerRef();
        if (el) {
            this.updateComposerFormatToolbar(el);
        }
    }

    updateComposerFormatToolbar(el) {
        if (!el || this.state.recording) {
            this.state.composerFormatToolbar = null;
            this.state.composerLinkInput = null;
            return;
        }
        const start = el.selectionStart || 0;
        const end = el.selectionEnd || 0;
        if (end > start && (el.value || "").slice(start, end).trim()) {
            this.state.composerFormatToolbar = { start, end };
        } else {
            this.state.composerFormatToolbar = null;
            if (!this.state.composerContextMenu) {
                this.state.composerLinkInput = null;
            }
        }
    }

    openLinkFormatInput() {
        const el = this.composerRef();
        const sel = this.state.composerContextMenu || this.state.composerFormatToolbar;
        const start = (sel && sel.start) ?? (el ? el.selectionStart || 0 : 0);
        const end = (sel && sel.end) ?? (el ? el.selectionEnd || 0 : 0);
        if (end <= start) {
            return;
        }
        this.state.composerContextMenu = null;
        this.state.composerFormatToolbar = { start, end };
        this.state.composerLinkInput = { start, end, url: "https://" };
        this.nextFrame().then(() => {
            const inp = document.querySelector(".o_uniom_format_link_input");
            if (inp) {
                inp.focus();
                inp.select();
            }
        });
    }

    onComposerLinkInput(ev) {
        if (this.state.composerLinkInput) {
            this.state.composerLinkInput = {
                ...this.state.composerLinkInput,
                url: ev.target.value,
            };
        }
    }

    onComposerLinkKeydown(ev) {
        if (ev.key === "Enter") {
            ev.preventDefault();
            this.confirmLinkFormat();
        } else if (ev.key === "Escape") {
            ev.preventDefault();
            this.cancelLinkFormat();
        }
    }

    confirmLinkFormat() {
        const link = this.state.composerLinkInput;
        if (!link) {
            return;
        }
        const url = (link.url || "").trim();
        if (!/^https?:\/\//i.test(url)) {
            this.notificationService.add(this.labels.enterLinkUrl, { type: "warning" });
            return;
        }
        const length = link.end - link.start;
        const existing = (this.state.composerEntities || []).filter(
            (e) => !(e.type === "text_link" && e.offset === link.start && e.length === length)
        );
        existing.push({ type: "text_link", offset: link.start, length, url });
        this.state.composerEntities = existing;
        this.state.composerLinkInput = null;
        this.state.composerFormatToolbar = null;
        this.focusComposer();
    }

    cancelLinkFormat() {
        this.state.composerLinkInput = null;
        this.focusComposer();
    }

    applyComposerFormat(type) {
        if (type === "text_link") {
            this.openLinkFormatInput();
            return;
        }
        const el = this.composerRef();
        const sel = this.state.composerContextMenu || this.state.composerFormatToolbar;
        const start = (sel && sel.start) ?? (el ? el.selectionStart || 0 : 0);
        const end = (sel && sel.end) ?? (el ? el.selectionEnd || 0 : 0);
        if (end <= start) {
            return;
        }
        const length = end - start;
        const existing = (this.state.composerEntities || []).filter(
            (e) => !(e.type === type && e.offset === start && e.length === length)
        );
        const wasSame = existing.length !== (this.state.composerEntities || []).length;
        if (!wasSame) {
            existing.push({ type, offset: start, length });
        }
        this.state.composerEntities = existing;
        this.state.composerFormatToolbar = null;
        this.state.composerContextMenu = null;
        if (el) {
            el.focus();
        }
    }

    hasComposerFormat(type) {
        const sel = this.state.composerFormatToolbar;
        if (!sel) {
            return false;
        }
        return (this.state.composerEntities || []).some(
            (e) => e.type === type && e.offset === sel.start && e.length === sel.end - sel.start
        );
    }

    updateComposerAutocomplete(el) {
        if (!el) {
            this.state.autocomplete = null;
            return;
        }
        const pos = el.selectionStart || 0;
        const before = (el.value || "").slice(0, pos);
        // Slash command at start of input
        const cmdMatch = before.match(/^\/([a-zA-Z0-9_]*)$/);
        if (cmdMatch) {
            const q = cmdMatch[1].toLowerCase();
            const items = COMMON_SLASH_COMMANDS.filter((c) =>
                c.command.slice(1).toLowerCase().startsWith(q)
            );
            this.state.autocomplete = items.length
                ? { type: "command", start: 0, end: pos, items, index: 0 }
                : null;
            return;
        }
        // @mention in group/channel
        const mentionMatch = before.match(/(?:^|\s)@([a-zA-Z0-9_]*)$/);
        if (mentionMatch) {
            const q = mentionMatch[1].toLowerCase();
            const atIdx = before.lastIndexOf("@");
            const seen = new Set();
            const candidates = [];
            for (const member of this.state.profileMembers || []) {
                const handle = member.username || member.name;
                if (handle && !seen.has(handle.toLowerCase())) {
                    seen.add(handle.toLowerCase());
                    candidates.push({
                        label: member.name || handle,
                        insert: member.username ? `@${member.username}` : `@${handle}`,
                        sub: member.username ? `@${member.username}` : "",
                    });
                }
            }
            for (const msg of this.state.messages || []) {
                const handle = msg.sender_username || "";
                if (handle && !seen.has(handle.toLowerCase())) {
                    seen.add(handle.toLowerCase());
                    candidates.push({
                        label: msg.sender_name || handle,
                        insert: `@${handle}`,
                        sub: `@${handle}`,
                    });
                }
            }
            const items = candidates
                .filter(
                    (c) =>
                        !q ||
                        c.label.toLowerCase().includes(q) ||
                        c.insert.toLowerCase().includes(q)
                )
                .slice(0, 8);
            this.state.autocomplete = items.length
                ? { type: "mention", start: atIdx, end: pos, items, index: 0 }
                : null;
            return;
        }
        this.state.autocomplete = null;
    }

    pickAutocomplete(item) {
        const el = this.composerRef();
        const ac = this.state.autocomplete;
        if (!el || !ac || !item) {
            this.state.autocomplete = null;
            return;
        }
        const value = el.value || "";
        const insertText = (item.insert || item.command || "") + " ";
        const nextVal = value.slice(0, ac.start) + insertText + value.slice(ac.end);
        this._adjustComposerEntities(value, nextVal);
        this._lastComposerValue = nextVal;
        el.value = nextVal;
        const cursor = ac.start + insertText.length;
        el.setSelectionRange(cursor, cursor);
        this.state.hasComposerText = Boolean(el.value.trim());
        this.saveActiveDraft(el.value);
        this.state.autocomplete = null;
        this.autogrow(el);
        el.focus();
    }

    toggleSilentBroadcast() {
        this.state.silentBroadcast = !this.state.silentBroadcast;
    }

    isReadOnlyChannel() {
        const chat = this.state.activeChat;
        return Boolean(chat && chat.chat_type === "channel" && chat.can_post === false);
    }

    saveActiveDraft(explicitValue = null) {
        const chatId = this.state.activeId;
        if (!chatId || this.state.editing) {
            return;
        }
        const el = this.composerRef();
        const text = explicitValue !== null ? explicitValue : (el ? el.value : "");
        const trimmed = (text || "").trim();
        const next = { ...(this.state.drafts || {}) };
        if (trimmed) {
            next[String(chatId)] = text;
        } else {
            delete next[String(chatId)];
        }
        this.state.drafts = next;
        try {
            window.localStorage.setItem(DRAFTS_KEY, JSON.stringify(next));
        } catch {
            // ignore storage errors
        }
    }

    restoreDraft(chatId) {
        const el = this.composerRef();
        if (!el || this.state.editing) {
            return;
        }
        const draft = (this.state.drafts && this.state.drafts[String(chatId)]) || "";
        el.value = draft;
        this._lastComposerValue = draft;
        this.state.hasComposerText = Boolean(draft.trim());
        this.autogrow(el);
    }

    chatDraft(chat) {
        if (!chat || chat.id === this.state.activeId) {
            return "";
        }
        return ((this.state.drafts && this.state.drafts[String(chat.id)]) || "").trim();
    }

    toggleEmojiPanel() {
        this.state.emojiOpen = !this.state.emojiOpen;
        if (this.state.emojiOpen) {
            this.state.composerFormatToolbar = null;
            this.state.composerContextMenu = null;
        } else {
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
        const nextVal = value.slice(0, start) + emoji + value.slice(end);
        this._adjustComposerEntities(value, nextVal);
        this._lastComposerValue = nextVal;
        input.value = nextVal;
        input.selectionStart = input.selectionEnd = start + emoji.length;
        this.state.hasComposerText = Boolean(input.value.trim());
        this.saveActiveDraft(input.value);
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
            this.state.recordTenths = 0;
            this.state.recordAmplitude = 0;
            this._recordStartedAt = Date.now();
            // Send record_voice chat action immediately and every 4s
            const chatId = this.state.activeId;
            if (chatId) {
                this.silentOrm
                    .call("uniom.chat", "action_send_chat_action", [[chatId]], {
                        action: "record_voice",
                    })
                    .catch(() => {});
                this._recordActionTimer = window.setInterval(() => {
                    if (this.state.recording && this.state.activeId === chatId) {
                        this.silentOrm
                            .call("uniom.chat", "action_send_chat_action", [[chatId]], {
                                action: "record_voice",
                            })
                            .catch(() => {});
                    }
                }, 4000);
            }
            // Live Web Audio AnalyserNode for Splus amplitude waveform & pulsing Send FAB
            try {
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                if (AudioCtx) {
                    this._audioCtx = new AudioCtx();
                    const source = this._audioCtx.createMediaStreamSource(stream);
                    this._analyser = this._audioCtx.createAnalyser();
                    this._analyser.fftSize = 64;
                    source.connect(this._analyser);
                    const dataArr = new Uint8Array(this._analyser.frequencyBinCount);
                    const tickAmp = () => {
                        if (!this.state.recording || !this._analyser) {
                            return;
                        }
                        this._analyser.getByteFrequencyData(dataArr);
                        let sum = 0;
                        const bars = [];
                        for (let i = 0; i < 16; i += 1) {
                            const v = dataArr[i] || 0;
                            sum += v;
                            bars.push(Math.max(14, Math.min(100, Math.round((v / 255) * 100))));
                        }
                        this.state.recordLevels = bars;
                        this.state.recordAmplitude = Math.min(1, sum / (16 * 180));
                        this._amplitudeRaf = window.requestAnimationFrame(tickAmp);
                    };
                    this._amplitudeRaf = window.requestAnimationFrame(tickAmp);
                }
            } catch {
                // AnalyserNode optional
            }
            this._recordTimer = window.setInterval(() => {
                const elapsedMs = Date.now() - this._recordStartedAt;
                this.state.recordSeconds = Math.floor(elapsedMs / 1000);
                this.state.recordTenths = Math.floor((elapsedMs % 1000) / 100);
                if (this.state.recordSeconds >= 300) {
                    this.stopVoiceRecording(true);
                }
            }, 100);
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
        if (this._recordActionTimer) {
            window.clearInterval(this._recordActionTimer);
            this._recordActionTimer = null;
        }
        if (this._amplitudeRaf) {
            window.cancelAnimationFrame(this._amplitudeRaf);
            this._amplitudeRaf = null;
        }
        if (this._audioCtx) {
            try {
                this._audioCtx.close();
            } catch {
                // ignore
            }
            this._audioCtx = null;
            this._analyser = null;
        }
        this.state.recording = false;
        this.state.recordSeconds = 0;
        this.state.recordTenths = 0;
        this.state.recordAmplitude = 0;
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
        const tenths = this.state.recordTenths || 0;
        return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths}`;
    }

    onComposerKeydown(ev) {
        if (ev.isComposing) {
            return;
        }
        // Autocomplete navigation
        if (this.state.autocomplete) {
            const ac = this.state.autocomplete;
            if (ev.key === "ArrowDown") {
                ev.preventDefault();
                ac.index = (ac.index + 1) % ac.items.length;
                return;
            }
            if (ev.key === "ArrowUp") {
                ev.preventDefault();
                ac.index = (ac.index - 1 + ac.items.length) % ac.items.length;
                return;
            }
            if (ev.key === "Enter" || ev.key === "Tab") {
                ev.preventDefault();
                this.pickAutocomplete(ac.items[ac.index] || ac.items[0]);
                return;
            }
            if (ev.key === "Escape") {
                ev.preventDefault();
                this.state.autocomplete = null;
                return;
            }
        }
        // Rich-text formatting shortcuts when text is selected inside composer
        const mod = ev.ctrlKey || ev.metaKey;
        if (mod && ev.target && ev.target.selectionEnd > ev.target.selectionStart) {
            const key = ev.key.toLowerCase();
            if (!ev.shiftKey && key === "b") {
                ev.preventDefault();
                this.applyComposerFormat("bold");
                return;
            }
            if (!ev.shiftKey && key === "i") {
                ev.preventDefault();
                this.applyComposerFormat("italic");
                return;
            }
            if (!ev.shiftKey && key === "u") {
                ev.preventDefault();
                this.applyComposerFormat("underline");
                return;
            }
            if (!ev.shiftKey && key === "k") {
                ev.preventDefault();
                ev.stopPropagation();
                this.applyComposerFormat("text_link");
                return;
            }
            if (ev.shiftKey && key === "x") {
                ev.preventDefault();
                this.applyComposerFormat("strikethrough");
                return;
            }
            if (ev.shiftKey && key === "m") {
                ev.preventDefault();
                this.applyComposerFormat("code");
                return;
            }
            if (ev.shiftKey && key === "p") {
                ev.preventDefault();
                this.applyComposerFormat("spoiler");
                return;
            }
        }
        const sendByCtrlEnter =
            this.state.settings && this.state.settings.sendKey === "ctrl-enter";
        if (ev.key === "Enter") {
            if (sendByCtrlEnter) {
                if (ev.ctrlKey || ev.metaKey) {
                    ev.preventDefault();
                    this.onSendOrVoice();
                }
            } else if (!ev.shiftKey) {
                ev.preventDefault();
                this.onSendOrVoice();
            }
            return;
        }
        // Splus / Telegram shortcut: ArrowUp in empty composer edits last own text message
        if (
            ev.key === "ArrowUp" &&
            !ev.ctrlKey &&
            !ev.metaKey &&
            !ev.altKey &&
            !this.state.editing &&
            ev.target &&
            !(ev.target.value || "").trim()
        ) {
            const lastEditable = [...this.state.messages]
                .reverse()
                .find(
                    (m) =>
                        m.direction === "out" &&
                        m.message_kind === "text" &&
                        m.state === "sent" &&
                        !m.deleted &&
                        !m.optimistic
                );
            if (lastEditable) {
                ev.preventDefault();
                this.startEditing(lastEditable);
            }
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
            this._lastComposerValue = "";
            this.state.hasComposerText = false;
            this.state.emojiOpen = false;
            this.state.composerFormatToolbar = null;
            this.state.composerContextMenu = null;
            this.state.composerLinkInput = null;
            this.state.composerEntities = [];
            this.state.autocomplete = null;
            this.saveActiveDraft("");
            this.resetComposerHeight();
        }
    }

    restoreComposer(body) {
        if (this.composerRef() && !this.composerRef().value.trim()) {
            this.composerRef().value = body;
            this._lastComposerValue = body;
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
        this.silentOrm
            .call("uniom.chat", "action_send_chat_action", [[chatId]], { action: "typing" })
            .catch(() => {});
    }

    async sendReply() {
        const rawVal = this.composerRef() ? this.composerRef().value : "";
        const body = rawVal.trim();
        const chatId = this.state.activeId;
        const files = this.state.pendingFiles.slice();
        if ((!body && !files.length) || !chatId || this.state.sending || this.state.uploading) {
            return;
        }
        const replyId = this.state.replyTo ? this.state.replyTo.id : null;
        const silentSend = Boolean(this.isChannelThread() && this.state.silentBroadcast);
        const entities = this.normalizeComposerEntities(rawVal, body, this.state.composerEntities);
        const parseMode = entities.length ? "HTML" : null;
        this.state.sending = true;
        this.clearComposer();
        let pending = null;
        if (body) {
            pending = this.makePendingMessage(body, entities);
            this.state.messages = this.applyDayDividers([...this.state.messages, pending]);
            this.state.lastDirectionByChat[chatId] = "out";
            await this.nextFrame();
            this._stickToBottom = true;
            this._savedScroll.delete(chatId);
            this.scrollToBottom();
        }
        try {
            if (files.length) {
                await this.sendFiles(chatId, files, body, replyId, silentSend, parseMode, entities);
            } else {
                const payload = { body, reply_to_message_id: replyId };
                if (parseMode) {
                    payload.parse_mode = parseMode;
                    payload.entities = entities;
                }
                if (silentSend) {
                    payload.disable_notification = true;
                }
                const result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_reply",
                    [[chatId]],
                    payload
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
            if (this.state.hasMoreNewer) {
                this.state.hasMoreNewer = false;
                await Promise.all([this.refreshSidebar(true), this.loadThread(false)]);
            } else {
                await Promise.all([this.refreshSidebar(true), this.syncThread(true)]);
            }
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

    async sendFiles(chatId, files, caption, replyId, silentSend = false, parseMode = null, entities = null) {
        this.state.uploading = true;
        try {
            const canAlbum =
                files.length > 1 &&
                files.every((item) => item.isImage || item.isVideo);
            if (canAlbum) {
                const attachmentIds = [];
                for (const item of files) {
                    const attachment = await this.uploadAttachment(item.file, chatId);
                    attachmentIds.push(attachment.id);
                }
                const albumPayload = {
                    attachment_ids: attachmentIds,
                    caption,
                    reply_to_message_id: replyId || false,
                    disable_notification: Boolean(silentSend),
                };
                if (parseMode && entities && entities.length) {
                    albumPayload.parse_mode = parseMode;
                    albumPayload.entities = entities;
                }
                const result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_album",
                    [[chatId]],
                    albumPayload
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
                await this.silentOrm
                    .call("uniom.chat", "action_send_chat_action", [[chatId]], { action })
                    .catch(() => {});
                const attachment = await this.uploadAttachment(item.file, chatId);
                const attachPayload = {
                    attachment_id: attachment.id,
                    caption: index === 0 ? caption : "",
                    reply_to_message_id: replyId,
                    disable_notification: silentSend,
                };
                if (index === 0 && parseMode && entities && entities.length) {
                    attachPayload.parse_mode = parseMode;
                    attachPayload.entities = entities;
                }
                const result = await this.orm.call(
                    "uniom.chat",
                    "action_send_dashboard_attachment",
                    [[chatId]],
                    attachPayload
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
                icon: "favorite",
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
        const query = this.state.emojiQuery.trim().toLowerCase();
        if (query) {
            const direct = [];
            const seen = new Set();
            for (const entry of EMOJI_TAG_GROUPS) {
                if (entry.tags.toLowerCase().includes(query)) {
                    for (const em of entry.emojis) {
                        if (!seen.has(em)) {
                            seen.add(em);
                            direct.push(em);
                        }
                    }
                }
            }
            if (direct.length) {
                return direct;
            }
            const matches = this.emojiGroups.filter((group) =>
                (EMOJI_GROUP_KEYWORDS[group.key] || "").toLowerCase().includes(query)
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

    makePendingMessage(body, entities = null) {
        const now = DateTime.local();
        const entities_json = entities && entities.length ? JSON.stringify(entities) : "";
        const msg = {
            id: `pending-${++this._pendingSeq}`,
            optimistic: true,
            justAdded: true,
            direction: "out",
            body,
            entities_json,
            showBody: Boolean(body),
            kind: "text",
            message_kind: "text",
            state: "outgoing",
            attachments: [],
            extra: null,
            timestamp: now.toMillis(),
            timeLabel: this.formatClock(now),
            dayLabel: this.dayLabel(now),
            showDay: false,
            error_message: "",
        };
        msg.tokens = msg.showBody ? this.messageTokens(msg) : null;
        return msg;
    }

    makePendingMediaMessage(item, caption, shouldCompress) {
        const now = DateTime.local();
        const asVisualPhoto = Boolean(shouldCompress && item.isImage);
        const asVisualVideo = Boolean(shouldCompress && item.isVideo);
        const asAudio = Boolean(item.isAudio && !asVisualPhoto && !asVisualVideo);
        const kind = asVisualPhoto
            ? "photo"
            : asVisualVideo
              ? "video"
              : asAudio
                ? "audio"
                : "document";
        const sizeLabel = this.formatFileSize(item.size);
        const att = {
            id: item.key,
            name: item.name,
            ext: item.ext,
            extClass: item.extClass,
            mimetype: item.file ? item.file.type : "",
            file_size: item.size,
            sizeLabel,
            isImage: asVisualPhoto,
            isVideo: asVisualVideo,
            isAudio: asAudio,
            isVoice: false,
            isFile: !asVisualPhoto && !asVisualVideo && !asAudio,
            contentUrl: item.previewUrl || "",
            mediumUrl: item.previewUrl || "",
            thumbUrl: item.previewUrl || "",
            downloadUrl: item.previewUrl || "",
            previewUrl: item.previewUrl || "",
        };
        return {
            id: `pending-media-${++this._pendingSeq}`,
            optimistic: true,
            justAdded: true,
            uploading: true,
            uploadProgress: 0.06,
            uploadPercentLabel: this.formatUploadPercent(0.06),
            uploadLoadedLabel: item.size
                ? `${this.formatFileSize(Math.round(item.size * 0.06))} / ${sizeLabel}`
                : "",
            direction: "out",
            body: caption || "",
            showBody: Boolean(caption),
            tokens: caption ? this.messageTokens({ body: caption, entities_json: "" }) : null,
            kind,
            message_kind: kind,
            state: "outgoing",
            attachments: [att],
            media_width: item.width || 0,
            media_height: item.height || 0,
            media_duration: item.duration || 0,
            media_thumbnail: asVisualPhoto || asVisualVideo ? (item.previewUrl || false) : false,
            extra: null,
            timestamp: now.toMillis(),
            timeLabel: this.formatClock(now),
            dayLabel: this.dayLabel(now),
            showDay: false,
            error_message: "",
        };
    }

    formatUploadPercent(progress) {
        const pct = Math.max(1, Math.min(99, Math.round((Number(progress) || 0) * 100)));
        return `${this.isJalali ? this.toFaDigits(pct) : pct}%`;
    }

    uploadProgressDashOffset(progress, radius = 21) {
        const circ = 2 * Math.PI * radius;
        const clamped = Math.max(0.06, Math.min(0.98, Number(progress) || 0.06));
        return (circ * (1 - clamped)).toFixed(2);
    }

    updatePendingUploadProgress(pendingId, fraction, totalBytes) {
        const clamped = Math.max(0.06, Math.min(0.99, Number(fraction) || 0.06));
        const sizeLabel = totalBytes ? this.formatFileSize(totalBytes) : "";
        const loadedLabel = totalBytes
            ? `${this.formatFileSize(Math.round(totalBytes * clamped))} / ${sizeLabel}`
            : "";
        const pctLabel = this.formatUploadPercent(clamped);
        let touched = false;
        const next = this.state.messages.map((m) => {
            if (m.id !== pendingId) {
                return m;
            }
            touched = true;
            return {
                ...m,
                uploadProgress: Math.max(m.uploadProgress || 0.06, clamped),
                uploadPercentLabel: pctLabel,
                uploadLoadedLabel: loadedLabel,
            };
        });
        if (touched) {
            this.state.messages = next;
        }
    }

    cancelUploadMessage(msg) {
        if (!msg || !msg.id) {
            return;
        }
        const entry = this._activeUploads.get(msg.id);
        if (entry) {
            entry.cancelled = true;
            if (entry.xhr) {
                try {
                    entry.xhr.abort();
                } catch {
                    // ignore
                }
            }
            this._activeUploads.delete(msg.id);
        }
        this.removePendingMessage(msg);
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
        this._stickerMode = false;
        this._voiceMode = false;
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
        const preferCompress = this._attachPreferCompress !== false;
        this._attachPreferCompress = true;
        this.addFiles(files, { shouldCompress: preferCompress });
    }

    toggleAttachMenu() {
        this.state.attachMenuOpen = !this.state.attachMenuOpen;
    }

    closeAttachMenu() {
        this.state.attachMenuOpen = false;
    }

    chooseAttach(kind) {
        this.closeAttachMenu();
        this._stickerMode = false;
        this._voiceMode = false;
        if (kind === "file" || kind === "media") {
            this._attachPreferCompress = kind === "media";
            if (this.fileInputRef()) {
                this.fileInputRef().accept = kind === "media" ? "image/*,video/*" : "";
            }
            this.openFilePicker();
            return;
        }
        if (kind === "sticker") {
            this._stickerMode = true;
            if (this.fileInputRef()) {
                this.fileInputRef().accept = "image/*";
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
            if (this.state.hasMoreNewer) {
                this.state.hasMoreNewer = false;
                await Promise.all([this.refreshSidebar(), this.loadThread(false)]);
            } else {
                await Promise.all([this.refreshSidebar(), this.syncThread()]);
            }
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
            if (this.state.hasMoreNewer) {
                this.state.hasMoreNewer = false;
                await Promise.all([this.refreshSidebar(), this.loadThread(false)]);
            } else {
                await Promise.all([this.refreshSidebar(), this.syncThread()]);
            }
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
            if (this.state.hasMoreNewer) {
                this.state.hasMoreNewer = false;
                await Promise.all([this.refreshSidebar(), this.loadThread(false)]);
            } else {
                await Promise.all([this.refreshSidebar(), this.syncThread()]);
            }
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.uploading = false;
        }
    }

    addFiles(fileList, { shouldCompress = undefined } = {}) {
        if (!this.state.activeId) {
            return;
        }
        const existingModal = this.state.attachModal;
        const currentItems = existingModal ? existingModal.items : [];
        const room = 10 - currentItems.length;
        if (room <= 0) {
            return;
        }
        const accepted = [];
        for (const file of Array.from(fileList || []).slice(0, room)) {
            if (!file || file.size === 0) {
                continue;
            }
            const mime = (file.type || "").toLowerCase();
            const name = file.name || _t("Attachment");
            const isImage = mime.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(name);
            const isVideo = mime.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/i.test(name);
            const isAudio = mime.startsWith("audio/") || /\.(mp3|ogg|opus|wav|m4a|flac)$/i.test(name);
            const previewUrl = isImage || isVideo ? URL.createObjectURL(file) : "";
            if (previewUrl) {
                this._objectUrls.push(previewUrl);
            }
            const extMeta = this.fileExtensionMeta(name, mime);
            const item = {
                key: `upload-${++this._pendingSeq}`,
                file,
                name,
                size: file.size,
                sizeLabel: this.formatFileSize(file.size),
                ext: extMeta.ext,
                extClass: extMeta.extClass,
                isImage,
                isVideo,
                isAudio,
                previewUrl,
                width: 0,
                height: 0,
                duration: 0,
            };
            accepted.push(item);
            this._probeAttachItemMeta(item);
        }
        if (!accepted.length) {
            return;
        }
        const allItems = [...currentItems, ...accepted];
        const hasMedia = allItems.some((it) => it.isImage || it.isVideo);
        const defaultCompress =
            shouldCompress !== undefined
                ? Boolean(shouldCompress)
                : existingModal
                  ? existingModal.shouldCompress
                  : hasMedia;
        let initialCaption = existingModal ? existingModal.caption : "";
        if (!existingModal && this.composerRef() && this.composerRef().value.trim()) {
            initialCaption = this.composerRef().value;
            this.clearComposer();
        }
        this.state.attachModal = {
            items: allItems,
            caption: initialCaption,
            shouldCompress: defaultCompress && hasMedia,
            shouldGroup: existingModal ? existingModal.shouldGroup : true,
            dragOver: false,
            menuOpen: false,
            emojiOpen: false,
        };
        this.state.uploading = false;
        this.sendTypingAction();
        this.nextFrame().then(() => {
            const cap = this.attachCaptionRef();
            if (cap) {
                cap.focus();
            }
        });
    }

    _probeAttachItemMeta(item) {
        if (!item || !item.previewUrl) {
            return;
        }
        if (item.isImage) {
            const img = new window.Image();
            img.onload = () => {
                item.width = img.naturalWidth || 0;
                item.height = img.naturalHeight || 0;
                if (this.state.attachModal) {
                    this.state.attachModal = {
                        ...this.state.attachModal,
                        items: [...this.state.attachModal.items],
                    };
                }
            };
            img.src = item.previewUrl;
        } else if (item.isVideo) {
            const vid = document.createElement("video");
            vid.preload = "metadata";
            vid.muted = true;
            vid.onloadedmetadata = () => {
                item.width = vid.videoWidth || 0;
                item.height = vid.videoHeight || 0;
                const d = Number(vid.duration);
                item.duration = Number.isFinite(d) && d > 0 ? Math.round(d) : 0;
                if (this.state.attachModal) {
                    this.state.attachModal = {
                        ...this.state.attachModal,
                        items: [...this.state.attachModal.items],
                    };
                }
            };
            vid.src = item.previewUrl;
        }
    }

    attachModalHasMedia() {
        const modal = this.state.attachModal;
        return Boolean(modal && modal.items.some((it) => it.isImage || it.isVideo));
    }

    attachModalIsGroupedGrid() {
        const modal = this.state.attachModal;
        if (!modal || !modal.shouldCompress || !modal.shouldGroup) {
            return false;
        }
        const mediaCount = modal.items.filter((it) => it.isImage || it.isVideo).length;
        return mediaCount > 1 && mediaCount === modal.items.length;
    }

    attachModalTitle() {
        const modal = this.state.attachModal;
        if (!modal || !modal.items.length) {
            return this.labels.sendFile;
        }
        const count = modal.items.length;
        const countStr = this.isJalali ? this.toFaDigits(count) : String(count);
        const allImages = modal.shouldCompress && modal.items.every((it) => it.isImage);
        const allVideos = modal.shouldCompress && modal.items.every((it) => it.isVideo);
        const allAudio = modal.items.every((it) => it.isAudio);
        if (allImages) {
            return count === 1 ? this.labels.sendPhoto : this.labels.sendPhotos.replace("%s", countStr);
        }
        if (allVideos) {
            return count === 1 ? this.labels.sendVideo : this.labels.sendVideos.replace("%s", countStr);
        }
        if (allAudio) {
            return count === 1 ? this.labels.sendAudio : this.labels.sendAudios.replace("%s", countStr);
        }
        return count === 1 ? this.labels.sendFile : this.labels.sendFiles.replace("%s", countStr);
    }

    closeAttachModal(revoke = true) {
        const modal = this.state.attachModal;
        if (modal && revoke) {
            for (const item of modal.items || []) {
                if (item.previewUrl) {
                    try {
                        URL.revokeObjectURL(item.previewUrl);
                    } catch {
                        // ignore
                    }
                    this._objectUrls = this._objectUrls.filter((u) => u !== item.previewUrl);
                }
            }
        }
        this.state.attachModal = null;
    }

    removeAttachModalItem(key) {
        const modal = this.state.attachModal;
        if (!modal) {
            return;
        }
        const target = modal.items.find((it) => it.key === key);
        const remaining = modal.items.filter((it) => it.key !== key);
        if (target && target.previewUrl) {
            try {
                URL.revokeObjectURL(target.previewUrl);
            } catch {
                // ignore
            }
            this._objectUrls = this._objectUrls.filter((u) => u !== target.previewUrl);
        }
        if (!remaining.length) {
            this.state.attachModal = null;
            return;
        }
        const hasMedia = remaining.some((it) => it.isImage || it.isVideo);
        this.state.attachModal = {
            ...modal,
            items: remaining,
            shouldCompress: modal.shouldCompress && hasMedia,
        };
    }

    addMoreToAttachModal() {
        const modal = this.state.attachModal;
        if (modal) {
            this.state.attachModal = { ...modal, menuOpen: false };
            this._attachPreferCompress = modal.shouldCompress;
        }
        if (this.fileInputRef()) {
            this.fileInputRef().accept = "";
            this.fileInputRef().click();
        }
    }

    toggleAttachCompress() {
        const modal = this.state.attachModal;
        if (!modal || !this.attachModalHasMedia()) {
            return;
        }
        this.state.attachModal = {
            ...modal,
            shouldCompress: !modal.shouldCompress,
            menuOpen: false,
        };
    }

    toggleAttachGroup() {
        const modal = this.state.attachModal;
        if (!modal) {
            return;
        }
        this.state.attachModal = {
            ...modal,
            shouldGroup: !modal.shouldGroup,
            menuOpen: false,
        };
    }

    toggleAttachModalMenu() {
        const modal = this.state.attachModal;
        if (!modal) {
            return;
        }
        this.state.attachModal = { ...modal, menuOpen: !modal.menuOpen, emojiOpen: false };
    }

    toggleAttachModalEmoji() {
        const modal = this.state.attachModal;
        if (!modal) {
            return;
        }
        this.state.attachModal = { ...modal, emojiOpen: !modal.emojiOpen, menuOpen: false };
    }

    insertAttachModalEmoji(emoji) {
        const modal = this.state.attachModal;
        if (!modal) {
            return;
        }
        const nextCaption = (modal.caption || "") + emoji;
        this.state.attachModal = { ...modal, caption: nextCaption };
        const el = this.attachCaptionRef();
        if (el) {
            el.value = nextCaption;
            el.focus();
        }
    }

    onAttachCaptionInput(ev) {
        const modal = this.state.attachModal;
        if (!modal) {
            return;
        }
        modal.caption = ev.target.value || "";
    }

    onAttachCaptionKeydown(ev) {
        if (ev.key === "Enter" && !ev.shiftKey) {
            ev.preventDefault();
            this.sendFromAttachModal();
        } else if (ev.key === "Escape") {
            ev.preventDefault();
            this.closeAttachModal(true);
        }
    }

    onAttachModalDragOver(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (this.state.attachModal && !this.state.attachModal.dragOver) {
            this.state.attachModal = { ...this.state.attachModal, dragOver: true };
        }
    }

    onAttachModalDragLeave(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (this.state.attachModal && this.state.attachModal.dragOver) {
            this.state.attachModal = { ...this.state.attachModal, dragOver: false };
        }
    }

    onAttachModalDrop(ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (this.state.attachModal) {
            this.state.attachModal = { ...this.state.attachModal, dragOver: false };
        }
        const files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files.length) {
            this.addFiles(files);
        }
    }

    async sendFromAttachModal() {
        const modal = this.state.attachModal;
        const chatId = this.state.activeId;
        if (!modal || !modal.items.length || !chatId) {
            return;
        }
        const items = modal.items.slice();
        const caption = (modal.caption || "").trim();
        const shouldCompress = Boolean(modal.shouldCompress);
        const shouldGroup = Boolean(modal.shouldGroup);
        const replyId = this.state.replyTo ? this.state.replyTo.id : null;
        const silentSend = Boolean(this.isChannelThread() && this.state.silentBroadcast);
        // Close modal immediately (0ms) and keep blob URLs alive for optimistic media bubbles!
        this.state.attachModal = null;
        this.state.replyTo = null;

        const canAlbum =
            shouldCompress &&
            shouldGroup &&
            items.length > 1 &&
            items.every((it) => it.isImage || it.isVideo);

        // Create instant 0ms optimistic media bubbles right in the chat thread
        const pendingBubbles = items.map((item, idx) =>
            this.makePendingMediaMessage(item, idx === 0 ? caption : "", shouldCompress)
        );
        for (const p of pendingBubbles) {
            this._activeUploads.set(p.id, { xhr: null, cancelled: false });
        }
        this.state.messages = this.applyGrouping(
            this.applyDayDividers([...this.state.messages, ...pendingBubbles])
        );
        this.state.lastDirectionByChat[chatId] = "out";
        this._stickToBottom = true;
        this._savedScroll.delete(chatId);
        await this.nextFrame();
        this.scrollToBottom();

        try {
            if (canAlbum) {
                const attachmentIds = [];
                for (let idx = 0; idx < items.length; idx += 1) {
                    const item = items[idx];
                    const pendingMsg = pendingBubbles[idx];
                    const tracker = this._activeUploads.get(pendingMsg.id);
                    if (!tracker || tracker.cancelled) {
                        continue;
                    }
                    const attachment = await this.uploadAttachment(item.file, chatId, {
                        onRegisterXhr: (xhr) => {
                            if (tracker) {
                                tracker.xhr = xhr;
                            }
                        },
                        onProgress: (frac) => {
                            this.updatePendingUploadProgress(pendingMsg.id, frac * 0.9, item.size);
                        },
                    });
                    if (!tracker || tracker.cancelled) {
                        continue;
                    }
                    this.updatePendingUploadProgress(pendingMsg.id, 0.96, item.size);
                    attachmentIds.push(attachment.id);
                }
                if (attachmentIds.length) {
                    const result = await this.silentOrm.call(
                        "uniom.chat",
                        "action_send_dashboard_album",
                        [[chatId]],
                        {
                            attachment_ids: attachmentIds,
                            caption,
                            reply_to_message_id: replyId || false,
                            disable_notification: silentSend,
                        }
                    );
                    if (!result || !result.sent) {
                        throw new Error(_t("The album could not be sent."));
                    }
                }
            } else {
                for (let idx = 0; idx < items.length; idx += 1) {
                    const item = items[idx];
                    const pendingMsg = pendingBubbles[idx];
                    const tracker = this._activeUploads.get(pendingMsg.id);
                    if (!tracker || tracker.cancelled) {
                        continue;
                    }
                    const action =
                        shouldCompress && item.isImage
                            ? "upload_photo"
                            : shouldCompress && item.isVideo
                              ? "upload_video"
                              : "upload_document";
                    this.silentOrm
                        .call("uniom.chat", "action_send_chat_action", [[chatId]], { action })
                        .catch(() => {});
                    try {
                        const attachment = await this.uploadAttachment(item.file, chatId, {
                            onRegisterXhr: (xhr) => {
                                if (tracker) {
                                    tracker.xhr = xhr;
                                }
                            },
                            onProgress: (frac) => {
                                this.updatePendingUploadProgress(pendingMsg.id, frac * 0.9, item.size);
                            },
                        });
                        if (!tracker || tracker.cancelled) {
                            continue;
                        }
                        this.updatePendingUploadProgress(pendingMsg.id, 0.96, item.size);
                        const attachPayload = {
                            attachment_id: attachment.id,
                            caption: idx === 0 ? caption : "",
                            reply_to_message_id: idx === 0 ? replyId : null,
                            disable_notification: silentSend,
                        };
                        if (!shouldCompress && (item.isImage || item.isVideo)) {
                            attachPayload.message_kind = "document";
                        }
                        const result = await this.silentOrm.call(
                            "uniom.chat",
                            "action_send_dashboard_attachment",
                            [[chatId]],
                            attachPayload
                        );
                        this.handleAttachmentResult(result);
                    } catch (err) {
                        if (tracker && tracker.cancelled) {
                            continue;
                        }
                        throw err;
                    }
                }
            }
        } catch (error) {
            if (!error || error.name !== "AbortError") {
                this.notifyError(error);
            }
        } finally {
            for (const p of pendingBubbles) {
                this._activeUploads.delete(p.id);
            }
            if (!this._destroyed && this.state.activeId === chatId) {
                await Promise.all([this.refreshSidebar(true), this.syncThread(true)]);
                for (const p of pendingBubbles) {
                    this.removePendingMessage(p);
                }
                this.scrollToBottom();
            }
            // Delay revoking blob URLs slightly so decoded images never flicker during swap
            window.setTimeout(() => {
                for (const item of items) {
                    if (item.previewUrl) {
                        try {
                            URL.revokeObjectURL(item.previewUrl);
                        } catch {
                            // ignore
                        }
                        this._objectUrls = this._objectUrls.filter((u) => u !== item.previewUrl);
                    }
                }
            }, 3000);
        }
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
        if (!this.state.activeId || this.state.attachModal) {
            return;
        }
        const dt = ev.dataTransfer;
        if (dt && dt.types && !Array.from(dt.types).includes("Files")) {
            return;
        }
        this._dragDepth += 1;
        let allImages = false;
        if (dt && dt.items && dt.items.length) {
            const fileItems = Array.from(dt.items).filter(
                (it) => it.kind === "file" && it.type !== "text/uri-list"
            );
            allImages =
                fileItems.length > 0 &&
                fileItems.every((it) => (it.type || "").startsWith("image/"));
        }
        this.state.dragMode = allImages ? "quick" : "document";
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
            this.state.dragTargetHover = "";
        }
    }

    onDropTargetEnter(mode) {
        this.state.dragTargetHover = mode;
    }

    onDropTargetLeave(mode) {
        if (this.state.dragTargetHover === mode) {
            this.state.dragTargetHover = "";
        }
    }

    onDropTargetDrop(mode, ev) {
        ev.preventDefault();
        ev.stopPropagation();
        this._dragDepth = 0;
        this.state.dragActive = false;
        this.state.dragTargetHover = "";
        const files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files.length) {
            this.addFiles(files, { shouldCompress: mode === "quick" });
        }
    }

    onThreadDrop(ev) {
        ev.preventDefault();
        this._dragDepth = 0;
        const preferQuick = this.state.dragMode === "quick";
        this.state.dragActive = false;
        this.state.dragTargetHover = "";
        const files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files.length) {
            this.addFiles(files, { shouldCompress: preferQuick });
        }
    }

    uploadAttachment(file, chatId, { onProgress = null, onRegisterXhr = null } = {}) {
        return new Promise((resolve, reject) => {
            const formData = new FormData();
            formData.append("csrf_token", odoo.csrf_token);
            formData.append("model", "uniom.chat");
            formData.append("id", String(chatId));
            formData.append("ufile", file);
            const xhr = new XMLHttpRequest();
            xhr.open("POST", "/web/binary/upload_attachment", true);
            xhr.withCredentials = true;
            if (onRegisterXhr) {
                onRegisterXhr(xhr);
            }
            if (onProgress && xhr.upload) {
                let lastEmit = 0;
                xhr.upload.onprogress = (ev) => {
                    if (ev.lengthComputable && ev.total > 0) {
                        const now = Date.now();
                        const frac = ev.loaded / ev.total;
                        if (frac >= 0.99 || now - lastEmit >= 80) {
                            lastEmit = now;
                            onProgress(frac);
                        }
                    }
                };
            }
            xhr.onload = () => {
                if (xhr.status < 200 || xhr.status >= 300) {
                    reject(new Error(_t("Upload failed (HTTP %s).", xhr.status)));
                    return;
                }
                let payload = null;
                try {
                    payload = JSON.parse(xhr.responseText || "null");
                } catch {
                    reject(new Error(this.labels.uploadFailed));
                    return;
                }
                const attachment = Array.isArray(payload) ? payload[0] : payload;
                if (!attachment || attachment.error || !attachment.id) {
                    reject(new Error((attachment && attachment.error) || this.labels.uploadFailed));
                    return;
                }
                resolve(attachment);
            };
            xhr.onerror = () => reject(new Error(this.labels.uploadFailed));
            xhr.onabort = () => {
                const err = new Error("Upload aborted");
                err.name = "AbortError";
                reject(err);
            };
            xhr.send(formData);
        });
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
        const rawVal = this.composerRef() ? this.composerRef().value : "";
        const text = rawVal.trim();
        const entities = this.normalizeComposerEntities(rawVal, text, this.state.composerEntities);
        if (!text || (text === editing.original && !entities.length)) {
            this.cancelEdit();
            return;
        }
        this.state.sending = true;
        try {
            const payload = { new_body: text };
            if (entities.length) {
                payload.parse_mode = "HTML";
                payload.entities = entities;
            }
            await this.orm.call("uniom.message", "action_edit_body", [[editing.message.id]], payload);
            this.state.editing = null;
            this.clearComposer();
        } catch (error) {
            this.notifyError(error);
            return;
        } finally {
            this.state.sending = false;
        }
        await Promise.all([this.refreshSidebar(true), this.syncThread(true)]);
    }

    evictMessagesLocally(ids) {
        const drop = new Set(ids);
        this.state.messages = this.applyGrouping(
            this.applyDayDividers(
                this.state.messages.filter((m) => !drop.has(m.id))
            )
        );
        this.state.pinnedList = (this.state.pinnedList || []).filter((p) => !drop.has(p.id));
        if (this.state.activeId) {
            this._threadCache.delete(this.state.activeId);
        }
    }

    openDeleteDialog(message) {
        this.state.confirmDialog = {
            title: this.labels.delete,
            message:
                message.direction === "out"
                    ? this.labels.deleteConfirm
                    : this.labels.deleteIncomingConfirm,
            confirmLabel: this.labels.delete,
            confirmClass: "btn-danger",
            action: async () => {
                try {
                    await this.orm.call("uniom.message", "action_delete_message", [[message.id]]);
                } catch (error) {
                    this.notifyError(error);
                    return;
                }
                if (message.direction === "out") {
                    this.evictMessagesLocally([message.id]);
                } else {
                    if (this.state.activeId) {
                        this._threadCache.delete(this.state.activeId);
                    }
                }
                await Promise.all([this.refreshSidebar(true), this.syncThread(true)]);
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

    formatMediaSeconds(sec) {
        const total = Math.max(0, Math.floor(Number(sec) || 0));
        const minutes = Math.floor(total / 60);
        const seconds = total % 60;
        const formatted = `${minutes}:${String(seconds).padStart(2, "0")}`;
        return this.isJalali ? this.toFaDigits(formatted) : formatted;
    }

    _ensureAudioPlayer() {
        if (!this._audioPlayer) {
            const audio = new Audio();
            audio.preload = "metadata";
            audio.addEventListener("loadedmetadata", () => {
                const att = this._audioAttachment;
                const duration = Number(audio.duration);
                if (att && att.id && Number.isFinite(duration) && duration > 0) {
                    this.state.voiceDurations = {
                        ...this.state.voiceDurations,
                        [att.id]: this.formatMediaSeconds(duration),
                    };
                }
            });
            audio.addEventListener("timeupdate", () => {
                const att = this._audioAttachment;
                if (!att || !att.id) {
                    return;
                }
                const current = Number(audio.currentTime) || 0;
                this.state.voiceCurrentTimes = {
                    ...this.state.voiceCurrentTimes,
                    [att.id]: this.formatMediaSeconds(current),
                };
                if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
                    return;
                }
                if (!this.state.voiceDurations[att.id]) {
                    this.state.voiceDurations = {
                        ...this.state.voiceDurations,
                        [att.id]: this.formatMediaSeconds(audio.duration),
                    };
                }
                const ratio = Math.max(0, Math.min(1, current / audio.duration));
                this.state.voiceProgress = {
                    ...this.state.voiceProgress,
                    [att.id]: ratio,
                };
            });
            audio.addEventListener("ended", () => {
                this.onVoiceEnded(this._audioAttachment);
            });
            audio.addEventListener("pause", () => {
                if (this._audioAttachment && this.state.voicePlayingId === this._audioAttachment.id) {
                    this.state.voicePlayingId = null;
                }
                if (this.state.audioMiniPlayer && this.state.audioMiniPlayer.playing) {
                    this.state.audioMiniPlayer = { ...this.state.audioMiniPlayer, playing: false };
                }
            });
            audio.addEventListener("error", () => {
                if (this._audioAttachment && this.state.voicePlayingId === this._audioAttachment.id) {
                    this.state.voicePlayingId = null;
                }
                if (this.state.audioMiniPlayer && this.state.audioMiniPlayer.playing) {
                    this.state.audioMiniPlayer = { ...this.state.audioMiniPlayer, playing: false };
                }
                if (audio.src) {
                    this.notificationService.add(this.labels.audioPlayError, { type: "warning" });
                }
            });
            this._audioPlayer = audio;
        }
        return this._audioPlayer;
    }

    destroyManagedAudio() {
        if (this._audioPlayer) {
            try {
                this._audioPlayer.pause();
                this._audioPlayer.src = "";
            } catch {
                // ignore
            }
            this._audioPlayer = null;
        }
        this._audioAttachment = null;
    }

    toggleVoice(attachment, message = null) {
        if (!attachment || !attachment.contentUrl) {
            return;
        }
        const audio = this._ensureAudioPlayer();
        const isSame = this._audioAttachment && this._audioAttachment.id === attachment.id;
        if (isSame && !audio.paused) {
            audio.pause();
            this.state.voicePlayingId = null;
            if (this.state.audioMiniPlayer && this.state.audioMiniPlayer.id === attachment.id) {
                this.state.audioMiniPlayer = { ...this.state.audioMiniPlayer, playing: false };
            }
            return;
        }
        if (!isSame) {
            audio.pause();
            this._audioAttachment = attachment;
            audio.src = attachment.contentUrl;
        }
        audio.playbackRate = this.state.voiceRate || 1;
        this.state.voicePlayingId = attachment.id;
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === "function") {
            playPromise.catch((err) => {
                if (err && err.name === "AbortError") {
                    return;
                }
                if (this.state.voicePlayingId === attachment.id) {
                    this.state.voicePlayingId = null;
                }
                if (this.state.audioMiniPlayer && this.state.audioMiniPlayer.id === attachment.id) {
                    this.state.audioMiniPlayer = { ...this.state.audioMiniPlayer, playing: false };
                }
            });
        }
        this.state.audioMiniPlayer = {
            id: attachment.id,
            chatId: this.state.activeId || null,
            title: attachment.isVoice
                ? (message && message.sender_name) || (this.state.activeChat && this.state.activeChat.display_name) || this.labels.voice
                : attachment.name || this.labels.audio,
            subtitle: attachment.isVoice ? this.labels.voice : (attachment.sizeLabel || this.labels.audio),
            playing: true,
            messageId: message ? message.id : null,
        };
    }

    toggleMiniPlayerPlay() {
        const mini = this.state.audioMiniPlayer;
        if (!mini || !this._audioPlayer) {
            this.state.audioMiniPlayer = null;
            return;
        }
        const audio = this._audioPlayer;
        if (audio.paused) {
            audio.playbackRate = this.state.voiceRate || 1;
            audio.play().catch(() => {});
            this.state.voicePlayingId = mini.id;
            this.state.audioMiniPlayer = { ...mini, playing: true };
        } else {
            audio.pause();
            this.state.voicePlayingId = null;
            this.state.audioMiniPlayer = { ...mini, playing: false };
        }
    }

    jumpToMiniPlayerMessage() {
        const mini = this.state.audioMiniPlayer;
        if (!mini || !mini.messageId) {
            return;
        }
        if (mini.chatId && mini.chatId !== this.state.activeId) {
            this.openChatById(mini.chatId, mini.messageId);
        } else {
            this.scrollToMessage({ id: mini.messageId });
        }
    }

    closeAudioMiniPlayer() {
        if (this._audioPlayer && !this._audioPlayer.paused) {
            this._audioPlayer.pause();
        }
        this.state.voicePlayingId = null;
        this.state.audioMiniPlayer = null;
    }

    cycleAudioRate() {
        const rates = [1, 1.5, 2];
        const idx = rates.indexOf(this.state.voiceRate || 1);
        const next = rates[(idx + 1) % rates.length];
        this.state.voiceRate = next;
        if (this._audioPlayer) {
            this._audioPlayer.playbackRate = next;
        }
    }

    _seekAudioToClientX(attachment, el, clientX) {
        if (!attachment || !el) {
            return;
        }
        const rect = el.getBoundingClientRect();
        if (!rect.width) {
            return;
        }
        const isElementRtl = window.getComputedStyle(el).direction === "rtl";
        let ratio = (clientX - rect.left) / rect.width;
        if (isElementRtl) {
            ratio = 1 - ratio;
        }
        ratio = Math.max(0, Math.min(1, ratio));
        const audio = this._ensureAudioPlayer();
        if (!this._audioAttachment || this._audioAttachment.id !== attachment.id) {
            // Load the track so scrubbing on an unplayed voice jumps cleanly
            this._audioAttachment = attachment;
            audio.src = attachment.contentUrl;
        }
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
            audio.currentTime = ratio * audio.duration;
            this.state.voiceCurrentTimes = {
                ...this.state.voiceCurrentTimes,
                [attachment.id]: this.formatMediaSeconds(audio.currentTime),
            };
        } else {
            const pendingRatio = ratio;
            audio.addEventListener(
                "loadedmetadata",
                () => {
                    if (
                        this._audioAttachment &&
                        this._audioAttachment.id === attachment.id &&
                        Number.isFinite(audio.duration) &&
                        audio.duration > 0
                    ) {
                        audio.currentTime = pendingRatio * audio.duration;
                    }
                },
                { once: true }
            );
        }
        this.state.voiceProgress = {
            ...this.state.voiceProgress,
            [attachment.id]: ratio,
        };
    }

    seekAudio(attachment, ev) {
        this._seekAudioToClientX(attachment, ev.currentTarget, ev.clientX);
    }

    onAudioScrubStart(attachment, ev) {
        if (ev.button !== undefined && ev.button !== 0) {
            return;
        }
        const el = ev.currentTarget;
        ev.stopPropagation();
        this._seekAudioToClientX(attachment, el, ev.clientX);
        const onMove = (moveEv) => {
            this._seekAudioToClientX(attachment, el, moveEv.clientX);
        };
        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    }

    onVoiceTimeUpdate(attachment, ev) {
        const audio = ev.target;
        if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) {
            return;
        }
        const ratio = Math.max(0, Math.min(1, audio.currentTime / audio.duration));
        this.state.voiceProgress = {
            ...this.state.voiceProgress,
            [attachment.id]: ratio,
        };
        this.state.voiceCurrentTimes = {
            ...this.state.voiceCurrentTimes,
            [attachment.id]: this.formatMediaSeconds(audio.currentTime),
        };
    }

    onVoiceMetadata(attachment, ev) {
        const duration = Number(ev.target.duration);
        if (!Number.isFinite(duration)) {
            return;
        }
        const formatted = this.formatMediaSeconds(duration);
        UNIOM_STORE.voiceDurations.set(attachment.id, formatted);
        this.state.voiceDurations = {
            ...this.state.voiceDurations,
            [attachment.id]: formatted,
        };
    }

    onVoiceEnded(attachment) {
        this.state.voicePlayingId = null;
        if (attachment && attachment.id) {
            this.state.voiceProgress = {
                ...this.state.voiceProgress,
                [attachment.id]: 0,
            };
        }
        if (this.state.audioMiniPlayer) {
            this.state.audioMiniPlayer = { ...this.state.audioMiniPlayer, playing: false };
        }
    }

    voiceBarPlayed(attachment, barIndex, totalBars = 30) {
        return this.voiceBarPlayedById(attachment && attachment.id, barIndex, totalBars);
    }

    voiceBarPlayedById(attId, barIndex, totalBars = 30) {
        const prog = (attId && this.state.voiceProgress && this.state.voiceProgress[attId]) || 0;
        return prog > 0 && barIndex / totalBars <= prog;
    }

    audioMiniProgressPercent() {
        const mini = this.state.audioMiniPlayer;
        if (!mini || !mini.id) {
            return 0;
        }
        return Math.round(((this.state.voiceProgress && this.state.voiceProgress[mini.id]) || 0) * 1000) / 10;
    }

    audioMiniTimeLabel() {
        const mini = this.state.audioMiniPlayer;
        if (!mini || !mini.id) {
            return "";
        }
        const cur = this.state.voiceCurrentTimes && this.state.voiceCurrentTimes[mini.id];
        const dur = this.state.voiceDurations && this.state.voiceDurations[mini.id];
        if (cur && dur) {
            return `${cur} / ${dur}`;
        }
        return cur || dur || "";
    }

    onVideoMetadata(attachment, ev) {
        this.onThreadMediaLoad();
        this.primeVideo(ev);
        const target = ev && ev.target;
        const duration = Number(target && target.duration);
        if (attachment && attachment.id && Number.isFinite(duration) && duration > 0) {
            this.state.videoDurations = {
                ...this.state.videoDurations,
                [attachment.id]: this.formatMediaSeconds(duration),
            };
        }
        const vw = Number(target && target.videoWidth);
        const vh = Number(target && target.videoHeight);
        if (attachment && attachment.id && vw > 0 && vh > 0) {
            const cur = this.state.videoDims[attachment.id];
            if (!cur || cur.w !== vw || cur.h !== vh) {
                this.state.videoDims = {
                    ...this.state.videoDims,
                    [attachment.id]: { w: vw, h: vh },
                };
            }
        }
    }

    formatMediaDuration(seconds) {
        const sec = Number(seconds);
        if (!Number.isFinite(sec) || sec <= 0) {
            return "";
        }
        return this.formatMediaSeconds(sec);
    }

    videoDurationLabel(msg, att) {
        if (att && att.id && this.state.videoDurations[att.id]) {
            return this.state.videoDurations[att.id];
        }
        if (msg && msg.media_duration) {
            return this.formatMediaDuration(msg.media_duration);
        }
        return (att && att.sizeLabel) || "";
    }

    mediaAspectStyle(msg, att = null) {
        let w = Number(msg && msg.media_width) || 0;
        let h = Number(msg && msg.media_height) || 0;
        if ((!w || !h) && att && att.id) {
            const cachedDim = this.state.videoDims[att.id] || UNIOM_STORE.mediaDims.get(att.id);
            if (cachedDim && cachedDim.w && cachedDim.h) {
                w = cachedDim.w;
                h = cachedDim.h;
            }
        }
        if (w > 0 && h > 0) {
            const clamped = Math.max(0.58, Math.min(1.85, w / h));
            return `aspect-ratio: ${clamped.toFixed(3)};`;
        }
        return "";
    }

    async openDocPreview(attachment) {
        if (!attachment) {
            return;
        }
        const mime = (attachment.mimetype || "").toLowerCase();
        const ext = (attachment.ext || "").toLowerCase();
        const isPdf = mime === "application/pdf" || ext === "pdf";
        const isImg = mime.startsWith("image/");
        const isText =
            mime.startsWith("text/") ||
            mime.includes("json") ||
            mime.includes("xml") ||
            ["txt", "json", "csv", "md", "log", "xml", "yml", "yaml", "py", "js", "html", "css"].includes(ext);
        this.state.docPreview = {
            attachment,
            kind: isPdf ? "pdf" : (isImg ? "image" : (isText ? "text" : "other")),
            loading: isText,
            textContent: "",
        };
        if (isText) {
            try {
                const resp = await fetch(attachment.contentUrl);
                const raw = await resp.text();
                if (this.state.docPreview && this.state.docPreview.attachment.id === attachment.id) {
                    this.state.docPreview = {
                        ...this.state.docPreview,
                        loading: false,
                        textContent: raw.slice(0, 120000),
                    };
                }
            } catch {
                if (this.state.docPreview && this.state.docPreview.attachment.id === attachment.id) {
                    this.state.docPreview = {
                        ...this.state.docPreview,
                        kind: "other",
                        loading: false,
                    };
                }
            }
        }
    }

    closeDocPreview() {
        this.state.docPreview = null;
    }

    docPreviewPdfUrl() {
        const url =
            this.state.docPreview &&
            this.state.docPreview.attachment &&
            this.state.docPreview.attachment.contentUrl;
        if (!url) {
            return "";
        }
        return `/web/static/lib/pdfjs/web/viewer.html?file=${encodeURIComponent(url)}`;
    }

    primeVideo(ev) {
        // pull the first frame into view; Chromium keeps a black poster
        // until the media is seeked, which looked like a broken attachment
        const video = ev.target;
        if (!video || video.currentTime) {
            return;
        }
        const duration = Number(video.duration);
        if (!Number.isFinite(duration) || duration <= 0) {
            return;
        }
        try {
            video.currentTime = Math.min(0.1, duration / 2);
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
        const editableKinds = ["text", "photo", "video", "document", "audio", "voice"];
        const canEdit =
            message.direction === "out" &&
            editableKinds.includes(message.message_kind || message.kind) &&
            message.state === "sent" &&
            !message.deleted;
        const canDelete = !message.optimistic;
        const canForward = !message.optimistic && !message.deleted;
        const canSelect = !message.optimistic;
        const canReply =
            !message.optimistic && !message.deleted && Boolean(message.uniom_message_id);
        const canPin =
            !message.optimistic && !message.deleted && Boolean(message.uniom_message_id);
        if (this.isServiceMessage(message)) {
            return;
        }
        const itemCount =
            1 + Number(canCopy) + Number(canEdit) + Number(canDelete) +
            Number(canForward) + Number(canReply) + Number(canPin) + Number(canSelect);
        const menuHeight = 20 + itemCount * 40;
        const menuWidth = 228;
        const x = Math.max(8, Math.min(point, window.innerWidth - menuWidth - 8));
        const flippedY = pointY + menuHeight + 12 > window.innerHeight;
        const y = flippedY
            ? Math.max(8, Math.min(pointY - menuHeight, window.innerHeight - menuHeight - 12))
            : Math.max(8, Math.min(pointY, window.innerHeight - menuHeight - 12));
        this.state.menu = {
            message,
            x,
            y,
            originY: flippedY ? "bottom" : "top",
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
        const originY = menu.originY || "top";
        return `left:${menu.x}px;top:${menu.y}px;transform-origin:${this.isRtl ? "right" : "left"} ${originY};`;
    }

    async copyMessage() {
        const menu = this.state.menu;
        const msg = menu && menu.message;
        const rawText = ((msg && msg.body) || "").trim();
        const text = msg && !msg.entities_json ? this.stripMarkdownForPreview(rawText) : rawText;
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
            confirmLabel: this.labels.delete,
            confirmClass: "btn-danger",
            action: async () => {
                if (this.state.deletingSelection) {
                    return;
                }
                this.state.deletingSelection = true;
                const deletedOutIds = [];
                try {
                    for (const message of messages) {
                        await this.orm.call("uniom.message", "action_delete_message", [
                            [message.id],
                        ]);
                        if (message.direction === "out") {
                            deletedOutIds.push(message.id);
                        }
                    }
                } catch (error) {
                    this.notifyError(error);
                    return;
                } finally {
                    this.state.deletingSelection = false;
                }
                if (deletedOutIds.length) {
                    this.evictMessagesLocally(deletedOutIds);
                } else if (this.state.activeId) {
                    this._threadCache.delete(this.state.activeId);
                }
                this.cancelSelection();
                await Promise.all([this.refreshSidebar(true), this.syncThread(true)]);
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
            comment: "",
            selected: [],
        };
    }

    openForwardMessage(message) {
        if (!message || message.optimistic || message.deleted) {
            return;
        }
        this.state.forward = {
            message,
            messages: [message],
            busy: false,
            query: "",
            comment: "",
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
        this.openForwardMessage(menu.message);
    }

    closeForward() {
        this.state.forward = null;
    }

    onForwardKeydown(ev) {
        if (ev && ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            this.closeForward();
        }
    }

    get forwardSelectedChats() {
        const forward = this.state.forward;
        if (!forward || !(forward.selected || []).length) {
            return [];
        }
        const source = this.state.allChatsSnapshot.length
            ? this.state.allChatsSnapshot
            : this.state.chats;
        const byId = new Map(source.map((c) => [c.id, c]));
        return forward.selected.map((id) => byId.get(id)).filter(Boolean);
    }

    onForwardComment(ev) {
        if (this.state.forward) {
            this.state.forward.comment = ev.target.value || "";
        }
    }

    get savedMessagesChat() {
        const source = this.state.allChatsSnapshot.length
            ? this.state.allChatsSnapshot
            : this.state.chats;
        const ownIds = this.state.ownUserIds || {};
        const byOwnId = source.find((c) => {
            if (c.chat_type !== "private") {
                return false;
            }
            const connId = Array.isArray(c.connection_id) ? c.connection_id[0] : c.connection_id;
            const ownId = connId ? ownIds[connId] : null;
            return Boolean(ownId && String(c.chat_id) === String(ownId));
        });
        if (byOwnId) {
            return byOwnId;
        }
        return source.find(
            (c) =>
                c.chat_type === "private" &&
                (String(c.messenger_title || "").toLowerCase().includes("saved") ||
                    String(c.messenger_title || "").includes("ذخیره"))
        ) || null;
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
        const source = this.state.allChatsSnapshot.length
            ? this.state.allChatsSnapshot
            : this.state.chats;
        const query = (forward.query || "").toLowerCase();
        if (!query) {
            return source;
        }
        return source.filter((chat) => {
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
        const comment = (forward.comment || "").trim();
        const hideSender = Boolean(forward.hideSender);
        try {
            for (let i = 0; i < messages.length; i += 1) {
                const message = messages[i];
                const kwargs = {};
                if (i === messages.length - 1 && comment) {
                    kwargs.comment = comment;
                }
                if (hideSender) {
                    kwargs.hide_sender = true;
                }
                await this.orm.call(
                    "uniom.message",
                    "action_forward",
                    [[message.id], chatIds],
                    kwargs
                );
            }
        } catch (error) {
            forward.busy = false;
            this.notifyError(error);
            return;
        }
        this.state.forward = null;
        this.cancelSelection();
        this.notificationService.add(this.labels.forwarded, { type: "success" });
        await this.refreshSidebar(true);
        if (chatIds.includes(this.state.activeId)) {
            await this.syncThread(true);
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

    getProfileCache(chatId) {
        const entry = this._profileCache.get(chatId);
        if (!entry) {
            return null;
        }
        if (Date.now() - entry.at > PROFILE_CACHE_TTL_MS) {
            this._profileCache.delete(chatId);
            return null;
        }
        this._profileCache.delete(chatId);
        this._profileCache.set(chatId, entry);
        return entry;
    }

    putProfileCache(chatId) {
        if (!chatId) {
            return;
        }
        if (this._profileCache.has(chatId)) {
            this._profileCache.delete(chatId);
        }
        this._profileCache.set(chatId, {
            at: Date.now(),
            activeTab: this.state.profileTab,
            scrollTop: this.profileScrollRef() ? this.profileScrollRef().scrollTop : 0,
            items: { ...this.state.profileServerItems },
            meta: { ...this.state.profileTabMeta },
            members: [...(this.state.profileMembers || [])],
            membersCursor: this.state.profileMembersCursor,
            partner: this.state.profilePartner,
        });
        while (this._profileCache.size > PROFILE_CACHE_MAX) {
            const oldestKey = this._profileCache.keys().next().value;
            this._profileCache.delete(oldestKey);
        }
    }

    async openProfile() {
        const chat = this.state.activeChat;
        if (!chat) {
            return;
        }
        const isGroup = ["group", "supergroup"].includes(chat.chat_type);
        this.state.profileOpen = true;
        // Channels default to Media tab (subscribers list often restricted by platforms)
        this.state.profileTab = isGroup ? "members" : "media";
        const cached = this.getProfileCache(chat.id);
        if (cached) {
            if (cached.activeTab) {
                this.state.profileTab = cached.activeTab;
            }
            this.state.profilePartner = cached.partner || null;
            this.state.profileMembers = cached.members || [];
            this.state.profileMembersCursor = cached.membersCursor || false;
            this.state.profileMembersError = "";
            this.state.profileMemberQuery = "";
            this.state.profileServerItems = cached.items || {};
            this.state.profileTabMeta = cached.meta || {};
            if (this.state.profileTab === "members" && !this.state.profileMembers.length) {
                this.loadMembers(true);
            } else if (this.state.profileTab !== "members" && !this.state.profileServerItems[this.state.profileTab]) {
                this.loadProfileTabItems(this.state.profileTab);
            }
            if (cached.scrollTop) {
                this.nextFrame().then(() => {
                    if (this.profileScrollRef()) {
                        this.profileScrollRef().scrollTop = cached.scrollTop;
                    }
                });
            }
            return;
        }
        this.state.profilePartner = null;
        this.state.profileMembers = [];
        this.state.profileMembersCursor = false;
        this.state.profileMembersError = "";
        this.state.profileMemberQuery = "";
        this.state.profileServerItems = {};
        this.state.profileTabMeta = {};
        if (isGroup) {
            this.loadMembers(true);
        } else {
            this.loadProfileTabItems(this.state.profileTab);
        }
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
                this.putProfileCache(chat.id);
            }
        } catch {
            if (this.state.activeChat && this.state.activeChat.id === chat.id) {
                this.state.profilePartner = null;
            }
        }
    }

    toggleProfile() {
        if (this.state.profileOpen) {
            this.closeProfile();
        } else {
            this.openProfile();
        }
    }

    closeProfile() {
        if (this.state.activeChat) {
            this.putProfileCache(this.state.activeChat.id);
        }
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
            if (!this.state.profileMembers.length) {
                this.loadMembers(true);
            }
        } else if (!this.state.profileServerItems[key]) {
            this.loadProfileTabItems(key);
        }
    }

    profileTabLoading() {
        const tab = this.state.profileTab;
        if (tab === "members") {
            return Boolean(this.state.profileMembersLoading);
        }
        const meta = this.state.profileTabMeta && this.state.profileTabMeta[tab];
        return Boolean((meta && meta.loading) || this.state.profileServerLoading);
    }

    profileTabHasMore() {
        const chat = this.state.activeChat;
        const tab = this.state.profileTab;
        if (!chat) {
            return false;
        }
        if (tab === "members") {
            return Boolean(this.state.profileMembersCursor);
        }
        const meta = this.state.profileTabMeta && this.state.profileTabMeta[tab];
        if (!meta) {
            return false;
        }
        if (meta.hasMore) {
            return true;
        }
        return !this._gatewayHistoryExhausted.has(chat.id) && (meta.remoteMisses || 0) < 2;
    }

    onProfileScroll(ev) {
        const el = (ev && ev.target) || this.profileScrollRef();
        const chat = this.state.activeChat;
        if (!el || !chat || !this.state.profileOpen) {
            return;
        }
        if (el.scrollHeight - el.scrollTop - el.clientHeight > 260) {
            return;
        }
        const tab = this.state.profileTab;
        if (tab === "members") {
            if (this.state.profileMembersCursor && !this.state.profileMembersLoading) {
                this.loadMembers(false);
            }
            return;
        }
        const meta = (this.state.profileTabMeta && this.state.profileTabMeta[tab]) || {};
        if (meta.loading || this.state.profileServerLoading) {
            return;
        }
        if (meta.hasMore) {
            this.loadProfileTabItems(tab, { append: true });
        } else if (
            !this._gatewayHistoryExhausted.has(chat.id) &&
            !this._profileHistoryPulling &&
            (meta.remoteMisses || 0) < 2
        ) {
            this.pullOlderHistoryForProfile(tab);
        }
    }

    async pullOlderHistoryForProfile(tab) {
        const chat = this.state.activeChat;
        if (!chat || this._profileHistoryPulling || this._gatewayHistoryExhausted.has(chat.id)) {
            return;
        }
        this._profileHistoryPulling = true;
        const prevMeta = (this.state.profileTabMeta && this.state.profileTabMeta[tab]) || {};
        this.state.profileTabMeta = {
            ...this.state.profileTabMeta,
            [tab]: { ...prevMeta, loading: true },
        };
        try {
            const beforeGatewayId = prevMeta.oldestGatewayId || null;
            const outcome = await this.fetchGatewayHistory(chat.id, 60, beforeGatewayId);
            if (this._destroyed || !this.state.activeChat || this.state.activeChat.id !== chat.id) {
                return;
            }
            if (outcome && outcome.result && outcome.result.exhausted) {
                this._gatewayHistoryExhausted.add(chat.id);
            }
            const loaded = Number((outcome && outcome.result && outcome.result.loaded) || 0);
            const prevCount = ((this.state.profileServerItems && this.state.profileServerItems[tab]) || []).length;
            await this.loadProfileTabItems(tab, { append: true });
            const nextCount = ((this.state.profileServerItems && this.state.profileServerItems[tab]) || []).length;
            const latestMeta = (this.state.profileTabMeta && this.state.profileTabMeta[tab]) || {};
            const remoteMisses = nextCount > prevCount ? 0 : (prevMeta.remoteMisses || 0) + (loaded > 0 ? 1 : 2);
            this.state.profileTabMeta = {
                ...this.state.profileTabMeta,
                [tab]: { ...latestMeta, loading: false, remoteMisses },
            };
            this.putProfileCache(chat.id);
        } finally {
            this._profileHistoryPulling = false;
            const curMeta = (this.state.profileTabMeta && this.state.profileTabMeta[tab]) || {};
            if (curMeta.loading) {
                this.state.profileTabMeta = {
                    ...this.state.profileTabMeta,
                    [tab]: { ...curMeta, loading: false },
                };
            }
        }
    }

    async loadProfileTabItems(tab, { append = false } = {}) {
        const chat = this.state.activeChat;
        if (!chat || !tab || tab === "members") {
            return;
        }
        const existing = append ? (this.state.profileServerItems[tab] || []) : [];
        const prevMeta = (this.state.profileTabMeta && this.state.profileTabMeta[tab]) || {};
        const offset = append ? existing.length : 0;
        this.state.profileServerLoading = !append;
        this.state.profileTabMeta = {
            ...this.state.profileTabMeta,
            [tab]: { ...prevMeta, loading: true },
        };
        try {
            const res = await this.silentOrm.call("uniom.chat", "get_profile_items", [[chat.id]], {
                tab,
                limit: PROFILE_PAGE_SIZE,
                offset,
            });
            if (this._destroyed || !this.state.activeChat || this.state.activeChat.id !== chat.id) {
                return;
            }
            this.ingestInlineAttachments(res && res.attachments);
            const rows = (res && res.items) || [];
            const decorated = rows.map((row) => this.decorateMessage(row, this._attachmentCache));
            let merged;
            if (append) {
                const seenIds = new Set(existing.map((m) => m.id));
                merged = [...existing, ...decorated.filter((m) => !seenIds.has(m.id))];
            } else {
                merged = decorated;
            }
            this.state.profileServerItems = {
                ...this.state.profileServerItems,
                [tab]: merged,
            };
            this.state.profileTabMeta = {
                ...this.state.profileTabMeta,
                [tab]: {
                    offset: merged.length,
                    hasMore: Boolean(res && res.has_more),
                    loading: false,
                    oldestGatewayId: (res && res.oldest_gateway_id) || prevMeta.oldestGatewayId || false,
                    remoteMisses: prevMeta.remoteMisses || 0,
                },
            };
            this.putProfileCache(chat.id);
        } catch {
            // Fall back to in-memory thread rows gracefully
            this.state.profileTabMeta = {
                ...this.state.profileTabMeta,
                [tab]: { ...prevMeta, loading: false, hasMore: false },
            };
        } finally {
            this.state.profileServerLoading = false;
        }
    }

    get profileTabs() {
        const tabs = [];
        if (this.state.activeChat && ["group", "supergroup", "channel"].includes(this.state.activeChat.chat_type)) {
            tabs.push({ key: "members", label: this.labels.members });
        }
        tabs.push(
            { key: "media", label: this.labels.media },
            { key: "files", label: this.labels.files },
            { key: "links", label: this.labels.links },
            { key: "music", label: this.labels.music },
            { key: "voice", label: this.labels.voiceMessages }
        );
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
        this.state.profileMembersError = "";
        try {
            const result = await this.silentOrm.call("uniom.chat", "action_get_members", [[chat.id]], {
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
        } catch {
            // Render graceful inline empty state instead of a jarring red 503 toast
            this.state.profileMembersError = this.labels.membersUnavailable;
        } finally {
            this.state.profileMembersLoading = false;
        }
    }

    onMemberSearch(ev) {
        this.state.profileMemberQuery = ev.target.value || "";
        window.clearTimeout(this._memberSearchTimer);
        this._memberSearchTimer = window.setTimeout(() => {
            this.loadMembers(true);
        }, 250);
    }

    memberAvatarStyle(member) {
        const key = (member && (member.username || member.name || String(member.id))) || "";
        return this.peerAvatarStyle(key);
    }

    formatMemberStatus(status) {
        const key = String(status || "").toLowerCase();
        if (key === "creator" || key === "owner") {
            return this.labels.ownerBadge;
        }
        if (key === "administrator" || key === "admin") {
            return this.labels.adminBadge;
        }
        return "";
    }

    async openMemberChat(member) {
        if (!member) {
            return;
        }
        const source = this.state.allChatsSnapshot.length ? this.state.allChatsSnapshot : this.state.chats;
        const match = source.find(
            (c) =>
                (member.username &&
                    c.messenger_username &&
                    c.messenger_username.toLowerCase() === member.username.toLowerCase()) ||
                (member.id && String(c.chat_id) === String(member.id))
        );
        if (match) {
            this.closeProfile();
            await this.openChat(match.id);
            return;
        }
        const chat = this.state.activeChat;
        const connId =
            chat &&
            (Array.isArray(chat.connection_id) ? chat.connection_id[0] : chat.connection_id);
        if (!connId || !member.id) {
            return;
        }
        try {
            const res = await this.orm.call(
                "uniom.chat",
                "action_open_or_create_contact_chat",
                [],
                {
                    connection_id: connId,
                    contact_id: member.id,
                    name: member.name || "",
                    username: member.username || "",
                }
            );
            if (res && res.chat_id) {
                this.closeProfile();
                await this.refreshSidebar(true);
                await this.openChatById(res.chat_id);
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    async copyProfileValue(value) {
        if (!value) {
            return;
        }
        try {
            await navigator.clipboard.writeText(String(value));
            this.notificationService.add(this.labels.copiedToClipboard, { type: "info" });
        } catch {
            // clipboard unavailable
        }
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
        const tab = this.state.profileTab;
        const serverRows = this.state.profileServerItems && this.state.profileServerItems[tab];
        const source = Array.isArray(serverRows) ? serverRows : this.state.messages;
        const items = [];
        for (const message of source) {
            const atts = message.attachments || [];
            if (atts.length) {
                for (const attachment of atts) {
                    if (tab === "media" && (attachment.isImage || attachment.isVideo)) {
                        items.push({ key: `att-${attachment.id}`, attachment, message, pending: false });
                    } else if (tab === "files" && attachment.isFile) {
                        items.push({ key: `att-${attachment.id}`, attachment, message, pending: false });
                    } else if (tab === "music" && attachment.isAudio && !attachment.isVoice) {
                        items.push({ key: `att-${attachment.id}`, attachment, message, pending: false });
                    } else if (tab === "voice" && attachment.isVoice) {
                        items.push({ key: `att-${attachment.id}`, attachment, message, pending: false });
                    }
                }
            } else if (message.pendingMedia) {
                const pm = message.pendingMedia;
                if (tab === "media" && (pm.isImage || pm.isVideo)) {
                    items.push({ key: `pm-${message.id}`, attachment: null, pendingMedia: pm, message, pending: true });
                } else if (tab === "files" && !pm.isImage && !pm.isVideo && !pm.isAudio && !pm.isVoice) {
                    items.push({ key: `pm-${message.id}`, attachment: null, pendingMedia: pm, message, pending: true });
                } else if (tab === "music" && pm.isAudio && !pm.isVoice) {
                    const streamAtt = this.makeStreamingAttachment(message);
                    if (streamAtt) {
                        items.push({ key: `pm-${message.id}`, attachment: streamAtt, pendingMedia: pm, message, pending: true });
                    }
                } else if (tab === "voice" && pm.isVoice) {
                    const streamAtt = this.makeStreamingAttachment(message);
                    if (streamAtt) {
                        items.push({ key: `pm-${message.id}`, attachment: streamAtt, pendingMedia: pm, message, pending: true });
                    }
                }
            }
            if (tab === "links") {
                for (const token of message.tokens || []) {
                    if (token.url) {
                        items.push({ key: `lnk-${message.id}-${items.length}`, url: token.url, text: token.text, message });
                    }
                }
            }
        }
        return items;
    }

    async reactToMessage(msg, emoji) {
        if (!msg || typeof msg.id !== "number") {
            return;
        }
        this.closeMessageMenu();
        try {
            const res = await this.orm.call(
                "uniom.message",
                "action_set_reaction",
                [[msg.id]],
                { emoji: emoji || "" }
            );
            if (res && Array.isArray(res.reactions)) {
                msg.reactions = res.reactions;
                msg.reactions_json = JSON.stringify(res.reactions);
                this.state.messages = [...this.state.messages];
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    async votePoll(msg, optionIndex) {
        if (!msg || typeof msg.id !== "number" || (msg.extra && msg.extra.isClosed)) {
            return;
        }
        try {
            const res = await this.orm.call(
                "uniom.message",
                "action_vote_poll",
                [[msg.id], optionIndex]
            );
            if (res && res.ok) {
                msg.poll_options_json = JSON.stringify(res.options || []);
                msg.poll_total_voters = res.total_voters || 0;
                msg.extra = this.buildExtra(msg);
                this.state.messages = [...this.state.messages];
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    async stopPoll(msg) {
        if (!msg || typeof msg.id !== "number") {
            return;
        }
        try {
            const res = await this.orm.call("uniom.message", "action_stop_poll", [[msg.id]]);
            if (res && res.ok) {
                msg.poll_is_closed = true;
                msg.extra = this.buildExtra(msg);
                this.state.messages = [...this.state.messages];
            }
        } catch (error) {
            this.notifyError(error);
        }
    }

    toggleForwardHideSender() {
        if (this.state.forward) {
            this.state.forward.hideSender = !this.state.forward.hideSender;
        }
    }

    async onProfileMediaClick(item) {
        if (!item) {
            return;
        }
        if (item.attachment) {
            this.openLightbox(item.attachment, item.message);
            return;
        }
        if (item.pending && item.message && item.pendingMedia) {
            if (item.pendingMedia.isVideo || item.pendingMedia.isImage) {
                this.openPendingMediaInLightbox(item.message);
                return;
            }
            if (item.pendingMedia.canDownload) {
                await this.downloadMessageMedia(item.message);
                if (this.state.profileOpen) {
                    this._profileCache.delete(this.state.activeId);
                    await this.loadProfileTabItems(this.state.profileTab);
                }
            }
        }
    }

    profileRowValue(key) {
        const partner = this.state.profilePartner || {};
        const chat = this.state.activeChat || {};
        if (key === "phone") {
            let phone = partner.phone || "";
            if (!phone && chat.chat_id && String(chat.chat_id).startsWith("+")) {
                phone = String(chat.chat_id);
            }
            return this.isJalali ? this.toFaDigits(phone) : phone;
        }
        if (key === "email") {
            return partner.email || "";
        }
        if (key === "username") {
            return chat.messenger_username ? `@${chat.messenger_username}` : "";
        }
        if (key === "invite_link") {
            return chat.invite_link || "";
        }
        return "";
    }

    isDownloadingMedia(msgId) {
        return (this.state.downloadingMediaIds || []).includes(msgId);
    }

    async downloadMessageMedia(msg) {
        if (!msg || !msg.id || this.isDownloadingMedia(msg.id)) {
            return;
        }
        this.state.downloadingMediaIds = [...this.state.downloadingMediaIds, msg.id];
        try {
            const res = await this.silentOrm.call("uniom.message", "action_download_media", [[msg.id]]);
            if (res && res.ok && res.attachment) {
                this.putAttachmentCache(res.attachment.id, res.attachment);
                if (this.state.activeId) {
                    this._profileCache.delete(this.state.activeId);
                }
                await this.syncThread(true);
                this.refreshSidebar(true).catch(() => {});
            } else if (res && res.error) {
                this.notificationService.add(res.error, {
                    title: _t("Uniom"),
                    type: "warning",
                    sticky: false,
                });
                await this.syncThread(true);
            }
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.downloadingMediaIds = this.state.downloadingMediaIds.filter(
                (id) => id !== msg.id
            );
        }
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

    openLinkWizard() {
        this.actionService.doAction("uniom_connector.action_uniom_link_wizard", {
            onClose: () => this.refresh(),
        });
    }

    openSetupWizard() {
        this.actionService.doAction("uniom_connector.action_uniom_setup_wizard", {
            onClose: () => this.refresh(),
        });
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
            ? [...message.attachment_ids]
            : [];
        const primaryAtt = Array.isArray(message.attachment_id)
            ? message.attachment_id[0]
            : message.attachment_id;
        if (primaryAtt && !attachmentIds.includes(primaryAtt)) {
            attachmentIds.unshift(primaryAtt);
        }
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
        message.reactions = this.parseReactions(message.reactions_json);
        message.deleted = Boolean(message.deleted_on_messenger);
        message.pendingMedia = this.buildPendingMedia(message);
        message.showBody = !message.deleted && this.shouldShowBody(message);
        message.tokens = message.showBody ? this.messageTokens(message) : null;
        if (message.kind === "sticker" && message.attachments.length) {
            message.attachments[0].isSticker = true;
        }
        return message;
    }

    buildPendingMedia(message) {
        if (message.deleted || (message.attachments && message.attachments.length)) {
            return null;
        }
        const mediaKinds = ["photo", "video", "document", "audio", "voice", "sticker"];
        if (!mediaKinds.includes(message.kind)) {
            return null;
        }
        let name = message.media_file_name || "";
        if (!name && message.body) {
            const body = message.body.trim();
            const colonIdx = body.indexOf(":");
            if (colonIdx > 0 && colonIdx < 24) {
                const candidate = body.slice(colonIdx + 1).trim();
                if (candidate && candidate.length <= 120) {
                    name = candidate;
                }
            }
        }
        if (!name) {
            name = this.kindLabel(message.kind);
        }
        const extMeta = this.fileExtensionMeta(name, message.media_mime_type || "");
        return {
            name,
            sizeLabel: message.media_file_size ? this.formatFileSize(message.media_file_size) : "",
            ext: extMeta.ext,
            extClass: extMeta.extClass,
            kind: message.kind,
            isImage:
                message.kind === "photo" ||
                (message.kind !== "audio" &&
                    message.kind !== "voice" &&
                    message.kind !== "video" &&
                    (message.media_mime_type || "").startsWith("image/")),
            isVideo: message.kind === "video",
            isVoice: message.kind === "voice",
            isAudio: message.kind === "audio",
            state: message.media_download_state || "pending",
            error: message.media_download_error || "",
            canDownload: Boolean(message.media_file_id || message.uniom_message_id),
        };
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
        if ((!message.attachments.length && !message.pendingMedia) || message.kind === "text") {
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
            "Photo",
            "Video",
            "Audio",
            "Voice message",
            "Sticker",
            "عکس",
            "ویدیو",
            "صدا",
            "پیام صوتی",
            "استیکر",
        ];
        if (plainLabels.includes(body)) {
            return false;
        }
        if (
            body === labels.document ||
            body.startsWith(`${labels.document}:`) ||
            body.startsWith("Document:") ||
            body.startsWith("سند:") ||
            body.startsWith("فایل:")
        ) {
            return false;
        }
        if (body.startsWith(`${labels.audio}:`) || body.startsWith("Audio:")) {
            return false;
        }
        return true;
    }

    async resolveAttachments(rows) {
        const ids = new Set();
        for (const row of rows) {
            const list = Array.isArray(row.attachment_ids) ? [...row.attachment_ids] : [];
            const primary = Array.isArray(row.attachment_id)
                ? row.attachment_id[0]
                : row.attachment_id;
            if (primary && !list.includes(primary)) {
                list.unshift(primary);
            }
            for (const item of list) {
                if (item && typeof item === "object" && item.id) {
                    this.putAttachmentCache(item.id, item);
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
                const records = await this.silentOrm.read("ir.attachment", missing, ATTACHMENT_FIELDS);
                for (const record of records || []) {
                    this.putAttachmentCache(record.id, record);
                }
            } catch {
                // Unreadable attachments keep a generic download chip below.
            }
        }
        return this._attachmentCache;
    }

    fileExtensionMeta(name, mimetype) {
        const cleanName = String(name || "");
        const dotIdx = cleanName.lastIndexOf(".");
        let ext = dotIdx > 0 ? cleanName.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
        if (!ext && mimetype) {
            if (mimetype.includes("pdf")) {
                ext = "pdf";
            } else if (mimetype.includes("zip") || mimetype.includes("rar") || mimetype.includes("tar")) {
                ext = "zip";
            } else if (mimetype.includes("word")) {
                ext = "doc";
            } else if (mimetype.includes("excel") || mimetype.includes("spreadsheet")) {
                ext = "xls";
            } else if (mimetype.includes("json")) {
                ext = "json";
            } else if (mimetype.includes("csv")) {
                ext = "csv";
            } else if (mimetype.startsWith("text/")) {
                ext = "txt";
            }
        }
        ext = (ext || "file").slice(0, 4).toUpperCase();
        const lower = ext.toLowerCase();
        let extClass = "o_ext_slate";
        if (lower === "pdf") {
            extClass = "o_ext_red";
        } else if (["doc", "docx", "rtf", "odt"].includes(lower)) {
            extClass = "o_ext_blue";
        } else if (["xls", "xlsx", "ods"].includes(lower)) {
            extClass = "o_ext_green";
        } else if (["zip", "rar", "7z", "tar", "gz"].includes(lower)) {
            extClass = "o_ext_amber";
        } else if (["apk", "ipa", "exe", "dmg"].includes(lower)) {
            extClass = "o_ext_teal";
        }
        return { ext, extClass };
    }

    decorateAttachment(attachment) {
        const mimetype = (attachment.mimetype || "").toLowerCase();
        const isVoice =
            mimetype.includes("ogg") ||
            mimetype.includes("opus") ||
            mimetype.includes("webm") && mimetype.startsWith("audio/");
        const { ext, extClass } = this.fileExtensionMeta(attachment.name, mimetype);
        const isImage = mimetype.startsWith("image/");
        const isGifOrSvg = mimetype === "image/gif" || mimetype === "image/svg+xml";
        const uniq = attachment.checksum ? `?unique=${String(attachment.checksum).slice(0, 8)}` : "";
        const contentUrl = `/web/content/${attachment.id}${uniq}`;
        return {
            ...attachment,
            name: attachment.name || _t("Attachment"),
            ext,
            extClass,
            isImage,
            isAudio: mimetype.startsWith("audio/"),
            isVideo: mimetype.startsWith("video/"),
            isFile: !!mimetype && !isImage
                && !mimetype.startsWith("audio/") && !mimetype.startsWith("video/"),
            isVoice,
            contentUrl,
            thumbUrl: isImage && !isGifOrSvg ? `/web/image/${attachment.id}/256x256${uniq}` : contentUrl,
            mediumUrl: isImage && !isGifOrSvg ? `/web/image/${attachment.id}/768x768${uniq}` : contentUrl,
            downloadUrl: `/web/content/${attachment.id}?download=true`,
            sizeLabel: this.formatFileSize(attachment.file_size),
        };
    }

    get messageDayGroups() {
        const groups = [];
        let current = null;
        let nodateIdx = 0;
        for (const msg of this.state.messages || []) {
            const label = msg.dayLabel || "";
            if (!current || (msg.showDay && label !== current.dayLabel)) {
                const stableKey = label ? `day-${label}` : `nodate-${nodateIdx++}`;
                current = {
                    key: stableKey,
                    dayLabel: label,
                    messages: [],
                };
                groups.push(current);
            }
            current.messages.push(msg);
        }
        return groups;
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
                const rawOptions = data.options || data.answers || [];
                const parsedOpts = rawOptions
                    .map((option, idx) => {
                        if (typeof option === "string") {
                            return { idx, text: option, voterCount: 0, chosen: false };
                        }
                        if (option && option.text) {
                            return {
                                idx,
                                text: String(option.text),
                                voterCount: Number(option.voter_count ?? option.voterCount ?? 0),
                                chosen: Boolean(option.chosen),
                            };
                        }
                        return null;
                    })
                    .filter(Boolean);
                const sumVotes = parsedOpts.reduce((acc, o) => acc + o.voterCount, 0);
                const totalVoters = Math.max(Number(message.poll_total_voters || 0), sumVotes);
                const hasVoted = parsedOpts.some((o) => o.chosen) || Boolean(message.poll_is_closed) || totalVoters > 0;
                const options = parsedOpts.map((o) => ({
                    ...o,
                    percent: totalVoters > 0 ? Math.round((o.voterCount / totalVoters) * 100) : 0,
                }));
                return {
                    type: "poll",
                    question: data.question,
                    options,
                    totalVoters,
                    isClosed: Boolean(message.poll_is_closed),
                    hasVoted,
                    canStop: Boolean(message.direction === "out" && !message.poll_is_closed && message.uniom_message_id),
                };
            }
            const question = this.parsePollLabel(message.body);
            return question
                ? { type: "poll", question, options: [], totalVoters: 0, isClosed: Boolean(message.poll_is_closed), hasVoted: false, canStop: false }
                : null;
        }
        return null;
    }

    parseReactions(rawJson) {
        const parsed = this.parseJson(rawJson);
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed
            .filter((item) => item && item.emoji)
            .map((item) => ({
                emoji: String(item.emoji),
                count: Number(item.count || 1),
                chosen: Boolean(item.chosen),
            }));
    }

    formatCountLabel(num) {
        const str = String(num || 0);
        return this.isJalali ? this.toFaDigits(str) : str;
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

    formatNum(value) {
        return this.isJalali ? this.toFaDigits(String(value)) : String(value);
    }

    get zeroDurationLabel() {
        return this.isJalali ? "۰:۰۰" : "0:00";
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
        const raw = count > 99 ? _t("99+") : String(count);
        return this.isJalali ? this.toFaDigits(raw) : raw;
    }

    formatFontSize(px) {
        const raw = `${px}px`;
        return this.isJalali ? this.toFaDigits(raw) : raw;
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

    isVisualMedia(msg) {
        if (!msg || msg.deleted) {
            return false;
        }
        if (msg.attachments && msg.attachments.length) {
            const first = msg.attachments[0];
            return Boolean(first && (first.isImage || first.isVideo));
        }
        return Boolean(msg.pendingMedia && (msg.pendingMedia.isImage || msg.pendingMedia.isVideo));
    }

    formatFileSize(size) {
        const bytes = Number(size) || 0;
        if (!bytes) {
            return "";
        }
        const units = this.isJalali
            ? ["بایت", "کیلوبایت", "مگابایت", "گیگابایت"]
            : ["B", "KB", "MB", "GB"];
        let value = bytes;
        let index = 0;
        while (value >= 1024 && index < units.length - 1) {
            value /= 1024;
            index += 1;
        }
        const printed = index === 0 ? String(Math.round(value)) : value.toFixed(1);
        const localized = this.isJalali ? this.toFaDigits(printed) : printed;
        return `${localized} ${units[index]}`;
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
        if (this.state.settings && this.state.settings.showMessagePreview === false) {
            return "";
        }
        const kind = chat.last_message_kind;
        const clean = this.stripMarkdownForPreview(chat.last_message_preview || "");
        if (
            ["photo", "video", "document", "location", "contact", "poll", "sticker", "voice", "audio"].includes(
                kind
            )
        ) {
            return clean || this.kindLabel(kind);
        }
        return clean;
    }

    onThumbError(chatId) {
        if (chatId && !this.state.brokenThumbs.includes(chatId)) {
            this.state.brokenThumbs = [...this.state.brokenThumbs, chatId];
        }
    }

    chatPreviewThumb(chat) {
        if (!chat || this.state.brokenThumbs.includes(chat.id)) {
            return "";
        }
        // Data-URI JPEG thumbnail (videos, pending media, etc.) works everywhere with 0 extra HTTP requests
        if (chat.last_message_thumbnail) {
            return chat.last_message_thumbnail;
        }
        const kind = chat.last_message_kind;
        const mime = (chat.last_message_attachment_mime || "").toLowerCase();
        // Never feed a video/mp4 or non-image attachment into an <img> tag!
        if (kind === "video" || mime.startsWith("video/")) {
            return "";
        }
        const isImageKind =
            ["photo", "sticker"].includes(kind) ||
            (kind === "document" && mime.startsWith("image/"));
        if (!isImageKind) {
            return "";
        }
        const value = chat.last_message_attachment_id;
        const id = Array.isArray(value) ? value[0] : value;
        return id ? `/web/image/${id}/64x64` : "";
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

    peerColor(seed) {
        const text = String(seed || "");
        let hash = 0;
        for (const character of text) {
            hash = (hash * 31 + character.codePointAt(0)) >>> 0;
        }
        const palette = SPLUS_PEER_COLORS[hash % SPLUS_PEER_COLORS.length];
        return this.isDarkTheme ? palette.dark : palette.light;
    }

    peerAvatarStyle(seed) {
        const color = this.peerColor(seed);
        return `background-image: linear-gradient(180deg, #ffffff -125%, ${color});`;
    }

    chatAvatarStyle(chat) {
        const seed = (chat && (chat.chat_id || chat.display_name || String(chat.id))) || "";
        return this.peerAvatarStyle(seed);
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

    profilePlatformDisplay(chat) {
        const name = (this.connectionName(chat) || "").trim();
        const plat = (this.connectionPlatform(chat) || "").trim();
        if (!name) {
            return plat;
        }
        if (!plat || name.toLowerCase().includes(plat.toLowerCase())) {
            return name;
        }
        return `${name} (${plat})`;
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
                // Avoid awkward Persian "آخرین بازدید در دیروز" — use "آخرین بازدید دیروز" when relative day word
                if (exact === this.labels.yesterday || exact === this.labels.today) {
                    return `${_t("Last seen")} ${exact}`;
                }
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
    get isDarkTheme() {
        const theme = (this.state.settings && this.state.settings.theme) || "light";
        if (theme === "dark") {
            return true;
        }
        if (theme === "auto") {
            return Boolean(this.state.systemPrefersDark);
        }
        return false;
    }

    get wallpapers() {
        return this.isDarkTheme ? SPLUS_DARK_WALLPAPERS : SPLUS_WALLPAPERS;
    }

    get activeWallpaper() {
        const s = this.state.settings || DEFAULT_SETTINGS;
        return this.isDarkTheme ? (s.darkWallpaper || "#0f0f0f") : (s.wallpaper || "#d3dce3");
    }

    selectWallpaper(color) {
        this.updateSetting(this.isDarkTheme ? "darkWallpaper" : "wallpaper", color);
    }

    openSettings() {
        if (!this.state.settingsOpen && !this.state.contactsMode && !this.state.globalSearchOpen && this.chatListRef()) {
            UNIOM_STORE.mainSidebarScrollTop = this.chatListRef().scrollTop || 0;
        }
        this.state.settingsOpen = true;
        this.state.settingsView = "home";
        this.state.contactsMode = false;
        this.state.globalSearchOpen = false;
        if (this.chatListRef()) {
            this.chatListRef().scrollTop = 0;
        }
    }

    closeSettings() {
        this._pendingSidebarScrollRestore = UNIOM_STORE.mainSidebarScrollTop || 0;
        this.state.settingsOpen = false;
        this.state.settingsView = "home";
    }

    setSettingsView(view) {
        this.state.settingsView = view || "home";
    }

    settingsBack() {
        if (this.state.settingsView && this.state.settingsView !== "home") {
            this.state.settingsView = "home";
        } else {
            this.closeSettings();
        }
    }

    get primaryAccountProfile() {
        const list = this.state.accountProfiles || [];
        if (!list.length) {
            return null;
        }
        if (this.state.connectionId) {
            return list.find((p) => p.id === this.state.connectionId) || list[0];
        }
        return list[0];
    }

    updateAutoDownload(category, scope, checked) {
        const current = (this.state.settings && this.state.settings.autoDownload) || DEFAULT_AUTO_DOWNLOAD;
        const nextAuto = {
            ...current,
            [category]: {
                ...(current[category] || {}),
                [scope]: Boolean(checked),
            },
        };
        this.updateSetting("autoDownload", nextAuto);
    }

    updateAutoDownloadMaxSize(mb) {
        const current = (this.state.settings && this.state.settings.autoDownload) || DEFAULT_AUTO_DOWNLOAD;
        this.updateSetting("autoDownload", {
            ...current,
            max_size_mb: Number(mb) || 5,
        });
    }

    async syncDialogsNow() {
        if (this.state.syncingDialogs) {
            return;
        }
        const ids = this.connectionOptions.map((c) => c.id);
        if (!ids.length) {
            return;
        }
        this.state.syncingDialogs = true;
        try {
            await this.orm.call("uniom.connection", "action_sync_dialogs", [ids]);
            this._warmedPreviewChats.clear();
            await this.refreshSidebar();
            this.notificationService.add(_t("Conversations synchronized."), { type: "success" });
        } catch (error) {
            this.notifyError(error);
        } finally {
            this.state.syncingDialogs = false;
        }
    }

    updateSetting(key, value) {
        const next = { ...(this.state.settings || DEFAULT_SETTINGS), [key]: value };
        this.state.settings = next;
        try {
            window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
        } catch {
            // private mode without storage
        }
    }

    onFontSizeInput(ev) {
        const val = Math.max(12, Math.min(20, Number(ev.target.value) || 15));
        this.updateSetting("fontSize", val);
    }

    async toggleDesktopNotifications() {
        const current = Boolean(this.state.settings && this.state.settings.desktopNotifications);
        if (current) {
            this.updateSetting("desktopNotifications", false);
            return;
        }
        if (typeof window.Notification === "undefined") {
            this.notificationService.add(_t("Desktop notifications are not supported in this browser."), {
                type: "warning",
            });
            return;
        }
        if (window.Notification.permission === "granted") {
            this.updateSetting("desktopNotifications", true);
            return;
        }
        try {
            const perm = await window.Notification.requestPermission();
            if (perm === "granted") {
                this.updateSetting("desktopNotifications", true);
            }
        } catch {
            // user denied permission
        }
    }

    formatCompactCount(num) {
        const n = Number(num) || 0;
        if (n >= 1000000) {
            const formatted = (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
            return this.isJalali ? this.toFaDigits(formatted) : formatted;
        }
        if (n >= 1000) {
            const formatted = (n / 1000).toFixed(1).replace(/\.0$/, "") + "K";
            return this.isJalali ? this.toFaDigits(formatted) : formatted;
        }
        return this.isJalali ? this.toFaDigits(String(n)) : String(n);
    }

    threadGroupSubtitle(chat) {
        if (!chat) {
            return "";
        }
        if (chat.chat_type === "channel") {
            if (chat.member_count > 0) {
                return `${this.formatCompactCount(chat.member_count)} ${this.labels.subscribers}`;
            }
            return this.chatTypeLabel(chat);
        }
        if (chat.chat_type === "group" || chat.chat_type === "supergroup") {
            if (chat.member_count > 0) {
                return `${this.formatCompactCount(chat.member_count)} ${this.labels.membersCount}`;
            }
            return this.chatTypeLabel(chat);
        }
        return "";
    }

    onBubbleDblClick(ev, msg) {
        if (this.isServiceMessage(msg)) {
            return;
        }
        // Preserve native word selection when double-clicking inside message text
        const selection = window.getSelection ? window.getSelection().toString().trim() : "";
        if (selection) {
            return;
        }
        if (ev.target && ev.target.closest("a, button, audio, video, input")) {
            return;
        }
        this.replyToMessage(msg);
    }

    onGlobalPointerDown(ev) {
        const target = ev.target;
        if (!target || !target.closest) {
            return;
        }
        if (
            this.state.attachMenuOpen &&
            !target.closest(".o_uniom_attach_menu, .o_uniom_composer_attach")
        ) {
            this.closeAttachMenu();
        }
        if (
            this.state.emojiOpen &&
            !target.closest(".o_uniom_emoji_panel, .o_uniom_composer_emoji")
        ) {
            this.closeEmojiPanel();
        }
        if (
            this.state.composerFormatToolbar &&
            !target.closest(".o_uniom_format_toolbar, .o_uniom_composer_input, .o_uniom_composer_menu")
        ) {
            this.state.composerFormatToolbar = null;
            this.state.composerLinkInput = null;
        }
        if (
            this.state.composerContextMenu &&
            !target.closest(".o_uniom_composer_menu")
        ) {
            this.state.composerContextMenu = null;
        }
        if (
            this.state.autocomplete &&
            !target.closest(".o_uniom_autocomplete, .o_uniom_composer_input")
        ) {
            this.state.autocomplete = null;
        }
        if (
            this.state.pinnedOpen &&
            !target.closest(".o_uniom_pinned_panel, .o_uniom_pinned_bar")
        ) {
            this.closePinnedPanel();
        }
        if (
            this.state.messageSearchOpen &&
            !target.closest(".o_uniom_message_search, .o_uniom_header_search")
        ) {
            this.closeMessageSearch();
        }
    }

    onGlobalKeydown(ev) {
        const mod = ev.ctrlKey || ev.metaKey;
        // Ctrl/Cmd+K or Ctrl/Cmd+Shift+F -> focus sidebar search
        if (mod && (ev.key.toLowerCase() === "k" || (ev.shiftKey && ev.key.toLowerCase() === "f"))) {
            ev.preventDefault();
            this.state.settingsOpen = false;
            this.state.contactsMode = false;
            this.focusSearch();
            return;
        }
        // Ctrl/Cmd+F when a conversation is open -> in-chat search
        if (mod && !ev.shiftKey && ev.key.toLowerCase() === "f" && this.state.activeId) {
            ev.preventDefault();
            this.openMessageSearch();
            return;
        }
        // Alt+Up / Alt+Down -> switch prev/next visible conversation
        if (ev.altKey && !mod && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
            const list = this.visibleChats;
            if (!list.length) {
                return;
            }
            ev.preventDefault();
            const idx = list.findIndex((c) => c.id === this.state.activeId);
            const delta = ev.key === "ArrowDown" ? 1 : -1;
            const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
            this.openChat(list[nextIdx].id);
            return;
        }
        // Confirm dialog Enter submits
        if (this.state.confirmDialog && ev.key === "Enter") {
            ev.preventDefault();
            this.confirmDialogAction();
            return;
        }
        // Lightbox navigation + zoom + Splus Video Player shortcuts
        if (this.state.lightbox) {
            const lbItem = this.lightboxItem();
            const isVideo = Boolean(lbItem && lbItem.attachment && lbItem.attachment.isVideo);
            if (isVideo) {
                if (ev.key === " " || ev.key.toLowerCase() === "k") {
                    ev.preventDefault();
                    this.vpTogglePlay();
                    return;
                }
                if (ev.key.toLowerCase() === "m") {
                    ev.preventDefault();
                    this.vpToggleMute();
                    return;
                }
                if (ev.key.toLowerCase() === "f") {
                    ev.preventDefault();
                    this.vpToggleFullscreen();
                    return;
                }
                if (ev.key.toLowerCase() === "j") {
                    ev.preventDefault();
                    this.vpSeekBy(-10);
                    return;
                }
                if (ev.key.toLowerCase() === "l") {
                    ev.preventDefault();
                    this.vpSeekBy(10);
                    return;
                }
                if (!ev.shiftKey && ev.key === "ArrowLeft") {
                    ev.preventDefault();
                    this.vpSeekBy(-5);
                    return;
                }
                if (!ev.shiftKey && ev.key === "ArrowRight") {
                    ev.preventDefault();
                    this.vpSeekBy(5);
                    return;
                }
            }
            if (ev.key === "ArrowRight") {
                this.stepLightbox(this.isRtl ? -1 : 1);
                return;
            }
            if (ev.key === "ArrowLeft") {
                this.stepLightbox(this.isRtl ? 1 : -1);
                return;
            }
            if (!isVideo && (ev.key === "+" || ev.key === "=")) {
                this.zoomLightbox(0.25);
                return;
            }
            if (!isVideo && ev.key === "-") {
                this.zoomLightbox(-0.25);
                return;
            }
            if (!isVideo && ev.key === "0") {
                this.zoomLightbox(0);
                return;
            }
        }
        // True LIFO Escape cascade: close strictly ONE topmost layer per press
        if (ev.key === "Escape") {
            if (this.state.attachModal) {
                this.closeAttachModal(true);
            } else if (this.state.dragActive) {
                this._dragDepth = 0;
                this.state.dragActive = false;
                this.state.dragTargetHover = "";
            } else if (this.state.docPreview) {
                this.closeDocPreview();
            } else if (this.state.lightbox) {
                if (document.fullscreenElement) {
                    document.exitFullscreen().catch(() => {});
                } else {
                    this.closeLightbox();
                }
            } else if (this.state.confirmDialog) {
                this.closeConfirmDialog();
            } else if (this.state.dialog) {
                this.closeDialog();
            } else if (this.state.forward) {
                this.closeForward();
            } else if (this.state.composerLinkInput) {
                this.cancelLinkFormat();
            } else if (this.state.composerContextMenu) {
                this.closeComposerContextMenu();
            } else if (this.state.menu) {
                this.closeMessageMenu();
            } else if (this.state.chatMenu) {
                this.closeChatMenu();
            } else if (this.state.attachMenuOpen) {
                this.closeAttachMenu();
            } else if (this.state.emojiOpen) {
                this.closeEmojiPanel();
            } else if (this.state.pinnedOpen) {
                this.closePinnedPanel();
            } else if (this.state.messageSearchOpen) {
                this.closeMessageSearch();
            } else if (this.state.profileOpen) {
                this.closeProfile();
            } else if (this.state.settingsOpen) {
                this.settingsBack();
            } else if (this.state.globalSearchOpen) {
                this.closeGlobalSearch();
            } else if (this.state.recording) {
                this.stopVoiceRecording(false);
            } else if (this.state.selectionMode) {
                this.cancelSelection();
            } else if (this.state.editing) {
                this.cancelEdit();
            } else if (this.state.replyTo) {
                this.cancelReply();
            } else if (this.state.contactPreview) {
                this.closeContactPreview();
            } else if (this.state.activeId !== null) {
                this.closeThread();
            }
        }
    }

    chatRootStyle() {
        const s = this.state.settings || DEFAULT_SETTINGS;
        const wallpaper = this.activeWallpaper;
        const fontSize = Math.max(12, Math.min(20, Number(s.fontSize) || 15));
        return `--o_uniom_sidebar-w:${this.state.sidebarWidth}px;--sp-canvas-bg:${wallpaper};--sp-msg-font-size:${fontSize}px;`;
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
        // Position immediately pre-paint to avoid a 2-frame jump at top of chat,
        // then confirm on the next animation frame once media layout settles.
        apply();
        window.requestAnimationFrame(apply);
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
    isConnectionInterrupted(error) {
        if (!error) {
            return false;
        }
        if (error.name === "ConnectionLostError" || error.name === "AbortError") {
            return true;
        }
        const msg = String(error.message || (error.data && error.data.message) || "");
        return /couldn't be established|was interrupted|networkerror|failed to fetch/i.test(msg);
    }

    errorMessage(error) {
        if (error && error.data && error.data.message) {
            return error.data.message;
        }
        if (error && error.message) {
            return error.message;
        }
        return this.labels.genericError;
    }

    notifyError(error, { throttle = false } = {}) {
        if (this._destroyed) {
            return;
        }
        // Only throttle background poll errors; interactive user actions always
        // surface their error toast immediately.
        if (throttle) {
            const now = Date.now();
            if (now - this._lastErrorAt < 5000) {
                return;
            }
            this._lastErrorAt = now;
        }
        this.notificationService.add(this.errorMessage(error), {
            title: _t("Uniom"),
            type: "danger",
            sticky: false,
        });
    }
}

UniomChatDashboard.template = "uniom_connector.ChatDashboard";
registry.category("actions").add("uniom.chat_dashboard", UniomChatDashboard);
