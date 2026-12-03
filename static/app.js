// --- Main Application Orchestrator ---
// Defines shared namespace, safe HTML/Markdown utilities, toast notifications, and card factory.

// Slack alerts are temporarily disabled; flip to true to restore the card buttons and header webhook input.
const SLACK_ENABLED = false;

const SauronApp = {
    ui: {},
    state: {},
    utils: {},
};

// Expose globally so the inline m-stash bootstrap (toasts, quota meters, stream reconnect)
// and the Radar/Vault module can integrate with the app.
window.SauronApp = SauronApp;

// Shared Eye markup. The PNG stays unclipped; SVG rings and the gaze bar are layered on top.
SauronApp.eyeHTML = function (mode, size) {
    const px = Number(size) || 150;
    const safeMode = ['idle', 'watch', 'search', 'paused', 'mark'].includes(mode) ? mode : 'idle';
    return `<div class="eye-stage eye-stage--${safeMode}" style="--eye:${px}px" aria-hidden="true">
        <svg class="eye-rings" viewBox="0 0 200 200">
            <circle class="ring ring-outer" cx="100" cy="100" r="94"></circle>
            <circle class="ring ring-mid" cx="100" cy="100" r="80"></circle>
            <ellipse class="ring ring-iris" cx="100" cy="100" rx="74" ry="48"></ellipse>
        </svg>
        <span class="eye-halo"></span>
        <img class="eye-img" src="/static/d-eye.png" alt="" draggable="false">
        <span class="eye-gaze"></span>
    </div>`;
};

