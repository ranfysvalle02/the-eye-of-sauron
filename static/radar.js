// --- AI Radar (shared, TTL-pruned, hybrid search) + My Vault (per-user saved items) ---

function initRadarVault(app) {
    const { utils } = app;
    const $ = (id) => document.getElementById(id);

    // --- Cached DOM ---
    const radar = {
        search: $('radar-search-input'),
        refresh: $('radar-refresh-btn'),
        results: $('radar-results-container'),
        placeholder: $('radar-placeholder'),
        badge: $('radar-total-badge'),
    };
    const vault = {
        search: $('vault-search-input'),
        sort: $('vault-sort-select'),
        results: $('vault-results-container'),
        placeholder: $('vault-placeholder'),
        badge: $('vault-total-badge'),
        stats: $('vault-stats'),
        exportCsv: $('vault-export-csv-btn'),
        exportJson: $('vault-export-json-btn'),
    };

    let radarLoading = false;
    let vaultLoading = false;
    let vaultLabelFilter = '';   // active slice/dice label chip

    const spinner = (color = 'emerald') =>
        `<i class="fa-solid fa-circle-notch fa-spin fa-2x text-${color}-400"></i>`;

    const emptyState = (icon, title, sub) => `
        <div class="max-w-sm mx-auto py-8">
            <i class="fa-solid ${icon} fa-2x text-gray-500 mb-3"></i>
            <p class="text-base font-semibold text-gray-200">${utils.escapeHtml(title)}</p>
            <p class="text-xs text-gray-400 mt-1">${utils.escapeHtml(sub)}</p>
        </div>`;

    // =================== AI RADAR (shared) ===================
    async function loadRadarLatest() {
        if (radarLoading) return;
        radarLoading = true;
        radar.results.innerHTML = '';
        radar.placeholder.innerHTML = `<div class="eye-moment">${app.eyeHTML('watch', 124)}<p class="text-xs text-gray-400">Opening the shared radar…</p></div>`;
        try {
            const res = await fetch('/radar?per_page=30');
            const payload = await res.json().catch(() => ({}));
            if (res.status === 503) {
                radar.placeholder.innerHTML = emptyState('fa-database', 'AI Radar needs MongoDB',
                    'Set MDB_URI (and a Gemini + Voyage key) to enable the shared radar.');
                radar.badge.textContent = '';
                return;
            }
            if (!res.ok) throw new Error(payload.error || 'Failed to load radar.');
            renderRadar(payload.data || [], payload.pagination ? payload.pagination.total_items : (payload.data || []).length, false);
        } catch (err) {
            radar.placeholder.innerHTML = emptyState('fa-triangle-exclamation', 'Could not load the radar', err.message);
        } finally {
            radarLoading = false;
        }
    }

    async function radarHybridSearch(query) {
        if (radarLoading) return;
        radarLoading = true;
        radar.results.innerHTML = '';
        document.getElementById('radar-search-wrap')?.classList.add('is-querying');
        radar.placeholder.innerHTML = `<div class="eye-moment">${app.eyeHTML('search', 150)}<p class="eye-caption">The Eye is searching the radar</p><p class="text-xs text-gray-400">Vector + full-text rank fusion</p></div>`;
        try {
            const res = await fetch('/radar/search', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query }),
            });
            const results = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(results.error || 'Hybrid search failed.');
            renderRadar(results, results.length, true);
        } catch (err) {
            radar.placeholder.innerHTML = emptyState('fa-triangle-exclamation', 'Search failed', err.message);
        } finally {
            radarLoading = false;
            document.getElementById('radar-search-wrap')?.classList.remove('is-querying');
        }
    }

    function renderRadar(items, total, isSearch) {
        radar.results.innerHTML = '';
        radar.badge.textContent = isSearch ? `${items.length} hybrid matches` : `${total} live signals`;
        if (!items.length) {
            radar.placeholder.innerHTML = isSearch
                ? `<div class="eye-moment">${app.eyeHTML('paused', 112)}<p class="eye-caption">Nothing in view</p><p class="text-xs text-gray-400">Try a broader AI topic, or wait for the next sweep.</p></div>`
                : `<div class="eye-moment">${app.eyeHTML('idle', 140)}<p class="eye-caption">The radar is warming up</p><p class="text-xs text-gray-400">Hacker News comments about AI land here every few minutes.</p></div>`;
            return;
        }
        radar.placeholder.innerHTML = '';
        items.forEach((item, idx) => {
            item.origin = 'radar';
            const card = app.createFeedCard(item, idx * 30, { showImport: true, hideRelated: true });
            radar.results.appendChild(card);
        });
    }

    const handleRadarSearch = utils.debounce(() => {
        const q = radar.search.value.trim();
        if (q) radarHybridSearch(q);
        else loadRadarLatest();
    }, 300);

    // =================== MY VAULT (per-user) ===================
    async function loadVault() {
        if (vaultLoading) return;
        vaultLoading = true;
        vault.results.innerHTML = '';
        vault.placeholder.innerHTML = spinner('emerald');
        try {
            const params = new URLSearchParams({
                per_page: '50',
                sort_by: (vault.sort && vault.sort.value) || 'saved_at',
                sort_order: 'desc',
            });
            const q = vault.search ? vault.search.value.trim() : '';
            if (q) params.set('query', q);
            if (vaultLabelFilter) params.set('matched_label', vaultLabelFilter);

            const res = await fetch(`/vault?${params.toString()}`);
            const payload = await res.json().catch(() => ({}));
            if (res.status === 503) {
                vault.placeholder.innerHTML = emptyState('fa-database', 'Vault needs MongoDB',
                    'Set MDB_URI to enable saving items to your personal vault.');
                vault.badge.textContent = '';
                return;
            }
            if (!res.ok) throw new Error(payload.error || 'Failed to load vault.');

            const items = payload.data || [];
            vault.badge.textContent = `${payload.pagination ? payload.pagination.total_items : items.length} saved`;
            if (!items.length) {
                vault.placeholder.innerHTML = (q || vaultLabelFilter)
                    ? emptyState('fa-filter-circle-xmark', 'No vault items match', 'Adjust your search or clear the topic filter.')
                    : emptyState('fa-box-archive', 'Your vault is empty', 'Open the AI Radar or Matches and click “Import” to save items here.');
                return;
            }
            vault.placeholder.innerHTML = '';
            items.forEach((item, idx) => {
                const card = app.createFeedCard(item, idx * 25, { showRemove: true, hideRelated: true });
                vault.results.appendChild(card);
            });
        } catch (err) {
            vault.placeholder.innerHTML = emptyState('fa-triangle-exclamation', 'Could not load your vault', err.message);
        } finally {
            vaultLoading = false;
        }
    }

    async function refreshVaultStats() {
        if (!vault.stats) return;
        try {
            const res = await fetch('/vault/stats');
            if (!res.ok) { vault.stats.innerHTML = ''; return; }
            const stats = await res.json();
            const byLabel = stats.by_label || {};
            const labels = Object.keys(byLabel);

            let chips = `<button type="button" data-label="" class="vault-chip px-2.5 py-1 text-xs font-semibold rounded-full border transition-all ${!vaultLabelFilter ? 'bg-emerald-600 border-emerald-500 text-white' : 'bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-700'}">All · ${stats.total || 0}</button>`;
            chips += labels.map(l => {
                const active = vaultLabelFilter === l;
                return `<button type="button" data-label="${utils.escapeHtml(l)}" class="vault-chip px-2.5 py-1 text-xs font-semibold rounded-full border transition-all ${active ? 'bg-emerald-600 border-emerald-500 text-white' : 'bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-700'}">${utils.escapeHtml(l)} · ${byLabel[l]}</button>`;
            }).join('');

            if (typeof stats.limit === 'number' && stats.total >= stats.limit) {
                chips += `<span class="px-2.5 py-1 text-xs font-semibold rounded-full bg-amber-950/60 border border-amber-700/50 text-amber-300">Vault full (${stats.limit})</span>`;
            }
            vault.stats.innerHTML = chips;
        } catch { vault.stats.innerHTML = ''; }
    }

    const handleVaultSearch = utils.debounce(loadVault, 280);

    async function exportVault(format) {
        const params = new URLSearchParams({
            sort_by: (vault.sort && vault.sort.value) || 'saved_at',
            sort_order: 'desc',
        });
        const q = vault.search ? vault.search.value.trim() : '';
        if (q) params.set('query', q);
        if (vaultLabelFilter) params.set('matched_label', vaultLabelFilter);
        try {
            app.notify('Preparing export…', 'info');
            const items = await utils.fetchAllPages('/vault', params);
            if (!items.length) { app.notify('Nothing to export.', 'warning'); return; }
            const stamp = new Date().toISOString().split('T')[0];
            if (format === 'csv') {
                utils.downloadFile(`sauron-vault-${stamp}.csv`, utils.itemsToCSV(items), 'text/csv;charset=utf-8');
            } else {
                utils.downloadFile(`sauron-vault-${stamp}.json`, JSON.stringify(items, null, 2), 'application/json');
            }
            app.notify(`Exported ${items.length} vault item(s).`, 'success');
        } catch (err) {
            app.notify(`Export failed: ${err.message}`, 'error');
        }
    }

    // =================== Wiring ===================
    if (radar.search) radar.search.addEventListener('input', handleRadarSearch);
    if (radar.refresh) radar.refresh.addEventListener('click', () => { radar.search.value = ''; loadRadarLatest(); });
    if (radar.results) radar.results.addEventListener('click', app.handleCardActions);

    if (vault.search) vault.search.addEventListener('input', handleVaultSearch);
    if (vault.sort) vault.sort.addEventListener('change', loadVault);
    if (vault.results) vault.results.addEventListener('click', app.handleCardActions);
    if (vault.exportCsv) vault.exportCsv.addEventListener('click', () => exportVault('csv'));
    if (vault.exportJson) vault.exportJson.addEventListener('click', () => exportVault('json'));
    if (vault.stats) {
        vault.stats.addEventListener('click', (e) => {
            const chip = e.target.closest('.vault-chip');
            if (!chip) return;
            vaultLabelFilter = chip.dataset.label || '';
            refreshVaultStats();
            loadVault();
        });
    }

    // Load data when the user activates each tab (runs alongside views.js view switching).
    let radarInitialized = false;
    document.addEventListener('click', (e) => {
        const tab = e.target.closest('.view-tab-btn');
        if (!tab) return;
        if (tab.dataset.view === 'radar-view') {
            if (!radarInitialized) { radarInitialized = true; loadRadarLatest(); }
        } else if (tab.dataset.view === 'vault-view') {
            refreshVaultStats();
            loadVault();
        }
    });

    // Expose refresh hooks for the import/remove handlers in ui.js.
    app.refreshVault = loadVault;
    app.refreshVaultStats = refreshVaultStats;
}
