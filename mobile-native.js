// mobile-native.js
// Мост между веб-приложением и Android-оболочкой Capacitor.
// На обычном сайте (браузер) скрипт ничего не делает.

import { firebaseConfig } from './config.js';
import { initializeApp, getApps } from './vendor/firebase/firebase-app.js';
import { getAuth, onAuthStateChanged } from './vendor/firebase/firebase-auth.js';
import { getFirestore, doc, setDoc } from './vendor/firebase/firebase-firestore.js';

const Cap = window.Capacitor;
const isNative = !!Cap?.isNativePlatform?.();

function toast(title, body, kind = 'info') {
    let host = document.getElementById('nativeToastHost');
    if (!host) {
        host = document.createElement('div');
        host.id = 'nativeToastHost';
        host.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(14px + env(safe-area-inset-bottom));z-index:2147483000;display:flex;flex-direction:column;gap:8px;pointer-events:none;';
        document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.style.cssText = [
        'pointer-events:auto',
        'background:linear-gradient(180deg,#16283a,#101c2b)',
        'border:1px solid ' + (kind === 'error' ? 'rgba(229,72,77,.55)' : 'rgba(255,181,46,.45)'),
        'border-left:4px solid ' + (kind === 'error' ? '#e5484d' : '#ffb52e'),
        'border-radius:12px',
        'padding:11px 13px',
        'box-shadow:0 12px 34px rgba(0,0,0,.45)',
        'color:#e9f0f7',
        'font-family:system-ui,Segoe UI,Roboto,sans-serif',
        'font-size:.82rem',
        'line-height:1.35',
        'transition:opacity .25s,transform .25s',
        'opacity:0',
        'transform:translateY(6px)'
    ].join(';');
    const strong = document.createElement('div');
    strong.textContent = title || 'Уведомление';
    strong.style.cssText = 'font-weight:700;color:#ffd170;margin-bottom:2px;';
    const text = document.createElement('div');
    text.textContent = body || '';
    text.style.cssText = 'color:#a9bccd;';
    el.append(strong, text);
    host.appendChild(el);
    requestAnimationFrame(() => {
        el.style.opacity = '1';
        el.style.transform = 'translateY(0)';
    });
    setTimeout(() => {
        el.style.opacity = '0';
        el.style.transform = 'translateY(6px)';
        setTimeout(() => el.remove(), 260);
    }, 4200);
}

let lastToken = null;
async function saveDeviceToken(token) {
    lastToken = token;
    try {
        const app = getApps()[0] || initializeApp(firebaseConfig);
        const db = getFirestore(app);
        const auth = getAuth(app);
        const employee = (() => {
            try {
                return JSON.parse(localStorage.getItem('employeeSession') || 'null');
            } catch {
                return null;
            }
        })();

        const payload = {
            token,
            platform: 'android',
            updatedAt: new Date().toISOString()
        };

        if (auth.currentUser) {
            payload.role = 'admin';
            payload.uid = auth.currentUser.uid;
            payload.email = auth.currentUser.email || '';
        } else if (employee?.id) {
            payload.role = 'employee';
            payload.employeeId = employee.id;
            payload.employeeName = employee.name || '';
        } else {
            payload.role = 'guest';
        }

        await setDoc(doc(db, 'deviceTokens', token), payload, { merge: true });
    } catch (err) {
        console.warn('Не удалось сохранить push-токен:', err);
    }
}

if (isNative) {
    const plugins = Cap.Plugins || {};

    // Статус-бар и splash
    try { plugins.StatusBar?.setStyle?.({ style: 'DARK' }); } catch {}
    try { plugins.StatusBar?.setBackgroundColor?.({ color: '#0c1520' }); } catch {}
    setTimeout(() => { try { plugins.SplashScreen?.hide?.(); } catch {} }, 400);

    // Кнопка «Назад» Android
    const closeTopOpenOverlay = () => {
        const picker = document.querySelector('.day-picker');
        if (picker) { picker.remove(); return true; }

        const isVisible = (el) => {
            if (!el) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden';
        };
        const overlays = Array.from(document.querySelectorAll(
            '.nc-overlay.open, .modal-overlay.active, .modal.active, .schedule-modal.active, .salary-modal-overlay.active, .salary-modal.active'
        )).filter(isVisible);
        if (!overlays.length) return false;

        const top = overlays[overlays.length - 1];
        const closeSelectors = [
            '#inlineConfirmCancel', '#appConfirmCancel',
            '#modalCancelBtn', '#closeRequestBtn', '#closeAdvBtn', '#editDayCancelBtn',
            '#salaryModalCancel', '#advanceModalCancel', '#scheduleClose',
            '.nc-close', '.modal-close', '.schedule-close', '[data-close]', '.close', '.salary-modal-btn.cancel'
        ];
        for (const sel of closeSelectors) {
            const btn = top.querySelector(sel);
            if (btn && isVisible(btn)) { btn.click(); return true; }
        }
        // Кнопка может быть скрыта (например, внутри in-page подтверждения) —
        // всё равно используем её обработчик, чтобы корректно закрыть модалку.
        for (const sel of ['#modalCancelBtn', '#closeRequestBtn', '#editDayCancelBtn']) {
            const btn = top.querySelector(sel);
            if (btn) { btn.click(); return true; }
        }
        top.classList.remove('active', 'open', 'closing');
        if (top.id === 'editDayModal') top.style.display = 'none';
        return true;
    };
    window.__mobileCloseOverlay = closeTopOpenOverlay;

    try {
        plugins.App?.addListener?.('backButton', ({ canGoBack }) => {
            const qs = location.search || '';
            const loginPage = /mobile\.html(\?|$)/.test(location.pathname + qs);
            const mainEmployeePage = /employee-view\.html$/.test(location.pathname)
                && !/(?:[?&])admin=1(?:&|$)/.test(qs);
            const mainAdminPage = /admin-dashboard\.html$/.test(location.pathname);

            // Сначала внутренняя навигация экранов входа
            if (typeof window.__mobileBack === 'function' && window.__mobileBack()) return;

            // Закрываем открытые модалки/шторки, не уходя со страницы
            if (closeTopOpenOverlay()) return;

            // С главных страниц после входа «Назад» закрывает приложение,
            // а не возвращает на экран входа админ/сотрудник.
            if (loginPage || mainEmployeePage || mainAdminPage) {
                plugins.App?.exitApp?.();
                return;
            }
            if (canGoBack) history.back();
            else plugins.App?.exitApp?.();
        });
    } catch {}

    // Уведомления
    const notify = plugins.LocalNotifications;
    const push = plugins.PushNotifications;

    (async () => {
        try {
            if (notify) {
                await notify.createChannel?.({
                    id: 'timetable',
                    name: 'Табель и зарплата',
                    description: 'Запросы зарплаты, выплаты и изменения графика',
                    importance: 5,
                    visibility: 1,
                    vibration: true
                });
                const perm = await notify.checkPermissions?.();
                if (perm?.display !== 'granted') await notify.requestPermissions?.();
            }
        } catch (err) {
            console.warn('Local notifications:', err);
        }

        try {
            if (!push) return;
            const pushConfig = plugins.PushConfig;
            if (pushConfig?.isConfigured) {
                try {
                    const cfg = await pushConfig.isConfigured();
                    if (!cfg?.configured) {
                        console.info('Push: google-services.json не добавлен — регистрация пропущена');
                        return;
                    }
                } catch (err) {
                    console.warn('Push config check:', err);
                }
            }
            const perm = await push.checkPermissions?.();
            if (perm?.receive !== 'granted') {
                const asked = await push.requestPermissions?.();
                if (asked?.receive !== 'granted') return;
            }
            push.addListener?.('registration', (token) => saveDeviceToken(token.value));
            push.addListener?.('registrationError', (err) => console.warn('Push registration error:', err));
            push.addListener?.('pushNotificationReceived', (notification) => {
                const data = notification.data || {};
                toast(notification.title || data.title || 'Табель и зарплата', notification.body || data.body || '');
            });
            push.addListener?.('pushNotificationActionPerformed', (action) => {
                const data = action?.notification?.data || {};
                if (data.url) {
                    try { location.href = new URL(data.url, location.href).href; } catch {}
                }
            });
            await push.register?.();
        } catch (err) {
            console.warn('Push notifications:', err);
        }
    })();

    // Обновление роли токена после входа/выхода
    try {
        const app = getApps()[0] || initializeApp(firebaseConfig);
        onAuthStateChanged(getAuth(app), () => {
            if (lastToken) saveDeviceToken(lastToken);
        });
    } catch {}

    // Сеть
    try {
        const network = plugins.Network;
        let lastConnected = null;
        network?.getStatus?.().then((s) => { lastConnected = s.connected; }).catch(() => {});
        network?.addListener?.('networkStatusChange', (status) => {
            if (status.connected === false && lastConnected !== false) {
                toast('Нет интернета', 'Проверьте подключение к сети', 'error');
            }
            lastConnected = status.connected;
        });
    } catch {}

    // Haptic на кнопках с классом .btn-primary / .role-btn
    document.addEventListener('click', (e) => {
        const btn = e.target.closest?.('.btn-primary, .role-btn, .tab-btn');
        if (btn) { try { plugins.Haptics?.impact?.({ style: 'LIGHT' }); } catch {} }
    }, { passive: true });
}

window.MobileApp = {
    isNative,
    toast,
    saveDeviceToken,
    refreshDeviceToken() {
        if (lastToken) return saveDeviceToken(lastToken);
        return Promise.resolve(false);
    },
    async localNotify(title, body, extra = {}) {
        if (!isNative || !Cap.Plugins?.LocalNotifications) return false;
        try {
            await Cap.Plugins.LocalNotifications.schedule({
                notifications: [{
                    id: Math.floor(Date.now() % 2147483647),
                    title,
                    body,
                    channelId: 'timetable',
                    smallIcon: 'ic_stat_icon_config_sample',
                    ...extra
                }]
            });
            return true;
        } catch (err) {
            console.warn('localNotify:', err);
            return false;
        }
    }
};
