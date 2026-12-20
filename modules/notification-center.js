// modules/notification-center.js
// Колокольчик с историей уведомлений. Самодостаточный: вставляет кнопку и модалку.

import {
    listenNotifications,
    markNotificationRead,
    markAllNotificationsRead
} from './notifications.js';

const STYLE_ID = 'nc-styles';

function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
        .nc-bell { position: relative; display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
        .nc-bell .nc-count {
            min-width: 18px; height: 18px; padding: 0 5px;
            display: none; align-items: center; justify-content: center;
            border-radius: 999px; background: var(--red); color: #fff;
            font-size: .62rem; font-weight: 800; line-height: 1;
        }
        .nc-bell .nc-count.show { display: inline-flex; }
        .nc-overlay {
            position: fixed; inset: 0; z-index: 2147482000;
            background: rgba(4, 10, 16, .66);
            backdrop-filter: blur(5px);
            display: none; align-items: flex-end; justify-content: center;
            padding: 0;
        }
        .nc-overlay.open { display: flex; }
        .nc-sheet {
            width: min(560px, 100%);
            max-height: 84dvh;
            display: flex; flex-direction: column;
            background: linear-gradient(180deg, #16283a, #0f1a27);
            border: 1px solid var(--line);
            border-bottom: 0;
            border-radius: 20px 20px 0 0;
            box-shadow: 0 -20px 60px rgba(0,0,0,.5);
            animation: ncUp .22s ease-out both;
        }
        @keyframes ncUp { from { transform: translateY(30px); opacity: .6; } }
        .nc-head {
            display: flex; align-items: center; gap: 10px;
            padding: 16px 16px 12px;
            border-bottom: 1px solid var(--line);
        }
        .nc-head h2 { font-size: 1.02rem; font-weight: 700; }
        .nc-head .nc-actions { margin-left: auto; display: flex; gap: 6px; }
        .nc-head button {
            border: 1px solid var(--line); background: rgba(255,255,255,.05);
            color: var(--txt); border-radius: 9px; padding: 7px 10px;
            font-size: .72rem; cursor: pointer;
        }
        .nc-head button.nc-close { font-size: 1rem; padding: 5px 10px; }
        .nc-list { overflow-y: auto; padding: 8px 10px calc(12px + env(safe-area-inset-bottom)); }
        .nc-empty { text-align: center; color: var(--mut); padding: 34px 20px; font-size: .86rem; }
        .nc-item {
            display: flex; gap: 10px;
            padding: 12px 10px;
            border-radius: 12px;
            cursor: pointer;
            transition: background .15s;
        }
        .nc-item:hover { background: rgba(255,255,255,.04); }
        .nc-item.unread { background: rgba(255,181,46,.07); }
        .nc-item .nc-icon {
            flex: none; width: 36px; height: 36px; border-radius: 11px;
            display: grid; place-items: center;
            background: rgba(255,181,46,.12);
            border: 1px solid rgba(255,181,46,.25);
            font-size: 1rem;
        }
        .nc-item .nc-text { min-width: 0; flex: 1; }
        .nc-item .nc-title { font-size: .85rem; font-weight: 700; line-height: 1.3; }
        .nc-item .nc-body { font-size: .77rem; color: var(--mut); line-height: 1.4; margin-top: 2px; }
        .nc-item .nc-time { font-size: .65rem; color: #66788c; margin-top: 4px; font-family: var(--mono); }
        .nc-item .nc-dot {
            flex: none; width: 8px; height: 8px; border-radius: 50%;
            background: var(--amber); margin-top: 6px;
        }
        @media (min-width: 640px) {
            .nc-overlay { align-items: center; padding: 20px; }
            .nc-sheet { border-radius: 20px; border-bottom: 1px solid var(--line); }
        }
    `;
    document.head.appendChild(style);
}

function iconFor(type) {
    const map = {
        registration: '📝',
        registration_approved: '✅',
        salary_request: '💰',
        salary_paid: '💸',
        advance_request: '💳',
        advance_approved: '✅',
        schedule: '📅',
        week_edit: '✏️',
        attendance: '📋'
    };
    return map[type] || '🔔';
}

function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('ru-RU', {
        day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
    });
}

export function initNotificationCenter({ audience, employeeId = '', filterItem = null } = {}) {
    if (!audience) return null;
    if (window.__notificationCenter) return window.__notificationCenterController || null;
    window.__notificationCenter = true;
    injectStyles();

    const state = { items: [], rawItems: [], seen: new Set(), initialized: false };

    function applyFilter(rawItems) {
        if (typeof filterItem !== 'function') return rawItems;
        try {
            return rawItems.filter((n) => filterItem(n) !== false);
        } catch (err) {
            console.warn('notification filter:', err);
            return rawItems;
        }
    }

    const isChipTarget = !document.querySelector('.header-actions');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nc-bell' + (isChipTarget ? ' chip' : ' history-btn');
    if (!isChipTarget) {
        btn.style.cssText = 'border:1px solid var(--line);background:rgba(255,255,255,.04);color:var(--txt);border-radius:10px;padding:8px 12px;font-size:.82rem;cursor:pointer;';
    } else {
        btn.style.cssText = 'cursor:pointer;font-family:var(--mono);';
    }
    btn.title = 'Уведомления';
    btn.innerHTML = '<span>🔔</span><span>Уведомления</span><span class="nc-count" id="ncCount">0</span>';

    const target = document.querySelector('.header-actions') || document.querySelector('header .chips') || document.body;
    if (target.classList.contains('chips')) target.prepend(btn);
    else target.appendChild(btn);

    const overlay = document.createElement('div');
    overlay.className = 'nc-overlay';
    overlay.innerHTML = `
        <div class="nc-sheet" role="dialog" aria-modal="true" aria-label="Уведомления">
            <div class="nc-head">
                <h2>🔔 Уведомления</h2>
                <div class="nc-actions">
                    <button type="button" id="ncReadAll">Прочитать все</button>
                    <button type="button" class="nc-close" id="ncClose" aria-label="Закрыть">✕</button>
                </div>
            </div>
            <div class="nc-list" id="ncList"><div class="nc-empty">Загрузка…</div></div>
        </div>
    `;
    document.body.appendChild(overlay);

    const listEl = overlay.querySelector('#ncList');
    const countEl = btn.querySelector('#ncCount');

    function render() {
        const unread = state.items.filter((n) => n.read !== true).length;
        countEl.textContent = unread > 99 ? '99+' : String(unread);
        countEl.classList.toggle('show', unread > 0);

        if (!state.items.length) {
            listEl.innerHTML = '<div class="nc-empty">Пока нет уведомлений</div>';
            return;
        }
        listEl.innerHTML = state.items.map((n) => `
            <div class="nc-item ${n.read === true ? '' : 'unread'}" data-id="${n.id}" data-url="${n.url || ''}">
                <div class="nc-icon">${iconFor(n.type)}</div>
                <div class="nc-text">
                    <div class="nc-title">${escapeHtml(n.title || 'Уведомление')}</div>
                    ${n.body ? `<div class="nc-body">${escapeHtml(n.body)}</div>` : ''}
                    <div class="nc-time">${fmtTime(n.createdAt)}</div>
                </div>
                ${n.read === true ? '' : '<span class="nc-dot"></span>'}
            </div>
        `).join('');
        listEl.querySelectorAll('.nc-item').forEach((el) => {
            el.addEventListener('click', async () => {
                const id = el.dataset.id;
                const url = el.dataset.url;
                await markNotificationRead(id);
                if (url) {
                    try { location.href = new URL(url, location.href).href; } catch {}
                }
            });
        });
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    function refresh() {
        state.items = applyFilter(state.rawItems);
        render();
    }

    listenNotifications({
        audience,
        employeeId,
        onItems: (items) => {
            const visible = applyFilter(items);
            const newestUnread = visible.find((n) => n.read !== true);
            if (state.initialized && newestUnread && !state.seen.has(newestUnread.id)) {
                window.MobileApp?.toast?.(newestUnread.title || 'Уведомление', newestUnread.body || '');
            }
            state.rawItems = items;
            state.items = visible;
            visible.forEach((n) => state.seen.add(n.id));
            state.initialized = true;
            render();
        }
    });

    const controller = { refresh };
    window.__notificationCenterController = controller;

    btn.addEventListener('click', () => {
        overlay.classList.add('open');
        render();
    });
    overlay.querySelector('#ncClose').addEventListener('click', () => overlay.classList.remove('open'));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.classList.remove('open'); });
    overlay.querySelector('#ncReadAll').addEventListener('click', async () => {
        await markAllNotificationsRead(state.items);
    });

    return controller;
}