function initializeApp() {
    console.log(`Tab ${myTabId}: Initializing application...`);

    // 1. Cache all DOM references
    SauronApp.ui = {
        toastContainer: document.getElementById('toast-container'),
        scannerView: document.getElementById('scanner-view'),
        feedContainer: document.getElementById('feed-container'),
        feedControls: document.getElementById('feed-controls'),
        feedSearchInput: document.getElementById('feed-search-input'),
        feedSortSelect: document.getElementById('feed-sort-select'),
        clearFeedBtn: document.getElementById('clear-feed-btn'),
        scanTabsContainer: document.getElementById('scan-tabs-container'),
        feedPanesContainer: document.getElementById('feed-panes-container'),
        liveFeedCountPill: document.getElementById('live-feed-count-pill'),
        statusText: document.getElementById('status-text'),
        statusDot: document.getElementById('status-dot'),
        placeholder: document.getElementById('placeholder'),
        controlsContainer: document.getElementById('controls-container'),
        globalStopBtn: document.getElementById('global-stop-btn'),
        slackWebhookUrlInput: document.getElementById('slack-webhook-url'),
        saveWebhookBtn: document.getElementById('save-webhook-btn'),
        configStatusContainer: document.getElementById('config-status-container'),
        configStatusBtn: document.getElementById('config-status-btn'),
        configPopover: document.getElementById('config-popover'),
        resetConfigBtn: document.getElementById('reset-config-btn'),
        watchersCountBadge: document.getElementById('watchers-count-badge'),
        sourcesCountBadge: document.getElementById('sources-count-badge'),
        listenersList: document.getElementById('listeners-list'),
        listenerModal: document.getElementById('listener-modal'),
        listenerForm: document.getElementById('listener-form'),
        listenerModalTitle: document.getElementById('listener-modal-title'),
        listenerLabelInput: document.getElementById('listener-label'),
        listenerPatternInput: document.getElementById('listener-pattern'),
        originalListenerLabelInput: document.getElementById('original-listener-label'),
        showAddListenerModalBtn: document.getElementById('show-add-listener-modal-btn'),
        cancelListenerBtn: document.getElementById('cancel-listener-btn'),
        closeListenerXBtn: document.getElementById('close-listener-x-btn'),
        saveListenerBtn: document.getElementById('save-listener-btn'),
        listenerLabelError: document.getElementById('listener-label-error'),
        listenerPatternError: document.getElementById('listener-pattern-error'),
        regexValidityIndicator: document.getElementById('regex-validity-indicator'),
        regexTestString: document.getElementById('regex-test-string'),
        regexTestResult: document.getElementById('regex-test-result'),
        sourcesList: document.getElementById('sources-list'),
        sourceModal: document.getElementById('source-modal'),
        sourceForm: document.getElementById('source-form'),
        sourceModalTitle: document.getElementById('source-modal-title'),
        originalSourceNameInput: document.getElementById('original-source-name'),
        sourceNameInput: document.getElementById('source-name'),
        sourceApiUrlInput: document.getElementById('source-api-url'),
        sourceDataRootInput: document.getElementById('source-data-root'),
        sourceZeroIndexedCheckbox: document.getElementById('source-zero-indexed'),
        sourceFieldsToCheckTextarea: document.getElementById('source-fields-to-check'),
        fieldsToCheckContainer: document.getElementById('fields-to-check-container'),
        manualFieldToCheckInput: document.getElementById('manual-field-to-check-input'),
        addManualFieldBtn: document.getElementById('add-manual-field-btn'),
        sourceFieldMappingsTextarea: document.getElementById('source-field-mappings'),
        showAddSourceModalBtn: document.getElementById('show-add-source-modal-btn'),
        cancelSourceBtn: document.getElementById('cancel-source-btn'),
        closeSourceXBtn: document.getElementById('close-source-x-btn'),
        saveSourceBtn: document.getElementById('save-source-btn'),
        globalScanControlBtn: document.getElementById('global-scan-control-btn'),
        fetchPreviewBtn: document.getElementById('fetch-preview-btn'),
        sourcePreviewContainer: document.getElementById('source-preview-container'),
        previewStatus: document.getElementById('preview-status'),
        previewContent: document.getElementById('preview-content'),
        selectedPathDisplay: document.getElementById('selected-path-display'),
        interactivePreviewItem: document.getElementById('interactive-preview-item'),
        rawJsonPreview: document.getElementById('raw-json-preview'),
        mappingInputsContainer: document.getElementById('mapping-inputs-container'),
        presetInputContainer: document.getElementById('preset-input-container'),
        presetInputLabel: document.getElementById('preset-input-label'),
        presetInput: document.getElementById('preset-input'),
        applyPresetBtn: document.getElementById('apply-preset-btn'),
        dashboardView: document.getElementById('dashboard-view'),
        analyticsDatePicker: document.getElementById('analytics-date-picker'),
        localStorageControls: document.getElementById('local-storage-controls'),
        clearLocalDashboardBtn: document.getElementById('clear-local-dashboard-btn'),
        kpiScansStarted: document.getElementById('kpi-scans-started'),
        kpiItemsMatched: document.getElementById('kpi-items-matched'),
        kpiSummariesGenerated: document.getElementById('kpi-summaries-generated'),
        relatedModal: document.getElementById('related-modal'),
        relatedModalSourceTitle: document.getElementById('related-modal-source-title'),
        relatedModalContent: document.getElementById('related-modal-content'),
        cancelRelatedBtn: document.getElementById('cancel-related-btn'),
        filterBtn: document.getElementById('filter-btn'),
        filterPopover: document.getElementById('filter-popover'),
        filterCountBadge: document.getElementById('filter-count-badge'),
        sourceFiltersContainer: document.getElementById('source-filters-container'),
        labelFiltersContainer: document.getElementById('label-filters-container'),
        clearFiltersBtn: document.getElementById('clear-filters-btn'),
        matchesView: document.getElementById('matches-view'),
        matchesTotalBadge: document.getElementById('matches-total-badge'),
        matchesSearchInput: document.getElementById('matches-search-input'),
        matchesHybridToggleBtn: document.getElementById('matches-hybrid-toggle-btn'),
        matchesStandardControls: document.getElementById('matches-standard-controls'),
        matchesFilterBtn: document.getElementById('matches-filter-btn'),
        matchesFilterPopover: document.getElementById('matches-filter-popover'),
        matchesFilterCountBadge: document.getElementById('matches-filter-count-badge'),
        matchesSourceFiltersContainer: document.getElementById('matches-source-filters-container'),
        matchesClearFiltersBtn: document.getElementById('matches-clear-filters-btn'),
        matchesSortSelect: document.getElementById('matches-sort-select'),
        matchesScrollViewport: document.getElementById('matches-scroll-viewport'),
        matchesResultsContainer: document.getElementById('matches-results-container'),
        matchesPlaceholder: document.getElementById('matches-placeholder'),
    };

    // 2. Shared Application State
    SauronApp.state = {
        currentPatterns: [],
        apiSources: [],
        activeScan: { sourceName: null, nextPage: 1 },
        currentStatus: 'idle',
        isGlobalScanActive: false,
        activeScanTab: '__all__',
        sourceCounts: {},
        liveFeedCount: 0,
        clientSideStop: false,
        currentSort: 'newest',
        activeFilters: { sources: new Set(), labels: new Set() },
        availableFilters: { sources: new Set(), labels: new Set() },
        matchesState: {
            query: '',
            hybridMode: false,
            sources: new Set(),
            sortOrder: 'desc',
            currentPage: 1,
            totalPages: 1,
            isLoading: false,
            isInitialized: false,
        },
        matchesScrollObserver: null,
        allRelatedResults: [],
        currentRelatedPage: 1,
        relatedItemsPerPage: 5,
        dashboardCharts: { hourly: null, labels: null },
        currentAnalyticsDate: new Date().toISOString().split('T')[0],
        isMongoDbEnabled: true,
        // Client-side cache of on-demand AI analyses (item id -> summary) for this tab.
        analysisCache: new Map(),
    };

    // 3. Shared Utilities
    SauronApp.utils.debounce = (func, delay) => {
        let timeoutId;
        return (...args) => {
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => func.apply(null, args), delay);
        };
    };

    SauronApp.utils.escapeHtml = (unsafe) => {
        if (unsafe === null || unsafe === undefined) return '';
        return String(unsafe)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    };

    SauronApp.utils.renderMarkdownSafe = (mdText) => {
        const rawHtml = marked.parse(String(mdText || ''));
        return window.DOMPurify ? DOMPurify.sanitize(rawHtml) : rawHtml;
    };

    SauronApp.utils.isValidSummary = (summary) =>
        typeof summary === 'string' && summary.trim().length > 0 && !/^\[(Error|Status):/.test(summary);

    // Render a matched item's raw payload by sniffing its format: JSON is pretty-printed,
    // HTML (e.g. Hacker News) is sanitized, and everything else is treated as Markdown.
    const RAW_PREVIEW_LIMIT = 6000;
    const RAW_HTML_TAGS = ['p', 'br', 'a', 'i', 'b', 'em', 'strong', 'code', 'pre', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'span', 'div'];

    SauronApp.utils.renderRawTextSmart = (text) => {
        const { escapeHtml, renderMarkdownSafe } = SauronApp.utils;
        const raw = String(text || '').trim();
        const truncated = raw.length > RAW_PREVIEW_LIMIT;
        const body = truncated ? raw.slice(0, RAW_PREVIEW_LIMIT) : raw;
        const note = truncated ? '<p class="raw-truncated-note">… truncated in preview — open the source for the full text.</p>' : '';

        if (/^[[{]/.test(raw)) {
            try {
                const pretty = JSON.stringify(JSON.parse(raw), null, 2);
                return { format: 'json', html: `<pre class="raw-json">${escapeHtml(pretty.slice(0, RAW_PREVIEW_LIMIT))}</pre>${pretty.length > RAW_PREVIEW_LIMIT ? note : ''}` };
            } catch { /* not JSON */ }
        }

        if (/<\/?(p|br|a|i|b|em|strong|code|pre|ul|ol|li|blockquote|div|span)\b[^>]*>/i.test(body) && window.DOMPurify) {
            const html = DOMPurify.sanitize(body, { ALLOWED_TAGS: RAW_HTML_TAGS, ALLOWED_ATTR: ['href'] });
            return { format: 'html', html: html + note };
        }

        return { format: 'markdown', html: renderMarkdownSafe(body) + note };
    };

    // Build a case-insensitive RegExp for a Watcher label (Python-style "(?i)" prefixes stripped).
    SauronApp.utils.watcherRegex = (label) => {
        const watcher = (SauronApp.state.currentPatterns || []).find(p => p.label === label);
        const source = watcher && watcher.pattern ? String(watcher.pattern).replace(/^\(\?[a-z]+\)/i, '') : '';
        try {
            if (source) return new RegExp(source, 'gi');
        } catch { /* fall back to the label */ }
        if (!label) return null;
        return new RegExp(String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    };

    // Wrap Watcher hits in <mark> inside an already-rendered element (text nodes only).
    SauronApp.utils.highlightMatches = (root, regex) => {
        if (!root || !regex) return 0;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        let hits = 0;
        nodes.forEach(node => {
            const value = node.nodeValue;
            regex.lastIndex = 0;
            if (!value || !regex.test(value)) return;
            regex.lastIndex = 0;
            const frag = document.createDocumentFragment();
            let last = 0;
            let m;
            while ((m = regex.exec(value)) !== null) {
                if (m[0] === '') { regex.lastIndex++; continue; }
                frag.appendChild(document.createTextNode(value.slice(last, m.index)));
                const mark = document.createElement('mark');
                mark.className = 'watcher-hit';
                mark.textContent = m[0];
                frag.appendChild(mark);
                last = m.index + m[0].length;
                hits++;
            }
            frag.appendChild(document.createTextNode(value.slice(last)));
            node.parentNode.replaceChild(frag, node);
        });
        return hits;
    };

    SauronApp.utils.safeUrl = (url) => {
        if (!url) return '';
        const trimmed = String(url).trim();
        if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
        if (trimmed.startsWith('/r/')) return `https://www.reddit.com${trimmed}`;
        return '';
    };

    SauronApp.utils.slugify = (str) => {
        return String(str || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    };

    // --- Export helpers (CSV/JSON client-side download + paginated fetch-all) ---
    SauronApp.utils.downloadFile = (filename, text, mime) => {
        const blob = new Blob([text], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    SauronApp.utils.itemsToCSV = (items) => {
        const cols = ['title', 'source_name', 'matched_label', 'by', 'url', 'time', 'ai_summary'];
        const esc = (v) => `"${(v == null ? '' : String(v)).replace(/"/g, '""')}"`;
        return [cols.join(','), ...items.map(it => cols.map(c => esc(it[c])).join(','))].join('\n');
    };

    SauronApp.utils.fetchAllPages = async (path, baseParams, cap = 2000) => {
        const all = [];
        let page = 1;
        let totalPages = 1;
        do {
            const p = new URLSearchParams(baseParams);
            p.set('page', String(page));
            p.set('per_page', '100');
            const res = await fetch(`${path}?${p.toString()}`);
            if (!res.ok) break;
            const payload = await res.json().catch(() => ({}));
            (payload.data || []).forEach(d => all.push(d));
            totalPages = (payload.pagination && payload.pagination.total_pages) || 1;
            page++;
            if (all.length >= cap) break;
        } while (page <= totalPages);
        return all;
    };

    // Non-blocking Toast Notifications
    SauronApp.notify = (message, type = 'info') => {
        const container = SauronApp.ui.toastContainer;
        if (!container) return;

        // Never render a raw object ("[object Object]") — coerce to readable text.
        if (message && typeof message === 'object') {
            message = message.error || message.message || (() => { try { return JSON.stringify(message); } catch { return 'Something went wrong.'; } })();
        }

        const styles = {
            success: 'border-emerald-500/50 bg-gray-900/95 text-emerald-200',
            error: 'border-red-500/50 bg-gray-900/95 text-red-200',
            warning: 'border-amber-500/50 bg-gray-900/95 text-amber-200',
            info: 'border-blue-500/50 bg-gray-900/95 text-gray-100',
        };
        const icons = {
            success: 'fa-circle-check text-emerald-400',
            error: 'fa-circle-exclamation text-red-400',
            warning: 'fa-triangle-exclamation text-amber-400',
            info: 'fa-circle-info text-blue-400',
        };

        const toast = document.createElement('div');
        toast.className = `pointer-events-auto flex items-center gap-3 px-4 py-3 rounded-xl border shadow-2xl backdrop-blur-md text-xs sm:text-sm font-medium transition-all duration-300 opacity-0 translate-y-2 ${styles[type] || styles.info}`;
        toast.innerHTML = `
            <i class="fa-solid ${icons[type] || icons.info} text-base shrink-0"></i>
            <span class="flex-1 leading-snug">${SauronApp.utils.escapeHtml(message)}</span>
        `;
        container.appendChild(toast);

        requestAnimationFrame(() => {
            toast.classList.remove('opacity-0', 'translate-y-2');
        });

        setTimeout(() => {
            toast.classList.add('opacity-0', 'translate-y-2');
            setTimeout(() => toast.remove(), 300);
        }, 3500);
    };

    // Unified Tab Switcher (Handles both API Previewer Tabs and Multi-Source Scan Tabs)
    SauronApp.handleTabSwitch = (btn) => {
        if (!btn) return;

        // Case A: Source Modal Previewer Tabs ('interactive' vs 'raw')
        if (btn.classList.contains('preview-tab-btn')) {
            const targetTab = btn.dataset.tab;
            document.querySelectorAll('.preview-tab-btn').forEach(b => b.classList.remove('active-tab'));
            btn.classList.add('active-tab');

            document.getElementById('preview-interactive-tab').classList.toggle('hidden', targetTab !== 'interactive');
            document.getElementById('preview-raw-tab').classList.toggle('hidden', targetTab !== 'raw');
            return;
        }

        // Case B: Live Multi-Source Scan Tabs
        if (btn.classList.contains('scan-tab')) {
            const selectedSource = btn.dataset.source;
            SauronApp.state.activeScanTab = selectedSource;

            SauronApp.ui.scanTabsContainer.querySelectorAll('.scan-tab').forEach(t => t.classList.remove('active-scan-tab'));
            btn.classList.add('active-scan-tab');

            if (SauronApp.applyFiltersAndSort) {
                SauronApp.applyFiltersAndSort();
            }
        }
    };

    // Shared Feed/Archive Card Renderer
    SauronApp.createFeedCard = (item, delay = 0, options = {}) => {
        const { escapeHtml, renderMarkdownSafe, safeUrl, isValidSummary, renderRawTextSmart } = SauronApp.utils;
        const { showImport = false, showRemove = false, hideRelated = false, hideSlack = false } = options;
        const card = document.createElement('article');

        const cachedSummary = SauronApp.state.analysisCache && SauronApp.state.analysisCache.get(String(item.id));
        if (!isValidSummary(item.ai_summary) && cachedSummary) {
            item = { ...item, ai_summary: cachedSummary, summary_status: 'complete' };
        }
        const hasSummary = isValidSummary(item.ai_summary);
        const isPending = !hasSummary && item.summary_status === 'pending';
        const rawText = item.text ? String(item.text).trim() : '';

        card.className = 'feed-card rounded-xl p-5 card-enter-animation';
        if (delay > 0) card.style.animationDelay = `${Math.min(delay, 600)}ms`;
        if (isPending) card.classList.add('summary-pending');

        card.dataset.itemId = item.id;
        card.dataset.sourceName = item.source_name || '';
        card.dataset.itemData = JSON.stringify(item);
        card.dataset.cardOptions = JSON.stringify(options);
        card.dataset.analysis = hasSummary ? 'complete' : (isPending ? 'pending' : 'none');

        // Normalize timestamp (Unix seconds vs ISO string)
        let postDateObj = null;
        if (typeof item.time === 'string' && item.time) {
            postDateObj = new Date(item.time);
        } else if (typeof item.time === 'number' && item.time > 0) {
            postDateObj = new Date(item.time * 1000);
        }
        const postTimeFormatted = postDateObj && !isNaN(postDateObj.getTime())
            ? postDateObj.toLocaleString('en-US', {
                month: 'short', day: 'numeric', year: 'numeric',
                hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
            }) + ' UTC'
            : 'Timestamp N/A';

        const cleanUrl = safeUrl(item.url);
        const safeTitle = escapeHtml(item.title || 'Untitled Item');
        const safeAuthor = escapeHtml(item.by || 'Unknown');
        const safeSource = escapeHtml(item.source_name || 'API Source');
        const safeLabel = escapeHtml(item.matched_label || 'Indexed');
        const webhookUrl = localStorage.getItem('slackWebhookUrl') || '';

        const relevancePill = typeof item.score === 'number'
            ? `<span class="text-[11px] font-mono font-semibold text-indigo-300 bg-indigo-950/80 border border-indigo-700/60 px-2.5 py-0.5 rounded-full" title="Reciprocal Rank Fusion Score">
                   <i class="fa-solid fa-sparkles mr-1"></i>RRF ${item.score.toFixed(3)}
               </span>`
            : '';

        const titleHTML = cleanUrl
            ? `<a href="${escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer" class="text-base sm:text-lg font-bold text-white hover:text-emerald-400 transition-colors leading-snug break-words">${safeTitle}</a>`
            : `<span class="text-base sm:text-lg font-bold text-white leading-snug break-words">${safeTitle}</span>`;

        const viewSourceHTML = cleanUrl
            ? `<a href="${escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center text-gray-400 hover:text-emerald-400 transition-colors font-medium">
                   <i class="fa-solid fa-arrow-up-right-from-square mr-1 text-[11px]"></i>Source
               </a>`
            : '';

        const summaryHTML = isPending
            ? `<div class="summary-content flex items-center text-amber-300/90 text-sm py-1">
                   <i class="fa-solid fa-circle-notch fa-spin mr-2.5"></i>Synthesizing AI intelligence summary...
               </div>`
            : `<div class="summary-content markdown-content text-gray-200 text-sm">${renderMarkdownSafe(item.ai_summary)}</div>`;

        const wordCount = rawText ? rawText.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length : 0;
        const rendered = rawText ? renderRawTextSmart(rawText) : null;
        const formatLabel = rendered ? { json: 'JSON', html: 'HTML', markdown: 'Text' }[rendered.format] : '';
        const rawMeta = rawText
            ? `<span class="raw-meta">${formatLabel} · ${wordCount.toLocaleString()} word${wordCount === 1 ? '' : 's'}${wordCount >= 200 ? ` · ~${Math.round(wordCount / 230) || 1} min read` : ''}</span>`
            : '';
        const isLongRaw = rawText.length > 700;
        const rawBodyHTML = rendered
            ? `<div class="raw-content markdown-content ${isLongRaw ? 'raw-clamped' : ''}">${rendered.html}</div>
               ${isLongRaw ? `<button type="button" class="raw-expand-btn"><i class="fa-solid fa-chevron-down mr-1"></i>Show full text</button>` : ''}`
            : `<p class="text-xs text-gray-500 italic">No body text was captured for this match — the title is all there is. Open the source for context.</p>`;

        const analyzeBtnHTML = `
            <button type="button" class="generate-summary-btn ai-analyze-btn" title="Run AI analysis on demand (cached after the first run)">
                <i class="fa-solid fa-wand-magic-sparkles mr-1.5"></i>AI Analysis
            </button>`;

        const slackBtnHTML = (!SLACK_ENABLED || hideSlack) ? '' : `
                    <button type="button" class="send-to-slack-btn px-2.5 py-1 rounded-md bg-gray-800/80 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed" ${!webhookUrl || isPending ? 'disabled' : ''} title="${!webhookUrl ? 'Save a Slack Webhook URL in the header first' : 'Send alert to Slack'}">
                        <i class="fa-brands fa-slack mr-1"></i>Slack
                    </button>`;
        const relatedBtnHTML = hideRelated ? '' : `
                    <button type="button" class="find-related-btn px-2.5 py-1 rounded-md bg-indigo-950/60 hover:bg-indigo-900/70 border border-indigo-800/50 text-indigo-300 hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed" ${isPending ? 'disabled' : ''} title="Find semantically related items ($rankFusion)">
                        <i class="fa-solid fa-brain mr-1"></i>Related
                    </button>`;
        const importBtnHTML = !showImport ? '' : `
                    <button type="button" class="import-to-vault-btn px-2.5 py-1 rounded-md bg-emerald-950/60 hover:bg-emerald-900/70 border border-emerald-700/50 text-emerald-300 hover:text-white transition-colors" title="Save this to My Vault">
                        <i class="fa-solid fa-bookmark mr-1"></i>Import
                    </button>`;
        const removeBtnHTML = !showRemove ? '' : `
                    <button type="button" class="remove-from-vault-btn px-2.5 py-1 rounded-md bg-red-950/60 hover:bg-red-900/70 border border-red-800/50 text-red-300 hover:text-white transition-colors" title="Remove from My Vault">
                        <i class="fa-solid fa-trash-can mr-1"></i>Remove
                    </button>`;

        const rawTextSection = hasSummary && rawText
            ? `<details class="mt-3 pt-2.5 border-t border-gray-800/80 group raw-details">
                   <summary class="text-xs font-medium text-gray-400 hover:text-gray-200 cursor-pointer select-none inline-flex items-center gap-1.5">
                       <i class="fa-solid fa-align-left text-[11px] text-gray-500"></i>View Original Matched Content ${rawMeta}
                   </summary>
                   <div class="mt-2">${rawBodyHTML}</div>
               </details>`
            : '';

        const analysisSection = hasSummary || isPending
            ? `<div class="summary-container">
                <div class="text-[11px] font-semibold uppercase tracking-wider text-emerald-400/90 mb-1.5 flex items-center gap-1.5">
                    <i class="fa-solid fa-wand-magic-sparkles text-[10px]"></i>AI Analyst Brief
                </div>
                ${summaryHTML}
            </div>
            ${rawTextSection}`
            : `<div class="summary-container raw-match-container">
                <div class="flex items-center justify-between gap-2 flex-wrap mb-2">
                    <div class="text-[11px] font-semibold uppercase tracking-wider text-sky-300/90 flex items-center gap-1.5">
                        <i class="fa-solid fa-align-left text-[10px]"></i>Matched Content ${rawMeta}
                    </div>
                    ${analyzeBtnHTML}
                </div>
                <div class="summary-content">${rawBodyHTML}</div>
            </div>`;

        card.innerHTML = `
            <div class="flex flex-col sm:flex-row justify-between sm:items-start gap-2.5">
                <div class="flex-1 min-w-0">${titleHTML}</div>
                <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
                    ${relevancePill}
                    <span class="text-xs font-mono font-medium text-emerald-300 bg-emerald-950/70 border border-emerald-700/50 px-2.5 py-0.5 rounded-full">
                        <i class="fa-solid fa-crosshairs mr-1 text-[10px]"></i>${safeLabel}
                    </span>
                </div>
            </div>

            <div class="flex items-center justify-between flex-wrap gap-2 text-xs text-gray-400 mt-3 pb-3 mb-3 border-b border-gray-800">
                <div class="flex items-center flex-wrap gap-x-3.5 gap-y-1.5">
                    <span class="inline-flex items-center font-medium text-blue-300 bg-blue-950/60 border border-blue-800/50 px-2 py-0.5 rounded-md">
                        <i class="fa-solid fa-plug mr-1.5 text-[10px]"></i>${safeSource}
                    </span>
                    <span title="Author"><i class="fa-regular fa-user mr-1 text-gray-500"></i>${safeAuthor}</span>
                    <span title="Published UTC"><i class="fa-regular fa-clock mr-1 text-gray-500"></i>${postTimeFormatted}</span>
                    ${viewSourceHTML}
                </div>

                <div class="flex items-center gap-2 flex-wrap justify-end">
                    <button type="button" class="copy-summary-btn px-2 py-1 rounded-md bg-gray-800/80 hover:bg-gray-700 text-gray-300 hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed" ${isPending ? 'disabled' : ''} title="${hasSummary ? 'Copy AI summary' : 'Copy matched content'}">
                        <i class="fa-regular fa-copy"></i>
                    </button>
                    ${slackBtnHTML}
                    ${relatedBtnHTML}
                    ${importBtnHTML}
                    ${removeBtnHTML}
                </div>
            </div>

            ${analysisSection}
        `;

        card.querySelectorAll('.raw-content a[href]').forEach(a => {
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
        });
        const rawContent = card.querySelector('.raw-content');
        if (rawContent) SauronApp.utils.highlightMatches(rawContent, SauronApp.utils.watcherRegex(item.matched_label));
        return card;
    };

    // Global Keyboard Shortcuts ('/' focuses search, 'Esc' closes any open modal/popover)
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            ['listener', 'source', 'related'].forEach(type => {
                const modal = SauronApp.ui[`${type}Modal`];
                if (modal && !modal.classList.contains('hidden') && SauronApp.closeModal) {
                    SauronApp.closeModal(type);
                }
            });
            if (SauronApp.ui.filterPopover) SauronApp.ui.filterPopover.classList.add('hidden');
            if (SauronApp.ui.matchesFilterPopover) SauronApp.ui.matchesFilterPopover.classList.add('hidden');
            if (SauronApp.ui.configPopover) SauronApp.ui.configPopover.classList.add('hidden');
        }

        if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
            if (!SauronApp.ui.scannerView.classList.contains('hidden') && !SauronApp.ui.feedControls.classList.contains('hidden')) {
                e.preventDefault();
                SauronApp.ui.feedSearchInput.focus();
            } else if (!SauronApp.ui.matchesView.classList.contains('hidden')) {
                e.preventDefault();
                SauronApp.ui.matchesSearchInput.focus();
            }
        }
    });

    // 4. Initialize Modules
    initConfig(SauronApp);
    initViews(SauronApp);
    initUI(SauronApp);
    if (typeof initRadarVault === 'function') initRadarVault(SauronApp);
}
