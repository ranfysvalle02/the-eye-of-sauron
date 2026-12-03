// --- Core UI, Live Feed, Multi-Source Tabs & SSE Stream Management ---

function initUI(app) {
    const { ui, state, utils } = app;

    function updateAllSlackButtons() {
        const url = localStorage.getItem('slackWebhookUrl') || '';
        document.querySelectorAll('.feed-card .send-to-slack-btn').forEach(btn => {
            const card = btn.closest('.feed-card');
            const isPending = card.classList.contains('summary-pending');
            btn.disabled = !url || isPending;
            btn.title = !url ? 'Save a Slack Webhook URL in the header first' : isPending ? 'Waiting for AI summary' : 'Send alert to Slack';
        });
    }

    function updateLiveCountPill() {
        if (!ui.liveFeedCountPill) return;
        ui.liveFeedCountPill.textContent = state.liveFeedCount;
        ui.liveFeedCountPill.classList.toggle('hidden', state.liveFeedCount === 0);
    }

    function setStatus(status, text) {
        ui.statusText.textContent = text;
        ui.statusText.title = text;
        ui.statusDot.className = 'w-2.5 h-2.5 rounded-full shrink-0 transition-all';
        const statusClasses = {
            scanning: 'bg-emerald-400 animate-pulse shadow-[0_0_8px_#00ED64]',
            scan_paused: 'bg-amber-400',
            manually_paused: 'bg-amber-400',
            rate_limit_paused: 'bg-red-500 animate-pulse',
            error: 'bg-red-500',
            idle: 'bg-gray-500',
        };
        ui.statusDot.classList.add(...(statusClasses[status] || statusClasses.idle).split(' '));
    }

    function updateGlobalScanControls() {
        const isAnyScanActive = ['scanning', 'scan_paused', 'manually_paused'].includes(state.currentStatus);
        const btn = ui.globalScanControlBtn;
        const newBtn = btn.cloneNode(true);
        btn.parentNode.replaceChild(newBtn, btn);
        ui.globalScanControlBtn = newBtn;

        if (isAnyScanActive) {
            newBtn.innerHTML = '<i class="fa-solid fa-stop mr-2"></i>Stop Active Scan';
            newBtn.className = 'w-full py-2 px-3 text-sm font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white transition-all shadow-lg shadow-red-950/50 flex items-center justify-center';
            newBtn.addEventListener('click', handleStopScan);
        } else {
            newBtn.innerHTML = '<i class="fa-solid fa-play mr-2"></i>Scan All Enabled Sources';
            newBtn.className = 'w-full py-2 px-3 text-sm font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-all shadow-lg shadow-emerald-950/50 flex items-center justify-center';
            newBtn.addEventListener('click', scanAllSources);
        }
    }

    function buildScanTabs(sources) {
        state.sourceCounts = {};
        state.activeScanTab = '__all__';
        ui.scanTabsContainer.innerHTML = '';

        const allTab = document.createElement('button');
        allTab.type = 'button';
        allTab.className = 'scan-tab active-scan-tab';
        allTab.dataset.source = '__all__';
        allTab.innerHTML = `<span>All Sources</span><span class="tab-count" id="tab-count-__all__">0</span>`;
        ui.scanTabsContainer.appendChild(allTab);

        sources.forEach(source => {
            state.sourceCounts[source.name] = 0;
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = 'scan-tab';
            tab.dataset.source = source.name;
            tab.innerHTML = `<span>${utils.escapeHtml(source.name)}</span><span class="tab-count" data-source-count="${utils.escapeHtml(source.name)}">0</span>`;
            ui.scanTabsContainer.appendChild(tab);
        });

        ui.scanTabsContainer.classList.remove('hidden');
    }

    function incrementTabCounters(sourceName) {
        state.liveFeedCount++;
        updateLiveCountPill();

        const allBadge = document.getElementById('tab-count-__all__');
        if (allBadge) allBadge.textContent = state.liveFeedCount;

        if (sourceName) {
            state.sourceCounts[sourceName] = (state.sourceCounts[sourceName] || 0) + 1;
            const selector = `[data-source-count="${CSS.escape(sourceName)}"]`;
            const badge = ui.scanTabsContainer.querySelector(selector);
            if (badge) badge.textContent = state.sourceCounts[sourceName];
        }
    }

    function handleStatusUpdate(data) {
        state.currentStatus = data.status;
        setStatus(data.status, data.reason || data.status);
        if (data.source_name) state.activeScan.sourceName = data.source_name;
        if (data.next_page) state.activeScan.nextPage = data.next_page;

        if (['idle', 'error'].includes(data.status)) {
            state.activeScan.sourceName = null;
            state.isGlobalScanActive = false;
        }

        ui.globalStopBtn.classList.toggle('hidden', !['scanning', 'scan_paused', 'manually_paused'].includes(data.status));

        if (app.renderSources) app.renderSources();
        updateControlsUI(data);
        updateGlobalScanControls();

        if (data.status === 'manually_paused') {
            document.querySelectorAll('.feed-card.summary-pending .summary-content').forEach(summaryContent => {
                summaryContent.innerHTML = `
                    <div class="flex items-center justify-between gap-4 py-1">
                        <span class="text-amber-300 text-xs">AI summary paused while scan is on hold.</span>
                        <button type="button" class="generate-summary-btn px-2.5 py-1 text-xs font-semibold rounded-md bg-emerald-700 hover:bg-emerald-600 text-white">Generate Now</button>
                    </div>`;
            });
        }
    }

    function updateControlsUI(data = {}) {
        const controls = ui.controlsContainer;
        const status = data.status || state.currentStatus;

        if (!['scanning', 'manually_paused', 'scan_paused', 'rate_limit_paused'].includes(status)) {
            controls.innerHTML = '';
            controls.classList.add('hidden');
            return;
        }

        controls.classList.remove('hidden');

        switch (status) {
            case 'scanning':
                controls.innerHTML = `
                    <div class="sauron-eye-container"><div class="sauron-eye"></div><div class="scan-beam"></div></div>
                    <p class="text-sm font-medium text-gray-200 mt-2">${utils.escapeHtml(data.reason || 'Scanning API pages...')}</p>
                    <button type="button" id="banner-pause-btn" class="mt-1 px-4 py-1.5 text-xs font-semibold rounded-lg bg-amber-600/80 hover:bg-amber-600 text-white transition-all">
                        <i class="fa-solid fa-pause mr-1.5"></i>Pause Scan
                    </button>`;
                document.getElementById('banner-pause-btn').addEventListener('click', handlePauseScan);
                break;

            case 'manually_paused':
                controls.innerHTML = `
                    <div class="w-12 h-12 rounded-full bg-amber-500/15 border border-amber-500/40 flex items-center justify-center scan-paused-animation">
                        <i class="fa-solid fa-pause text-amber-400 text-lg"></i>
                    </div>
                    <p class="text-base font-semibold text-amber-300 mt-1">Scan Paused</p>
                    <button type="button" id="banner-resume-btn" class="mt-1 px-5 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-all">
                        <i class="fa-solid fa-play mr-1.5"></i>Resume Scan
                    </button>`;
                document.getElementById('banner-resume-btn').addEventListener('click', handleResumeScan);
                break;

            case 'scan_paused':
                controls.innerHTML = `
                    <p class="text-sm font-semibold text-amber-300">${utils.escapeHtml(data.reason || 'Batch limit reached.')}</p>
                    <div class="flex items-center gap-3 mt-1">
                        ${state.activeScan.sourceName ? `<button type="button" id="continue-scan-btn" class="px-4 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 hover:bg-blue-500 text-white transition-all"><i class="fa-solid fa-forward mr-1.5"></i>Scan Next 10 Pages (${utils.escapeHtml(state.activeScan.sourceName)})</button>` : ''}
                        <button type="button" id="dismiss-paused-banner-btn" class="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300">Dismiss</button>
                    </div>`;
                const continueBtn = document.getElementById('continue-scan-btn');
                if (continueBtn) {
                    continueBtn.addEventListener('click', () => startScan(state.activeScan.sourceName, state.activeScan.nextPage));
                }
                document.getElementById('dismiss-paused-banner-btn').addEventListener('click', () => {
                    handleStatusUpdate({ status: 'idle', reason: 'Idle' });
                });
                break;

            case 'rate_limit_paused':
                controls.innerHTML = `
                    <p class="text-sm text-red-300 font-semibold">${utils.escapeHtml(data.reason || 'LLM rate limit reached.')}</p>
                    <button type="button" id="rate-limit-resume-btn" class="mt-1 px-4 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white">
                        <i class="fa-solid fa-play mr-1.5"></i>Resume AI Operations
                    </button>`;
                document.getElementById('rate-limit-resume-btn').addEventListener('click', handleResumeOperations);
                break;
        }
    }

    async function handleControlAction(endpoint) {
        try {
            await fetch(endpoint, { method: 'POST' });
        } catch (e) {
            console.error(`Action ${endpoint} failed:`, e);
        }
    }

    const handlePauseScan = () => handleControlAction('/pause-scan');
    const handleResumeScan = () => handleControlAction('/resume-scan');
    const handleResumeOperations = () => handleControlAction('/resume-operations');

    async function handleStopScan() {
        state.clientSideStop = true;
        handleStatusUpdate({ status: 'idle', reason: 'Scan stopped.' });
        await handleControlAction('/cancel-scan');
        app.notify('Scan stopped.', 'info');
    }

    // Shared Card Action Handler (Used in both Live Feed AND Matches Archive)
    async function handleCardActions(e) {
        const copyBtn = e.target.closest('.copy-summary-btn');
        const sendBtn = e.target.closest('.send-to-slack-btn');
        const generateBtn = e.target.closest('.generate-summary-btn');
        const relatedBtn = e.target.closest('.find-related-btn');

        if (copyBtn) await handleCopySummary(copyBtn);
        if (sendBtn) await handleSendToSlack(sendBtn);
        if (generateBtn) await handleGenerateSummary(generateBtn);
        if (relatedBtn) await handleFindRelated(relatedBtn);
    }

    async function handleCopySummary(btn) {
        const card = btn.closest('.feed-card');
        if (!card) return;
        const itemData = JSON.parse(card.dataset.itemData);
        const textToCopy = `${itemData.title || ''}\n${itemData.url || ''}\n\nAI Summary:\n${itemData.ai_summary || ''}`.trim();
        try {
            await navigator.clipboard.writeText(textToCopy);
            btn.innerHTML = '<i class="fa-solid fa-check text-emerald-400"></i>';
            app.notify('Copied summary to clipboard!', 'success');
            setTimeout(() => { btn.innerHTML = '<i class="fa-regular fa-copy"></i>'; }, 1800);
        } catch {
            app.notify('Could not access clipboard.', 'error');
        }
    }

    async function handleFindRelated(btn) {
        const card = btn.closest('.feed-card');
        const itemData = JSON.parse(card.dataset.itemData);
        const query = `${itemData.title || ''}\n${itemData.ai_summary || ''}`.trim();

        ui.relatedModalSourceTitle.textContent = `Sourced from: "${itemData.title || 'Selected Item'}"`;
        ui.relatedModalContent.innerHTML = `
            <div class="text-center py-10 text-gray-400">
                <i class="fa-solid fa-circle-notch fa-spin fa-2x text-indigo-400"></i>
                <p class="mt-3 text-sm">Running Hybrid Vector + BM25 Rank Fusion...</p>
            </div>`;
        document.getElementById('related-pagination-controls').innerHTML = '';
        app.openModal('related');

        try {
            const response = await fetch('/hybrid-search', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query }),
            });
            const results = await response.json();
            if (!response.ok) throw new Error(results.error || 'Hybrid search unavailable.');

            state.allRelatedResults = results.filter(r => String(r.id) !== String(itemData.id));
            state.currentRelatedPage = 1;

            if (state.allRelatedResults.length === 0) {
                ui.relatedModalContent.innerHTML = `
                    <div class="text-center text-gray-500 py-10">
                        <i class="fa-solid fa-box-open fa-2x mb-2"></i>
                        <p class="text-sm">No other semantically related items found in MongoDB yet.</p>
                    </div>`;
            } else {
                renderRelatedItemsPage(1);
            }
        } catch (error) {
            ui.relatedModalContent.innerHTML = `
                <div class="text-center text-red-400 py-10">
                    <i class="fa-solid fa-triangle-exclamation fa-2x mb-2"></i>
                    <p class="text-sm"><strong>Hybrid Search Error:</strong> ${utils.escapeHtml(error.message)}</p>
                </div>`;
        }
    }

    function renderRelatedItemsPage(page) {
        state.currentRelatedPage = page;
        const contentContainer = ui.relatedModalContent;
        const paginationContainer = document.getElementById('related-pagination-controls');
        contentContainer.innerHTML = '';
        paginationContainer.innerHTML = '';

        if (state.allRelatedResults.length === 0) return;

        const start = (page - 1) * state.relatedItemsPerPage;
        const paginatedItems = state.allRelatedResults.slice(start, start + state.relatedItemsPerPage);

        paginatedItems.forEach(item => {
            const cleanUrl = utils.safeUrl(item.url);
            const safeTitle = utils.escapeHtml(item.title || 'Untitled');
            const titleEl = cleanUrl
                ? `<a href="${utils.escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-sm text-white hover:text-emerald-400 truncate block" title="${safeTitle}">${safeTitle}</a>`
                : `<span class="font-semibold text-sm text-white truncate block">${safeTitle}</span>`;

            const relatedCard = document.createElement('div');
            relatedCard.className = 'flex items-start p-3.5 bg-gray-900/70 border brand-border rounded-xl gap-4 hover:border-gray-700 transition-colors';
            relatedCard.innerHTML = `
                <div class="text-center shrink-0 w-16 py-1 px-2 rounded-lg bg-indigo-950/60 border border-indigo-800/40">
                    <div class="font-bold font-mono text-sm text-indigo-300">${Number(item.score || 0).toFixed(3)}</div>
                    <div class="text-[10px] uppercase tracking-wider text-gray-400">RRF</div>
                </div>
                <div class="flex-1 min-w-0">
                    ${titleEl}
                    <p class="text-[11px] text-blue-300 mt-0.5 mb-1.5 font-medium">${utils.escapeHtml(item.source_name || '')}</p>
                    <p class="text-xs text-gray-300 summary-snippet leading-relaxed">${utils.escapeHtml(item.ai_summary || '')}</p>
                </div>`;
            contentContainer.appendChild(relatedCard);
        });

        const totalPages = Math.ceil(state.allRelatedResults.length / state.relatedItemsPerPage);
        if (totalPages > 1) {
            paginationContainer.innerHTML = `
                <button type="button" class="related-prev-btn px-3 py-1.5 text-xs font-semibold rounded-lg bg-gray-800 hover:bg-gray-700 disabled:opacity-40" ${page === 1 ? 'disabled' : ''}>
                    <i class="fa-solid fa-arrow-left mr-1.5"></i>Previous
                </button>
                <span class="text-xs font-mono text-gray-400">Page ${page} of ${totalPages}</span>
                <button type="button" class="related-next-btn px-3 py-1.5 text-xs font-semibold rounded-lg bg-gray-800 hover:bg-gray-700 disabled:opacity-40" ${page === totalPages ? 'disabled' : ''}>
                    Next<i class="fa-solid fa-arrow-right ml-1.5"></i>
                </button>`;
            const prev = paginationContainer.querySelector('.related-prev-btn');
            const next = paginationContainer.querySelector('.related-next-btn');
            if (prev) prev.addEventListener('click', () => renderRelatedItemsPage(page - 1));
            if (next) next.addEventListener('click', () => renderRelatedItemsPage(page + 1));
        }
    }

    async function handleGenerateSummary(btn) {
        const card = btn.closest('.feed-card');
        const itemData = JSON.parse(card.dataset.itemData);
        const summaryContent = card.querySelector('.summary-content');
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';

        try {
            const response = await fetch('/generate-summary', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(itemData),
            });
            if (!response.ok) throw new Error('Failed to generate summary.');
            const result = await response.json();
            summaryContent.innerHTML = `<div class="markdown-content text-gray-200 text-sm">${utils.renderMarkdownSafe(result.ai_summary)}</div>`;
            card.classList.remove('summary-pending');
            card.dataset.itemData = JSON.stringify({ ...itemData, ai_summary: result.ai_summary, summary_status: 'complete' });
            card.querySelectorAll('.find-related-btn, .copy-summary-btn').forEach(b => { b.disabled = false; });
            updateAllSlackButtons();
        } catch (error) {
            summaryContent.innerHTML = `<p class="text-red-400 text-xs">Error: ${utils.escapeHtml(error.message)}</p>`;
            btn.textContent = 'Retry';
            btn.disabled = false;
        }
    }

    async function handleSendToSlack(btn) {
        const itemData = JSON.parse(btn.closest('.feed-card').dataset.itemData);
        const webhookUrl = localStorage.getItem('slackWebhookUrl') || '';
        if (!webhookUrl) {
            app.notify('Enter your Slack Webhook URL in the top bar first.', 'warning');
            return;
        }
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1"></i>Sending';

        try {
            const response = await fetch('/send-to-slack', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ item: itemData, webhookUrl }),
            });
            if (!response.ok) throw new Error((await response.json()).error || 'Failed to send');
            btn.innerHTML = '<i class="fa-solid fa-check mr-1 text-emerald-400"></i>Sent';
            app.notify('Alert sent to Slack!', 'success');
        } catch (error) {
            btn.innerHTML = '<i class="fa-solid fa-xmark mr-1 text-red-400"></i>Failed';
            app.notify(`Slack error: ${error.message}`, 'error');
            setTimeout(() => {
                btn.disabled = false;
                btn.innerHTML = '<i class="fa-brands fa-slack mr-1"></i>Slack';
            }, 2500);
        }
    }

    function doesCardMatchFilters(itemData) {
        const searchTerm = ui.feedSearchInput.value.trim().toLowerCase();
        const searchMatch = !searchTerm || [itemData.title, itemData.by, itemData.ai_summary, itemData.source_name]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .includes(searchTerm);

        const tabMatch = state.activeScanTab === '__all__' || itemData.source_name === state.activeScanTab;
        const sourceMatch = state.activeFilters.sources.size === 0 || state.activeFilters.sources.has(itemData.source_name);
        const labelMatch = state.activeFilters.labels.size === 0 || state.activeFilters.labels.has(itemData.matched_label);

        return searchMatch && tabMatch && sourceMatch && labelMatch;
    }

    const applyFiltersAndSort = utils.debounce(() => {
        const cards = Array.from(ui.feedPanesContainer.querySelectorAll('.feed-card'));
        cards.forEach(card => {
            const itemData = JSON.parse(card.dataset.itemData);
            card.style.display = doesCardMatchFilters(itemData) ? '' : 'none';
        });

        cards.sort((a, b) => {
            const timeA = JSON.parse(a.dataset.itemData).time || 0;
            const timeB = JSON.parse(b.dataset.itemData).time || 0;
            return state.currentSort === 'newest' ? timeB - timeA : timeA - timeB;
        });
        cards.forEach(card => ui.feedPanesContainer.appendChild(card));
    }, 120);

    function handleClearFeed() {
        ui.scanTabsContainer.innerHTML = '';
        ui.scanTabsContainer.classList.add('hidden');
        ui.feedPanesContainer.innerHTML = '';
        ui.placeholder.classList.remove('hidden');
        ui.feedControls.classList.add('hidden');
        state.activeScanTab = '__all__';
        state.sourceCounts = {};
        state.liveFeedCount = 0;
        updateLiveCountPill();
        state.activeFilters = { sources: new Set(), labels: new Set() };
        state.availableFilters = { sources: new Set(), labels: new Set() };
        ui.feedSearchInput.value = '';
        state.currentSort = 'newest';
        if (ui.feedSortSelect) ui.feedSortSelect.value = 'newest';
        renderFilterOptions();
        updateFilterBadge();
    }

    function renderFilterOptions() {
        const createFilterCheckbox = (type, value) => {
            const safeVal = utils.escapeHtml(value);
            return `
                <label class="flex items-center space-x-2.5 cursor-pointer hover:bg-gray-800/80 px-2 py-1.5 rounded-lg text-xs text-gray-200">
                    <input type="checkbox" class="filter-checkbox rounded accent-emerald-500" data-type="${type}" data-value="${safeVal}" ${state.activeFilters[type].has(value) ? 'checked' : ''}>
                    <span class="truncate" title="${safeVal}">${safeVal}</span>
                </label>`;
        };

        ui.sourceFiltersContainer.innerHTML = state.availableFilters.sources.size === 0
            ? '<p class="text-gray-500 italic text-xs">No sources in feed yet.</p>'
            : [...state.availableFilters.sources].sort().map(s => createFilterCheckbox('sources', s)).join('');

        ui.labelFiltersContainer.innerHTML = state.availableFilters.labels.size === 0
            ? '<p class="text-gray-500 italic text-xs">No labels in feed yet.</p>'
            : [...state.availableFilters.labels].sort().map(l => createFilterCheckbox('labels', l)).join('');
    }

    function updateFilterBadge() {
        const count = state.activeFilters.sources.size + state.activeFilters.labels.size;
        ui.filterCountBadge.textContent = count;
        ui.filterCountBadge.classList.toggle('hidden', count === 0);
    }

    function setupFilterAndSortControls() {
        ui.feedSearchInput.addEventListener('input', applyFiltersAndSort);
        if (ui.feedSortSelect) {
            ui.feedSortSelect.addEventListener('change', () => {
                state.currentSort = ui.feedSortSelect.value;
                applyFiltersAndSort();
            });
        }
        ui.filterBtn.addEventListener('click', () => ui.filterPopover.classList.toggle('hidden'));
        ui.clearFiltersBtn.addEventListener('click', () => {
            state.activeFilters = { sources: new Set(), labels: new Set() };
            renderFilterOptions();
            updateFilterBadge();
            applyFiltersAndSort();
        });
        ui.filterPopover.addEventListener('change', (e) => {
            if (e.target.classList.contains('filter-checkbox')) {
                const { type, value } = e.target.dataset;
                if (e.target.checked) state.activeFilters[type].add(value);
                else state.activeFilters[type].delete(value);
                updateFilterBadge();
                applyFiltersAndSort();
            }
        });
    }

    // Record local analytics fallback when MongoDB is offline
    function recordLocalAnalyticsUpdate(data) {
        const now = new Date();
        const dateStr = now.toISOString().split('T')[0];
        const hourStr = String(now.getUTCHours());
        const key = `analytics_${dateStr}`;

        let stats = null;
        try { stats = JSON.parse(localStorage.getItem(key)); } catch { stats = null; }
        if (!stats) {
            stats = {
                _id: dateStr, date: dateStr,
                totalScansStarted: 0, totalItemsMatched: 0, totalSummariesGenerated: 0,
                scansBySource: {}, matchesByLabel: {}, matchesBySourceLabel: {},
                hourlyActivity: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i), 0])),
            };
        }

        const details = data.details || {};
        if (data.eventType === 'scan_started') {
            stats.totalScansStarted = (stats.totalScansStarted || 0) + 1;
        } else if (data.eventType === 'item_matched') {
            stats.totalItemsMatched = (stats.totalItemsMatched || 0) + 1;
            stats.hourlyActivity[hourStr] = (stats.hourlyActivity[hourStr] || 0) + 1;
            const src = details.sourceName || 'Unknown';
            const lbl = details.matchedLabel || 'Unknown';
            stats.matchesByLabel[lbl] = (stats.matchesByLabel[lbl] || 0) + 1;
            if (!stats.matchesBySourceLabel[src]) stats.matchesBySourceLabel[src] = {};
            stats.matchesBySourceLabel[src][lbl] = (stats.matchesBySourceLabel[src][lbl] || 0) + 1;
        } else if (data.eventType === 'summary_generated' && details.success) {
            stats.totalSummariesGenerated = (stats.totalSummariesGenerated || 0) + 1;
        }

        localStorage.setItem(key, JSON.stringify(stats));
        if (!ui.dashboardView.classList.contains('hidden') && state.currentAnalyticsDate === dateStr) {
            app.fetchAndRenderDashboard(dateStr);
        }
    }

    // SSE Real-Time Event Connection
    function connectToStream() {
        if (eventSource) return;
        eventSource = new EventSource('/stream');
        let cardAnimationDelay = 0;

        eventSource.onmessage = (event) => {
            if (!isLeader) {
                shutdownApp();
                return;
            }
            const data = JSON.parse(event.data);

            const isDashboardActive = !ui.dashboardView.classList.contains('hidden');
            const today = new Date().toISOString().split('T')[0];
            if (state.isMongoDbEnabled && isDashboardActive && state.currentAnalyticsDate === today) {
                if (['api_item', 'summary_update', 'status'].includes(data.type)) {
                    app.fetchAndRenderDashboard(state.currentAnalyticsDate);
                }
            }

            switch (data.type) {
                case 'local_analytics_update':
                    recordLocalAnalyticsUpdate(data);
                    break;

                case 'status':
                    if (state.clientSideStop && !['idle', 'error'].includes(data.status)) return;
                    if (['idle', 'error'].includes(data.status)) state.clientSideStop = false;
                    handleStatusUpdate(data);
                    if (data.status !== 'scanning') cardAnimationDelay = 0;
                    break;

                case 'api_item': {
                    ui.placeholder.classList.add('hidden');
                    ui.feedControls.classList.remove('hidden');

                    let needsFilterRender = false;
                    if (data.source_name && !state.availableFilters.sources.has(data.source_name)) {
                        state.availableFilters.sources.add(data.source_name);
                        needsFilterRender = true;
                    }
                    if (data.matched_label && !state.availableFilters.labels.has(data.matched_label)) {
                        state.availableFilters.labels.add(data.matched_label);
                        needsFilterRender = true;
                    }
                    if (needsFilterRender) renderFilterOptions();

                    const selector = `[data-item-id="${CSS.escape(String(data.id))}"]`;
                    if (!ui.feedPanesContainer.querySelector(selector)) {
                        const card = app.createFeedCard(data, cardAnimationDelay);
                        card.style.display = doesCardMatchFilters(data) ? '' : 'none';

                        if (state.currentSort === 'newest') ui.feedPanesContainer.prepend(card);
                        else ui.feedPanesContainer.appendChild(card);

                        incrementTabCounters(data.source_name);
                        cardAnimationDelay = Math.min(cardAnimationDelay + 60, 360);
                    }
                    break;
                }

                case 'summary_update': {
                    const selector = `[data-item-id="${CSS.escape(String(data.id))}"]`;
                    document.querySelectorAll(selector).forEach(card => {
                        const summaryContent = card.querySelector('.summary-content');
                        if (summaryContent) {
                            summaryContent.innerHTML = `<div class="markdown-content text-gray-200 text-sm">${utils.renderMarkdownSafe(data.ai_summary)}</div>`;
                        }
                        card.classList.remove('summary-pending');
                        card.querySelectorAll('.find-related-btn, .copy-summary-btn').forEach(b => { b.disabled = false; });
                        const currentData = JSON.parse(card.dataset.itemData);
                        card.dataset.itemData = JSON.stringify({ ...currentData, ai_summary: data.ai_summary, summary_status: 'complete' });
                    });
                    updateAllSlackButtons();
                    break;
                }
            }
        };

        eventSource.onerror = () => {
            setStatus('error', 'Stream disconnected. Reconnecting...');
            if (eventSource) {
                eventSource.close();
                eventSource = null;
            }
            setTimeout(connectToStream, 3500);
        };
    }

    async function startScan(sourceName, startPage = 1) {
        if (state.currentPatterns.length === 0) {
            app.notify('Add at least one Watcher before starting a scan.', 'warning');
            return;
        }
        state.clientSideStop = false;
        state.isGlobalScanActive = false;
        state.activeScan.sourceName = sourceName;
        try {
            const res = await fetch('/scan-source', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ source_name: sourceName, start_page: startPage }),
            });
            if (!res.ok) {
                const err = await res.json();
                throw new Error(err.error || 'Could not start scan.');
            }
            app.notify(`Scanning "${sourceName}" (from page ${startPage})...`, 'info');
        } catch (e) {
            app.notify(e.message, 'error');
        }
    }

    function scanAllSources() {
        const activeSources = state.apiSources.filter(source => source.scan_enabled);
        if (activeSources.length === 0) {
            app.notify('Enable at least one API source on the left before scanning.', 'warning');
            return;
        }
        if (state.currentPatterns.length === 0) {
            app.notify('Add at least one Watcher before starting a scan.', 'warning');
            return;
        }

        state.clientSideStop = false;
        state.isGlobalScanActive = true;
        ui.placeholder.classList.add('hidden');
        ui.feedControls.classList.remove('hidden');

        if (activeSources.length > 1) {
            buildScanTabs(activeSources);
        } else {
            ui.scanTabsContainer.innerHTML = '';
            ui.scanTabsContainer.classList.add('hidden');
            state.activeScanTab = '__all__';
        }

        fetch('/scan-all-sources', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source_names: activeSources.map(s => s.name) }),
        }).catch(err => {
            console.error('Error starting all scans:', err);
            handleStatusUpdate({ status: 'error', reason: 'Failed to initiate parallel scans.' });
        });
    }

    // Initialize UI & Event Delegation
    setupFilterAndSortControls();
    updateGlobalScanControls();
    updateControlsUI();
    connectToStream();

    ui.globalStopBtn.addEventListener('click', handleStopScan);

    ui.feedContainer.addEventListener('click', (e) => {
        const scanTab = e.target.closest('.scan-tab');
        if (scanTab) {
            app.handleTabSwitch(scanTab);
            return;
        }
        handleCardActions(e);
    });

    // Enable Slack, Copy, and Find Related actions inside Matches Archive too
    if (ui.matchesResultsContainer) {
        ui.matchesResultsContainer.addEventListener('click', handleCardActions);
    }

    ui.clearFeedBtn.addEventListener('click', handleClearFeed);

    document.addEventListener('click', (e) => {
        if (ui.filterPopover && !ui.filterBtn.contains(e.target) && !ui.filterPopover.contains(e.target)) {
            ui.filterPopover.classList.add('hidden');
        }
        if (ui.configPopover && !ui.configStatusContainer.contains(e.target)) {
            ui.configPopover.classList.add('hidden');
            ui.configStatusBtn.classList.remove('open');
        }
    });

    app.applyFiltersAndSort = applyFiltersAndSort;
    app.startSingleSourceScan = (name) => startScan(name, 1);
    app.renderRelatedPage = renderRelatedItemsPage;
    app.updateAllSlackButtons = updateAllSlackButtons;
}
