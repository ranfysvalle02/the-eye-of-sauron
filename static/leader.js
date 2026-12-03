// --- Leader Election with Instant "Take Over Here" Handoff ---
// Ensures clean single-leader tab coordination while allowing instant 1-click tab takeover.

const myTabId = `sauron-tab-${Date.now()}-${Math.random().toString(36).slice(2)}`;
let isLeader = false;
let isAppInitialized = false;
let isAppInitializing = false;
let leaderCheckInterval = null;
let eventSource = null;

function showMultiTabOverlay() {
    let overlay = document.getElementById('multi-tab-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'multi-tab-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(11,15,23,0.96);backdrop-filter:blur(10px);color:#F9FAFB;display:grid;place-content:center;text-align:center;font-family:Inter,sans-serif;z-index:9999;padding:1.5rem;';
        overlay.innerHTML = `
            <div style="max-width:420px;background:#151c28;border:1px solid #2a3649;border-radius:1rem;padding:2rem;box-shadow:0 20px 50px rgba(0,0,0,0.6);">
                <img src="/static/d-eye.png" alt="" style="width:92px;height:92px;object-fit:contain;margin:0 auto 0.75rem;display:block;filter:drop-shadow(0 0 16px rgba(255,90,0,0.65));">
                <h1 style="color:#00ED64;font-size:1.35rem;font-weight:700;margin:0;">One Tab to Rule Them All</h1>
                <p style="color:#9ca3af;font-size:0.9rem;line-height:1.5;margin:0.75rem 0 1.5rem;">
                    The-Eye-Of-Sauron is currently active in another browser tab. Switch to that tab or make this tab the active monitor.
                </p>
                <button id="take-over-leader-btn" type="button" style="background:#059669;color:#fff;font-weight:600;font-size:0.85rem;padding:0.6rem 1.25rem;border-radius:0.5rem;border:none;cursor:pointer;transition:background 0.15s;">
                    Use This Tab Instead
                </button>
            </div>`;
        document.body.appendChild(overlay);

        overlay.querySelector('#take-over-leader-btn').addEventListener('click', () => {
            localStorage.setItem('sauron_leader_tab_id', myTabId);
            localStorage.setItem('sauron_leader_heartbeat', String(Date.now()));
            becomeLeader();
        });
    }
    overlay.style.display = 'grid';
}

function hideMultiTabOverlay() {
    const overlay = document.getElementById('multi-tab-overlay');
    if (overlay) overlay.style.display = 'none';
}

function shutdownApp() {
    if (eventSource) {
        eventSource.close();
        eventSource = null;
        console.log(`Tab ${myTabId} (standby): SSE stream paused.`);
    }
}

function disableApp() {
    if (isLeader) {
        shutdownApp();
        isLeader = false;
    }
    showMultiTabOverlay();
}

function becomeLeader() {
    if (!isLeader) {
        console.log(`Tab ${myTabId} elected LEADER.`);
        isLeader = true;
        hideMultiTabOverlay();
        if (!isAppInitialized && !isAppInitializing) {
            isAppInitializing = true;
            window.sauronSessionReady.then(ready => {
                if (ready && isLeader && window.mStash?.token && !isAppInitialized) {
                    initializeApp();
                    isAppInitialized = true;
                }
            }).catch(error => {
                console.error('Unable to initialize the workspace:', error);
            }).finally(() => {
                isAppInitializing = false;
            });
        } else if (isAppInitialized && !eventSource) {
            // Re-open SSE cleanly if taking back leadership without re-binding DOM listeners
            window.location.reload();
            return;
        }
    }
    localStorage.setItem('sauron_leader_heartbeat', String(Date.now()));
}

function checkLeader() {
    const leaderId = localStorage.getItem('sauron_leader_tab_id');
    const lastHeartbeat = parseInt(localStorage.getItem('sauron_leader_heartbeat') || '0', 10);
    const isHeartbeatStale = (Date.now() - lastHeartbeat) > 4500;

    if (!leaderId || isHeartbeatStale) {
        localStorage.setItem('sauron_leader_tab_id', myTabId);
        localStorage.setItem('sauron_leader_heartbeat', String(Date.now()));
        setTimeout(() => {
            if (localStorage.getItem('sauron_leader_tab_id') === myTabId) {
                becomeLeader();
            } else {
                disableApp();
            }
        }, 40);
    } else if (leaderId === myTabId) {
        becomeLeader();
    } else {
        disableApp();
    }
}

window.addEventListener('storage', (e) => {
    if (e.key === 'sauron_leader_tab_id') {
        checkLeader();
    }
});

window.addEventListener('beforeunload', () => {
    if (isLeader) {
        localStorage.removeItem('sauron_leader_tab_id');
        localStorage.removeItem('sauron_leader_heartbeat');
    }
});

document.addEventListener('DOMContentLoaded', () => {
    leaderCheckInterval = setInterval(checkLeader, 2000);
    checkLeader();
});
