// --- Configuration Management ---
// Manages Watchers (Regex Listeners), API Sources, Presets, and Interactive JSON Field Mapping.

function initConfig(app) {
    const { ui, state, utils } = app;

    let selectedJsonPath = null;
    let previewData = null;
    let currentFieldsToCheck = [];
    const requiredMappings = ['id', 'title', 'url', 'text', 'by', 'time'];
    let listenerFormValidity = { label: false, pattern: false };

    const sourcePresets = {
        github: {
            promptLabel: 'GitHub Repository (owner/repo)',
            promptPlaceholder: 'e.g., langchain-ai/langchain',
            defaultInput: 'langchain-ai/langchain',
            name: (repo) => `${repo} GitHub Issues`,
            apiUrl: (repo) => `https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page={PAGE}`,
            dataRoot: '',
            paginationZeroIndexed: false,
            fieldMappings: { id: 'id', title: 'title', url: 'html_url', text: 'body', by: 'user.login', time: 'created_at' },
            fieldsToCheck: ['title', 'body'],
        },
        hn: {
            promptLabel: 'Hacker News Story Search Query',
            promptPlaceholder: 'e.g., AI',
            defaultInput: 'AI',
            name: (query) => `Hacker News '${query}' Stories`,
            apiUrl: (query) => `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=story&page={PAGE}`,
            dataRoot: 'hits',
            paginationZeroIndexed: true,
            fieldMappings: { id: 'objectID', title: 'title', url: 'url', text: 'story_text', by: 'author', time: 'created_at' },
            fieldsToCheck: ['title', 'story_text'],
        },
        'hn-comments': {
            promptLabel: 'Hacker News Comment Search Query',
            promptPlaceholder: 'e.g., mongodb',
            defaultInput: 'mongodb',
            name: (query) => `Hacker News '${query}' Comments`,
            apiUrl: (query) => `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=comment&page={PAGE}`,
            dataRoot: 'hits',
            paginationZeroIndexed: true,
            fieldMappings: { id: 'objectID', title: 'story_title', url: 'story_url', text: 'comment_text', by: 'author', time: 'created_at' },
            fieldsToCheck: ['story_title', 'comment_text'],
        },
        reddit: {
            promptLabel: 'Subreddit & Search Query (subreddit/query)',
            promptPlaceholder: 'e.g., programming/rust',
            defaultInput: 'programming/rust',
            name: (subreddit, query) => `Reddit r/${subreddit} '${query}'`,
            apiUrl: (subreddit, query) => `https://www.reddit.com/r/${subreddit}/search.json?q=${encodeURIComponent(query)}&sort=new&restrict_sr=on&limit=100`,
            dataRoot: 'data.children',
            paginationZeroIndexed: false,
            fieldMappings: { id: 'data.id', title: 'data.title', url: 'data.permalink', text: 'data.selftext', by: 'data.author', time: 'data.created_utc' },
            fieldsToCheck: ['data.title', 'data.selftext'],
        },
        medium: {
            promptLabel: 'Medium Topic Tag',
            promptPlaceholder: 'e.g., artificial-intelligence',
            defaultInput: 'programming',
            name: (tag) => `Medium Tag '${tag}'`,
            apiUrl: (tag) => `https://api.rss2json.com/v1/api.json?rss_url=https%3A%2F%2Fmedium.com%2Ffeed%2Ftag%2F${encodeURIComponent(tag)}`,
            dataRoot: 'items',
            paginationZeroIndexed: false,
            fieldMappings: { id: 'guid', title: 'title', url: 'link', text: 'description', by: 'author', time: 'pubDate' },
            fieldsToCheck: ['title', 'description'],
        },
    };

    function setupConfigControls() {
        ui.slackWebhookUrlInput.value = localStorage.getItem('slackWebhookUrl') || '';
        ui.saveWebhookBtn.addEventListener('click', async () => {
            const val = ui.slackWebhookUrlInput.value.trim();
            localStorage.setItem('slackWebhookUrl', val);
            if (app.updateAllSlackButtons) app.updateAllSlackButtons();
            if (await window.sauronSyncWorkspace()) {
                app.notify(val ? 'Slack Webhook URL saved.' : 'Slack Webhook URL cleared.', 'success');
            }
        });
        ui.configStatusBtn.addEventListener('click', () => {
            ui.configPopover.classList.toggle('hidden');
            ui.configStatusBtn.classList.toggle('open');
        });
        ui.resetConfigBtn.addEventListener('click', handleResetConfig);
    }

    async function loadConfiguration() {
        // Prefer server truth first (since server persists to MongoDB), fall back to localStorage if server is empty
        let serverPatterns = await fetchJson('/patterns');
        let serverSources = await fetchJson('/api-sources');

        const localPatterns = safeParseJson(localStorage.getItem('localPatterns'));
        const localSources = safeParseJson(localStorage.getItem('localApiSources'));

        if (Array.isArray(serverPatterns) && serverPatterns.length > 0) {
            setPatterns(serverPatterns);
        } else if (Array.isArray(localPatterns) && localPatterns.length > 0) {
            setPatterns(localPatterns);
            await updatePatterns();
        } else {
            setPatterns(serverPatterns || []);
        }
        renderPatterns();

        if (Array.isArray(serverSources) && serverSources.length > 0) {
            setSources(serverSources);
        } else if (Array.isArray(localSources) && localSources.length > 0) {
            setSources(localSources);
            await updateSources();
        } else {
            setSources(serverSources || []);
        }
        renderSources();
        updateConfigStatusIndicator();
    }

    function safeParseJson(str) {
        if (!str) return null;
        try {
            return JSON.parse(str);
        } catch {
            return null;
        }
    }

    async function fetchJson(url) {
        try {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json();
        } catch (e) {
            console.error(`Failed to fetch ${url}:`, e);
            return null;
        }
    }

    function saveConfigLocally() {
        localStorage.setItem('localPatterns', JSON.stringify(state.currentPatterns));
        localStorage.setItem('localApiSources', JSON.stringify(state.apiSources));
        updateConfigStatusIndicator();
    }

    function updateConfigStatusIndicator() {
        const hasLocalConfig = !!localStorage.getItem('localPatterns') || !!localStorage.getItem('localApiSources');
        ui.configStatusContainer.classList.toggle('hidden', !hasLocalConfig);
    }

    function handleResetConfig() {
        if (confirm('Clear locally cached Watchers and API Sources in this browser and reload server state?')) {
            localStorage.removeItem('localPatterns');
            localStorage.removeItem('localApiSources');
            window.location.reload();
        }
    }

    async function updateDataOnServer(url, data) {
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data),
            });
            if (response.ok) {
                saveConfigLocally();
            } else {
                app.notify('Failed to sync configuration with server.', 'error');
            }
        } catch (e) {
            console.error('Error updating server config:', e);
            app.notify('Network error while saving configuration.', 'error');
        }
    }

    const setPatterns = (data) => {
        state.currentPatterns = Array.isArray(data) ? data : [];
    };
    const updatePatterns = () => updateDataOnServer('/patterns', state.currentPatterns);

    function renderPatterns() {
        if (ui.watchersCountBadge) ui.watchersCountBadge.textContent = state.currentPatterns.length;

        if (state.currentPatterns.length === 0) {
            ui.listenersList.innerHTML = `
                <div class="p-4 rounded-xl border border-dashed border-gray-700 text-center text-xs text-gray-500">
                    No Watchers configured. Click <span class="text-emerald-400 font-semibold">+ Add Watcher</span> to monitor keywords.
                </div>`;
            return;
        }

        ui.listenersList.innerHTML = state.currentPatterns.map(p => {
            const safeLabel = utils.escapeHtml(p.label);
            const safePattern = utils.escapeHtml(p.pattern);
            return `
                <div class="group flex items-center justify-between p-2.5 rounded-xl bg-gray-800/50 hover:bg-gray-800 border border-gray-800 hover:border-gray-700 transition-all">
                    <div class="flex-1 min-w-0 pr-2">
                        <p class="font-semibold text-xs text-gray-100 truncate" title="${safeLabel}">${safeLabel}</p>
                        <p class="text-[11px] text-emerald-400/90 font-mono truncate mt-0.5" title="${safePattern}">${safePattern}</p>
                    </div>
                    <div class="flex items-center space-x-1.5 opacity-80 group-hover:opacity-100 transition-opacity">
                        <button type="button" title="Edit Watcher" class="edit-btn p-1.5 rounded-md text-gray-400 hover:text-blue-400 hover:bg-gray-700/60" data-type="listener" data-label="${safeLabel}">
                            <i class="fa-solid fa-pen text-xs pointer-events-none"></i>
                        </button>
                        <button type="button" title="Delete Watcher" class="remove-btn p-1.5 rounded-md text-gray-400 hover:text-red-400 hover:bg-gray-700/60" data-type="listener" data-label="${safeLabel}">
                            <i class="fa-solid fa-trash-can text-xs pointer-events-none"></i>
                        </button>
                    </div>
                </div>`;
        }).join('');
    }

    const setSources = (data) => {
        state.apiSources = (Array.isArray(data) ? data : []).map(source => ({
            ...source,
            scan_enabled: source.scan_enabled !== false,
        }));
    };
    const updateSources = () => updateDataOnServer('/api-sources', state.apiSources);

    function renderSources() {
        if (ui.sourcesCountBadge) ui.sourcesCountBadge.textContent = state.apiSources.length;

        if (state.apiSources.length === 0) {
            ui.sourcesList.innerHTML = `
                <div class="p-4 rounded-xl border border-dashed border-gray-700 text-center text-xs text-gray-500">
                    No API sources configured yet. Click <span class="text-blue-400 font-semibold">+ Add Source</span> to use a preset.
                </div>`;
            return;
        }

        const activeStatuses = ['scanning', 'manually_paused', 'scan_paused'];
        const isScanRunning = activeStatuses.includes(state.currentStatus);

        ui.sourcesList.innerHTML = state.apiSources.map(source => {
            const safeName = utils.escapeHtml(source.name);
            const isThisScanning = isScanRunning && (
                (state.isGlobalScanActive && source.scan_enabled) ||
                state.activeScan.sourceName === source.name
            );

            return `
                <div class="group flex items-center justify-between p-2.5 rounded-xl bg-gray-800/50 hover:bg-gray-800 border transition-all ${isThisScanning ? 'scanning-source' : 'border-gray-800 hover:border-gray-700'}">
                    <div class="flex items-center flex-1 min-w-0 pr-2">
                        <label class="relative inline-flex items-center cursor-pointer shrink-0" title="Include in Scan All">
                            <input type="checkbox" class="sr-only peer source-scan-toggle" data-name="${safeName}" ${source.scan_enabled ? 'checked' : ''}>
                            <div class="w-8 h-4 bg-gray-700 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-emerald-500"></div>
                        </label>
                        <div class="ml-2.5 min-w-0 flex-1">
                            <p class="font-semibold text-xs text-gray-100 truncate" title="${safeName}">${safeName}</p>
                            <p class="text-[10px] text-gray-500 font-mono truncate">${utils.escapeHtml(source.apiUrl || '')}</p>
                        </div>
                    </div>
                    <div class="flex items-center space-x-1 shrink-0">
                        ${isThisScanning
                            ? `<span class="px-1.5 text-emerald-400" title="Scanning"><i class="fa-solid fa-circle-notch fa-spin text-xs"></i></span>`
                            : `<button type="button" title="Scan only this source" class="scan-single-source-btn p-1.5 rounded-md text-gray-400 hover:text-emerald-400 hover:bg-gray-700/60" data-name="${safeName}">
                                   <i class="fa-solid fa-play text-[11px] pointer-events-none"></i>
                               </button>`
                        }
                        <button type="button" title="Edit Source" class="edit-btn p-1.5 rounded-md text-gray-400 hover:text-blue-400 hover:bg-gray-700/60" data-type="source" data-name="${safeName}">
                            <i class="fa-solid fa-pen text-xs pointer-events-none"></i>
                        </button>
                        <button type="button" title="Delete Source" class="remove-btn p-1.5 rounded-md text-gray-400 hover:text-red-400 hover:bg-gray-700/60" data-type="source" data-name="${safeName}">
                            <i class="fa-solid fa-trash-can text-xs pointer-events-none"></i>
                        </button>
                    </div>
                </div>`;
        }).join('');
    }

    // Safe XSS-proof local regex highlighter
    function testRegexLocally() {
        const patternStr = ui.listenerPatternInput.value;
        const testStr = ui.regexTestString.value;
        const resultEl = ui.regexTestResult;

        if (!patternStr || !testStr) {
            resultEl.innerHTML = '<span class="text-gray-500">Enter a pattern and sample text above.</span>';
            return;
        }
        try {
            let cleanPattern = patternStr;
            let flags = 'g';
            if (cleanPattern.includes('(?i)')) {
                cleanPattern = cleanPattern.replace(/\(\?i\)/g, '');
                flags += 'i';
            }
            const regex = new RegExp(cleanPattern, flags);
            let outputHtml = '';
            let lastIndex = 0;
            let matchCount = 0;
            let match;

            while ((match = regex.exec(testStr)) !== null) {
                if (match[0].length === 0) {
                    regex.lastIndex++;
                    continue;
                }
                outputHtml += utils.escapeHtml(testStr.slice(lastIndex, match.index));
                outputHtml += `<span class="regex-match">${utils.escapeHtml(match[0])}</span>`;
                lastIndex = regex.lastIndex;
                matchCount++;
                if (matchCount > 500) break;
            }
            outputHtml += utils.escapeHtml(testStr.slice(lastIndex));

            resultEl.innerHTML = matchCount > 0
                ? outputHtml
                : '<span class="text-gray-500">No matches found in sample text.</span>';
        } catch (e) {
            resultEl.innerHTML = `<span class="text-amber-400">Note: Python-specific syntax previewed on server (${utils.escapeHtml(e.message)})</span>`;
        }
    }

    const validateRegexOnServer = utils.debounce(async () => {
        const pattern = ui.listenerPatternInput.value;
        const errorEl = ui.listenerPatternError;
        const indicatorEl = ui.regexValidityIndicator;

        if (!pattern) {
            errorEl.textContent = 'Pattern cannot be empty.';
            indicatorEl.innerHTML = '<i class="fas fa-times-circle text-red-500"></i>';
            listenerFormValidity.pattern = false;
            updateSaveButtonState();
            return;
        }

        try {
            const response = await fetch('/validate-regex', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pattern }),
            });
            const result = await response.json();
            if (result.valid) {
                errorEl.textContent = '';
                indicatorEl.innerHTML = '<i class="fas fa-check-circle text-emerald-400"></i>';
                listenerFormValidity.pattern = true;
            } else {
                errorEl.textContent = result.error;
                indicatorEl.innerHTML = '<i class="fas fa-times-circle text-red-500"></i>';
                listenerFormValidity.pattern = false;
            }
        } catch {
            errorEl.textContent = 'Could not reach validation endpoint.';
            indicatorEl.innerHTML = '<i class="fas fa-exclamation-triangle text-amber-400"></i>';
            listenerFormValidity.pattern = false;
        }
        updateSaveButtonState();
    }, 250);

    function validateLabel() {
        const newLabel = ui.listenerLabelInput.value.trim();
        const originalLabel = ui.originalListenerLabelInput.value;
        const errorEl = ui.listenerLabelError;

        if (!newLabel) {
            errorEl.textContent = 'Label cannot be empty.';
            listenerFormValidity.label = false;
        } else if (state.currentPatterns.some(p => p.label === newLabel && p.label !== originalLabel)) {
            errorEl.textContent = 'A Watcher with this label already exists.';
            listenerFormValidity.label = false;
        } else {
            errorEl.textContent = '';
            listenerFormValidity.label = true;
        }
        updateSaveButtonState();
    }

    function updateSaveButtonState() {
        ui.saveListenerBtn.disabled = !(listenerFormValidity.label && listenerFormValidity.pattern);
    }

    function showPresetInput(presetKey) {
        const preset = sourcePresets[presetKey];
        if (!preset) return;

        ui.presetInputContainer.classList.remove('hidden');
        ui.presetInputLabel.textContent = preset.promptLabel;
        ui.presetInput.placeholder = preset.promptPlaceholder;
        ui.presetInput.value = preset.defaultInput || '';
        ui.applyPresetBtn.dataset.presetKey = presetKey;
        ui.presetInput.focus();
    }

    function handleApplyPreset() {
        const presetKey = ui.applyPresetBtn.dataset.presetKey;
        const userInput = ui.presetInput.value.trim();
        const preset = sourcePresets[presetKey];
        if (!preset || !userInput) return;

        if (presetKey === 'reddit') {
            const parts = userInput.split('/');
            if (parts.length < 2) {
                app.notify("Use format 'subreddit/query' (e.g., programming/rust).", 'warning');
                return;
            }
            const subreddit = parts[0].trim();
            const query = parts.slice(1).join('/').trim();
            if (!subreddit || !query) {
                app.notify('Both subreddit and search query are required.', 'warning');
                return;
            }
            ui.sourceNameInput.value = preset.name(subreddit, query);
            ui.sourceApiUrlInput.value = preset.apiUrl(subreddit, query);
        } else {
            ui.sourceNameInput.value = preset.name(userInput);
            ui.sourceApiUrlInput.value = preset.apiUrl(userInput);
        }

        ui.sourceDataRootInput.value = preset.dataRoot;
        if (ui.sourceZeroIndexedCheckbox) {
            ui.sourceZeroIndexedCheckbox.checked = !!preset.paginationZeroIndexed;
        }
        currentFieldsToCheck = [...preset.fieldsToCheck];
        renderFieldsToCheck();
        ui.sourceFieldMappingsTextarea.value = JSON.stringify(preset.fieldMappings, null, 2);
        populateMappingsFromTextarea();
        ui.presetInputContainer.classList.add('hidden');
        app.notify(`Applied ${presetKey.toUpperCase()} preset!`, 'success');
    }

    // --- API Response Previewer & Interactive Mapper ---
    async function handleFetchPreview() {
        const apiUrl = ui.sourceApiUrlInput.value.trim();
        if (!apiUrl) {
            app.notify('Enter an API Endpoint URL first.', 'warning');
            return;
        }

        resetPreviewer();
        ui.sourcePreviewContainer.classList.remove('hidden');
        ui.previewStatus.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-2 text-indigo-400"></i>Fetching live sample payload...';
        ui.fetchPreviewBtn.disabled = true;

        try {
            const response = await fetch('/preview-api-source', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ apiUrl }),
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Failed to fetch preview.');

            previewData = data;
            ui.previewStatus.classList.add('hidden');
            ui.previewContent.classList.remove('hidden');
            ui.rawJsonPreview.textContent = JSON.stringify(previewData, null, 2);
            updateInteractivePreview();
        } catch (e) {
            ui.previewStatus.innerHTML = `<span class="text-red-400"><i class="fa-solid fa-triangle-exclamation mr-2"></i>${utils.escapeHtml(e.message)}</span>`;
        } finally {
            ui.fetchPreviewBtn.disabled = false;
        }
    }

    function resetPreviewer() {
        previewData = null;
        selectedJsonPath = null;
        document.body.classList.remove('path-selected');
        ui.sourcePreviewContainer.classList.add('hidden');
        ui.previewContent.classList.add('hidden');
        ui.previewStatus.classList.remove('hidden');
        ui.previewStatus.innerHTML = 'Click "Test & Map" to inspect live JSON from your endpoint.';
        ui.selectedPathDisplay.textContent = '';
    }

    function getNestedValue(obj, path) {
        if (!path) return obj;
        return path.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), obj);
    }

    function updateInteractivePreview() {
        if (!previewData) return;
        const dataRoot = ui.sourceDataRootInput.value.trim();
        const items = getNestedValue(previewData, dataRoot);

        if (Array.isArray(items) && items.length > 0) {
            renderInteractiveJson(items[0], ui.interactivePreviewItem, dataRoot ? `${dataRoot}.0` : '0');
            ui.sourceDataRootInput.classList.remove('border-red-500');
            ui.sourceDataRootInput.classList.add('border-emerald-500');
        } else {
            ui.interactivePreviewItem.innerHTML = `<div class="text-amber-300 text-xs mb-2"><i class="fa-solid fa-circle-info mr-1.5"></i>No array found at root "${utils.escapeHtml(dataRoot || '<root>')}". Showing top-level object so you can inspect the array key:</div>`;
            const treeHolder = document.createElement('div');
            ui.interactivePreviewItem.appendChild(treeHolder);
            renderInteractiveJson(previewData, treeHolder, '');
            if (dataRoot) {
                ui.sourceDataRootInput.classList.add('border-red-500');
                ui.sourceDataRootInput.classList.remove('border-emerald-500');
            }
        }
    }

    function renderInteractiveJson(obj, container, pathPrefix = '') {
        container.innerHTML = '';
        if (!obj || typeof obj !== 'object') return;

        const getRelativePath = (fullPath) => {
            const dataRoot = ui.sourceDataRootInput.value.trim();
            if (dataRoot && fullPath.startsWith(`${dataRoot}.0.`)) {
                return fullPath.substring(`${dataRoot}.0.`.length);
            }
            if (fullPath.startsWith('0.')) {
                return fullPath.substring(2);
            }
            return fullPath;
        };

        const createNode = (key, value, path, depth = 0) => {
            if (depth > 5) return;
            const isObject = typeof value === 'object' && value !== null;
            const entry = document.createElement('div');
            entry.style.paddingLeft = `${depth * 0.9}rem`;

            const safeKeyHtml = `<span class="json-key">"${utils.escapeHtml(key)}"</span>: `;

            if (isObject) {
                if (Array.isArray(value)) {
                    entry.innerHTML = `${safeKeyHtml}<span class="text-gray-500">[Array(${value.length})]</span>`;
                    container.appendChild(entry);
                    if (value.length > 0 && typeof value[0] === 'object' && value[0] !== null) {
                        createNode('0', value[0], path ? `${path}.0` : '0', depth + 1);
                    }
                } else {
                    entry.innerHTML = `${safeKeyHtml}{`;
                    container.appendChild(entry);
                    Object.entries(value).slice(0, 40).forEach(([k, v]) => createNode(k, v, path ? `${path}.${k}` : k, depth + 1));
                    const closing = document.createElement('div');
                    closing.style.paddingLeft = `${depth * 0.9}rem`;
                    closing.textContent = '}';
                    container.appendChild(closing);
                }
            } else {
                const relativePath = getRelativePath(path);
                const isChecked = currentFieldsToCheck.includes(relativePath);
                const valType = value === null ? 'null' : typeof value;
                const truncatedVal = typeof value === 'string' && value.length > 120 ? `${value.slice(0, 120)}…` : value;
                const displayValue = typeof value === 'string' ? `"${utils.escapeHtml(truncatedVal)}"` : utils.escapeHtml(String(value));

                entry.innerHTML = `
                    <label class="json-entry-label">
                        <input type="checkbox" class="json-checkbox" data-path="${utils.escapeHtml(relativePath)}" ${isChecked ? 'checked' : ''}>
                        <span>${safeKeyHtml}<span class="json-value json-${valType}" data-path="${utils.escapeHtml(path)}">${displayValue}</span></span>
                    </label>`;
                container.appendChild(entry);
            }
        };

        Object.entries(obj).slice(0, 50).forEach(([key, value]) => {
            createNode(key, value, pathPrefix ? `${pathPrefix}.${key}` : key, 0);
        });
    }

    function handleJsonItemClick(item) {
        document.querySelectorAll('.selected-json-path').forEach(el => el.classList.remove('selected-json-path'));
        item.classList.add('selected-json-path');

        const fullPath = item.dataset.path;
        const dataRoot = ui.sourceDataRootInput.value.trim();
        let relativePath = fullPath;
        if (dataRoot && fullPath.startsWith(`${dataRoot}.0.`)) {
            relativePath = fullPath.substring(`${dataRoot}.0.`.length);
        } else if (fullPath.startsWith('0.')) {
            relativePath = fullPath.substring(2);
        }
        selectedJsonPath = relativePath;
        ui.selectedPathDisplay.textContent = `Selected: ${selectedJsonPath}`;
        document.body.classList.add('path-selected');
    }

    function renderMappingInputs() {
        ui.mappingInputsContainer.innerHTML = '';
        requiredMappings.forEach(key => {
            const div = document.createElement('div');
            div.className = 'flex items-center gap-1.5 bg-gray-900/60 p-1.5 rounded-lg border brand-border';
            div.innerHTML = `
                <label class="w-14 text-xs text-gray-400 font-mono pl-1.5 shrink-0">${key}:</label>
                <input type="text" data-key="${key}" placeholder="dot.path" class="mapping-text-input flex-grow px-2 py-1.5 rounded bg-gray-950 border border-gray-800 text-xs font-mono text-gray-100 focus:outline-none focus:border-blue-500">
                <button type="button" data-key="${key}" title="Map selected preview field to '${key}'" class="mapping-target-btn px-2.5 py-1.5 text-xs rounded bg-gray-800 hover:bg-blue-600 text-gray-300 hover:text-white transition-colors">
                    <i class="fa-solid fa-crosshairs pointer-events-none"></i>
                </button>`;
            ui.mappingInputsContainer.appendChild(div);
        });

        ui.mappingInputsContainer.addEventListener('input', syncMappingsToTextarea);
    }

    function syncMappingsToTextarea() {
        const mappings = {};
        ui.mappingInputsContainer.querySelectorAll('input[data-key]').forEach(input => {
            mappings[input.dataset.key] = input.value.trim();
        });
        ui.sourceFieldMappingsTextarea.value = JSON.stringify(mappings, null, 2);
    }

    function populateMappingsFromTextarea() {
        try {
            const mappings = JSON.parse(ui.sourceFieldMappingsTextarea.value);
            Object.entries(mappings).forEach(([key, value]) => {
                const input = ui.mappingInputsContainer.querySelector(`input[data-key="${key}"]`);
                if (input) input.value = value || '';
            });
        } catch (e) {
            console.warn('Could not parse field mappings:', e);
        }
    }

    function handleMappingTargetClick(target) {
        if (!selectedJsonPath) {
            app.notify('Click a value inside the Live API Inspector first, or type the field path directly.', 'info');
            return;
        }
        const key = target.dataset.key;
        const input = ui.mappingInputsContainer.querySelector(`input[data-key="${key}"]`);
        if (input) {
            input.value = selectedJsonPath;
            syncMappingsToTextarea();
            ui.selectedPathDisplay.textContent = `Mapped '${key}' → ${selectedJsonPath}`;
            document.querySelectorAll('.selected-json-path').forEach(el => el.classList.remove('selected-json-path'));
            document.body.classList.remove('path-selected');
            input.classList.add('border-emerald-500');
            setTimeout(() => {
                input.classList.remove('border-emerald-500');
                ui.selectedPathDisplay.textContent = '';
            }, 1400);
            selectedJsonPath = null;
        }
    }

    function renderFieldsToCheck() {
        ui.fieldsToCheckContainer.innerHTML = currentFieldsToCheck.length === 0
            ? '<span class="text-xs text-gray-500">Select fields via preview checkboxes or add below.</span>'
            : currentFieldsToCheck.map(field => {
                const safeField = utils.escapeHtml(field);
                return `
                    <span class="inline-flex items-center gap-1.5 bg-emerald-950/60 border border-emerald-700/50 text-emerald-200 rounded-md px-2.5 py-1 text-xs font-mono">
                        <span>${safeField}</span>
                        <button type="button" class="remove-field-btn text-emerald-400 hover:text-red-400" data-field="${safeField}" title="Remove field">
                            <i class="fa-solid fa-xmark pointer-events-none"></i>
                        </button>
                    </span>`;
            }).join('');
        syncFieldsToCheckToTextarea();
    }

    function addManualField() {
        const val = ui.manualFieldToCheckInput.value.trim();
        if (!val) return;
        if (!currentFieldsToCheck.includes(val)) {
            currentFieldsToCheck.push(val);
            renderFieldsToCheck();
            updateInteractivePreview();
        }
        ui.manualFieldToCheckInput.value = '';
    }

    function syncFieldsToCheckToTextarea() {
        ui.sourceFieldsToCheckTextarea.value = currentFieldsToCheck.join('\n');
    }

    // --- Modal Open / Close / Save ---
    function openModal(type, data = null) {
        const isEdit = data !== null;
        const modal = ui[`${type}Modal`];
        const modalContent = modal.querySelector('.modal-content');

        if (type !== 'related') {
            const form = ui[`${type}Form`];
            form.reset();
            ui[`${type}ModalTitle`].textContent = `${isEdit ? 'Edit' : 'Add New'} ${type === 'listener' ? 'Watcher' : 'API Source'}`;
        }

        if (type === 'listener') {
            ui.listenerLabelError.textContent = '';
            ui.listenerPatternError.textContent = '';
            ui.regexValidityIndicator.innerHTML = '';
            ui.regexTestString.value = '';
            ui.regexTestResult.innerHTML = '<span class="text-gray-500">Enter a pattern and sample text above.</span>';
            ui.originalListenerLabelInput.value = isEdit ? data.label : '';

            if (isEdit) {
                const p = state.currentPatterns.find(item => item.label === data.label);
                if (p) {
                    ui.listenerLabelInput.value = p.label;
                    ui.listenerPatternInput.value = p.pattern;
                }
            }
            validateLabel();
            if (ui.listenerPatternInput.value) {
                validateRegexOnServer();
            } else {
                listenerFormValidity.pattern = false;
                updateSaveButtonState();
            }
            testRegexLocally();
        } else if (type === 'source') {
            ui.presetInputContainer.classList.add('hidden');
            ui.presetInput.value = '';
            ui.sourceDataRootInput.classList.remove('border-red-500', 'border-emerald-500');
            const presetsDiv = modal.querySelector('#source-presets');
            if (presetsDiv) presetsDiv.style.display = isEdit ? 'none' : 'block';

            resetPreviewer();
            renderMappingInputs();
            ui.originalSourceNameInput.value = isEdit ? data.name : '';

            if (isEdit) {
                const s = state.apiSources.find(item => item.name === data.name);
                if (s) {
                    ui.sourceNameInput.value = s.name;
                    ui.sourceApiUrlInput.value = s.apiUrl;
                    ui.sourceDataRootInput.value = s.dataRoot || '';
                    if (ui.sourceZeroIndexedCheckbox) {
                        ui.sourceZeroIndexedCheckbox.checked = !!s.paginationZeroIndexed;
                    }
                    currentFieldsToCheck = [...(s.fieldsToCheck || [])];
                    ui.sourceFieldMappingsTextarea.value = JSON.stringify(s.fieldMappings || {}, null, 2);
                }
            } else {
                const defaultMappings = {};
                requiredMappings.forEach(k => { defaultMappings[k] = ''; });
                ui.sourceFieldMappingsTextarea.value = JSON.stringify(defaultMappings, null, 2);
                if (ui.sourceZeroIndexedCheckbox) ui.sourceZeroIndexedCheckbox.checked = false;
                currentFieldsToCheck = [];
            }
            renderFieldsToCheck();
            populateMappingsFromTextarea();
        }

        modal.classList.remove('hidden');
        requestAnimationFrame(() => {
            modal.classList.remove('opacity-0');
            modalContent.classList.remove('scale-95');
        });
    }

    function closeModal(type) {
        const modal = ui[`${type}Modal`];
        if (!modal) return;
        const modalContent = modal.querySelector('.modal-content');
        modal.classList.add('opacity-0');
        modalContent.classList.add('scale-95');
        document.body.classList.remove('path-selected');
        setTimeout(() => modal.classList.add('hidden'), 220);
    }

    function handleSave(e) {
        e.preventDefault();
        const type = e.target.id.split('-')[0];

        if (type === 'listener') {
            const newLabel = ui.listenerLabelInput.value.trim();
            const originalLabel = ui.originalListenerLabelInput.value;
            const patternData = { label: newLabel, pattern: ui.listenerPatternInput.value.trim() };

            if (originalLabel) {
                state.currentPatterns = state.currentPatterns.map(p => (p.label === originalLabel ? patternData : p));
            } else {
                state.currentPatterns.push(patternData);
            }
            renderPatterns();
            updatePatterns();
            app.notify(`Watcher "${newLabel}" saved.`, 'success');
        } else if (type === 'source') {
            syncMappingsToTextarea();
            syncFieldsToCheckToTextarea();
            const newName = ui.sourceNameInput.value.trim();
            const originalName = ui.originalSourceNameInput.value;

            if (state.apiSources.some(s => s.name === newName && s.name !== originalName)) {
                app.notify('An API source with that name already exists.', 'error');
                return;
            }
            if (currentFieldsToCheck.length === 0) {
                app.notify('Add at least one field to scan for keywords (e.g., title).', 'warning');
                return;
            }

            try {
                const mappingsObj = JSON.parse(ui.sourceFieldMappingsTextarea.value);
                if (!mappingsObj.id) {
                    app.notify("Mapping the 'id' field is required for deduplication.", 'warning');
                    return;
                }

                const sourceData = {
                    name: newName,
                    apiUrl: ui.sourceApiUrlInput.value.trim(),
                    httpMethod: 'GET',
                    paginationStyle: 'page_number',
                    paginationZeroIndexed: ui.sourceZeroIndexedCheckbox ? ui.sourceZeroIndexedCheckbox.checked : false,
                    dataRoot: ui.sourceDataRootInput.value.trim(),
                    fieldsToCheck: [...currentFieldsToCheck],
                    fieldMappings: mappingsObj,
                };

                if (originalName) {
                    const existingSource = state.apiSources.find(s => s.name === originalName);
                    state.apiSources = state.apiSources.map(s => (s.name === originalName ? { ...existingSource, ...sourceData } : s));
                } else {
                    sourceData.scan_enabled = true;
                    state.apiSources.push(sourceData);
                }
                renderSources();
                updateSources();
                if (app.refreshMatchesSourceFilters) app.refreshMatchesSourceFilters();
                app.notify(`API Source "${newName}" saved.`, 'success');
            } catch {
                app.notify('Invalid field mappings configuration.', 'error');
                return;
            }
        }
        closeModal(type);
    }

    function handleRemove(type, data) {
        if (type === 'listener') {
            if (!confirm(`Delete the Watcher "${data.label}"?\n\nThe Eye will stop monitoring this keyword pattern.`)) return;
            state.currentPatterns = state.currentPatterns.filter(p => p.label !== data.label);
            renderPatterns();
            updatePatterns();
            app.notify(`Removed Watcher "${data.label}".`, 'info');
        } else if (type === 'source') {
            if (!confirm(`Delete the API Source "${data.name}"?\n\nYou'll need to reconfigure it from scratch to scan it again.`)) return;
            state.apiSources = state.apiSources.filter(s => s.name !== data.name);
            renderSources();
            updateSources();
            if (app.refreshMatchesSourceFilters) app.refreshMatchesSourceFilters();
            app.notify(`Removed API Source "${data.name}".`, 'info');
        }
    }

    function setupManagementEventListeners() {
        ui.showAddListenerModalBtn.addEventListener('click', () => openModal('listener'));
        ui.showAddSourceModalBtn.addEventListener('click', () => openModal('source'));
        ui.cancelListenerBtn.addEventListener('click', () => closeModal('listener'));
        if (ui.closeListenerXBtn) ui.closeListenerXBtn.addEventListener('click', () => closeModal('listener'));
        ui.cancelSourceBtn.addEventListener('click', () => closeModal('source'));
        if (ui.closeSourceXBtn) ui.closeSourceXBtn.addEventListener('click', () => closeModal('source'));
        ui.cancelRelatedBtn.addEventListener('click', () => closeModal('related'));

        ui.listenerModal.addEventListener('click', (e) => { if (e.target === ui.listenerModal) closeModal('listener'); });
        ui.sourceModal.addEventListener('click', (e) => { if (e.target === ui.sourceModal) closeModal('source'); });
        ui.relatedModal.addEventListener('click', (e) => { if (e.target === ui.relatedModal) closeModal('related'); });

        ui.listenerForm.addEventListener('submit', handleSave);
        ui.sourceForm.addEventListener('submit', handleSave);

        ui.sourcesList.addEventListener('change', (e) => {
            if (e.target.classList.contains('source-scan-toggle')) {
                const sourceName = e.target.dataset.name;
                const source = state.apiSources.find(s => s.name === sourceName);
                if (source) {
                    source.scan_enabled = e.target.checked;
                    updateSources();
                }
            }
        });

        document.addEventListener('click', (e) => {
            const singleScanBtn = e.target.closest('.scan-single-source-btn');
            if (singleScanBtn && app.startSingleSourceScan) {
                app.startSingleSourceScan(singleScanBtn.dataset.name);
                return;
            }

            const btn = e.target.closest('.edit-btn, .remove-btn');
            if (btn) {
                const { type, ...data } = btn.dataset;
                if (btn.classList.contains('edit-btn')) openModal(type, data);
                else handleRemove(type, data);
            }
        });

        ui.fetchPreviewBtn.addEventListener('click', handleFetchPreview);
        ui.sourceModal.addEventListener('click', (e) => {
            const previewTab = e.target.closest('.preview-tab-btn');
            if (previewTab && app.handleTabSwitch) app.handleTabSwitch(previewTab);
            if (e.target.closest('.json-value')) handleJsonItemClick(e.target.closest('.json-value'));
            if (e.target.closest('.mapping-target-btn')) handleMappingTargetClick(e.target.closest('.mapping-target-btn'));
            const presetBtn = e.target.closest('.preset-btn');
            if (presetBtn && !presetBtn.disabled) showPresetInput(presetBtn.dataset.preset);
        });

        ui.applyPresetBtn.addEventListener('click', handleApplyPreset);
        ui.presetInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                handleApplyPreset();
            }
        });

        if (ui.addManualFieldBtn) {
            ui.addManualFieldBtn.addEventListener('click', addManualField);
            ui.manualFieldToCheckInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    addManualField();
                }
            });
        }

        ui.sourceDataRootInput.addEventListener('input', updateInteractivePreview);
        ui.fieldsToCheckContainer.addEventListener('click', (e) => {
            const removeBtn = e.target.closest('.remove-field-btn');
            if (removeBtn) {
                const field = removeBtn.dataset.field;
                currentFieldsToCheck = currentFieldsToCheck.filter(f => f !== field);
                renderFieldsToCheck();
                updateInteractivePreview();
            }
        });

        ui.interactivePreviewItem.addEventListener('change', (e) => {
            if (e.target.matches('.json-checkbox')) {
                const path = e.target.dataset.path;
                if (e.target.checked) {
                    if (!currentFieldsToCheck.includes(path)) currentFieldsToCheck.push(path);
                } else {
                    currentFieldsToCheck = currentFieldsToCheck.filter(p => p !== path);
                }
                renderFieldsToCheck();
            }
        });

        ui.listenerLabelInput.addEventListener('input', validateLabel);
        ui.listenerPatternInput.addEventListener('input', () => {
            validateRegexOnServer();
            testRegexLocally();
        });
        ui.regexTestString.addEventListener('input', testRegexLocally);
    }

    loadConfiguration();
    setupConfigControls();
    setupManagementEventListeners();

    app.renderSources = renderSources;
    app.openModal = openModal;
    app.closeModal = closeModal;
}
