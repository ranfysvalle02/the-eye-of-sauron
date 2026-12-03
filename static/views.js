// --- View Management: Analytics Dashboard & Matches Archive (+ Hybrid AI Search) ---

function initViews(app) {
    const { ui, state, utils } = app;

    // Bind table listeners once to prevent duplicate event handlers on live SSE updates
    let currentTableRows = [];
    let currentTableColumns = [];
    let tableSortState = { key: 'count', dir: 'desc' };
    let isTableBound = false;

    function initDashboard() {
        flatpickr(ui.analyticsDatePicker, {
            dateFormat: 'Y-m-d',
            defaultDate: 'today',
            theme: 'dark',
            onChange: function (_selectedDates, dateStr) {
                state.currentAnalyticsDate = dateStr;
                fetchAndRenderDashboard(dateStr);
            },
        });
        fetchAndRenderDashboard(state.currentAnalyticsDate);
        ui.clearLocalDashboardBtn.addEventListener('click', handleClearLocalDashboard);
    }

    function getStatsFromLocalStorage(dateStr) {
        const storedStats = localStorage.getItem(`analytics_${dateStr}`);
        const defaultStats = {
            _id: dateStr, date: dateStr,
            totalScansStarted: 0, totalItemsMatched: 0, totalSummariesGenerated: 0,
            scansBySource: {}, matchesByLabel: {}, matchesBySourceLabel: {},
            hourlyActivity: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [i.toString(), 0])),
        };
        if (!storedStats) return defaultStats;
        try {
            return { ...defaultStats, ...JSON.parse(storedStats) };
        } catch {
            return defaultStats;
        }
    }

    function handleClearLocalDashboard() {
        if (confirm(`Clear locally cached analytics for ${state.currentAnalyticsDate}?`)) {
            localStorage.removeItem(`analytics_${state.currentAnalyticsDate}`);
            fetchAndRenderDashboard(state.currentAnalyticsDate);
            app.notify('Cleared local analytics for selected date.', 'info');
        }
    }

    async function fetchAndRenderDashboard(dateStr) {
        try {
            const response = await fetch(`/analytics/daily-stats?date=${encodeURIComponent(dateStr)}`);
            if (!response.ok) throw new Error('Failed to load analytics');
            const data = await response.json();

            if (data.use_local_storage) {
                state.isMongoDbEnabled = false;
                ui.localStorageControls.classList.remove('hidden');
                renderDashboard(getStatsFromLocalStorage(dateStr));
            } else {
                state.isMongoDbEnabled = true;
                ui.localStorageControls.classList.add('hidden');
                renderDashboard(data);
            }
        } catch (error) {
            console.error('Error updating dashboard:', error);
            ui.localStorageControls.classList.remove('hidden');
            renderDashboard(getStatsFromLocalStorage(dateStr));
        }
    }

    function renderDashboard(stats) {
        ui.kpiScansStarted.textContent = stats.totalScansStarted || 0;
        ui.kpiItemsMatched.textContent = stats.totalItemsMatched || 0;
        ui.kpiSummariesGenerated.textContent = stats.totalSummariesGenerated || 0;

        renderHourlyChart(stats.hourlyActivity);
        renderLabelChart(stats.matchesByLabel);

        const sourceLabelData = [];
        for (const [source, labels] of Object.entries(stats.matchesBySourceLabel || {})) {
            for (const [label, count] of Object.entries(labels)) {
                sourceLabelData.push({
                    source: source.replace(/_/g, '.'),
                    label: label.replace(/_/g, '.'),
                    count,
                });
            }
        }

        updateInteractiveTable('source-label-table', 'source-label-table-search', sourceLabelData, [
            { key: 'source', title: 'API Source' },
            { key: 'label', title: 'Matched Watcher' },
            { key: 'count', title: 'Matches' },
        ]);
    }

    function renderHourlyChart(hourlyData) {
        const chartContainer = document.getElementById('hourly-activity-chart-container');
        if (state.dashboardCharts.hourly) state.dashboardCharts.hourly.destroy();
        chartContainer.innerHTML = '';

        const canvas = document.createElement('canvas');
        chartContainer.appendChild(canvas);
        const labels = Array.from({ length: 24 }, (_, i) => i.toString().padStart(2, '0') + ':00');
        const data = labels.map((_, i) => (hourlyData || {})[i.toString()] || 0);

        state.dashboardCharts.hourly = new Chart(canvas, {
            type: 'bar',
            data: {
                labels,
                datasets: [{
                    label: 'Matches',
                    data,
                    backgroundColor: 'rgba(0, 237, 100, 0.45)',
                    borderColor: '#00ED64',
                    borderWidth: 1,
                    borderRadius: 4,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    y: { beginAtZero: true, ticks: { color: '#9ca3af', precision: 0 }, grid: { color: 'rgba(74, 85, 104, 0.25)' } },
                    x: { ticks: { color: '#9ca3af', maxRotation: 0, autoSkip: true, maxTicksLimit: 12 }, grid: { display: false } },
                },
                plugins: { legend: { display: false } },
            },
        });
    }

    function renderLabelChart(labelData) {
        const chartContainer = document.getElementById('matches-by-label-chart-container');
        if (state.dashboardCharts.labels) state.dashboardCharts.labels.destroy();
        chartContainer.innerHTML = '';

        if (!labelData || Object.keys(labelData).length === 0) {
            chartContainer.innerHTML = '<p class="text-gray-500 text-sm text-center">No matches recorded for this date.</p>';
            return;
        }

        const canvas = document.createElement('canvas');
        chartContainer.appendChild(canvas);

        const labels = Object.keys(labelData).map(l => l.replace(/_/g, '.'));
        const data = Object.values(labelData);
        const colors = ['#00ED64', '#3b82f6', '#818cf8', '#f59e0b', '#ec4899', '#14b8a6', '#ef4444'];

        state.dashboardCharts.labels = new Chart(canvas, {
            type: 'doughnut',
            data: {
                labels,
                datasets: [{
                    data,
                    backgroundColor: colors,
                    borderColor: '#151c28',
                    borderWidth: 3,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                cutout: '64%',
                plugins: {
                    legend: { position: 'bottom', labels: { color: '#cbd5e1', padding: 14, boxWidth: 12 } },
                },
            },
        });
    }

    function updateInteractiveTable(tableId, searchInputId, data, columns) {
        const table = document.getElementById(tableId);
        const searchInput = document.getElementById(searchInputId);
        if (!table || !searchInput) return;

        currentTableRows = data;
        currentTableColumns = columns;

        const drawRows = () => {
            const searchTerm = searchInput.value.trim().toLowerCase();
            let filtered = [...currentTableRows];

            if (searchTerm) {
                filtered = filtered.filter(row =>
                    currentTableColumns.some(col => String(row[col.key]).toLowerCase().includes(searchTerm))
                );
            }

            if (tableSortState.key) {
                filtered.sort((a, b) => {
                    const valA = a[tableSortState.key];
                    const valB = b[tableSortState.key];
                    const order = tableSortState.dir === 'asc' ? 1 : -1;
                    if (typeof valA === 'number' && typeof valB === 'number') return (valA - valB) * order;
                    return String(valA).localeCompare(String(valB)) * order;
                });
            }

            table.innerHTML = `
                <thead>
                    <tr>${currentTableColumns.map(c => {
                        const icon = tableSortState.key === c.key
                            ? (tableSortState.dir === 'asc' ? '<i class="fa-solid fa-sort-up ml-1.5 text-emerald-400"></i>' : '<i class="fa-solid fa-sort-down ml-1.5 text-emerald-400"></i>')
                            : '<i class="fa-solid fa-sort text-gray-600 ml-1.5"></i>';
                        return `<th class="sortable" data-key="${c.key}">${utils.escapeHtml(c.title)}${icon}</th>`;
                    }).join('')}</tr>
                </thead>
                <tbody>
                    ${filtered.length === 0
                        ? `<tr><td colspan="${currentTableColumns.length}" class="text-center text-gray-500 py-6">No breakdown data available</td></tr>`
                        : filtered.map(row => `
                            <tr>
                                <td class="font-medium text-gray-200">${utils.escapeHtml(row.source)}</td>
                                <td><span class="font-mono text-xs text-emerald-300 bg-emerald-950/60 border border-emerald-800/50 px-2 py-0.5 rounded-full">${utils.escapeHtml(row.label)}</span></td>
                                <td class="font-mono font-semibold text-white">${utils.escapeHtml(row.count)}</td>
                            </tr>`).join('')
                    }
                </tbody>`;
        };

        if (!isTableBound) {
            isTableBound = true;
            table.addEventListener('click', (e) => {
                const header = e.target.closest('th.sortable');
                if (header) {
                    const key = header.dataset.key;
                    const dir = (tableSortState.key === key && tableSortState.dir === 'asc') ? 'desc' : 'asc';
                    tableSortState = { key, dir };
                    drawRows();
                }
            });
            searchInput.addEventListener('input', utils.debounce(drawRows, 150));
        }

        drawRows();
    }

    // --- Matches Archive & Hybrid AI Search View ---
    function initializeMatchesView() {
        if (!state.isMongoDbEnabled) {
            ui.matchesPlaceholder.innerHTML = `
                <div class="max-w-sm mx-auto">
                    <i class="fas fa-database fa-3x text-amber-500/80 mb-3"></i>
                    <p class="text-lg font-semibold text-gray-200">MongoDB Atlas Not Configured</p>
                    <p class="text-sm text-gray-400 mt-1">Set <code class="text-amber-300">MDB_URI</code> in your environment to enable persistent archive browsing and Hybrid Vector Search.</p>
                </div>`;
            return;
        }

        state.matchesState.isInitialized = true;
        renderMatchesSourceFilters();
        setupMatchesViewEventListeners();
        setupMatchesInfiniteScroll();
        fetchMatches(true);
    }

    const fetchMatches = utils.debounce(async (isReset = false) => {
        if (state.matchesState.isLoading) return;

        // Branch 1: Hybrid Semantic AI Search ($rankFusion)
        if (state.matchesState.hybridMode) {
            const q = state.matchesState.query.trim();
            ui.matchesResultsContainer.innerHTML = '';
            if (!q) {
                ui.matchesTotalBadge.textContent = 'Hybrid AI Mode';
                ui.matchesPlaceholder.innerHTML = `
                    <div class="eye-moment max-w-md mx-auto py-4">
                        ${app.eyeHTML('idle', 132)}
                        <p class="eye-caption">Hybrid search is awake</p>
                        <p class="text-xs text-gray-400">Ask in plain language. The Eye ranks stored matches with vector and full-text fusion.</p>
                    </div>`;
                return;
            }

            state.matchesState.isLoading = true;
            document.getElementById('matches-search-wrap')?.classList.add('is-querying');
            ui.matchesPlaceholder.innerHTML = `<div class="eye-moment">${app.eyeHTML('search', 156)}<p class="eye-caption">The Eye is searching</p><p class="text-xs text-gray-400">Atlas rank fusion</p></div>`;

            try {
                const res = await fetch('/hybrid-search', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ query: q }),
                });
                const results = await res.json();
                if (!res.ok) throw new Error(results.error || 'Hybrid search failed');

                ui.matchesTotalBadge.textContent = `${results.length} Hybrid RRF Matches`;
                if (results.length === 0) {
                    ui.matchesPlaceholder.innerHTML = `<i class="fas fa-box-open fa-2x text-gray-500"></i><p class="mt-2 text-sm">No semantic matches found.</p>`;
                } else {
                    ui.matchesPlaceholder.innerHTML = '';
                    results.forEach((item, idx) => {
                        const card = app.createFeedCard(item, idx * 40);
                        ui.matchesResultsContainer.appendChild(card);
                    });
                }
            } catch (err) {
                ui.matchesPlaceholder.innerHTML = `<i class="fas fa-triangle-exclamation fa-2x text-red-400"></i><p class="mt-2 text-sm text-red-300">${utils.escapeHtml(err.message)}</p>`;
            } finally {
                state.matchesState.isLoading = false;
                document.getElementById('matches-search-wrap')?.classList.remove('is-querying');
            }
            return;
        }

        // Branch 2: Paginated MongoDB Archive (/matches)
        if (isReset) {
            state.matchesState.currentPage = 1;
            state.matchesState.totalPages = 1;
            ui.matchesResultsContainer.innerHTML = '';
        }
        if (state.matchesState.currentPage > state.matchesState.totalPages) return;

        state.matchesState.isLoading = true;
        if (isReset) {
            ui.matchesPlaceholder.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin fa-2x text-emerald-400"></i>`;
        }

        const params = new URLSearchParams({
            page: state.matchesState.currentPage,
            per_page: 20,
            sort_order: state.matchesState.sortOrder,
            sort_by: 'time',
            query: state.matchesState.query,
        });
        state.matchesState.sources.forEach(source => params.append('source_name', source));

        try {
            const response = await fetch(`/matches?${params.toString()}`);
            const payload = await response.json();

            if (response.status === 503) {
                state.isMongoDbEnabled = false;
                initializeMatchesView();
                return;
            }
            if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);

            const { data, pagination } = payload;
            state.matchesState.totalPages = pagination.total_pages || 1;
            if (ui.matchesTotalBadge) {
                ui.matchesTotalBadge.textContent = `${pagination.total_items} Stored Items`;
            }

            if (pagination.total_items === 0) {
                ui.matchesPlaceholder.innerHTML = `
                    <i class="fas fa-box-open fa-3x text-gray-600"></i>
                    <p class="mt-3 text-base font-medium text-gray-300">No Stored Matches Found</p>
                    <p class="text-xs text-gray-500 mt-1">Run a scan or adjust your search filters.</p>`;
            } else if (isReset) {
                ui.matchesPlaceholder.innerHTML = '';
            }

            renderMatches(data);
            state.matchesState.currentPage++;
        } catch (error) {
            console.error('Failed to fetch matches:', error);
            ui.matchesPlaceholder.innerHTML = `<i class="fas fa-triangle-exclamation fa-2x text-red-400"></i><p class="mt-3 text-sm text-red-300">${utils.escapeHtml(error.message)}</p>`;
        } finally {
            state.matchesState.isLoading = false;
        }
    }, 260);

    function renderMatches(matches) {
        const existingLoader = document.getElementById('matches-loader');
        if (existingLoader) existingLoader.remove();

        matches.forEach((item, idx) => {
            const card = app.createFeedCard(item, idx * 30);
            ui.matchesResultsContainer.appendChild(card);
        });

        if (state.matchesState.currentPage < state.matchesState.totalPages) {
            const newLoader = document.createElement('div');
            newLoader.id = 'matches-loader';
            newLoader.className = 'text-center py-6 text-gray-400';
            newLoader.innerHTML = `<i class="fa-solid fa-circle-notch fa-spin text-lg text-emerald-400"></i>`;
            ui.matchesResultsContainer.appendChild(newLoader);
        }
    }

    async function exportMatches(format) {
        const params = new URLSearchParams({
            sort_by: 'time',
            sort_order: state.matchesState.sortOrder,
            query: state.matchesState.query || '',
        });
        state.matchesState.sources.forEach(s => params.append('source_name', s));
        try {
            app.notify('Preparing export…', 'info');
            const items = await utils.fetchAllPages('/matches', params);
            if (!items.length) { app.notify('Nothing to export.', 'warning'); return; }
            const stamp = new Date().toISOString().split('T')[0];
            if (format === 'csv') {
                utils.downloadFile(`sauron-matches-${stamp}.csv`, utils.itemsToCSV(items), 'text/csv;charset=utf-8');
            } else {
                utils.downloadFile(`sauron-matches-${stamp}.json`, JSON.stringify(items, null, 2), 'application/json');
            }
            app.notify(`Exported ${items.length} match(es).`, 'success');
        } catch (err) {
            app.notify(`Export failed: ${err.message}`, 'error');
        }
    }

    function renderMatchesSourceFilters() {
        if (!ui.matchesSourceFiltersContainer) return;
        ui.matchesSourceFiltersContainer.innerHTML = '';
        if (state.apiSources.length === 0) {
            ui.matchesSourceFiltersContainer.innerHTML = '<p class="text-gray-500 italic text-xs">No sources configured.</p>';
            return;
        }
        state.apiSources.forEach(source => {
            const safeName = utils.escapeHtml(source.name);
            const container = document.createElement('label');
            container.className = 'flex items-center space-x-2.5 cursor-pointer hover:bg-gray-800 px-2 py-1.5 rounded-lg text-xs text-gray-200';
            container.innerHTML = `
                <input type="checkbox" class="matches-filter-checkbox rounded accent-blue-500" data-value="${safeName}" ${state.matchesState.sources.has(source.name) ? 'checked' : ''}>
                <span class="truncate" title="${safeName}">${safeName}</span>`;
            ui.matchesSourceFiltersContainer.appendChild(container);
        });
    }

    function updateMatchesFilterBadge() {
        const count = state.matchesState.sources.size;
        ui.matchesFilterCountBadge.textContent = count;
        ui.matchesFilterCountBadge.classList.toggle('hidden', count === 0);
    }

    function setupMatchesInfiniteScroll() {
        const options = {
            root: ui.matchesScrollViewport,
            rootMargin: '120px',
            threshold: 0.1,
        };
        state.matchesScrollObserver = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting && !state.matchesState.isLoading && !state.matchesState.hybridMode) {
                fetchMatches(false);
            }
        }, options);

        const mutationObserver = new MutationObserver(() => {
            const newLoader = document.getElementById('matches-loader');
            if (newLoader) state.matchesScrollObserver.observe(newLoader);
        });
        mutationObserver.observe(ui.matchesResultsContainer, { childList: true });
    }

    function setupMatchesViewEventListeners() {
        ui.matchesSearchInput.addEventListener('input', () => {
            state.matchesState.query = ui.matchesSearchInput.value;
            fetchMatches(true);
        });

        if (ui.matchesHybridToggleBtn) {
            ui.matchesHybridToggleBtn.addEventListener('click', () => {
                state.matchesState.hybridMode = !state.matchesState.hybridMode;
                ui.matchesHybridToggleBtn.classList.toggle('hybrid-mode-active', state.matchesState.hybridMode);
                ui.matchesStandardControls.classList.toggle('hidden', state.matchesState.hybridMode);
                ui.matchesSearchInput.placeholder = state.matchesState.hybridMode
                    ? 'Ask or describe a concept for Hybrid Vector + BM25 Search...'
                    : 'Search stored titles, content & summaries (or toggle Hybrid AI Search)...';
                ui.matchesSearchInput.focus();
                fetchMatches(true);
            });
        }

        ui.matchesSortSelect.addEventListener('change', () => {
            state.matchesState.sortOrder = ui.matchesSortSelect.value;
            fetchMatches(true);
        });
        ui.matchesFilterBtn.addEventListener('click', () => {
            ui.matchesFilterPopover.classList.toggle('hidden');
        });
        ui.matchesClearFiltersBtn.addEventListener('click', () => {
            state.matchesState.sources.clear();
            renderMatchesSourceFilters();
            updateMatchesFilterBadge();
            fetchMatches(true);
        });
        ui.matchesFilterPopover.addEventListener('change', (e) => {
            if (e.target.classList.contains('matches-filter-checkbox')) {
                const { value } = e.target.dataset;
                if (e.target.checked) state.matchesState.sources.add(value);
                else state.matchesState.sources.delete(value);
                updateMatchesFilterBadge();
                fetchMatches(true);
            }
        });

        const exportCsvBtn = document.getElementById('matches-export-csv-btn');
        const exportJsonBtn = document.getElementById('matches-export-json-btn');
        if (exportCsvBtn) exportCsvBtn.addEventListener('click', () => exportMatches('csv'));
        if (exportJsonBtn) exportJsonBtn.addEventListener('click', () => exportMatches('json'));
    }

    function handleViewSwitch(viewId) {
        document.querySelectorAll('.view-content').forEach(v => v.classList.add('hidden'));
        const target = document.getElementById(viewId);
        if (target) target.classList.remove('hidden');

        document.querySelectorAll('.view-tab-btn').forEach(b => b.classList.remove('active-view-tab'));
        const activeBtn = document.querySelector(`.view-tab-btn[data-view="${viewId}"]`);
        if (activeBtn) activeBtn.classList.add('active-view-tab');

        if (viewId === 'dashboard-view') {
            fetchAndRenderDashboard(state.currentAnalyticsDate);
        } else if (viewId === 'matches-view') {
            renderMatchesSourceFilters();
            if (!state.matchesState.isInitialized) {
                initializeMatchesView();
            } else {
                fetchMatches(true);
            }
        }
    }

    initDashboard();

    document.addEventListener('click', (e) => {
        const tabBtn = e.target.closest('.view-tab-btn');
        if (tabBtn) handleViewSwitch(tabBtn.dataset.view);

        if (ui.matchesFilterPopover && !ui.matchesFilterBtn.contains(e.target) && !ui.matchesFilterPopover.contains(e.target)) {
            ui.matchesFilterPopover.classList.add('hidden');
        }
    });

    app.fetchAndRenderDashboard = fetchAndRenderDashboard;
    app.refreshMatchesSourceFilters = renderMatchesSourceFilters;
}
