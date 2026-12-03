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
                    <div class="eye-moment">${app.eyeHTML('watch', 156)}
                        <p class="eye-caption">The Eye is watching</p>
                    </div>
                    <p class="text-sm font-medium text-gray-200">${utils.escapeHtml(data.reason || 'Scanning API pages...')}</p>
                    <button type="button" id="banner-pause-btn" class="mt-1 px-4 py-1.5 text-xs font-semibold rounded-lg bg-amber-600/80 hover:bg-amber-600 text-white transition-all">
                        <i class="fa-solid fa-pause mr-1.5"></i>Pause Scan
                    </button>`;
                document.getElementById('banner-pause-btn').addEventListener('click', handlePauseScan);
                break;

            case 'manually_paused':
                controls.innerHTML = `
                    ${app.eyeHTML('paused', 112)}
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

    // Shared Card Action Handler (Live Feed, Matches Archive, AI Radar & Vault)
    async function handleCardActions(e) {
        const copyBtn = e.target.closest('.copy-summary-btn');
        const sendBtn = e.target.closest('.send-to-slack-btn');
        const generateBtn = e.target.closest('.generate-summary-btn');
        const relatedBtn = e.target.closest('.find-related-btn');
        const importBtn = e.target.closest('.import-to-vault-btn');
        const removeVaultBtn = e.target.closest('.remove-from-vault-btn');
        const expandBtn = e.target.closest('.raw-expand-btn');

        if (expandBtn) {
            const content = expandBtn.parentElement.querySelector('.raw-content');
            const expanded = content.classList.toggle('raw-clamped') === false;
            expandBtn.innerHTML = expanded
                ? '<i class="fa-solid fa-chevron-up mr-1"></i>Show less'
                : '<i class="fa-solid fa-chevron-down mr-1"></i>Show full text';
            return;
        }

        if (copyBtn) await handleCopySummary(copyBtn);
        if (sendBtn) await handleSendToSlack(sendBtn);
        if (generateBtn) await handleGenerateSummary(generateBtn);
        if (relatedBtn) await handleFindRelated(relatedBtn);
        if (importBtn) await handleImportToVault(importBtn);
        if (removeVaultBtn) await handleRemoveFromVault(removeVaultBtn);
    }

    async function handleImportToVault(btn) {
        const card = btn.closest('.feed-card');
        if (!card) return;
        let itemData;
        try { itemData = JSON.parse(card.dataset.itemData); } catch { return; }

        const original = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1"></i>Saving';
        try {
            const res = await fetch('/vault/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...itemData, origin: itemData.origin || 'radar' }),
            });
            const result = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(result.error || 'Import failed.');
            btn.innerHTML = `<i class="fa-solid fa-check mr-1 text-emerald-400"></i>${result.status === 'already_saved' ? 'Saved' : 'In Vault'}`;
            app.notify(result.status === 'already_saved' ? 'Already in your vault.' : 'Imported to My Vault!', 'success');
            if (app.refreshVaultStats) app.refreshVaultStats();
        } catch (err) {
            btn.disabled = false;
            btn.innerHTML = original;
            app.notify(err.message, 'error');
        }
    }

    async function handleRemoveFromVault(btn) {
        const card = btn.closest('.feed-card');
        if (!card) return;
        let itemData;
        try { itemData = JSON.parse(card.dataset.itemData); } catch { return; }
        if (!confirm('Remove this item from your vault?')) return;

        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i>';
        try {
            const res = await fetch(`/vault/${encodeURIComponent(itemData.id)}`, { method: 'DELETE' });
            if (!res.ok) throw new Error('Could not remove item.');
            card.style.transition = 'opacity .25s ease, transform .25s ease';
            card.style.opacity = '0';
            card.style.transform = 'translateY(-6px)';
            setTimeout(() => card.remove(), 220);
            app.notify('Removed from vault.', 'info');
            if (app.refreshVaultStats) app.refreshVaultStats();
        } catch (err) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-trash-can mr-1"></i>Remove';
            app.notify(err.message, 'error');
        }
    }

    async function handleCopySummary(btn) {
        const card = btn.closest('.feed-card');
        if (!card) return;
        const itemData = JSON.parse(card.dataset.itemData);
        const body = utils.isValidSummary(itemData.ai_summary)
            ? `AI Summary:\n${itemData.ai_summary}`
            : `Matched Content:\n${String(itemData.text || '').slice(0, 4000)}`;
        const textToCopy = `${itemData.title || ''}\n${itemData.url || ''}\n\n${body}`.trim();
        try {
            await navigator.clipboard.writeText(textToCopy);
            btn.innerHTML = '<i class="fa-solid fa-check text-emerald-400"></i>';
            app.notify('Copied to clipboard!', 'success');
            setTimeout(() => { btn.innerHTML = '<i class="fa-regular fa-copy"></i>'; }, 1800);
        } catch {
            app.notify('Could not access clipboard.', 'error');
        }
    }

    async function handleFindRelated(btn) {
        const card = btn.closest('.feed-card');
        const itemData = JSON.parse(card.dataset.itemData);
        const context = utils.isValidSummary(itemData.ai_summary)
            ? itemData.ai_summary
            : String(itemData.text || '').replace(/<[^>]+>/g, ' ').slice(0, 1500);
        const query = `${itemData.title || ''}\n${context}`.trim();

        ui.relatedModalSourceTitle.textContent = `Sourced from: "${itemData.title || 'Selected Item'}"`;
        ui.relatedModalContent.innerHTML = `
            <div class="eye-moment py-6">
                ${app.eyeHTML('search', 148)}
                <p class="eye-caption">Searching for kin</p>
                <p class="text-xs text-gray-400">Vector + full-text rank fusion</p>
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

    // Re-render every card showing this item (Live Feed, Matches, Vault) with its analysis.
    function applySummaryToCards(itemId, summary) {
        state.analysisCache.set(String(itemId), summary);
        document.querySelectorAll(`.feed-card[data-item-id="${CSS.escape(String(itemId))}"]`).forEach(card => {
            let itemData;
            let options = {};
            try { itemData = JSON.parse(card.dataset.itemData); } catch { return; }
            try { options = JSON.parse(card.dataset.cardOptions || '{}'); } catch { options = {}; }
            const fresh = app.createFeedCard({ ...itemData, ai_summary: summary, summary_status: 'complete' }, 0, options);
            fresh.classList.remove('card-enter-animation');
            fresh.style.display = card.style.display;
            card.replaceWith(fresh);
        });
        updateAllSlackButtons();
    }

    async function handleGenerateSummary(btn) {
        const card = btn.closest('.feed-card');
        if (!card) return;
        const itemData = JSON.parse(card.dataset.itemData);

        const known = utils.isValidSummary(itemData.ai_summary)
            ? itemData.ai_summary
            : state.analysisCache.get(String(itemData.id));
        if (known) {
            applySummaryToCards(itemData.id, known);
            return;
        }

        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1.5"></i>Analyzing…';

        try {
            const response = await fetch('/generate-summary', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: itemData.id,
                    title: itemData.title || '',
                    text: itemData.text || '',
                    matched_label: itemData.matched_label || '',
                    source_name: itemData.source_name || '',
                }),
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || !utils.isValidSummary(result.ai_summary)) {
                throw new Error(result.error || 'AI analysis failed.');
            }
            applySummaryToCards(itemData.id, result.ai_summary);
            app.notify(result.cached ? 'Loaded cached AI analysis — no budget used.' : 'AI analysis complete.', 'success');
        } catch (error) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-rotate-right mr-1.5"></i>Retry AI Analysis';
            app.notify(error.message, 'error');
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
        const searchMatch = !searchTerm || [itemData.title, itemData.by, itemData.ai_summary, itemData.text, itemData.source_name]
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
        // The /stream endpoint is user-scoped and requires the m-stash token. EventSource
        // cannot set headers, so we pass it as a query param (the server accepts both).
        const token = (window.mStash && window.mStash.token) || '';
        if (!token) return; // Not signed in yet — reconnectStream() runs once the user authenticates.
        eventSource = new EventSource(`/stream?token=${encodeURIComponent(token)}`);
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
                        bumpUnread(data);
                        cardAnimationDelay = Math.min(cardAnimationDelay + 60, 360);
                    }
                    break;
                }

                case 'summary_update': {
                    if (!utils.isValidSummary(data.ai_summary)) break;
                    const selector = `.feed-card[data-item-id="${CSS.escape(String(data.id))}"]`;
                    const needsUpdate = [...document.querySelectorAll(selector)]
                        .some(card => card.dataset.analysis !== 'complete');
                    if (needsUpdate) applySummaryToCards(data.id, data.ai_summary);
                    else state.analysisCache.set(String(data.id), data.ai_summary);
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

    // --- Auto-Scan Scheduler (robust, quota-aware, leader-only) ---
    let autoScanTimer = null;

    const getAutoScanMinutes = () => parseInt(localStorage.getItem('autoScanMinutes') || '0', 10) || 0;

    function stopAutoScan() {
        if (autoScanTimer) { clearInterval(autoScanTimer); autoScanTimer = null; }
    }

    function autoScanTick() {
        // Guardrails so the "sentinel" never misbehaves or burns the user's quota:
        if (!isLeader) return;                                   // only the active tab scans
        if (!(window.mStash && window.mStash.token)) return;     // must be signed in
        if (['scanning', 'manually_paused', 'scan_paused'].includes(state.currentStatus)) return; // already busy

        const q = app.quota;
        if (q && typeof q.scans === 'number' && typeof q.scansLimit === 'number' && q.scans >= q.scansLimit) {
            app.notify('Auto-scan paused — daily scan limit reached. It will resume tomorrow (UTC).', 'warning');
            setAutoScanMinutes(0);
            return;
        }

        const activeSources = state.apiSources.filter(s => s.scan_enabled);
        if (activeSources.length === 0 || state.currentPatterns.length === 0) return; // nothing to scan; stay quiet

        app.notify('Auto-scan: sweeping your sources…', 'info');
        scanAllSources();
    }

    function setAutoScanMinutes(mins) {
        localStorage.setItem('autoScanMinutes', String(mins));
        stopAutoScan();
        const sel = document.getElementById('auto-scan-interval');
        if (sel && sel.value !== String(mins)) sel.value = String(mins);
        if (mins > 0) autoScanTimer = setInterval(autoScanTick, mins * 60 * 1000);
    }

    // --- Unread badge + optional Web Notifications for background monitoring ---
    const baseTitle = document.title;
    let unreadCount = 0;
    let lastNotifTime = 0;

    function updateTitleBadge() {
        document.title = unreadCount > 0 ? `(${unreadCount}) ${baseTitle}` : baseTitle;
    }

    function maybeRequestNotifications() {
        if (!('Notification' in window)) return;
        if (Notification.permission === 'default') {
            Notification.requestPermission().then(updateNotifBell);
        }
    }

    function updateNotifBell() {
        const btn = document.getElementById('notif-toggle-btn');
        if (!btn) return;
        const supported = 'Notification' in window;
        const granted = supported && Notification.permission === 'granted';
        btn.classList.toggle('text-emerald-300', granted);
        btn.classList.toggle('text-gray-300', !granted);
        const icon = btn.querySelector('i');
        if (icon) icon.className = granted ? 'fa-solid fa-bell' : 'fa-regular fa-bell';
        btn.title = !supported ? 'Notifications unsupported in this browser'
            : granted ? 'Desktop alerts ON for new matches (while this tab is in the background)'
            : 'Enable desktop alerts for new matches';
    }

    function bumpUnread(item) {
        if (!document.hidden) return;   // only accrue while the tab is backgrounded
        unreadCount++;
        updateTitleBadge();
        if (('Notification' in window) && Notification.permission === 'granted') {
            const now = Date.now();
            if (now - lastNotifTime > 20000) {   // coalesce: at most one toast / 20s
                lastNotifTime = now;
                try {
                    const n = new Notification('The Eye of Sauron', {
                        body: unreadCount > 1 ? `${unreadCount} new matches detected.` : `New match: ${item.title || 'AI mention'}`,
                        icon: '/static/d-eye.png',
                        tag: 'sauron-matches',
                    });
                    n.onclick = () => { window.focus(); n.close(); };
                } catch { /* notification construction can throw in some contexts */ }
            }
        }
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

    // Auto-scan interval selector
    const autoScanSelect = document.getElementById('auto-scan-interval');
    if (autoScanSelect) {
        autoScanSelect.value = String(getAutoScanMinutes());
        autoScanSelect.addEventListener('change', () => {
            const mins = parseInt(autoScanSelect.value, 10) || 0;
            setAutoScanMinutes(mins);
            if (mins > 0) {
                app.notify(`Auto-scan enabled — sweeping every ${mins} min.`, 'success');
                maybeRequestNotifications();
            } else {
                app.notify('Auto-scan disabled.', 'info');
            }
        });
        if (getAutoScanMinutes() > 0) setAutoScanMinutes(getAutoScanMinutes());  // resume on reload
    }

    // Desktop-notification bell + unread reset on focus
    const notifBtn = document.getElementById('notif-toggle-btn');
    if (notifBtn) {
        notifBtn.addEventListener('click', () => {
            if (!('Notification' in window)) { app.notify('Notifications are not supported in this browser.', 'warning'); return; }
            if (Notification.permission === 'granted') app.notify('Desktop alerts are already enabled.', 'info');
            else if (Notification.permission === 'denied') app.notify('Notifications are blocked in your browser settings.', 'warning');
            else maybeRequestNotifications();
        });
        updateNotifBell();
    }
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { unreadCount = 0; updateTitleBadge(); }
    });

    document.addEventListener('click', (e) => {
        if (ui.filterPopover && !ui.filterBtn.contains(e.target) && !ui.filterPopover.contains(e.target)) {
            ui.filterPopover.classList.add('hidden');
        }
        if (ui.configPopover && !ui.configStatusContainer.contains(e.target)) {
            ui.configPopover.classList.add('hidden');
            ui.configStatusBtn.classList.remove('open');
        }
    });

    // Cleanly drop and re-open the SSE stream (used after sign-in / sign-out token changes)
    function reconnectStream() {
        if (eventSource) {
            eventSource.close();
            eventSource = null;
        }
        connectToStream();
    }

    app.applyFiltersAndSort = applyFiltersAndSort;
    app.startSingleSourceScan = (name) => startScan(name, 1);
    app.renderRelatedPage = renderRelatedItemsPage;
    app.updateAllSlackButtons = updateAllSlackButtons;
    app.reconnectStream = reconnectStream;
    app.handleCardActions = handleCardActions;
}
