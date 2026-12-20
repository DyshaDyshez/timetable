// admin-dashboard.js
// Источник истины для рабочих дней.
//
// ЛОГИКА (совпадает с employee-view.js):
// - Для каждого дня отдельно:
//     • adminEditedDays[i] === true → данные админа (в т.ч. 0ч = отмена дня)
//     • иначе → данные из отметок
// - updatedBy: 'admin' ставится, если админ вообще трогал неделю.
//
// + КНОПКА ОТПРАВКИ В BITRIX24
// + ★ ВКЛАДКА РАСПИСАНИЕ
// + ★ КОЛОНКА СТАТУС (Ожидает / Оплачено)
// + ★ КОЛОНКА «−20%» и скрытое управление вычетом

import { firebaseConfig } from './config.js';
import { initializeApp } from "./vendor/firebase/firebase-app.js";
import { 
    initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
    collection, doc, getDocs, addDoc, updateDoc, deleteDoc, setDoc,
    query, where, onSnapshot, getDoc, getDocFromServer
} from "./vendor/firebase/firebase-firestore.js";
import { 
    getAuth, 
    onAuthStateChanged, 
    signOut 
} from "./vendor/firebase/firebase-auth.js";
import { calculateWeekPay } from './modules/calculator.js';
import { calculateDayHoursFromLogs } from './modules/attendance.js';

import { initAudit, logAction } from './modules/audit.js';
import { DEDUCTION_EMPLOYEES, DEDUCTION_RATE, getDeductionRate, getDeductionBase } from './modules/deductions.js?v=20261219';
import {
    getAdjustmentTotals,
    normalizeAdjustments,
    createAdjustmentLine,
    toFirestoreAdjustments,
    isSysadminBonusLine,
    SYSADMIN_BONUS_KEY,
    SYSADMIN_BONUS_DEFAULT_LABEL,
    RETOUCH_DEFAULT_RATE
} from './modules/adjustments.js?v=20261220';
import { EMPLOYEE_ROLES, canReportLayouts, isSysadminRole } from './modules/roles.js?v=20261220';
import { createNotification } from './modules/notifications.js';
import { initNotificationCenter } from './modules/notification-center.js?v=20261220e';



// ============================================
// ИНИЦИАЛИЗАЦИЯ
// ============================================
const app = initializeApp(firebaseConfig);
const db = initializeFirestore(app, {
    localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager()
    })
});
const auth = getAuth(app);
initAudit(app); // ★ Включаем логирование



let allAdvanceRequests = {}; // ★ Запросы на аванс
let allAdvances = {};
let currentUser = null;
let allEmployees = [];
let allWeeks = {};
let allAttendance = {};
let allSettings = {};
let allRequests = {};
let allSchedules = {};
let allAdjustments = {};
let currentSalaryWeek = 0;
// ★ Читаем сохранённое значение из localStorage (по умолчанию true, если ничего нет)
let useAdvanceInAdminCalc = localStorage.getItem('admin_useAdvanceInCalc') !== 'false';
let currentAttWeek = 0;
let currentScheduleWeek = 0;
let isRendering = false;
let renderTimeout = null;
let isSaving = false;
let scheduleTableReady = false;
let activeTab = 'salary';
let notificationCenterController = null;

// ============================================
// АВТОРИЗАЦИЯ
// ============================================
onAuthStateChanged(auth, (user) => {
    if (user) {
        currentUser = user;
        const emailEl = document.getElementById('userEmail');
        if (emailEl) emailEl.textContent = '👤 ' + user.email;
        initNotificationCenter({
            audience: 'admin',
            filterItem: isAdminNotificationVisible
        });
        notificationCenterController = window.__notificationCenterController || null;
        startListening();
        // Настройки хранятся в БД — подтягиваем их при входе, чтобы они
        // действовали во всех браузерах, а не только после открытия вкладки
        loadGlobalBitrixSettings();
    } else {
        const native = !!window.Capacitor?.isNativePlatform?.();
        window.location.href = native ? 'mobile.html' : 'index.html';
    }
});

document.getElementById('logoutBtn')?.addEventListener('click', () => signOut(auth));



// ============================================
// ВКЛАДКИ
// ============================================
document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
        const target = document.getElementById('tab' + btn.dataset.tab.charAt(0).toUpperCase() + btn.dataset.tab.slice(1));
        if (target) target.classList.add('active');
        activeTab = btn.dataset.tab;
        if (btn.dataset.tab === 'attendance') renderAttendance();
        if (btn.dataset.tab === 'schedule') {
            scheduleTableReady = true;
            renderSchedule();
        }
        if (btn.dataset.tab === 'settings') initSettingsTab();
    });
});

// ============================================
// ★ ГЛОБАЛЬНЫЕ НАСТРОЙКИ (вкладка «Настройки»)
// ============================================
// Источник истины — Firestore (settings/bitrix24), поэтому настройки
// одинаковы во всех браузерах. Запись только merge, чтобы не затереть
// webhook/chatId и другие поля документа. localStorage — лишь зеркало
// для мгновенного отображения до ответа сервера / при отсутствии сети.
const SETTINGS_DOC_PATH = ['settings', 'bitrix24'];
const PAYSLIP_MIRROR_KEY = 'admin_payslipImageEnabled'; // 'true' | 'false'
const LEGACY_PAYSLIP_CACHE_KEY = 'admin_payslipImageEnabledCache';

let globalSettingsSaving = false; // идёт запись выбора пользователя
let globalSettingsLoadSeq = 0;    // защита от устаревших ответов сервера

try { localStorage.removeItem(LEGACY_PAYSLIP_CACHE_KEY); } catch (e) { /* не критично */ }

function readBoolMirror(key) {
    try {
        const v = localStorage.getItem(key);
        return v === 'true' ? true : (v === 'false' ? false : null);
    } catch (e) { return null; }
}
function writeMirror(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (e) { /* не критично */ }
}

function renderPayslipToggle(enabled, overrideText) {
    const checkbox = document.getElementById('payslipImageEnabled');
    const statusEl = document.getElementById('payslipToggleStatus');
    if (checkbox) checkbox.checked = !!enabled;
    if (statusEl) {
        statusEl.className = 'settings-toggle-sub ' + (enabled ? 'on' : 'off');
        statusEl.textContent = overrideText || (enabled
            ? 'Включено — ведомость отправляется картинкой'
            : 'Выключено — отправляется только текст');
    }
}

// Сохранение части настроек в БД (merge — остальные поля не трогаем)
async function saveGlobalSettings(patch, label) {
    try {
        await setDoc(doc(db, ...SETTINGS_DOC_PATH), patch, { merge: true });
        return true;
    } catch (error) {
        console.error('Ошибка сохранения настроек в БД:', error);
        showNotification('❌ Не удалось сохранить в БД (' + label + '): ' + (error?.message || error), true);
        return false;
    }
}

function applyGlobalSettings(data) {
    // 1) Ведомость картинкой
    const payslipEnabled = data.payslipImageEnabled !== false; // по умолчанию включено
    renderPayslipToggle(payslipEnabled);
    writeMirror(PAYSLIP_MIRROR_KEY, payslipEnabled);

    // 2) Вычет аванса
    if (typeof data.adminUseAdvanceInCalc === 'boolean') {
        const nextAdvance = data.adminUseAdvanceInCalc;
        const changed = useAdvanceInAdminCalc !== nextAdvance;
        useAdvanceInAdminCalc = nextAdvance;
        writeMirror('admin_useAdvanceInAdminCalc', nextAdvance);
        if (changed) scheduleRender();
    }
    renderAdvanceToggle();

    // 3) Вид посещаемости по умолчанию
    if (data.attendanceViewMode === 'employee' || data.attendanceViewMode === 'day') {
        const nextMode = data.attendanceViewMode;
        const changed = attViewMode !== nextMode;
        attViewMode = nextMode;
        writeMirror('att_view_mode', nextMode);
        if (changed && activeTab === 'attendance') renderAttendance();
    }
    renderAttendanceViewControl();
}

async function loadGlobalBitrixSettings() {
    const checkbox = document.getElementById('payslipImageEnabled');
    const statusEl = document.getElementById('payslipToggleStatus');
    const connEl = document.getElementById('bitrixConnStatus');

    // Пока идёт сохранение выбора пользователя — не трогаем UI
    if (globalSettingsSaving) return;
    const seq = ++globalSettingsLoadSeq;

    // 1) Мгновенно показываем зеркало последнего значения из БД (без «мигания»)
    const mirrorPayslip = readBoolMirror(PAYSLIP_MIRROR_KEY);
    if (checkbox && statusEl) {
        if (mirrorPayslip !== null) {
            renderPayslipToggle(mirrorPayslip);
            checkbox.disabled = false;
        } else {
            checkbox.disabled = true;
            statusEl.className = 'settings-toggle-sub';
            statusEl.textContent = 'Загрузка...';
        }
    }
    renderAdvanceToggle();
    renderAttendanceViewControl();

    try {
        // 2) Читаем актуальное значение именно с сервера (не из локального кэша Firestore)
        let snap;
        try {
            snap = await getDocFromServer(doc(db, ...SETTINGS_DOC_PATH));
        } catch (serverError) {
            console.warn('Настройки: сервер недоступен, читаем сохранённое в кэше:', serverError);
            snap = await getDoc(doc(db, ...SETTINGS_DOC_PATH));
        }

        // Пока ждали ответ — пользователь уже переключил тумблер или вкладку открыли заново
        if (seq !== globalSettingsLoadSeq || globalSettingsSaving) return;

        const data = snap.exists() ? snap.data() : {};

        // Статус подключения Битрикс24 (секретный вебхук не показываем)
        if (connEl) {
            if (data.webhook) {
                connEl.className = 'settings-hint ok';
                connEl.textContent = '✅ Битрикс24 подключён' + (data.chatId ? ' · чат ' + data.chatId : '');
            } else {
                connEl.className = 'settings-hint bad';
                connEl.textContent = '⚠️ Вебхук Битрикс24 не настроен';
            }
        }

        applyGlobalSettings(data);
        if (checkbox) checkbox.disabled = false;
    } catch (error) {
        if (seq !== globalSettingsLoadSeq || globalSettingsSaving) return;
        console.error('Ошибка загрузки глобальных настроек:', error);
        if (connEl) {
            connEl.className = 'settings-hint bad';
            connEl.textContent = '⚠️ Не удалось проверить подключение Битрикс24';
        }
        if (checkbox && mirrorPayslip === null) {
            checkbox.disabled = false;
            statusEl.className = 'settings-toggle-sub off';
            statusEl.textContent = 'Не удалось загрузить настройку из БД';
        }
    }
}

document.getElementById('payslipImageEnabled')?.addEventListener('change', async (e) => {
    const checkbox = e.target;
    const statusEl = document.getElementById('payslipToggleStatus');
    const enabled = checkbox.checked;
    const ts = new Date().toISOString();

    // Отменяем возможный незавершённый опрос сервера, чтобы он не перезаписал выбор
    globalSettingsLoadSeq++;
    globalSettingsSaving = true;
    checkbox.disabled = true;
    if (statusEl) {
        statusEl.className = 'settings-toggle-sub';
        statusEl.textContent = 'Сохранение в БД...';
    }

    try {
        await setDoc(doc(db, ...SETTINGS_DOC_PATH), {
            payslipImageEnabled: enabled,
            payslipImageEnabledUpdatedAt: ts
        }, { merge: true });

        writeMirror(PAYSLIP_MIRROR_KEY, enabled);
        renderPayslipToggle(enabled);
        showNotification(enabled
            ? '✅ Ведомость картинкой включена'
            : '✅ Ведомость картинкой выключена');
        logAction('settings_changed', { globalSettings: { payslipImageEnabled: enabled } });
    } catch (error) {
        console.error('Ошибка сохранения настройки в БД:', error);
        // Тумблер не откатываем — состояние остаётся до ручного изменения,
        // но честно сообщаем, что в БД не сохранилось
        renderPayslipToggle(enabled, (enabled ? 'Включено' : 'Выключено')
            + ' — не удалось сохранить в БД, попробуйте ещё раз');
        showNotification('❌ Не удалось сохранить настройку в БД: ' + (error?.message || error), true);
    } finally {
        globalSettingsSaving = false;
        checkbox.disabled = false;
    }
});

// ---- Настройки: аванс и вид посещаемости (хранятся в БД, как и ведомость) ----
function renderAdvanceToggle(overrideText) {
    const cb = document.getElementById('adminAdvanceEnabled');
    const status = document.getElementById('advanceToggleStatus');
    if (cb) cb.checked = !!useAdvanceInAdminCalc;
    if (status) {
        status.className = 'settings-toggle-sub ' + (useAdvanceInAdminCalc ? 'on' : 'off');
        status.textContent = overrideText || (useAdvanceInAdminCalc
            ? 'Включено — аванс вычитается из суммы к выплате'
            : 'Выключено — аванс показывается, но не вычитается');
    }
}

document.getElementById('adminAdvanceEnabled')?.addEventListener('change', async (e) => {
    const cb = e.target;
    const checked = cb.checked;
    cb.disabled = true;
    useAdvanceInAdminCalc = checked;
    writeMirror('admin_useAdvanceInAdminCalc', checked);
    renderAdvanceToggle('Сохранение в БД...');
    if (activeTab === 'salary') renderSalary();
    try {
        const ok = await saveGlobalSettings({ adminUseAdvanceInAdminCalc: checked }, 'вычет аванса');
        if (ok) {
            renderAdvanceToggle();
            showNotification(checked ? '✅ Аванс будет вычитаться' : '✅ Аванс не вычитается');
        } else {
            renderAdvanceToggle((checked ? 'Включено' : 'Выключено')
                + ' — не удалось сохранить в БД, попробуйте ещё раз');
        }
    } finally {
        cb.disabled = false;
    }
});

function renderAttendanceViewControl() {
    const sel = document.getElementById('attendanceViewSelect');
    if (sel) sel.value = attViewMode === 'employee' ? 'employee' : 'day';
}

document.getElementById('attendanceViewSelect')?.addEventListener('change', async (e) => {
    const sel = e.target;
    const mode = sel.value === 'employee' ? 'employee' : 'day';
    sel.disabled = true;
    attViewMode = mode;
    writeMirror('att_view_mode', mode);
    if (activeTab === 'attendance') renderAttendance();
    try {
        const ok = await saveGlobalSettings({ attendanceViewMode: mode }, 'вид посещаемости');
        if (ok) showNotification('✅ Вид посещаемости сохранён в БД');
    } finally {
        sel.disabled = false;
    }
});

document.getElementById('resetSettingsBtn')?.addEventListener('click', async () => {
    if (!confirm('Сбросить все настройки к значениям по умолчанию?\nЭто сохранится в БД и применится во всех браузерах.')) return;
    const btn = document.getElementById('resetSettingsBtn');
    if (btn) btn.disabled = true;
    try {
        const ok = await saveGlobalSettings({
            payslipImageEnabled: true,
            payslipImageEnabledUpdatedAt: new Date().toISOString(),
            adminUseAdvanceInAdminCalc: true,
            attendanceViewMode: 'day'
        }, 'сброс настроек');
        if (!ok) return;
        useAdvanceInAdminCalc = true;
        attViewMode = 'day';
        writeMirror(PAYSLIP_MIRROR_KEY, true);
        writeMirror('admin_useAdvanceInAdminCalc', true);
        writeMirror('att_view_mode', 'day');
        renderPayslipToggle(true);
        renderAdvanceToggle();
        renderAttendanceViewControl();
        scheduleRender();
        if (activeTab === 'attendance') renderAttendance();
        showNotification('✅ Настройки сброшены к значениям по умолчанию');
    } finally {
        if (btn) btn.disabled = false;
    }
});

function initSettingsTab() {
    renderAdvanceToggle();
    renderAttendanceViewControl();
    loadGlobalBitrixSettings();
}

// ============================================
// СЛУШАТЕЛИ
// ============================================
function startListening() {
    onSnapshot(collection(db, 'salaryEmployees'), (snapshot) => {
        allEmployees = [];
        snapshot.forEach(doc => {
            const emp = { id: doc.id, ...doc.data() };
            // Заявки, ожидающие одобрения, не попадают в зарплату и график
            if (emp.approved !== false) allEmployees.push(emp);
        });
        allEmployees.sort((a, b) => a.name?.localeCompare(b.name) || 0);
        window.__allEmployees = allEmployees;
        scheduleRender();
    }, () => showNotification('❌ Ошибка загрузки сотрудников', true));

    onSnapshot(collection(db, 'salaryWeeks'), (snapshot) => {
        allWeeks = {};
        snapshot.forEach(doc => {
            const data = doc.data();
            const key = data.employeeId + '_' + data.weekKey;
            allWeeks[key] = { id: doc.id, ...data };
        });
        window.__allWeeks = allWeeks;
        scheduleRender();
    }, () => showNotification('❌ Ошибка загрузки недель', true));

    onSnapshot(collection(db, 'attendance'), (snapshot) => {
        allAttendance = {};
        snapshot.forEach(doc => {
            const data = doc.data();
            const employeeId = data.employeeId || 'unknown';
            const date = data.date || 'unknown';
            const key = employeeId + '_' + date;
            if (!allAttendance[key]) allAttendance[key] = [];
            allAttendance[key].push({ id: doc.id, ...data });
        });
        window.__allAttendance = allAttendance;
        scheduleRender();
    }, () => showNotification('❌ Ошибка загрузки посещаемости', true));

    onSnapshot(collection(db, 'salarySettings'), (snapshot) => {
        allSettings = {};
        snapshot.forEach(doc => {
            allSettings[doc.id] = { id: doc.id, ...doc.data() };
        });
        window.__allSettings = allSettings;
        scheduleRender();
    }, () => showNotification('❌ Ошибка загрузки настроек', true));

    onSnapshot(collection(db, 'salaryRequests'), (snapshot) => {
        allRequests = {};
        snapshot.forEach(doc => {
            const data = doc.data();
            if (data.status === 'pending' || data.status === 'paid') {
                const key = data.employeeId + '_' + data.weekKey;
                const next = { id: doc.id, ...data };
                const prev = allRequests[key];
                if (!prev) {
                    allRequests[key] = next;
                    return;
                }
                // ★ Если за одну неделю есть несколько запросов:
                //   1) выплаченный (paid) важнее повторного pending-запроса
                //      (сотрудник мог снова нажать «Запросить ЗП» уже после выплаты);
                //   2) иначе берём более поздний.
                const prevPaid = prev.status === 'paid';
                const nextPaid = next.status === 'paid';
                if (prevPaid !== nextPaid) {
                    if (nextPaid) allRequests[key] = next;
                    return;
                }
                const prevTs = String(prev.paidAt || prev.createdAt || '');
                const nextTs = String(next.paidAt || next.createdAt || '');
                if (nextTs >= prevTs) allRequests[key] = next;
            }
        });
        window.__allRequests = allRequests;
        refreshAdminNotifications();
        scheduleRender();
    }, () => showNotification('❌ Ошибка загрузки запросов', true));

        // ★ СЛУШАТЕЛЬ ЗАПРОСОВ НА АВАНС (Pending)
        onSnapshot(collection(db, 'salaryAdvanceRequests'), (snapshot) => {
            allAdvanceRequests = {};
            snapshot.forEach(doc => {
                const data = doc.data();
                if (data.status === 'pending') {
                    allAdvanceRequests[data.employeeId] = { id: doc.id, ...data };
                }
            });
            scheduleRender();
        }, () => showNotification('❌ Ошибка загрузки запросов авансов', true));
    
        // ★ СЛУШАТЕЛЬ ВЫДАННЫХ АВАНСОВ (Активные)
        onSnapshot(collection(db, 'salaryAdvances'), (snapshot) => {
            allAdvances = {};
            snapshot.forEach(doc => {
                const data = doc.data();
                if (data.status === 'active') {
                    if (!allAdvances[data.employeeId]) allAdvances[data.employeeId] = { total: 0, list: [] };
                    const rem = data.remainingAmount !== undefined ? data.remainingAmount : data.amount;
                    // ★ защита от конкатенации строк: "5000" + "3000" дало бы "50003000"
                    allAdvances[data.employeeId].total += Number(rem) || 0;
                    allAdvances[data.employeeId].list.push({ id: doc.id, ...data });
                }
            });
            scheduleRender();
        }, () => showNotification('❌ Ошибка загрузки авансов', true));

    onSnapshot(collection(db, 'employeeSchedule'), (snapshot) => {
        allSchedules = {};
        snapshot.forEach(doc => {
            const data = doc.data();
            const key = data.employeeId + '_' + data.weekKey;
            allSchedules[key] = { id: doc.id, ...data };
        });
        window.__allSchedules = allSchedules;
        scheduleRender();
    }, () => showNotification('❌ Ошибка загрузки расписания', true));

    // ★ Дополнительные вычеты / надбавки / ретушь по неделям
    onSnapshot(collection(db, 'salaryAdjustments'), (snapshot) => {
        allAdjustments = {};
        snapshot.forEach(doc => {
            const data = doc.data();
            const key = data.employeeId + '_' + data.weekKey;
            allAdjustments[key] = { id: doc.id, ...data };
        });
        window.__allAdjustments = allAdjustments;
        scheduleRender();
    }, () => showNotification('❌ Ошибка загрузки вычетов и надбавок', true));
}

function scheduleRender() {
    clearTimeout(renderTimeout);
    renderTimeout = setTimeout(() => {
        if (isRendering || isSaving) return;
        renderAll();
    }, 100);
}

function renderAll() {
    if (isRendering || isSaving) return;
    isRendering = true;
    try {
        if (allEmployees.length === 0) {
            const attContainer = document.getElementById('attendanceContent');
            if (attContainer) attContainer.innerHTML = `<div class="loading">⏳ Загрузка...</div>`;
            return;
        }
        renderSalary();
        renderRequestsBanner();
        if (activeTab === 'attendance' && Object.keys(allAttendance).length > 0) renderAttendance();
        if (scheduleTableReady) renderSchedule();
    } catch (e) {
        console.error(e);
    } finally {
        isRendering = false;
    }
}

// ============================================
// НАСТРОЙКИ
// ============================================
function getEmployeeSettings(employeeId) {
    const s = allSettings[employeeId];
    const defaultDeductRate = DEDUCTION_EMPLOYEES.includes(employeeId)
        ? Math.round(DEDUCTION_RATE * 100)
        : 0;

    if (s) {
        return {
            payType: s.payType || 'daily',
            hourlyRate: s.hourlyRate || 0,
            rDay: s.rDay || 3000,
            rExtra: s.rExtra || 3500,
            rOt1: s.rOt1 || 400,
            rOt2: s.rOt2 || 800,
            otLimit: s.otLimit || 5,
            hpd: s.hpd || 8,
            sundayBonusEnabled: s.sundayBonusEnabled === true,
            sundayBonusAmount: s.sundayBonusAmount || 1000,
            role: s.role || '',
            deductRate: s.deductRate !== undefined && s.deductRate !== null && s.deductRate !== ''
                ? Number(s.deductRate)
                : defaultDeductRate,
            deductionDisabled: s.deductionDisabled === true
        };
    }
    return { 
        payType: 'daily', hourlyRate: 0,
        rDay: 3000, rExtra: 3500, rOt1: 400, rOt2: 800, otLimit: 5, hpd: 8,
        sundayBonusEnabled: false,
        sundayBonusAmount: 1000,
        role: '',
        deductRate: defaultDeductRate,
        deductionDisabled: false
    };
}

/** Дополнительные начисления/удержания за неделю */
function getWeekAdjustments(employeeId, weekKey) {
    return normalizeAdjustments(allAdjustments[employeeId + '_' + weekKey] || {});
}

/**
 * Единый расчёт для дашборда:
 * оклад + надбавки/премии + ретушь − процент вычета − ручные вычеты − аванс.
 */
function calculatePayroll({ employeeId, settings, stats, weekKey, activeAdvance = 0, useAdvance = true }) {
    const adjustments = getAdjustmentTotals(getWeekAdjustments(employeeId, weekKey));
    const grossTotal = Number(stats?.total || 0) + adjustments.additionsTotal;
    const dedRate = getDeductionRate(employeeId, settings);
    const hasDed = dedRate > 0;
    // ★ Ретушь (макеты) и надбавки администратора не облагаются вычетом — исключаем их из базы.
    const deductionBase = getDeductionBase(grossTotal, adjustments.retouchAmount, adjustments.bonusesTotal);
    const percentDeduction = hasDed ? deductionBase * dedRate : 0;
    const afterPercent = grossTotal - percentDeduction;
    const netBeforeAdvance = Math.max(0, afterPercent - adjustments.deductionsTotal);
    const netValue = Math.max(0, netBeforeAdvance - (useAdvance ? (Number(activeAdvance) || 0) : 0));

    return {
        adjustments,
        grossTotal,
        dedRate,
        dedRatePercent: Math.round(dedRate * 10000) / 100,
        hasDed,
        percentDeduction,
        afterPercent,
        netBeforeAdvance,
        netValue
    };
}

/** Строки расшифровки надбавок/вычетов для модалок админа */
function payrollBreakdownHtml(payroll, employeeRole = '') {
    if (!payroll) return '';
    const adj = payroll.adjustments;
    const isPrinter = canReportLayouts(employeeRole);
    const lines = [];

    adj.bonuses.filter(line => line.amount > 0).forEach(line => {
        lines.push(`<div style="display:flex; justify-content:space-between; gap:10px; color:var(--amber2); font-size:.8rem; padding:3px 0;">
            <span>🌟 ${escapeHtml(line.label || 'Надбавка')}</span>
            <b style="white-space:nowrap;">+${Math.round(line.amount).toLocaleString()} ₽</b>
        </div>`);
    });

    if (adj.retouchAmount > 0) {
        lines.push(`<div style="display:flex; justify-content:space-between; gap:10px; color:var(--amber2); font-size:.8rem; padding:3px 0;">
            <span>${isPrinter ? '🖨 Макеты (печать)' : '🖌 Ретушь'} (${adj.retouch.count} × ${adj.retouch.rate.toLocaleString()} ₽)</span>
            <b style="white-space:nowrap;">+${Math.round(adj.retouchAmount).toLocaleString()} ₽</b>
        </div>`);
    }

    adj.deductions.filter(line => line.amount > 0).forEach(line => {
        lines.push(`<div style="display:flex; justify-content:space-between; gap:10px; color:var(--red); font-size:.8rem; padding:3px 0;">
            <span>➖ ${escapeHtml(line.label || 'Вычет')}</span>
            <b style="white-space:nowrap;">−${Math.round(line.amount).toLocaleString()} ₽</b>
        </div>`);
    });

    if (payroll.percentDeduction > 0) {
        lines.push(`<div style="display:flex; justify-content:space-between; gap:10px; color:var(--teal); font-size:.8rem; padding:3px 0;">
            <span>💰 Вычет ${payroll.dedRatePercent}%</span>
            <b style="white-space:nowrap;">−${Math.round(payroll.percentDeduction).toLocaleString()} ₽</b>
        </div>`);
    }

    return lines.length
        ? `<div style="background:rgba(255,255,255,.03); border:1px solid var(--line); border-radius:8px; padding:10px 12px; margin-bottom:12px;">${lines.join('')}</div>`
        : '';
}

// ============================================
// ДАТЫ (UTC)
// ============================================
function getWeekKeyUTC(date) {
    const d = new Date(date);
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    const y = d.getUTCFullYear();
    const week = Math.ceil(((d - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7);
    return `${y}-W${String(week).padStart(2, '0')}`;
}

function getWeekDatesUTC(offset) {
    const today = new Date();
    const utcToday = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    const dayOfWeek = new Date(utcToday).getUTCDay();
    const daysToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const mondayUTC = new Date(utcToday - daysToMonday * 86400000 + offset * 7 * 86400000);
    const dates = [];
    for (let i = 0; i < 7; i++) {
        const d = new Date(mondayUTC);
        d.setUTCDate(d.getUTCDate() + i);
        dates.push(d);
    }
    return dates;
}

function getWeekRange(offset) {
    const dates = getWeekDatesUTC(offset);
    return { start: dates[0], end: dates[6], weekKey: getWeekKeyUTC(dates[0]), dates };
}

/** Даты (Пн–Вс) для конкретного ключа недели вида 2026-W51 */
function getWeekDatesFromWeekKey(weekKey) {
    const m = /^(\d{4})-W(\d{2})$/.exec(String(weekKey || ''));
    if (!m) return getWeekDatesUTC(currentSalaryWeek);
    const year = Number(m[1]);
    const week = Number(m[2]);
    const jan4 = new Date(Date.UTC(year, 0, 4));
    const jan4Day = jan4.getUTCDay() || 7;
    const week1Monday = new Date(jan4.getTime() - (jan4Day - 1) * 86400000);
    const monday = new Date(week1Monday.getTime() + (week - 1) * 7 * 86400000);
    const dates = [];
    for (let i = 0; i < 7; i++) {
        const d = new Date(monday);
        d.setUTCDate(d.getUTCDate() + i);
        dates.push(d);
    }
    return dates;
}

function formatDateShort(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function formatDateDisplay(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function formatTime(date) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}
function getDayNameFromIndex(index) {
    return ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'][index] || '?';
}
function getDayName(dateStr) {
    const d = new Date(dateStr + 'T00:00:00Z');
    const index = d.getUTCDay() === 0 ? 6 : d.getUTCDay() - 1;
    return getDayNameFromIndex(index);
}
function getDayMonth(dateStr) {
    const d = new Date(dateStr + 'T00:00:00Z');
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function isToday(dateStr) {
    return dateStr === new Date().toISOString().slice(0, 10);
}
function isPastDate(dateStr) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const d = new Date(dateStr + 'T00:00:00Z');
    return d < today;
}
function getUTCDateStr(date) {
    return new Date(date).toISOString().slice(0, 10);
}
function timeToMinutes(t) {
    if (!t) return 0;
    const p = t.split(':');
    return parseInt(p[0]) * 60 + parseInt(p[1]);
}

// ============================================
// ★ ГЛАВНАЯ ФУНКЦИЯ: смешивание данных по дням
// ============================================
function getWeekDataForEmployee(employeeId, weekKey, weekDates) {
    const dbWeek = allWeeks[employeeId + '_' + weekKey];

    const adminEditedDays = dbWeek?.adminEditedDays || null;
    const adminHours = dbWeek?.hours || null;
    const adminWorkStart = dbWeek?.workStart || null;
    const adminWorkEnd = dbWeek?.workEnd || null;

    const workDays = [false, false, false, false, false, false, false];
    const hours = [0, 0, 0, 0, 0, 0, 0];
    const workStart = ['', '', '', '', '', '', ''];
    const workEnd = ['', '', '', '', '', '', ''];
    const daySource = ['empty', 'empty', 'empty', 'empty', 'empty', 'empty', 'empty'];

    let anyData = false;

    weekDates.forEach((dateObj, i) => {
        const dateStr = dateObj.toISOString().slice(0, 10);
        const key = employeeId + '_' + dateStr;
        const logs = allAttendance[key] || [];

        if (adminEditedDays && adminEditedDays[i] === true) {
            const h = Number(adminHours?.[i]) || 0;
            workDays[i] = h > 0 ? true : false;
            hours[i] = h;
            workStart[i] = adminWorkStart?.[i] || '';
            workEnd[i] = adminWorkEnd?.[i] || '';
            daySource[i] = 'admin';
            anyData = true;
            return;
        }

        if (logs.length > 0) {
            const dayInfo = calculateDayHoursFromLogs(logs);
            const h = dayInfo.totalHoursDecimal || 0;
            workDays[i] = h > 0;
            hours[i] = h;
            daySource[i] = 'attendance';
            anyData = true;

            const sorted = [...logs].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
            const firstIn = sorted.find(l => l.type === 'in');
            const lastOut = [...sorted].reverse().find(l => l.type === 'out');
            if (firstIn) workStart[i] = new Date(firstIn.timestamp).toTimeString().slice(0, 5);
            if (lastOut && firstIn && lastOut.timestamp > firstIn.timestamp) {
                workEnd[i] = new Date(lastOut.timestamp).toTimeString().slice(0, 5);
            } else if (firstIn) {
                workEnd[i] = new Date().toTimeString().slice(0, 5);
            }
        }
    });

    let source = 'empty';
    if (daySource.includes('admin')) source = 'mixed-or-admin';
    else if (daySource.includes('attendance')) source = 'attendance';

    return { workDays, hours, workStart, workEnd, daySource, source, anyData };
}

// ============================================
// РЕНДЕР ЗАРПЛАТЫ (с колонкой Статус и −20%)
// ============================================
function renderSalary() {
    const wrap = document.getElementById('salaryTableWrap');
    const label = document.getElementById('salaryWeekLabel');
    if (!wrap) return;

    const { start, end, weekKey, dates } = getWeekRange(currentSalaryWeek);
    if (label) label.textContent = `${formatDateShort(start)} – ${formatDateShort(end)} (${weekKey})`;

    const rows = [];
    let totalPay = 0, totalCount = 0, totalNet = 0, totalDeduction = 0, totalAdvSum = 0;

    for (const emp of allEmployees) {
        const requestData = allRequests[emp.id + '_' + weekKey] || null; 
        const hasRequest = requestData !== null;
        const weekData = getWeekDataForEmployee(emp.id, weekKey, dates);
        const weekAdjustments = getAdjustmentTotals(getWeekAdjustments(emp.id, weekKey));
        
        // Авансы
        const activeAdv = allAdvances[emp.id]?.total || 0;
        const advReq = allAdvanceRequests[emp.id] || null;
        totalAdvSum += activeAdv;

        if (!weekData.anyData && !hasRequest && !weekAdjustments.hasAny) {
            rows.push({ emp, weekData, hasRequest: false, requestData: null, noData: true, activeAdv, advReq });
            continue;
        }

        if (!weekData.anyData && hasRequest) {
            const settings0 = getEmployeeSettings(emp.id);
            const baseStored = Number(requestData.baseTotal ?? requestData.total) || 0;
            const gross0 = baseStored + weekAdjustments.additionsTotal;
            const dedRate0 = getDeductionRate(emp.id, settings0);
            const percentDed0 = dedRate0 > 0
                ? getDeductionBase(gross0, weekAdjustments.retouchAmount, weekAdjustments.bonusesTotal) * dedRate0
                : 0;
            const net0 = Math.max(0, gross0 - percentDed0 - weekAdjustments.deductionsTotal - (useAdvanceInAdminCalc ? activeAdv : 0));

            rows.push({
                emp, weekData, hasRequest: true, requestData, noData: false,
                stats: { days: requestData.days || 0, totalHours: requestData.totalHours || 0, ot: 0, total: baseStored },
                hasDed: dedRate0 > 0, netValue: net0, grossTotal: gross0,
                adjustments: weekAdjustments, activeAdv, advReq, sourceLabel: ''
            });
            totalCount++; totalPay += gross0; totalNet += net0;
            if (dedRate0 > 0) totalDeduction += percentDed0;
            continue;
        }

        const settings = getEmployeeSettings(emp.id);
        const stats = calculateWeekPay(weekData, settings);
        const payroll = calculatePayroll({
            employeeId: emp.id,
            settings,
            stats,
            weekKey,
            activeAdvance: activeAdv,
            useAdvance: useAdvanceInAdminCalc
        });

        totalPay += payroll.grossTotal;
        totalNet += payroll.netValue;
        totalDeduction += payroll.percentDeduction;
        totalCount++;

        let sourceLabel = '';
        if (weekData.daySource.includes('admin') && weekData.daySource.includes('attendance')) sourceLabel = ' 🔒📌';
        else if (weekData.daySource.includes('admin')) sourceLabel = ' 🔒';
        else if (weekData.daySource.includes('attendance')) sourceLabel = ' 📌';

        rows.push({
            emp, weekData, hasRequest, requestData, noData: false, stats, sourceLabel,
            hasDed: payroll.hasDed, netValue: payroll.netValue, grossTotal: payroll.grossTotal,
            adjustments: payroll.adjustments, activeAdv, advReq
        });
    }

    // ===== Таблица =====
    let tableHTML = `<table style="table-layout:fixed; min-width: 1050px; width: 100%;">
                <colgroup>
            <col style="width: 160px;"><col style="width: 60px;"><col style="width: 70px;">
            <col style="width: 80px;"><col style="width: 120px;"><col style="width: 120px;">
            <col style="width: 120px;"><col style="width: 100px;"><col style="width: 140px;">
        </colgroup>
                        <thead><tr>
            <th class="col-employee">Сотрудник</th>
            <th style="text-align:center;">Дней</th>
            <th style="text-align:center;">Часов</th>
            <th style="text-align:center;">Перераб.</th>
            <th style="text-align:right;">Начислено</th>
            <th style="text-align:center;">
                Аванс<br>
                <label style="font-size:0.65rem; font-weight:normal; cursor:pointer; display:inline-flex; align-items:center; gap:4px; margin-top:4px; color:var(--txt); opacity:0.9;" title="Учитывать аванс при расчете К выплате">
                    <input type="checkbox" ${useAdvanceInAdminCalc ? 'checked' : ''} onchange="window.toggleAdminAdvance(this.checked)" style="cursor:pointer; transform:scale(1.2);">
                    вычитать
                </label>
            </th>
            <th style="text-align:right;">К выплате</th>
            <th style="text-align:center;">Статус</th>
            <th style="text-align:center;">Действия</th>
        </tr></thead><tbody>`;
    for (const row of rows) {
        const { emp, hasRequest, requestData, noData, stats, sourceLabel, hasDed, netValue, grossTotal, adjustments, activeAdv, advReq } = row;

        if (noData) {
            // ★ Даже если сотрудник не работал на этой неделе, настройки и страница сотрудника должны быть доступны
            tableHTML += `<tr>
                <td class="col-employee">${emp.name || 'Без имени'}</td>
                <td colspan="7" style="text-align:center;color:var(--mut);font-size:.8rem;">Нет данных</td>
                <td style="text-align:center;white-space:nowrap;">
                    <button class="btn-sm ghost" onclick="window.showEmployeeSettings('${emp.id}')" title="Настройки и вычеты">⚙️</button>
                    <button class="btn-sm ghost" onclick="window.openAsEmployee('${emp.id}')" title="Открыть страницу сотрудника" style="padding: 4px 8px;">👁️</button>
                </td>
            </tr>`;
            continue;
        }

        const isPaid = hasRequest && requestData.status === 'paid';
        const rowStyle = hasRequest ? (isPaid ? 'background:rgba(255,255,255,.02);' : 'background:rgba(62,207,168,.08); border-left:4px solid var(--teal);') : '';
        const payStyle = isPaid ? 'text-decoration:line-through; opacity:0.5;' : 'color:var(--amber);';

                let advCell = `<span style="color:var(--mut);">—</span>`;
        if (activeAdv > 0) {
            // ★ Если чекбокс снят, делаем текст серым и зачеркнутым
            const advStyle = useAdvanceInAdminCalc 
                ? 'color:var(--red); font-weight:700;' 
                : 'color:var(--mut); text-decoration:line-through; font-weight:400;';
            advCell = `<span style="${advStyle} white-space:nowrap; cursor:help;" title="Остаток аванса">${activeAdv.toLocaleString()} ₽</span>`;
        }
        
        if (advReq) {
            advCell += `<button class="btn-sm teal" onclick="window.showAdvanceDetails('${advReq.id}')" 
                                style="padding:4px 8px; font-weight:bold; animation: requestPulse 1.5s infinite; font-size:0.65rem; margin-left:4px;">
                                💰 +АВАНС</button>`;
        }

        // ★ Если выплачено, берем фактическую сумму из базы (paidAmount), иначе — расчетную
        const displayNet = isPaid ? (requestData.paidAmount || netValue) : netValue;
        
        const netCell = isPaid
        ? `<span style="font-weight:700; color:var(--mut); text-decoration:line-through; white-space:nowrap;" title="Фактически выплачено">
                ${Math.round(displayNet).toLocaleString()} ₽
           </span>`
        : `<span style="font-weight:700; color:var(--teal); white-space:nowrap;">
                ${Math.round(displayNet).toLocaleString()} ₽
           </span>`;

        let statusBadge = '<span style="color:var(--mut); font-size:.8rem;">—</span>';
        if (hasRequest) {
            if (isPaid) statusBadge = `<span style="background:rgba(62,207,168,.15); color:var(--teal); padding:4px 10px; border-radius:99px; font-size:.75rem; font-weight:bold;">✅ Оплачено</span>`;
            else statusBadge = `<span style="background:rgba(255,181,46,.15); color:var(--amber2); padding:4px 10px; border-radius:99px; font-size:.75rem; font-weight:bold;">⏳ Ожидает</span>`;
        }

        let actionButtons = '';
        // ★ Новая кнопка "Глазик" для перехода на страницу сотрудника
        const eyeBtn = `<button class="btn-sm ghost" onclick="window.openAsEmployee('${emp.id}')" title="Открыть страницу сотрудника" style="padding: 4px 8px;">👁️</button>`;

        if (hasRequest && !isPaid) {
            // ★ Возвращаем доступ к настройкам, даже если запрос ожидает
            actionButtons = `<button class="btn-sm teal" onclick="window.showRequestDetails('${requestData.id}')" style="padding:6px 12px; font-weight:bold; animation: requestPulse 1.5s infinite;">💰 ЗП</button>
                             <button class="btn-sm ghost" onclick="window.showEmployeeSettings('${emp.id}')" title="Настройки">⚙️</button>
                             ${eyeBtn}`;
        } else if (!hasRequest && (stats.days > 0 || grossTotal > 0)) {
            // ★ Нет запроса, но есть рабочие дни или доп. начисления — даём кнопку "Выплатить"
            actionButtons = `<button class="btn-sm teal" onclick="window.manualPayout('${emp.id}', '${weekKey}', ${grossTotal}, ${stats.days}, ${stats.totalHours})" style="padding:6px 12px; font-weight:bold;">💸 Выплатить</button>
                             <button class="btn-sm ghost" onclick="window.showEmployeeSettings('${emp.id}')" title="Настройки и вычеты">⚙️</button>
                             ${eyeBtn}`;
        } else {
            actionButtons = `<button class="btn-sm ghost" onclick="window.showEmployeeSettings('${emp.id}')" title="Настройки и вычеты">⚙️</button>
                             <button class="btn-sm amber" onclick="window.viewWeekDetails('${emp.id}','${weekKey}')" title="Детали недели">📊</button>
                             ${eyeBtn}`;
        }

        const adjustmentsBadge = adjustments?.hasAny
            ? `<span title="Есть вычеты/надбавки/ретушь" style="margin-left:4px; cursor:help;">🧾</span>`
            : '';
        
        tableHTML += `<tr style="${rowStyle}">
            <td class="col-employee" title="${emp.name}">${hasRequest ? '💰 ' : ''}${emp.name}${sourceLabel}${adjustmentsBadge}</td>
            <td style="text-align:center;">${stats.days}</td>
            <td style="text-align:center;">${stats.totalHours.toFixed(1)}</td>
            <td style="text-align:center;">${stats.ot > 0 ? stats.ot.toFixed(1) + 'ч' : '—'}</td>
            <td style="text-align:right;font-weight:700;font-size:1.05rem;white-space:nowrap; ${payStyle}">
                ${isPaid 
                    ? `<span style="text-decoration:line-through; opacity:0.5;">${Math.round(Number(requestData.total ?? grossTotal)).toLocaleString()}</span>` 
                    : `<span style="color:var(--amber);">${Math.round(grossTotal).toLocaleString()}</span>`} ₽
            </td>
            <td style="text-align:center;">${advCell}</td>
            <td style="text-align:right; vertical-align: middle;">${netCell}</td>
            <td style="text-align:center;">${statusBadge}</td>
            <td style="text-align:center;white-space:nowrap;">${actionButtons}</td>
        </tr>`;
    }

        // ★ Считаем, сколько уже выплачено и сколько осталось

        let totalPaid = 0;
        let totalRemaining = 0;
        let totalRemainingGross = 0; // ★ остаток по полной ЗП (без вычета 20%)
        for (const row of rows) {
            if (row.noData) continue;
            const isPaid = row.hasRequest && row.requestData?.status === 'paid';
            
            // Полная ЗП этого сотрудника (оклад + надбавки + ретушь)
            const grossForRow = row.grossTotal || row.stats?.total || 0;
            
            if (isPaid) {
                // ★ историческая сумма из запроса — не пересчитывается при новых авансах
                totalPaid += Number(row.requestData?.paidAmount)
                          || Number(row.requestData?.netPay)
                          || Number(row.requestData?.finalPay)
                          || 0;
            } else {
                totalRemaining += row.netValue || 0;       // остаток "на руки" (после вычетов и авансов)
                totalRemainingGross += grossForRow;        // ★ остаток по полной ЗП
            }
        }
    
 
    // ★ Итоги: полная ЗП (остаток) + ЗП к выплате (остаток)
    tableHTML += `<tr style="border-top:2px solid var(--amber);">
        <td><b style="color:var(--amber);">📊 ИТОГО</b></td>
        <td colspan="3" style="text-align:center;font-size:.8rem;color:var(--mut);">${totalCount} сотрудников</td>
        <td style="text-align:right;white-space:nowrap;">
            <div style="font-weight:700;color:var(--amber);font-size:1rem;">
                ${Math.round(totalRemainingGross).toLocaleString()} ₽
            </div>
            <div style="font-size:.62rem;color:var(--mut);font-weight:400;margin-top:2px;">Начислено (остаток)</div>
        </td>
        <td style="text-align:center;font-weight:700;color:var(--red);font-size:1.1rem;white-space:nowrap;">${totalAdvSum.toLocaleString()} ₽</td>
        <td style="text-align:right;white-space:nowrap;">
            <div style="font-weight:700;color:var(--teal);font-size:1rem;">
                ${Math.round(totalRemaining).toLocaleString()} ₽
            </div>
            <div style="font-size:.62rem;color:var(--teal);font-weight:400;margin-top:2px;">К выплате (остаток)</div>
        </td>
        <td colspan="2" style="text-align:center;font-size:.7rem;color:var(--mut);white-space:nowrap;line-height:1.6;">
            ✅ Оплачено: <b style="color:var(--teal);">${Math.round(totalPaid).toLocaleString()} ₽</b><br>
            ⏳ Осталось: <b style="color:var(--amber);">${Math.round(totalRemaining).toLocaleString()} ₽</b>
        </td>
    </tr></tbody></table>`;

    wrap.innerHTML = tableHTML;
}

// ============================================
// РЕНДЕР ПОСЕЩАЕМОСТИ
// ============================================
// ★ Состояние вида (запоминается в localStorage)
let attViewMode = localStorage.getItem('att_view_mode') || 'day';

window.setAttViewMode = function(mode) {
    attViewMode = mode;
    localStorage.setItem('att_view_mode', mode);
    renderAttendance();
    renderAttendanceViewControl();
    // Сохраняем выбор в БД, чтобы он действовал во всех браузерах
    setDoc(doc(db, 'settings', 'bitrix24'), { attendanceViewMode: mode }, { merge: true })
        .catch((error) => {
            console.error('Ошибка сохранения вида посещаемости в БД:', error);
            showNotification('❌ Не удалось сохранить вид посещаемости в БД: ' + (error?.message || error), true);
        });
};

function renderAttendance() {
    const container = document.getElementById('attendanceContent');
    const label = document.getElementById('attWeekLabel');
    if (!container) return;

    const { start, end, weekKey, dates } = getWeekRange(currentAttWeek);
    if (label) label.textContent = `${formatDateShort(start)} – ${formatDateShort(end)} (${weekKey})`;

    const weekDates = dates.map(d => d.toISOString().slice(0, 10));
    const allDayData = [];

    // 1. Собираем данные (как и раньше)
    for (const emp of allEmployees) {
        for (let i = 0; i < 7; i++) {
            const dateStr = weekDates[i];
            const key = emp.id + '_' + dateStr;
            const logs = allAttendance[key] || [];
            
            const dateObj = new Date(dateStr + 'T00:00:00Z');
            const dayWeekKey = getWeekKeyUTC(dateObj);
            const weekData = allWeeks[emp.id + '_' + dayWeekKey];
            const dayIndex = dateObj.getUTCDay() === 0 ? 6 : dateObj.getUTCDay() - 1;
            
            let plannedHours = 0;
            let isWorkDay = false;
            const adminEdited = weekData?.adminEditedDays?.[dayIndex] === true;
            
            if (adminEdited) {
                plannedHours = weekData?.hours?.[dayIndex] || 0;
                isWorkDay = weekData?.workDays?.[dayIndex] || false;
            }
            
            const dayInfo = logs.length > 0 ? calculateDayHoursFromLogs(logs) : null;
            
            allDayData.push({
                employeeId: emp.id,
                employeeName: emp.name || 'Без имени',
                date: dateStr,
                dayIndex,
                logs, hasLogs: logs.length > 0,
                dayInfo, plannedHours, isWorkDay,
                weekKey: dayWeekKey, adminEdited
            });
        }
    }

    // 2. Рендерим Табы
    let html = `
        <div class="att-view-tabs">
            <button class="${attViewMode === 'day' ? 'active' : ''}" onclick="window.setAttViewMode('day')">📅 По дням</button>
            <button class="${attViewMode === 'employee' ? 'active' : ''}" onclick="window.setAttViewMode('employee')">👥 По сотрудникам</button>
        </div>
    `;

    // 3. Рендерим контент в зависимости от режима
    if (attViewMode === 'day') {
        html += renderAttByDay(allDayData, weekDates);
    } else {
        html += renderAttByEmployee(allDayData, weekDates);
    }

    container.innerHTML = html;
}

// --- РЕНДЕР ПО ДНЯМ ---
function renderAttByDay(allDayData, weekDates) {
    const grouped = {};
    for (const data of allDayData) {
        if (!grouped[data.date]) grouped[data.date] = [];
        grouped[data.date].push(data);
    }

    const sortedDates = Object.keys(grouped).sort();
    let html = '<div class="attendance-grid">';

    for (const date of sortedDates) {
        const dayName = getDayName(date);
        const dayMonth = getDayMonth(date);
        const isTodayDate = isToday(date);
        const items = grouped[date];
        
        // Считаем сумму часов за день для шапки
        const totalHoursDay = items.reduce((sum, item) => {
            return sum + (item.hasLogs && item.dayInfo ? item.dayInfo.totalHoursDecimal : 0);
        }, 0);

        html += `<div class="attendance-day">
            <div class="day-header" style="${isTodayDate ? 'border-left: 4px solid var(--amber);' : ''}">
                <span>${dayName}, ${dayMonth} ${isTodayDate ? '⭐' : ''}</span>
                <span style="font-size:0.75rem; color:var(--mut); font-weight:normal;">
                    ${items.length} сотр. · ${totalHoursDay.toFixed(1)} ч
                </span>
            </div>`;

        for (const item of items) {
            let logsHtml = '';
            let segmentsHtml = '';
            
            if (item.hasLogs && item.dayInfo) {
                const sorted = [...item.logs].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
                // ... (фильтрация логов как было) ...
                const filtered = [];
                let lastType = null;
                for (const log of sorted) {
                    if (log.type !== lastType) {
                        filtered.push(log);
                        lastType = log.type;
                    }
                }
                if (filtered.length > 0 && filtered[0].type === 'out') filtered.shift();

                for (const log of filtered) {
                    const time = new Date(log.timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
                    const icon = log.type === 'in' ? '✅' : '🚪';
                    logsHtml += `<span class="time-badge ${log.type}" onclick="event.stopPropagation(); window.editAttendanceTime('${log.id}', '${log.timestamp}', '${log.date || ''}')">${icon} ${time}</span>`;
                }

                if (item.dayInfo.segments) {
                    segmentsHtml = item.dayInfo.segments.map((seg) => {
                        const startStr = formatTime(seg.start);
                        const endStr = seg.isOpen ? '...' : formatTime(seg.end);
                        const h = Math.floor(seg.minutes / 60);
                        const m = seg.minutes % 60;
                        return `<span class="segment">${startStr} → ${endStr} <span class="segment-time">${h}ч ${m}м</span></span>`;
                    }).join(' ');
                }
            }

            let totalDisplay = '—';
            let totalClass = 'empty';
            if (item.hasLogs && item.dayInfo) {
                totalDisplay = item.dayInfo.totalHours;
                totalClass = 'has-time';
            } else if (item.adminEdited && item.plannedHours > 0) {
                totalDisplay = `${item.plannedHours.toFixed(1)}ч (адм)`;
                totalClass = 'planned';
            }

            html += `
                <div class="attendance-row" onclick="this.classList.toggle('expanded')">
                    <div class="emp-name-col">${item.employeeName}</div>
                    <div class="time-group-col">
                        ${item.hasLogs ? logsHtml : '<span style="font-size:.7rem;color:var(--mut);">Нет отметок</span>'}
                    </div>
                    <div class="day-total-col ${totalClass}">${totalDisplay}</div>
                    <div class="actions-col">
                        <button class="btn-sm amber" onclick="event.stopPropagation(); window.editEmployeeDay('${item.employeeId}', '${item.date}', ${item.dayIndex})">✏️</button>
                        ${item.hasLogs ? `<button class="btn-sm red" onclick="event.stopPropagation(); window.deleteDayAttendance('${item.employeeId}', '${item.date}')">🗑️</button>` : ''}
                    </div>
                    ${segmentsHtml ? `<div class="segments-row">${segmentsHtml}</div>` : ''}
                </div>
            `;
        }
        html += `</div>`;
    }
    html += `</div>`;
    return html;
}

// --- РЕНДЕР ПО СОТРУДНИКАМ ---
function renderAttByEmployee(allDayData, weekDates) {
    const empMap = {};
    for (const emp of allEmployees) {
        empMap[emp.id] = { name: emp.name || 'Без имени', days: {} };
    }

    for (const item of allDayData) {
        empMap[item.employeeId].days[item.date] = item;
    }

    let html = '<div class="emp-att-grid">';
    const dayNames = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

    for (const empId in empMap) {
        const emp = empMap[empId];
        let weekTotal = 0;
        
        // Сначала считаем общую сумму часов за неделю
        for (const dateStr of weekDates) {
            const item = emp.days[dateStr];
            if (item && item.hasLogs && item.dayInfo) {
                weekTotal += item.dayInfo.totalHoursDecimal;
            } else if (item && item.adminEdited && item.plannedHours > 0) {
                weekTotal += item.plannedHours;
            }
        }

        html += `
            <div class="emp-att-card">
                <div class="emp-att-header">
                    <span>👤 ${emp.name}</span>
                    <span class="total">${weekTotal.toFixed(1)} ч</span>
                </div>
                <div class="emp-att-days">`;

        for (let i = 0; i < 7; i++) {
            const dateStr = weekDates[i];
            const item = emp.days[dateStr];
            const hasWork = item && (item.hasLogs || (item.adminEdited && item.plannedHours > 0));
            
            let hoursDisplay = '—';
            if (item && item.hasLogs && item.dayInfo) {
                hoursDisplay = item.dayInfo.totalHoursDecimal.toFixed(1);
            } else if (item && item.adminEdited && item.plannedHours > 0) {
                hoursDisplay = item.plannedHours.toFixed(1);
            }

            html += `
                <div class="emp-att-tile ${hasWork ? 'work' : 'empty'}" 
                     onclick="window.showAttDayModal('${empId}', '${dateStr}', ${i})">
                    <div class="d-name">${dayNames[i]}</div>
                    <div class="d-hours">${hoursDisplay}</div>
                </div>
            `;
        }

        html += `</div></div>`;
    }
    html += `</div>`;
    return html;
}

// --- МОДАЛКА ДЕТАЛЕЙ ДНЯ (Для режима "По сотрудникам") ---
window.showAttDayModal = function(empId, dateStr, dayIndex) {
    const emp = allEmployees.find(e => e.id === empId);
    if (!emp) return;
    
    // Находим данные этого дня
    const key = empId + '_' + dateStr;
    const logs = allAttendance[key] || [];
    const dayInfo = logs.length > 0 ? calculateDayHoursFromLogs(logs) : null;
    
    const modal = document.getElementById('modalOverlay');
    document.getElementById('modalTitle').textContent = `📅 ${emp.name}`;
    document.getElementById('modalSub').textContent = `${formatDateDisplay(new Date(dateStr + 'T00:00:00Z'))} (${getDayName(dateStr)})`;

    let logsHtml = '';
    if (dayInfo) {
        const sorted = [...logs].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        logsHtml = sorted.map(l => {
            const t = new Date(l.timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
            return `<span class="time-badge ${l.type}" style="margin:4px; padding:6px 12px; font-size:.9rem;">${l.type === 'in' ? '✅' : '🚪'} ${t}</span>`;
        }).join('');
    }

    document.getElementById('modalBody').innerHTML = `
        <div style="text-align:center; padding:20px 0;">
            ${logsHtml || '<span style="color:var(--mut);">Нет отметок</span>'}
        </div>
        ${dayInfo ? `<div style="text-align:center; font-size:1.5rem; font-weight:bold; color:var(--teal); margin-bottom:20px;">⏱ ${dayInfo.totalHours}</div>` : ''}
    `;

    document.getElementById('modalActions').innerHTML = `
        <button class="btn btn-amber" id="openEditDayBtn">✏️ Редактировать</button>
        <button class="btn btn-ghost" onclick="document.getElementById('modalOverlay').classList.remove('active')">Закрыть</button>
    `;
    
    modal.classList.add('active');
    
    document.getElementById('openEditDayBtn').onclick = () => {
        modal.classList.remove('active');
        window.editEmployeeDay(empId, dateStr, dayIndex);
    };
};

// ============================================
// ★ РЕНДЕР РАСПИСАНИЯ
// ============================================
function renderSchedule() {
    const wrap = document.getElementById('scheduleTableWrap');
    const label = document.getElementById('schedWeekLabel');
    if (!wrap) return;

    const dates = getWeekDatesUTC(currentScheduleWeek);
    const weekKey = getWeekKeyUTC(dates[0]);
    if (label) {
        label.textContent = `${formatDateDisplay(dates[0])} – ${formatDateDisplay(dates[6])} (${weekKey})`;
    }

    const today = new Date();
    const todayWeekKey = getWeekKeyUTC(today);
    const todayStr = today.toISOString().slice(0, 10);

    let todayWorkCount = 0;
    let todayTotal = allEmployees.length;
    for (const emp of allEmployees) {
        const scheduleKey = emp.id + '_' + todayWeekKey;
        const schedule = allSchedules[scheduleKey];
        const todayDayIndex = (() => {
            const d = new Date(todayStr + 'T00:00:00Z');
            return d.getUTCDay() === 0 ? 6 : d.getUTCDay() - 1;
        })();
        if (schedule && schedule.days && schedule.days[todayDayIndex] === 'work') {
            todayWorkCount++;
        }
    }
    const summaryEl = document.getElementById('schedSummaryText');
    if (summaryEl) {
        if (currentScheduleWeek === 0) {
            summaryEl.textContent = `Сегодня: ${todayWorkCount} из ${todayTotal}`;
        } else {
            summaryEl.textContent = `Неделя ${weekKey}`;
        }
    }

    let html = `<table class="schedule-table">
        <thead>
            <tr>
                <th>Сотрудник</th>
                ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((d, i) => {
                    const isWeekend = i >= 5;
                    const isTodayCol = isToday(getUTCDateStr(dates[i]));
                    return `<th class="${isWeekend ? 'weekend' : ''} ${isTodayCol ? 'today' : ''}">${d}</th>`;
                }).join('')}
            </tr>
        </thead>
        <tbody>`;

    for (const emp of allEmployees) {
        html += `<tr>`;
        html += `<td title="${emp.name || 'Без имени'}" onclick="window.openAsEmployee('${emp.id}')">👤 ${emp.name || 'Без имени'}</td>`;

        for (let i = 0; i < 7; i++) {
            const dateObj = dates[i];
            const dateStr = getUTCDateStr(dateObj);
            const dayIndex = i;
            const isPast = isPastDate(dateStr);
            const isTodayDay = dateStr === todayStr;

            let status = 'empty';
            let editable = false;

            if (isPast) {
                const attKey = emp.id + '_' + dateStr;
                const attLogs = allAttendance[attKey] || [];
                const hasAtt = attLogs.length > 0;
                status = hasAtt ? 'past-work' : 'past-off';
                editable = false;
            } else {
                const scheduleKey = emp.id + '_' + weekKey;
                const schedule = allSchedules[scheduleKey];
                if (schedule && schedule.days && schedule.days[dayIndex]) {
                    status = schedule.days[dayIndex];
                }
                editable = true;
            }

            let symbol = '⚪';
            if (status === 'work' || status === 'past-work') symbol = '🟢';
            else if (status === 'off' || status === 'past-off') symbol = '🔴';

            const cls = `${status} ${editable ? 'editable' : 'locked'}`;
            const onclick = editable
                ? `onclick="window.openAdminDayPicker(event, this)"`
                : '';

            html += `<td>
                <div class="schedule-day ${cls}" 
                     data-employee="${emp.id}" 
                     data-date="${dateStr}"
                     data-day="${dayIndex}"
                     data-week="${weekKey}"
                     data-editable="${editable}"
                     ${onclick}>
                    ${symbol}
                </div>
            </td>`;
        }

        html += `</tr>`;
    }

    html += `</tbody></table>`;
    wrap.innerHTML = html;
}

// ============================================
// ★ СОХРАНЕНИЕ СТАТУСА ДНЯ (для админа)
// ============================================
async function saveDayStatusAdmin(employeeId, weekKey, dayIndex, status) {
    try {
        const docId = `${employeeId}_${weekKey}`;
        const docRef = doc(db, 'employeeSchedule', docId);

        const existing = await getDoc(docRef);
        let days = existing.exists() ? (existing.data().days || {}) : {};

        if (status === 'empty') {
            days[dayIndex] = null;
        } else {
            days[dayIndex] = status;
        }

        await setDoc(docRef, {
            employeeId,
            employeeName: allEmployees.find(e => e.id === employeeId)?.name || '',
            weekKey,
            days,
            updatedAt: new Date().toISOString()
        }, { merge: true });

        console.log(`✅ Расписание сохранено: ${employeeId} ${weekKey} день ${dayIndex} = ${status}`);
    } catch (e) {
        console.error('Ошибка сохранения расписания:', e);
        showNotification('❌ Не удалось сохранить. Попробуйте снова.', true);
    }
}

// ============================================
// ★ МИНИ-МЕНЮ ВЫБОРА ДНЯ
// ============================================
let currentPicker = null;

window.openAdminDayPicker = function(event, el) {
    event.stopPropagation();

    if (currentPicker) {
        currentPicker.remove();
        currentPicker = null;
    }

    const employeeId = el.dataset.employee;
    const dayIndex = parseInt(el.dataset.day);
    const weekKey = el.dataset.week;

    const picker = document.createElement('div');
    picker.className = 'day-picker';
    picker.innerHTML = `
        <button class="work" data-status="work">🟢 Рабочий</button>
        <button class="off" data-status="off">🔴 Выходной</button>
        <button data-status="empty">⚪ Сбросить</button>
    `;
    document.body.appendChild(picker);

    const rect = el.getBoundingClientRect();
    const pickerRect = picker.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - pickerRect.width / 2;
    let top = rect.bottom + 8;

    if (left < 8) left = 8;
    if (left + pickerRect.width > window.innerWidth - 8) {
        left = window.innerWidth - pickerRect.width - 8;
    }
    if (top + pickerRect.height > window.innerHeight - 8) {
        top = rect.top - pickerRect.height - 8;
    }

    picker.style.left = left + 'px';
    picker.style.top = top + 'px';

    currentPicker = picker;

    picker.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', async () => {
            const newStatus = btn.dataset.status;
            await saveDayStatusAdmin(employeeId, weekKey, dayIndex, newStatus);
            picker.remove();
            currentPicker = null;
            renderSchedule();
        });
    });

    setTimeout(() => {
        document.addEventListener('click', function closePicker(e) {
            if (currentPicker && !currentPicker.contains(e.target)) {
                currentPicker.remove();
                currentPicker = null;
                document.removeEventListener('click', closePicker);
            }
        });
    }, 0);
};

// ============================================
// ★ ОТКРЫТЬ КАК СОТРУДНИК
// ============================================
window.openAsEmployee = function(employeeId) {
    if (!employeeId) return;
    const url = `employee-view.html?id=${encodeURIComponent(employeeId)}&admin=1`;
    location.href = url;
};

// ============================================
// НАВИГАЦИЯ
// ============================================
document.getElementById('salaryWeekPrev')?.addEventListener('click', () => { currentSalaryWeek--; renderSalary(); });
document.getElementById('salaryWeekNext')?.addEventListener('click', () => { currentSalaryWeek++; renderSalary(); });
document.getElementById('refreshSalaryBtn')?.addEventListener('click', renderSalary);

document.getElementById('attWeekPrev')?.addEventListener('click', () => { currentAttWeek--; renderAttendance(); });
document.getElementById('attWeekNext')?.addEventListener('click', () => { currentAttWeek++; renderAttendance(); });
document.getElementById('attWeekToday')?.addEventListener('click', () => { currentAttWeek = 0; renderAttendance(); });
document.getElementById('refreshAttBtn')?.addEventListener('click', renderAttendance);

document.getElementById('schedWeekPrev')?.addEventListener('click', () => { currentScheduleWeek--; renderSchedule(); });
document.getElementById('schedWeekNext')?.addEventListener('click', () => { currentScheduleWeek++; renderSchedule(); });
document.getElementById('schedWeekToday')?.addEventListener('click', () => { currentScheduleWeek = 0; renderSchedule(); });

// ============================================
// ★ РЕДАКТОР ВЫЧЕТОВ / НАДБАВОК / РЕТУШИ
// ============================================
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// ★ Надбавка «6% САМОЗАНЯТОСТЬ» (кнопка в модалке оплаты ЗП)
const SELF_EMPLOYMENT_RATE = 0.06;
const SELF_EMPLOYMENT_LABEL = '6% САМОЗАНЯТОСТЬ';

function normalizeBonusLabel(label) {
    return String(label || '').replace(/\s+/g, ' ').trim().toUpperCase();
}

function isSelfEmploymentBonus(line) {
    return normalizeBonusLabel(line?.label) === SELF_EMPLOYMENT_LABEL;
}

function adjustmentLineHtml(kind, line, options = {}) {
    const selfEmployment = options.selfEmployment === true;
    const isDraft = options.draft === true;
    const amount = Number(line?.amount) > 0 ? line.amount : '';
    const removeAttrs = isDraft ? ' style="visibility:hidden;" aria-hidden="true" tabindex="-1"' : '';
    return `<div class="adj-line${selfEmployment ? ' self-employed' : ''}${isDraft ? ' adj-line-draft' : ''}" data-kind="${kind}"${selfEmployment ? ' data-self-employment="1"' : ''}>
        <input type="text" class="adj-label" value="${escapeHtml(line?.label || '')}" placeholder="Название"${selfEmployment ? ' readonly' : ''} autocomplete="off" oninput="window.onAdjustmentLineInput(this)">
        <input type="number" class="adj-amount" value="${amount}" placeholder="Сумма" min="0" step="50"${selfEmployment ? ' readonly' : ''} inputmode="decimal" oninput="window.onAdjustmentLineInput(this)">
        <span class="adj-currency">₽</span>
        <button type="button" class="adj-remove" onclick="window.removeAdjustmentLine(this)" title="Удалить строку" aria-label="Удалить строку"${removeAttrs}>✕</button>
    </div>`;
}

function adjustmentListHtml(kind, lines, options = {}) {
    const existing = lines.map(line => adjustmentLineHtml(kind, line, {
        selfEmployment: options.markSelfEmployment === true && kind === 'bonus' && isSelfEmploymentBonus(line)
    })).join('');
    // ★ Всегда оставляем одну пустую строку «Название | Сумма» для новой записи
    return existing + adjustmentLineHtml(kind, { label: '', amount: 0 }, { draft: true });
}

function adjustmentSectionHtml({ kind, title, hint, lines, markSelfEmployment = false, extraHtml = '' }) {
    const listId = kind === 'deduction' ? 'adjDeductionsList' : 'adjBonusesList';
    return `
        <div style="border-top:1px solid var(--line); margin-top:14px; padding-top:14px;">
            <div style="font-size:.78rem; color:var(--mut); font-weight:700; margin-bottom:4px; text-transform:uppercase; letter-spacing:.05em;">
                ${title}
            </div>
            <div style="font-size:.7rem; color:var(--mut); margin-bottom:8px;">${hint}</div>
            <div id="${listId}">${adjustmentListHtml(kind, lines, { markSelfEmployment })}</div>
            ${extraHtml}
        </div>
    `;
}

// ★ Заполнение последней пустой строки превращает её в обычную и добавляет следующую пустую
window.onAdjustmentLineInput = function(input) {
    const row = input?.closest('.adj-line');
    const list = input?.closest('#adjDeductionsList, #adjBonusesList');
    if (!row || !list || !row.classList.contains('adj-line-draft')) return;
    const hasLabel = (row.querySelector('.adj-label')?.value || '').trim() !== '';
    const hasAmount = String(row.querySelector('.adj-amount')?.value || '').trim() !== '';
    if (!hasLabel && !hasAmount) return;
    row.classList.remove('adj-line-draft');
    const removeBtn = row.querySelector('.adj-remove');
    if (removeBtn) {
        removeBtn.style.visibility = '';
        removeBtn.removeAttribute('aria-hidden');
        removeBtn.removeAttribute('tabindex');
    }
    const kind = list.id === 'adjDeductionsList' ? 'deduction' : 'bonus';
    list.insertAdjacentHTML('beforeend', adjustmentLineHtml(kind, { label: '', amount: 0 }, { draft: true }));
};

window.addAdjustmentLine = function(kind, label = '') {
    const listId = kind === 'deduction' ? 'adjDeductionsList' : 'adjBonusesList';
    const list = document.getElementById(listId);
    if (!list) return;
    const rowHtml = adjustmentLineHtml(kind, createAdjustmentLine(label));
    const draft = list.querySelector('.adj-line-draft');
    if (draft) draft.insertAdjacentHTML('beforebegin', rowHtml);
    else list.insertAdjacentHTML('beforeend', rowHtml);
    const row = draft ? draft.previousElementSibling : list.lastElementChild;
    row?.querySelector('.adj-amount')?.focus();
};

window.removeAdjustmentLine = function(btn) {
    const row = btn?.closest('.adj-line');
    const list = btn?.closest('#adjDeductionsList, #adjBonusesList');
    const editor = btn?.closest('#payoutAdjustmentEditor');
    row?.remove();
    // ★ Если пустой строки не осталось — возвращаем её
    if (list && !list.querySelector('.adj-line-draft')) {
        const kind = list.id === 'adjDeductionsList' ? 'deduction' : 'bonus';
        list.insertAdjacentHTML('beforeend', adjustmentLineHtml(kind, { label: '', amount: 0 }, { draft: true }));
    }
    // В модалке оплаты ЗП любое изменение списка строк пересчитывает суммы
    if (editor) editor.dispatchEvent(new Event('input', { bubbles: true }));
};

// ★ Надбавка сис-админа: строка «Название | Сумма» под «Кол-во макетов»
function getSysadminBonusLine(adjustments) {
    const bonuses = Array.isArray(adjustments?.bonuses) ? adjustments.bonuses : [];
    return bonuses.find(isSysadminBonusLine) || null;
}

function sysadminBonusEditorHtml(adjustments = {}, employeeRole = '') {
    const adj = normalizeAdjustments(adjustments);
    const line = getSysadminBonusLine(adj);
    const show = isSysadminRole(employeeRole) || !!line;
    const label = String(line?.label || '').trim() || SYSADMIN_BONUS_DEFAULT_LABEL;
    const amount = Number(line?.amount) > 0 ? line.amount : '';
    return `
        <div id="sysadminBonusBlock" data-has-existing="${line ? '1' : '0'}" style="${show ? '' : 'display:none;'} margin-top:12px; border-top:1px dashed var(--line); padding-top:12px;">
            <div style="font-size:.78rem; color:var(--mut); font-weight:700; margin-bottom:4px; text-transform:uppercase; letter-spacing:.05em;">
                🛠️ Надбавка Сис-админа
            </div>
            <div style="font-size:.7rem; color:var(--mut); margin-bottom:8px;">
                Сотрудник может сам указать сумму в своей ведомости. Название можно изменить — оно отобразится у сотрудника.
            </div>
            <div class="adj-line" data-kind="sysadmin" data-sysadmin-bonus="1" data-existing="${line ? '1' : '0'}" data-line-id="${escapeHtml(line?.id || '')}">
                <input type="text" class="adj-label" id="adj_sysadminLabel" value="${escapeHtml(label)}" placeholder="Название" autocomplete="off">
                <input type="number" class="adj-amount" id="adj_sysadminAmount" value="${amount}" placeholder="Сумма" min="0" step="50" inputmode="decimal">
                <span class="adj-currency">₽</span>
            </div>
        </div>
    `;
}

function readSysadminBonusLineFromEditor() {
    const block = document.getElementById('sysadminBonusBlock');
    const row = block?.querySelector('[data-sysadmin-bonus="1"]');
    if (!block || !row || block.style.display === 'none') return null;
    const label = String(row.querySelector('.adj-label')?.value || '').trim() || SYSADMIN_BONUS_DEFAULT_LABEL;
    const amount = Math.max(0, parseFloat(row.querySelector('.adj-amount')?.value) || 0);
    const isExisting = row.dataset.existing === '1';
    if (amount <= 0 && label === SYSADMIN_BONUS_DEFAULT_LABEL && !isExisting) return null;
    return {
        id: row.dataset.lineId || createAdjustmentLine().id,
        label,
        amount,
        key: SYSADMIN_BONUS_KEY
    };
}

function readAdjustmentLines(kind) {
    const listId = kind === 'deduction' ? 'adjDeductionsList' : 'adjBonusesList';
    const list = document.getElementById(listId);
    if (!list) return [];
    return Array.from(list.querySelectorAll('.adj-line')).map(row => ({
        id: createAdjustmentLine().id,
        label: (row.querySelector('.adj-label')?.value || '').trim(),
        amount: parseFloat(row.querySelector('.adj-amount')?.value) || 0
    })).filter(line => line.amount > 0);
}

function readRetouchDraft() {
    const rate = parseFloat(document.getElementById('adj_retouchRate')?.value);
    const count = parseFloat(document.getElementById('adj_retouchCount')?.value);
    return {
        rate: Number.isFinite(rate) ? Math.max(0, rate) : RETOUCH_DEFAULT_RATE,
        count: Number.isFinite(count) ? Math.max(0, count) : 0,
        enabled: Number.isFinite(count) && count > 0
    };
}

function updateRetouchTotal() {
    const el = document.getElementById('adj_retouchTotal');
    if (!el) return;
    const { rate, count } = readRetouchDraft();
    el.textContent = Math.round(rate * count).toLocaleString() + ' ₽';
}
window.updateRetouchTotal = updateRetouchTotal;

/** Редактор надбавок/вычетов/ретуши прямо в модалке выплаты */
function payoutAdjustmentEditorHtml(adjustments, employeeRole = '') {
    const adj = normalizeAdjustments(adjustments);
    const isPrinter = canReportLayouts(employeeRole);
    const regularBonuses = adj.bonuses.filter(line => !isSysadminBonusLine(line));
    const retouchTitle = isPrinter ? '🖨 Макеты (печать)' : '🖌 Ретушь';
    const retouchHint = isPrinter
        ? 'Ставка за макет × количество макетов, которое указал сотрудник.'
        : 'Ставка за макет × количество обработанных макетов.';
    const selfEmploymentActive = adj.bonuses.some(isSelfEmploymentBonus);
    const selfEmploymentBtnHtml = `
        <button type="button" id="selfEmploymentBtn" class="self-employment-btn${selfEmploymentActive ? ' active' : ''}" aria-pressed="${selfEmploymentActive ? 'true' : 'false'}" title="Надбавка 6% для самозанятых">
            <span class="se-icon" aria-hidden="true">${selfEmploymentActive ? '✓' : '＋'}</span>
            <span class="se-label">${SELF_EMPLOYMENT_LABEL}</span>
        </button>
    `;
    return `
        <div id="payoutAdjustmentEditor" style="background:rgba(255,255,255,.025); border:1px solid var(--line); border-radius:10px; padding:12px 14px; margin-bottom:16px;">
            <div style="font-size:.9rem; font-weight:700; color:var(--amber); margin-bottom:4px;">🧾 Надбавки, вычеты и ${isPrinter ? 'макеты' : 'ретушь'}</div>
            <div style="font-size:.68rem; color:var(--mut); margin-bottom:4px;">
                Сохраняются только за эту неделю. Процент вычета берётся из настроек сотрудника.
            </div>

            ${adjustmentSectionHtml({
                kind: 'bonus',
                title: '🌟 Надбавки и премии',
                hint: 'Дополнительные начисления с расшифровкой.',
                lines: regularBonuses,
                markSelfEmployment: true,
                extraHtml: selfEmploymentBtnHtml
            })}

            ${adjustmentSectionHtml({
                kind: 'deduction',
                title: '💸 Вычеты',
                hint: 'Суммы, которые нужно удержать именно за эту неделю.',
                lines: adj.deductions
            })}

            <div style="border-top:1px solid var(--line); margin-top:14px; padding-top:14px;">
                <div style="font-size:.78rem; color:var(--mut); font-weight:700; margin-bottom:4px; text-transform:uppercase; letter-spacing:.05em;">
                    ${retouchTitle}
                </div>
                <div style="font-size:.7rem; color:var(--mut); margin-bottom:8px;">
                    ${retouchHint}
                </div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                    <div class="field">
                        <label>Ставка за макет, ₽</label>
                        <input type="number" id="adj_retouchRate" value="${adj.retouch.rate || RETOUCH_DEFAULT_RATE}" min="0" step="10">
                    </div>
                    <div class="field">
                        <label>Кол-во макетов</label>
                        <input type="number" id="adj_retouchCount" value="${adj.retouch.count || 0}" min="0" step="1">
                    </div>
                </div>
                ${sysadminBonusEditorHtml(adj, employeeRole)}
                <div style="display:flex; justify-content:space-between; align-items:center; background:rgba(62,207,168,.08); border:1px dashed var(--teal); border-radius:8px; padding:10px 12px; margin-top:4px;">
                    <span style="font-size:.78rem; color:var(--mut);">Итого за ${isPrinter ? 'макеты' : 'ретушь'}:</span>
                    <b id="adj_retouchTotal" style="color:var(--teal); font-family:var(--mono); font-size:1rem;">
                        ${Math.round((adj.retouch.rate || RETOUCH_DEFAULT_RATE) * (adj.retouch.count || 0)).toLocaleString()} ₽
                    </b>
                </div>
            </div>
        </div>
    `;
}

// ============================================
// НАСТРОЙКИ СОТРУДНИКА (модалка)
// ============================================
window.showEmployeeSettings = function(employeeId) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) return;
    const settings = getEmployeeSettings(employeeId);
    const { start, end, weekKey } = getWeekRange(currentSalaryWeek);
    const weekLabel = `${formatDateShort(start)} – ${formatDateShort(end)} (${weekKey})`;
    const adjustments = getWeekAdjustments(employeeId, weekKey);
    const regularBonuses = adjustments.bonuses.filter(line => !isSysadminBonusLine(line));
    const isPrinter = canReportLayouts(settings.role);
    const retouchLabel = isPrinter ? '🖨 Макеты (печать)' : '🖌 Ретушь';
    const retouchHintText = isPrinter
        ? 'Ставка за макет × количество, которое указал сотрудник. Не облагается вычетом 20%.'
        : 'Ставка за макет × количество обработанных макетов. Не облагается вычетом 20%.';
    const retouchTotalLabel = isPrinter ? 'Итого за макеты:' : 'Итого за ретушь:';


    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    const actions = document.getElementById('modalActions');
    if (!modal || !body) return;

    title.textContent = `⚙️ Настройки ${emp.name}`;
    sub.textContent = 'Ставки и параметры расчёта';

    // ★ Вычет: процент задаёт админ (по умолчанию 20% для сотрудников из списка)
    const deductionBlock = `
        <div style="border-top:1px solid var(--line); margin-top:14px; padding-top:14px;">
            <div style="font-size:.78rem; color:var(--mut); font-weight:700; margin-bottom:8px; text-transform:uppercase; letter-spacing:.05em;">
                💰 Вычеты
            </div>
            <div class="field">
                <label>Процент вычета, %</label>
                <input type="number" id="set_deductRate" value="${settings.deductRate}" min="0" max="100" step="1">
            </div>
            <label style="display:flex; align-items:center; gap:10px; cursor:pointer; font-size:.85rem; margin-top:8px;">
                <input type="checkbox" id="set_deductionDisabled" ${settings.deductionDisabled ? 'checked' : ''}
                       style="width:auto; cursor:pointer; transform:scale(1.3);">
                <span>Не применять вычет (выплачивать полную сумму)</span>
            </label>
            <div style="font-size:.65rem; color:var(--mut); margin-top:6px;">
                Процент применяется к окладу/часам. Надбавки администратора и ${isPrinter ? 'макеты' : 'ретушь'} не облагаются.
            </div>
        </div>
    `;

        body.innerHTML = `
        <div class="field" style="background:rgba(255,181,46,.1); padding:10px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--amber);">
            <label style="color:var(--amber); font-weight:bold;">✏️ Имя сотрудника (Фамилия И.)</label>
            <input type="text" id="set_name" value="${(emp.name || '').replace(/"/g, '&quot;')}" placeholder="Например: Каюдин И." style="font-size:1.1rem; font-weight:bold; padding:10px;">
        </div>
        <div class="role-block">
            <span class="role-title">👤 Роль сотрудника</span>
            <div class="role-chips" id="roleChips">
                ${EMPLOYEE_ROLES.map(role => `
                    <button type="button" class="role-chip ${settings.role === role.key ? 'active' : ''}" data-role="${role.key}">
                        <span class="role-icon">${role.icon}</span>
                        <span class="role-label">${role.label}</span>
                    </button>
                `).join('')}
            </div>
            <input type="hidden" id="set_role" value="${settings.role || ''}">
            <div class="role-hint">
                Роль «Печатник» позволяет сотруднику самому указывать количество сделанных макетов. Нажмите на роль ещё раз, чтобы снять её.
            </div>
        </div>
        <div class="pay-type-block">
            <span class="pay-type-title">💵 Тип оплаты</span>
            <label class="pay-type-option ${settings.payType !== 'hourly' ? 'active' : ''}">
                <input type="radio" name="set_payType" value="daily" ${settings.payType !== 'hourly' ? 'checked' : ''}>
                <span>По дням (оклад + переработка)</span>
            </label>
            <label class="pay-type-option ${settings.payType === 'hourly' ? 'active' : ''}">
                <input type="radio" name="set_payType" value="hourly" ${settings.payType === 'hourly' ? 'checked' : ''}>
                <span>Почасовая (часы × ставка)</span>
            </label>
        </div>
        <div class="field" id="hourlyRateField" style="${settings.payType === 'hourly' ? '' : 'display:none;'}">
            <label>Ставка в час, ₽</label>
            <input type="number" id="set_hourlyRate" value="${settings.hourlyRate || 500}" step="50" min="0">
        </div>
        <div class="field"><label>Базовая ставка (день 1–5), ₽</label><input type="number" id="set_rDay" value="${settings.rDay}" step="100" min="0"></div>
        <div class="field"><label>Повышенная ставка (день 6–7), ₽</label><input type="number" id="set_rExtra" value="${settings.rExtra}" step="100" min="0"></div>
        <div class="field"><label>Переработка (до лимита), ₽/ч</label><input type="number" id="set_rOt1" value="${settings.rOt1}" step="50" min="0"></div>
        <div class="field"><label>Переработка (сверх лимита), ₽/ч</label><input type="number" id="set_rOt2" value="${settings.rOt2}" step="50" min="0"></div>
        <div class="field"><label>Лимит дешёвой переработки, ч</label><input type="number" id="set_otLimit" value="${settings.otLimit}" step="0.5" min="0" max="24"></div>
        
        <div style="border-top:1px solid var(--line); margin-top:12px; padding-top:12px;">
            <div style="font-size:.75rem; color:var(--mut); font-weight:600; margin-bottom:8px; text-transform:uppercase; letter-spacing:.05em;">
                🌟 Надбавка за работу в воскресенье
            </div>
            <div class="field" style="display:flex; align-items:center; gap:10px; margin-bottom:10px;">
                <input type="checkbox" id="set_sundayBonusEnabled" ${settings.sundayBonusEnabled ? 'checked' : ''} 
                       style="width:auto; cursor:pointer; transform:scale(1.3);">
                <label for="set_sundayBonusEnabled" style="cursor:pointer; font-size:.9rem; color:var(--txt); margin:0;">
                    Включить надбавку за воскресенье
                </label>
            </div>
            <div class="field">
                <label>Сумма надбавки, ₽</label>
                <input type="number" id="set_sundayBonusAmount" value="${settings.sundayBonusAmount}" step="100" min="0">
            </div>
            <div style="font-size:.7rem; color:var(--mut); margin-top:4px;">
                💡 Если сотрудник работает в воскресенье — к его ЗП прибавится эта сумма
            </div>
        </div>
        
        ${deductionBlock}

        ${adjustmentSectionHtml({
            kind: 'deduction',
            title: '💸 Ручные вычеты',
            hint: 'Суммы, которые нужно удержать именно за эту неделю.',
            lines: adjustments.deductions
        })}

        ${adjustmentSectionHtml({
            kind: 'bonus',
            title: '🌟 Надбавки и премии',
            hint: 'Дополнительные начисления с расшифровкой, за что именно.',
            lines: regularBonuses
        })}

        <div style="border-top:1px solid var(--line); margin-top:14px; padding-top:14px;">
            <div style="font-size:.78rem; color:var(--mut); font-weight:700; margin-bottom:4px; text-transform:uppercase; letter-spacing:.05em;">
                ${retouchLabel}
            </div>
            <div style="font-size:.7rem; color:var(--mut); margin-bottom:8px;">
                ${retouchHintText}
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                <div class="field">
                    <label>Ставка за макет, ₽</label>
                    <input type="number" id="adj_retouchRate" value="${adjustments.retouch.rate || RETOUCH_DEFAULT_RATE}" min="0" step="10" oninput="window.updateRetouchTotal()">
                </div>
                <div class="field">
                    <label>Кол-во макетов</label>
                    <input type="number" id="adj_retouchCount" value="${adjustments.retouch.count || 0}" min="0" step="1" oninput="window.updateRetouchTotal()">
                </div>
            </div>
            ${sysadminBonusEditorHtml(adjustments, settings.role)}
            <div style="display:flex; justify-content:space-between; align-items:center; background:rgba(62,207,168,.08); border:1px dashed var(--teal); border-radius:8px; padding:10px 12px; margin-top:4px;">
                <span style="font-size:.78rem; color:var(--mut);">${retouchTotalLabel}</span>
                <b id="adj_retouchTotal" style="color:var(--teal); font-family:var(--mono); font-size:1rem;">
                    ${Math.round((adjustments.retouch.rate || RETOUCH_DEFAULT_RATE) * (adjustments.retouch.count || 0)).toLocaleString()} ₽
                </b>
            </div>
        </div>
        
        <div class="field" style="margin-top:12px; border-top:1px solid var(--line); padding-top:12px;">
            <label>PIN-код сотрудника</label>
            <input type="text" id="set_pin" value="${emp.pin || ''}" maxlength="6" inputmode="numeric">
        </div>

    `;
    actions.innerHTML = `
    <button class="btn btn-amber" id="modalSaveBtn">💾 Сохранить</button>
    <button class="btn btn-ghost" id="modalCancelBtn">Отмена</button>
    <button class="btn btn-red" id="modalDeleteBtn" style="flex: 1 1 100%; margin-top: 6px; background: var(--red); color: #fff; border-color: var(--red);">🗑️ Удалить сотрудника</button>
`;
    modal.classList.add('active');

        // ★ Показываем поле «Ставка в час» только для почасовиков
        document.querySelectorAll('input[name="set_payType"]').forEach(r => {
            r.addEventListener('change', () => {
                const hourlyField = document.getElementById('hourlyRateField');
                const isHourly = document.querySelector('input[name="set_payType"]:checked')?.value === 'hourly';
                if (hourlyField) hourlyField.style.display = isHourly ? '' : 'none';
                
                // ★ Переключаем подсветку
                document.querySelectorAll('.pay-type-option').forEach(opt => {
                    const radio = opt.querySelector('input[type="radio"]');
                    opt.classList.toggle('active', radio && radio.checked);
                });
            });
        });

        // ★ Выбор роли сотрудника (повторный клик снимает роль)
        const roleChips = document.getElementById('roleChips');
        const roleInput = document.getElementById('set_role');
        const syncSysadminBonusVisibility = () => {
            const block = document.getElementById('sysadminBonusBlock');
            if (!block) return;
            const selectedRole = roleInput?.value || '';
            const hasExisting = block.dataset.hasExisting === '1';
            block.style.display = (isSysadminRole(selectedRole) || hasExisting) ? '' : 'none';
        };
        roleChips?.querySelectorAll('.role-chip').forEach(chip => {
            chip.addEventListener('click', () => {
                const wasActive = chip.classList.contains('active');
                roleChips.querySelectorAll('.role-chip').forEach(c => c.classList.remove('active'));
                if (!wasActive) {
                    chip.classList.add('active');
                    if (roleInput) roleInput.value = chip.dataset.role || '';
                } else {
                    if (roleInput) roleInput.value = '';
                }
                syncSysadminBonusVisibility();
            });
        });

    const saveBtn = document.getElementById('modalSaveBtn');
    saveBtn.addEventListener('click', async () => {
        if (saveBtn.dataset.busy === '1') return;
        saveBtn.dataset.busy = '1';
        saveBtn.disabled = true;
        saveBtn.textContent = '⏳ Сохранение...';

        try {
            const newName = (document.getElementById('set_name')?.value || '').trim();
            const deductRateValue = parseFloat(document.getElementById('set_deductRate')?.value);

            const data = {
                payType: document.querySelector('input[name="set_payType"]:checked')?.value || 'daily',
                hourlyRate: parseFloat(document.getElementById('set_hourlyRate')?.value) || 0,
                rDay: parseFloat(document.getElementById('set_rDay')?.value) || 3000,
                rExtra: parseFloat(document.getElementById('set_rExtra')?.value) || 3500,
                rOt1: parseFloat(document.getElementById('set_rOt1')?.value) || 400,
                rOt2: parseFloat(document.getElementById('set_rOt2')?.value) || 800,
                otLimit: parseFloat(document.getElementById('set_otLimit')?.value) || 5,
                sundayBonusEnabled: document.getElementById('set_sundayBonusEnabled')?.checked || false,
                sundayBonusAmount: parseFloat(document.getElementById('set_sundayBonusAmount')?.value) || 1000,
                pin: document.getElementById('set_pin')?.value.trim() || '',
                deductRate: Number.isFinite(deductRateValue) ? Math.min(Math.max(deductRateValue, 0), 100) : 0,
                deductionDisabled: document.getElementById('set_deductionDisabled')?.checked || false,
                role: document.getElementById('set_role')?.value || ''
            };

            const bonusLines = readAdjustmentLines('bonus');
            const sysadminLine = readSysadminBonusLineFromEditor();
            if (sysadminLine) bonusLines.push(sysadminLine);

            const adjustmentsPayload = {
                deductions: readAdjustmentLines('deduction'),
                bonuses: bonusLines,
                retouch: readRetouchDraft()
            };

            const payload = {
                payType: data.payType,
                hourlyRate: data.hourlyRate,
                rDay: data.rDay, rExtra: data.rExtra, rOt1: data.rOt1, rOt2: data.rOt2,
                otLimit: data.otLimit,
                sundayBonusEnabled: data.sundayBonusEnabled,
                sundayBonusAmount: data.sundayBonusAmount,
                deductRate: data.deductRate,
                deductionDisabled: data.deductionDisabled,
                role: data.role,
                updatedAt: new Date().toISOString()
            };
            
            // 1. Сохраняем настройки (ставки, тип оплаты, почасовку и т.д.)
            await setDoc(doc(db, 'salarySettings', employeeId), payload, { merge: true });

            // 2. Сохраняем вычеты / надбавки / ретушь за выбранную неделю
            const adjustmentData = toFirestoreAdjustments(adjustmentsPayload);
            const adjustmentHasData = adjustmentData.deductions.length > 0
                || adjustmentData.bonuses.length > 0
                || (adjustmentData.retouch.enabled && adjustmentData.retouch.count > 0);
            const adjustmentRef = doc(db, 'salaryAdjustments', `${employeeId}_${weekKey}`);

            if (adjustmentHasData) {
                await setDoc(adjustmentRef, {
                    employeeId,
                    employeeName: newName || emp.name,
                    weekKey,
                    deductions: adjustmentData.deductions,
                    bonuses: adjustmentData.bonuses,
                    retouch: { ...adjustmentData.retouch, source: 'manual' },
                    updatedAt: new Date().toISOString()
                }, { merge: true });
            } else {
                try { await deleteDoc(adjustmentRef); } catch (e) { /* документа могло не быть */ }
            }
            
            // 3. Сохраняем PIN
            if (data.pin) await updateDoc(doc(db, 'salaryEmployees', employeeId), { pin: data.pin });
            
            // 4. Логика переименования
            if (newName && newName !== emp.name) {
                await updateDoc(doc(db, 'salaryEmployees', employeeId), { name: newName });
                
                // Обновляем имя в старых записях, чтобы в истории не было путаницы
                const colls = ['salaryRequests', 'salaryAdvances', 'salaryAdvanceRequests', 'employeeSchedule', 'salaryAdjustments'];
                for (const coll of colls) {
                    try {
                        const q = query(collection(db, coll), where('employeeId', '==', employeeId));
                        const snap = await getDocs(q);
                        for (const d of snap.docs) {
                            await updateDoc(d.ref, { employeeName: newName });
                        }
                    } catch (e) {
                        console.warn(`Не удалось обновить имя в ${coll}`, e);
                    }
                }
            }

            await logAction('settings_changed', { 
                employeeName: newName || emp.name, 
                newSettings: data,
                adjustments: adjustmentData,
                weekKey
            });
            
            modal.classList.remove('active');
            showNotification(newName && newName !== emp.name 
                ? `✅ Имя изменено: ${emp.name} → ${newName}` 
                : '✅ Настройки и корректировки сохранены');
                
        } catch (error) {
            console.error('Ошибка сохранения:', error);
            saveBtn.dataset.busy = '';
            saveBtn.disabled = false;
            saveBtn.textContent = '💾 Сохранить';
            const detail = error?.code ? `${error.code}: ${error.message}` : (error?.message || String(error));
            showNotification('❌ Ошибка сохранения: ' + detail, true);
        }
    });



    document.getElementById('modalCancelBtn').addEventListener('click', () => modal.classList.remove('active'));

    // ★ ОБРАБОТЧИК УДАЛЕНИЯ (внутри функции — есть доступ к emp и employeeId)
    document.getElementById('modalDeleteBtn').addEventListener('click', async () => {
        if (!confirm(`🗑️ Вы уверены, что хотите удалить сотрудника "${emp.name}"?\n\nВся история (отметки, зарплаты, авансы) будет удалена безвозвратно.`)) return;
        
        try {
            await deleteDoc(doc(db, 'salaryEmployees', employeeId));
            
            const collectionsToClear = ['attendance', 'salaryWeeks', 'salarySettings', 'salaryAdvances', 'salaryRequests', 'salaryAdvanceRequests', 'employeeSchedule', 'salaryAdjustments'];
            
            for (const collName of collectionsToClear) {
                const q = query(collection(db, collName), where('employeeId', '==', employeeId));
                const snap = await getDocs(q);
                for (const d of snap.docs) {
                    await deleteDoc(d.ref);
                }
            }

            await logAction('employee_deleted', { employeeName: emp.name, employeeId: employeeId });
            modal.classList.remove('active');
            showNotification(`🗑️ Сотрудник "${emp.name}" и все его данные удалены`);
        } catch (error) {
            showNotification('❌ Ошибка удаления: ' + error.message, true);
        }
    });
}; // <--- ВОТ ЭТА СКОБКА ЗАКРЫВАЕТ ФУНКЦИЮ showEmployeeSettings


// ============================================
// ДЕТАЛИ НЕДЕЛИ
// ============================================
window.viewWeekDetails = function(employeeId, weekKey) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) return;

    const dates = getWeekDatesUTC(currentSalaryWeek);
    const weekData = getWeekDataForEmployee(employeeId, weekKey, dates);
    const settings = getEmployeeSettings(employeeId);
    const stats = calculateWeekPay(weekData, settings);
    const activeAdv = allAdvances[employeeId]?.total || 0;
    const payroll = calculatePayroll({
        employeeId, settings, stats, weekKey,
        activeAdvance: activeAdv,
        useAdvance: true
    });
    const { hasDed, netValue } = payroll;

    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;

    title.textContent = `📊 ${emp.name}`;
    sub.textContent = `Неделя ${weekKey}`;

    body.innerHTML = `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px;">
            <div style="background:rgba(255,255,255,.05);padding:12px;border-radius:8px;text-align:center;">
                <div style="color:var(--mut);font-size:.7rem;">Дней</div>
                <div style="font-size:1.4rem;font-weight:bold;color:var(--amber2);">${stats.days}</div>
            </div>
            <div style="background:rgba(255,255,255,.05);padding:12px;border-radius:8px;text-align:center;">
                <div style="color:var(--mut);font-size:.7rem;">Часов</div>
                <div style="font-size:1.4rem;font-weight:bold;color:var(--amber2);">${stats.totalHours.toFixed(1)}</div>
            </div>
            <div style="background:rgba(255,255,255,.05);padding:12px;border-radius:8px;text-align:center;">
                <div style="color:var(--mut);font-size:.7rem;">Переработка</div>
                <div style="font-size:1.4rem;font-weight:bold;color:${stats.ot > 0 ? 'var(--amber)' : 'var(--mut)'};">${stats.ot > 0 ? stats.ot.toFixed(1) + 'ч' : '—'}</div>
            </div>
            <div style="background:rgba(255,181,46,.1);padding:12px;border-radius:8px;text-align:center;border:1px solid var(--amber);">
                <div style="color:var(--mut);font-size:.7rem;">Начислено (с надбавками)</div>
                <div style="font-size:1.6rem;font-weight:bold;color:var(--amber);">${Math.round(payroll.grossTotal).toLocaleString()} ₽</div>
            </div>
        </div>

        ${payrollBreakdownHtml(payroll, settings.role)}

        ${(hasDed || activeAdv > 0) ? `
            <div style="background:rgba(62,207,168,.12); padding:12px 14px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--teal);">
                ${activeAdv > 0 ? `<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; color:var(--red); font-size:.8rem;">
                    <span>💳 Аванс (активный)</span>
                    <span style="font-weight:bold;">−${activeAdv.toLocaleString()} ₽</span>
                </div>` : ''}
                <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px dashed var(--line); padding-top:6px; margin-top:6px;">
                    <span style="color:var(--teal); font-size:.85rem; font-weight:600;">К выплате на руки</span>
                    <span style="color:var(--teal); font-weight:bold; font-size:1.2rem;">${Math.round(netValue).toLocaleString()} ₽</span>
                </div>
            </div>
        ` : ''}
        
        ${stats.sundayBonus > 0 ? `
            <div style="background:rgba(255,181,46,.15); padding:10px 14px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--amber); display:flex; justify-content:space-between; align-items:center;">
                <span style="color:var(--mut); font-size:.8rem;">🌟 Надбавка за воскресенье</span>
                <span style="color:var(--amber); font-weight:bold; font-size:1.1rem;">+${stats.sundayBonus.toLocaleString()} ₽</span>
            </div>
        ` : ''}
        
        <div style="border-top:1px solid var(--line); padding-top:12px;">
            <div style="color:var(--mut); font-size:.7rem; margin-bottom:8px;">По дням:</div>
            <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;">
                ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((d, i) => {
                    const src = weekData.daySource[i];
                    const color = src === 'admin' ? 'var(--amber)' : src === 'attendance' ? 'var(--teal)' : 'var(--line)';
                    const bg = src === 'admin' ? 'rgba(255,181,46,.15)' : src === 'attendance' ? 'rgba(62,207,168,.15)' : 'rgba(255,255,255,.05)';
                    const icon = src === 'admin' ? '🔒' : src === 'attendance' ? '📌' : '';
                    const isSunday = i === 6 && weekData.workDays[i];
                    return `
                        <div style="text-align:center;padding:6px 2px;border-radius:6px;
                            background:${isSunday ? 'rgba(255,181,46,.2)' : bg};
                            border:1px solid ${isSunday ? 'var(--amber)' : color};">
                            <div style="font-size:.55rem;color:var(--mut);">${d} ${icon}${isSunday ? ' 🌟' : ''}</div>
                            <div style="font-weight:bold;font-size:.85rem;">${weekData.hours[i]}ч</div>
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
    actions.innerHTML = `<button class="btn btn-ghost" id="modalCancelBtn">Закрыть</button>`;
    modal.classList.add('active');
    document.getElementById('modalCancelBtn').addEventListener('click', () => modal.classList.remove('active'));
};

// ============================================
// РЕДАКТИРОВАНИЕ ДНЯ
// ============================================
let editDayData = null;

window.editEmployeeDay = function(employeeId, dateStr, dayIndexParam) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) {
        showNotification('❌ Сотрудник не найден', true);
        return;
    }

    const dateObj = new Date(dateStr + 'T00:00:00Z');
    const weekKey = getWeekKeyUTC(dateObj);
    const weekData = allWeeks[employeeId + '_' + weekKey];
    
    let dayIndex = dayIndexParam;
    if (dayIndex === undefined || dayIndex === null) {
        dayIndex = dateObj.getUTCDay() === 0 ? 6 : dateObj.getUTCDay() - 1;
    }
    
    let currentHours = 0;
    let currentStart = '08:00';
    let currentEnd = '17:00';
    let currentIsWorkDay = false;
    const wasAdminEdited = weekData?.adminEditedDays?.[dayIndex] === true;

    if (weekData) {
        const hoursArr = weekData.hours || [0, 0, 0, 0, 0, 0, 0];
        const workDays = weekData.workDays || [false, false, false, false, false, false, false];
        const workStart = weekData.workStart || ['', '', '', '', '', '', ''];
        const workEnd = weekData.workEnd || ['', '', '', '', '', '', ''];

        currentHours = hoursArr[dayIndex] || 0;
        currentStart = workStart[dayIndex] || '08:00';
        currentEnd = workEnd[dayIndex] || '17:00';
        currentIsWorkDay = workDays[dayIndex] || false;
    }

    // ★ Если день ещё не редактировался админом — подставляем фактические отметки
    if (!wasAdminEdited) {
        const logs = allAttendance[employeeId + '_' + dateStr] || [];
        if (logs.length > 0) {
            const dayInfo = calculateDayHoursFromLogs(logs);
            if (dayInfo.totalHoursDecimal > 0) {
                currentHours = dayInfo.totalHoursDecimal;
                currentIsWorkDay = true;
            }
            const sortedLogs = [...logs].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
            const firstIn = sortedLogs.find(l => l.type === 'in');
            const lastOut = [...sortedLogs].reverse().find(l => l.type === 'out');
            if (firstIn) currentStart = new Date(firstIn.timestamp).toTimeString().slice(0, 5);
            if (lastOut && firstIn && lastOut.timestamp > firstIn.timestamp) {
                currentEnd = new Date(lastOut.timestamp).toTimeString().slice(0, 5);
            }
        }
    }

    editDayData = {
        employeeId, employeeName: emp.name, dateStr, weekKey, dayIndex,
        weekDocId: employeeId + '_' + weekKey,
        currentHours, currentStart, currentEnd, currentIsWorkDay, dateObj,
        timesChanged: false
    };

    const modal = document.getElementById('editDayModal');
    const title = document.getElementById('editDayTitle');
    const sub = document.getElementById('editDaySub');
    const dateInput = document.getElementById('editDayDate');
    const hoursInput = document.getElementById('editDayHours');
    const startInput = document.getElementById('editDayStart');
    const endInput = document.getElementById('editDayEnd');

    const dayName = getDayNameFromIndex(dayIndex);
    title.textContent = `✏️ Редактировать день: ${emp.name}`;
    sub.textContent = `Дата: ${formatDateDisplay(dateObj)} (${dayName})`;
    dateInput.value = dateStr;
    
    if (currentIsWorkDay && currentHours > 0) {
        hoursInput.value = currentHours;
        startInput.value = currentStart;
        endInput.value = currentEnd;
    } else {
        hoursInput.value = '';
        startInput.value = '08:00';
        endInput.value = '17:00';
    }
    
    updateHoursDisplay(false);
    modal.style.display = 'flex';
    modal.classList.add('active');
    setTimeout(() => hoursInput.focus(), 100);
};

/** Часы между start и end (HH:MM). Поддерживает переход через полночь. */
function getHoursFromTimeRange(start, end) {
    if (!start || !end) return null;
    const startMin = timeToMinutes(start);
    const endMinRaw = timeToMinutes(end);
    if (!Number.isFinite(startMin) || !Number.isFinite(endMinRaw)) return null;
    if (startMin === endMinRaw) return 0;
    let endMin = endMinRaw;
    if (endMin < startMin) endMin += 24 * 60;
    return Math.round(((endMin - startMin) / 60) * 100) / 100;
}

function updateHoursDisplay(applyToInput = true) {
    const startInput = document.getElementById('editDayStart');
    const endInput = document.getElementById('editDayEnd');
    const hoursDisplay = document.getElementById('editDayHoursDisplay');
    const hoursInput = document.getElementById('editDayHours');
    if (!startInput || !endInput) return;

    const start = startInput.value;
    const end = endInput.value;
    const computed = getHoursFromTimeRange(start, end);

    if (computed === null) {
        if (hoursDisplay) {
            hoursDisplay.textContent = '⏱ укажите время начала и окончания';
            hoursDisplay.style.color = 'var(--mut)';
        }
        return;
    }

    if (computed <= 0) {
        if (hoursDisplay) {
            hoursDisplay.textContent = '⏱ 0 ч (время начала и окончания совпадают)';
            hoursDisplay.style.color = 'var(--red)';
        }
        return;
    }

    if (applyToInput && hoursInput) {
        hoursInput.value = computed;
        if (editDayData) editDayData.timesChanged = true;
    }

    if (hoursDisplay) {
        let displayHours = computed;
        let suffix = '';
        let muted = false;
        if (!applyToInput && hoursInput && hoursInput.value !== '') {
            const manual = parseFloat(hoursInput.value);
            if (Number.isFinite(manual) && manual > 0) {
                displayHours = manual;
                if (Math.abs(manual - computed) > 0.005) suffix = ` · по времени ${computed.toFixed(2)} ч`;
            }
        } else if (!applyToInput && hoursInput && hoursInput.value === '') {
            muted = true;
            suffix = ' (по времени)';
        }
        hoursDisplay.textContent = `⏱ ${displayHours.toFixed(2)} ч${suffix}`;
        hoursDisplay.style.color = muted ? 'var(--mut)' : 'var(--teal)';
    }
}

function addDaysToDateStr(dateStr, days) {
    const d = new Date(dateStr + 'T00:00:00Z');
    if (Number.isNaN(d.getTime())) return dateStr;
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

async function saveEmployeeDay() {
    if (!editDayData) {
        showNotification('❌ Нет данных для сохранения', true);
        return;
    }
    if (isSaving) return;

    const hoursInput = document.getElementById('editDayHours');
    const startInput = document.getElementById('editDayStart');
    const endInput = document.getElementById('editDayEnd');
    
    const rawHours = (hoursInput?.value || '').trim();
    let hours = rawHours === '' ? 0 : parseFloat(rawHours);
    const start = startInput?.value || '08:00';
    const end = endInput?.value || '17:00';

    if (!Number.isFinite(hours) || hours < 0 || hours > 24) {
        showNotification('❌ Часы должны быть от 0 до 24', true);
        return;
    }

    // Если админ менял время, а поле часов осталось пустым — считаем часы по времени
    if (hours === 0 && editDayData.timesChanged) {
        const computed = getHoursFromTimeRange(start, end);
        if (computed && computed > 0) hours = computed;
    }
    if (hours > 0) {
        const computed = getHoursFromTimeRange(start, end);
        if (computed === null || computed <= 0) {
            showNotification('❌ Время начала и окончания не должны совпадать', true);
            return;
        }
    }

    isSaving = true;
    const saveBtn = document.getElementById('editDaySaveBtn');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '⏳ Сохранение...'; }

    try {
        const { employeeId, weekKey, dayIndex, weekDocId, dateStr } = editDayData;
        
        let weekData = allWeeks[weekDocId] || {
            workDays: [false, false, false, false, false, false, false],
            hours: [0, 0, 0, 0, 0, 0, 0],
            workStart: ['', '', '', '', '', '', ''],
            workEnd: ['', '', '', '', '', '', ''],
            adminEditedDays: [false, false, false, false, false, false, false],
            isPaid: false
        };
        
        const workDays = [...(weekData.workDays || [false, false, false, false, false, false, false])];
        const hoursArr = [...(weekData.hours || [0, 0, 0, 0, 0, 0, 0])];
        const workStart = [...(weekData.workStart || ['', '', '', '', '', '', ''])];
        const workEnd = [...(weekData.workEnd || ['', '', '', '', '', '', ''])];
        const adminEditedDays = [...(weekData.adminEditedDays || [false, false, false, false, false, false, false])];
        
        if (hours > 0) {
            workDays[dayIndex] = true;
            hoursArr[dayIndex] = Math.round(hours * 100) / 100;
            workStart[dayIndex] = start;
            workEnd[dayIndex] = end;
        } else {
            workDays[dayIndex] = false;
            hoursArr[dayIndex] = 0;
            workStart[dayIndex] = '';
            workEnd[dayIndex] = '';
        }
        
        adminEditedDays[dayIndex] = true;
        
        const docRef = doc(db, 'salaryWeeks', weekDocId);
        await setDoc(docRef, {
            employeeId,
            weekKey,
            workDays,
            hours: hoursArr,
            workStart,
            workEnd,
            adminEditedDays,
            updatedBy: 'admin',
            updatedAt: new Date().toISOString(),
            isPaid: weekData.isPaid || false
        }, { merge: true });
        
        const oldQ = query(
            collection(db, 'attendance'),
            where('employeeId', '==', employeeId),
            where('date', '==', dateStr)
        );
        const oldSnap = await getDocs(oldQ);
        for (const d of oldSnap.docs) {
            await deleteDoc(d.ref);
        }
        
        if (hours > 0) {
            const startMin = timeToMinutes(start);
            const endMin = timeToMinutes(end);
            const isOvernight = endMin < startMin;
            const outDateStr = isOvernight ? addDaysToDateStr(dateStr, 1) : dateStr;
            const inTimestamp = new Date(dateStr + 'T' + start + ':00').toISOString();
            const outTimestamp = new Date(outDateStr + 'T' + end + ':00').toISOString();
            
            await addDoc(collection(db, 'attendance'), {
                employeeId: employeeId,
                timestamp: inTimestamp,
                type: 'in',
                date: dateStr,
                weekKey: weekKey,
                source: 'admin'
            });
            
            await addDoc(collection(db, 'attendance'), {
                employeeId: employeeId,
                timestamp: outTimestamp,
                type: 'out',
                date: dateStr,
                weekKey: weekKey,
                source: 'admin'
            });
        }
        
        document.getElementById('editDayModal').classList.remove('active');
        document.getElementById('editDayModal').style.display = 'none';

        await logAction('day_edited', { 
            employeeName: editDayData.employeeName, 
            date: dateStr, 
            hours: hours,
            start: start,
            end: end
        });

        // Уведомление сотруднику об изменении дня
        createNotification({
            audience: 'employee',
            employeeId,
            type: 'week_edit',
            title: 'График изменён',
            body: `${dateStr}: ${hours > 0 ? 'рабочий день, ' + hours + ' ч' : 'выходной'}.`,
            url: 'employee-view.html'
        });

        showNotification(`✅ День обновлён: ${hours > 0 ? hours + 'ч' : 'нерабочий'}`);
    } catch (error) {
        showNotification('❌ Ошибка сохранения: ' + error.message, true);
    } finally {
        isSaving = false;
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '💾 Сохранить'; }
    }
}

document.getElementById('editDayCancelBtn')?.addEventListener('click', () => {
    document.getElementById('editDayModal').classList.remove('active');
    document.getElementById('editDayModal').style.display = 'none';
});

document.getElementById('editDayModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('editDayModal')) {
        document.getElementById('editDayModal').classList.remove('active');
        document.getElementById('editDayModal').style.display = 'none';
    }
});

document.getElementById('editDaySaveBtn')?.addEventListener('click', saveEmployeeDay);

document.getElementById('editDayStart')?.addEventListener('change', () => updateHoursDisplay(true));
document.getElementById('editDayEnd')?.addEventListener('change', () => updateHoursDisplay(true));
document.getElementById('editDayStart')?.addEventListener('input', () => updateHoursDisplay(true));
document.getElementById('editDayEnd')?.addEventListener('input', () => updateHoursDisplay(true));
document.getElementById('editDayHours')?.addEventListener('input', () => updateHoursDisplay(false));
document.getElementById('editDayHours')?.addEventListener('change', () => updateHoursDisplay(false));

document.getElementById('editDayHours')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('editDayStart')?.focus(); }
});
document.getElementById('editDayStart')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('editDayEnd')?.focus(); }
});
document.getElementById('editDayEnd')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveEmployeeDay(); }
});

// ============================================
// УДАЛЕНИЕ ОТМЕТОК ЗА ДЕНЬ
// ============================================
window.deleteDayAttendance = async function(employeeId, date) {
    if (!confirm(`🗑️ Удалить все отметки для сотрудника за ${date}?`)) return;
    isSaving = true;
    try {
        const q = query(
            collection(db, 'attendance'),
            where('employeeId', '==', employeeId),
            where('date', '==', date)
        );
        const snapshot = await getDocs(q);
        let deleted = 0;
        for (const d of snapshot.docs) {
            await deleteDoc(d.ref);
            deleted++;
        }

        await logAction('attendance_deleted', { 
            employeeId: employeeId, 
            date: date, 
            deletedCount: deleted 
        });

        showNotification(`🗑️ Удалено ${deleted} отметок за ${date}`);
    } catch (error) {
        showNotification('❌ Ошибка: ' + error.message, true);
    } finally {
        isSaving = false;
    }
};

// ============================================
// РЕДАКТИРОВАНИЕ ОТМЕТКИ
// ============================================
/** Пересчитывает день в salaryWeeks, если он отмечен как отредактированный админом */
async function syncAdminEditedDayFromAttendance(employeeId, dateStr) {
    if (!employeeId || !dateStr) return;
    const dateObj = new Date(dateStr + 'T00:00:00Z');
    if (Number.isNaN(dateObj.getTime())) return;
    const weekKey = getWeekKeyUTC(dateObj);
    const weekDocId = employeeId + '_' + weekKey;
    const dayIndex = dateObj.getUTCDay() === 0 ? 6 : dateObj.getUTCDay() - 1;

    let weekData = allWeeks[weekDocId];
    try {
        const weekSnap = await getDoc(doc(db, 'salaryWeeks', weekDocId));
        if (weekSnap.exists()) weekData = { id: weekDocId, ...weekSnap.data() };
    } catch (e) { /* используем локальную копию */ }
    if (!weekData || weekData.adminEditedDays?.[dayIndex] !== true) return;

    const q = query(
        collection(db, 'attendance'),
        where('employeeId', '==', employeeId),
        where('date', '==', dateStr)
    );
    const snap = await getDocs(q);
    const logs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const dayInfo = logs.length > 0
        ? calculateDayHoursFromLogs(logs)
        : { totalHoursDecimal: 0 };
    const sorted = [...logs].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    const firstIn = sorted.find(l => l.type === 'in');
    const lastOut = [...sorted].reverse().find(l => l.type === 'out');
    const hours = Math.round((Number(dayInfo.totalHoursDecimal) || 0) * 100) / 100;

    const workDays = [...(weekData.workDays || [false, false, false, false, false, false, false])];
    const hoursArr = [...(weekData.hours || [0, 0, 0, 0, 0, 0, 0])];
    const workStart = [...(weekData.workStart || ['', '', '', '', '', '', ''])];
    const workEnd = [...(weekData.workEnd || ['', '', '', '', '', '', ''])];
    workDays[dayIndex] = hours > 0;
    hoursArr[dayIndex] = hours;
    workStart[dayIndex] = firstIn ? new Date(firstIn.timestamp).toTimeString().slice(0, 5) : '';
    workEnd[dayIndex] = lastOut ? new Date(lastOut.timestamp).toTimeString().slice(0, 5) : '';

    await setDoc(doc(db, 'salaryWeeks', weekDocId), {
        employeeId,
        weekKey,
        workDays,
        hours: hoursArr,
        workStart,
        workEnd,
        updatedBy: 'admin',
        updatedAt: new Date().toISOString()
    }, { merge: true });
}

function findAttendanceLogById(attendanceId) {
    for (const logs of Object.values(allAttendance)) {
        const found = (logs || []).find(l => l.id === attendanceId);
        if (found) return found;
    }
    return null;
}

/**
 * Собирает timestamp для даты (UTC-дата, как в date у отметок) и локального времени ЧЧ:ММ.
 * Важно: обычный new Date(date + 'T' + time) в ранние часы по МСК даёт другую UTC-дату.
 */
function buildAttendanceTimestamp(dateStr, timeStr) {
    const dateParts = String(dateStr || '').split('-').map(Number);
    const timeParts = String(timeStr || '').split(':').map(Number);
    if (dateParts.length !== 3 || timeParts.length !== 2) return null;
    const [y, m, d] = dateParts;
    const [hh, mm] = timeParts;
    if (![y, m, d, hh, mm].every(Number.isFinite)) return null;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    const dt = new Date(y, m - 1, d, hh, mm, 0, 0);
    if (Number.isNaN(dt.getTime())) return null;
    const targetUTC = Date.UTC(y, m - 1, d);
    const actualUTC = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
    const dayShift = Math.round((targetUTC - actualUTC) / 86400000);
    if (dayShift !== 0) dt.setTime(dt.getTime() + dayShift * 86400000);
    return dt.toISOString();
}

window.editAttendanceTime = function(attendanceId, currentTimestamp, currentDateStr) {
    const date = new Date(currentTimestamp);
    const hasValidDate = !Number.isNaN(date.getTime());
    const currentTime = hasValidDate ? date.toTimeString().slice(0, 5) : '';
    const defaultDate = (currentDateStr && /^\d{4}-\d{2}-\d{2}$/.test(currentDateStr))
        ? currentDateStr
        : (hasValidDate ? date.toISOString().slice(0, 10) : '');
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;
    title.textContent = '✏️ Редактировать время';
    sub.textContent = 'Измените время отметки';
    body.innerHTML = `
        <div class="field"><label>Новое время (ЧЧ:ММ)</label><input type="time" id="editTimeInput" value="${currentTime}" step="60"></div>
        <div class="field"><label>Новая дата</label><input type="date" id="editDateInput" value="${defaultDate}"></div>
    `;
    actions.innerHTML = `
        <button class="btn btn-amber" id="modalSaveBtn">💾 Сохранить</button>
        <button class="btn btn-ghost" id="modalCancelBtn">Отмена</button>
        <button class="btn btn-red" id="modalDeleteBtn">🗑️ Удалить</button>
    `;
    modal.classList.add('active');

    document.getElementById('modalSaveBtn').addEventListener('click', async () => {
        const newTime = document.getElementById('editTimeInput')?.value;
        const newDate = document.getElementById('editDateInput')?.value;
        if (!newTime || !newDate) { showNotification('❌ Заполните все поля', true); return; }
        if (!/^\d{2}:\d{2}$/.test(newTime) || !/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
            showNotification('❌ Некорректное время или дата', true);
            return;
        }
        const timeParts = newTime.split(':');
        if (parseInt(timeParts[0]) > 23 || parseInt(timeParts[1]) > 59) {
            showNotification('❌ Некорректное время', true);
            return;
        }
        const newTimestamp = buildAttendanceTimestamp(newDate, newTime);
        if (!newTimestamp) {
            showNotification('❌ Некорректное время или дата', true);
            return;
        }
        const newWeekKey = getWeekKeyUTC(new Date(newDate + 'T00:00:00Z'));
        try {
            const originalLog = findAttendanceLogById(attendanceId);
            await updateDoc(doc(db, 'attendance', attendanceId), {
                timestamp: newTimestamp,
                date: newDate,
                weekKey: newWeekKey
            });
            // Если день был отредактирован админом — синхронизируем часы/время в salaryWeeks
            if (originalLog?.employeeId) {
                const affectedDates = new Set([newDate]);
                if (originalLog.date) affectedDates.add(originalLog.date);
                for (const dateStr of affectedDates) {
                    try {
                        await syncAdminEditedDayFromAttendance(originalLog.employeeId, dateStr);
                    } catch (syncError) {
                        console.warn('Не удалось обновить день в salaryWeeks:', syncError);
                    }
                }
            }
            modal.classList.remove('active');
            showNotification('✅ Время обновлено');
        } catch (error) {
            showNotification('❌ Ошибка: ' + error.message, true);
        }
    });
    document.getElementById('modalDeleteBtn').addEventListener('click', async () => {
        if (!confirm('Удалить эту отметку?')) return;
        try {
            await deleteDoc(doc(db, 'attendance', attendanceId));
            modal.classList.remove('active');
            showNotification('🗑️ Отметка удалена');
        } catch (error) {
            showNotification('❌ Ошибка: ' + error.message, true);
        }
    });
    document.getElementById('modalCancelBtn').addEventListener('click', () => modal.classList.remove('active'));
};

// ============================================
// УВЕДОМЛЕНИЯ
// ============================================
function showNotification(message, isError = false) {
    let el = document.getElementById('notif');
    if (!el) {
        el = document.createElement('div');
        el.id = 'notif';
        el.style.cssText = `
            position: fixed; bottom: 30px; right: 30px;
            background: var(--teal); color: #0c1520;
            padding: 15px 25px; border-radius: 12px;
            font-weight: bold; opacity: 0;
            transition: opacity 0.4s; z-index: 9999;
            box-shadow: 0 4px 20px rgba(0,0,0,0.3);
            font-family: var(--mono); max-width: 90%;
        `;
        document.body.appendChild(el);
    }
    el.textContent = message;
    el.className = 'notification show';
    el.style.opacity = '1';
    if (isError) { el.style.background = 'var(--red)'; el.style.color = '#fff'; }
    else { el.style.background = 'var(--teal)'; el.style.color = '#0c1520'; }
    clearTimeout(el._timer);
    el._timer = setTimeout(() => { el.classList.remove('show'); el.style.opacity = '0'; }, 3000);
}

// ============================================
// ★ УВЕДОМЛЕНИЯ О ЗАПРОСАХ ЗП
// Скрываем уведомления о запросах, которые уже выплачены (включая старые
// уведомления без data — сопоставляем по имени сотрудника и периоду).
// ============================================
function normalizeNotificationText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function weekRangeFromKey(weekKey) {
    try {
        const dates = getWeekDatesFromWeekKey(weekKey);
        return `${formatDateShort(dates[0])} – ${formatDateShort(dates[6])}`;
    } catch {
        return '';
    }
}

function notificationMatchesRequest(notification, request) {
    if (!notification || !request) return false;
    const data = notification.data || {};
    if (data.requestId && String(data.requestId) === String(request.id)) return true;
    if (data.employeeId && data.weekKey
        && data.employeeId === request.employeeId && data.weekKey === request.weekKey) return true;
    if (notification.type !== 'salary_request') return false;
    const body = normalizeNotificationText(notification.body);
    const name = normalizeNotificationText(request.employeeName);
    if (!body || !name) return false;
    const range = normalizeNotificationText(request.weekRange || weekRangeFromKey(request.weekKey));
    return body.startsWith(name + ':') && (!range || body.includes('за ' + range));
}

function isAdminNotificationVisible(notification) {
    if (!notification || notification.type !== 'salary_request') return true;
    const data = notification.data || {};
    if (data.requestId) {
        const byId = Object.values(allRequests).find(r => String(r.id) === String(data.requestId));
        if (byId) return byId.status !== 'paid';
    }
    if (data.employeeId && data.weekKey) {
        const byKey = allRequests[data.employeeId + '_' + data.weekKey];
        if (byKey) return byKey.status !== 'paid';
    }
    const matched = Object.values(allRequests).find(r => notificationMatchesRequest(notification, r));
    if (matched) return matched.status !== 'paid';
    return true;
}

function refreshAdminNotifications() {
    try {
        notificationCenterController?.refresh?.();
    } catch (err) {
        console.warn('refreshAdminNotifications:', err);
    }
}

async function markAdminSalaryNotificationsRead(request) {
    try {
        const snap = await getDocs(query(
            collection(db, 'notifications'),
            where('audience', '==', 'admin')
        ));
        const tasks = [];
        snap.forEach(d => {
            const notification = { id: d.id, ...d.data() };
            if (notification.type !== 'salary_request' || notification.read === true) return;
            if (!notificationMatchesRequest(notification, request)) return;
            tasks.push(updateDoc(doc(db, 'notifications', d.id), {
                read: true,
                readAt: new Date().toISOString()
            }));
        });
        if (tasks.length) await Promise.all(tasks);
    } catch (err) {
        console.warn('markAdminSalaryNotificationsRead:', err);
    }
}

// ============================================
// ★ БАННЕР ВСЕХ АКТИВНЫХ ЗАПРОСОВ
// ============================================
function renderRequestsBanner() {
    const banner = document.getElementById('requestsBanner');
    const text = document.getElementById('requestsBannerText');
    const btn = document.getElementById('requestsBannerBtn');
    if (!banner || !text) return;

    const reqsZp = Object.values(allRequests).filter(r => r.status === 'pending');
    const reqsAdv = Object.values(allAdvanceRequests);

    if (reqsZp.length === 0 && reqsAdv.length === 0) {
        banner.classList.remove('active');
        return;
    }

    banner.classList.add('active');
    
    let totalZp = reqsZp.reduce((sum, r) => sum + (r.netPay || r.finalPay || 0), 0);
    let totalAdv = reqsAdv.reduce((sum, r) => sum + (r.amount || 0), 0);

    let html = '';
    if (reqsZp.length > 0) html += `💰 ${reqsZp.length} ЗП (${totalZp.toLocaleString()} ₽)`;
    if (reqsZp.length > 0 && reqsAdv.length > 0) html += ` | `;
    if (reqsAdv.length > 0) html += `🏦 ${reqsAdv.length} Аванс (${totalAdv.toLocaleString()} ₽)`;

    text.innerHTML = `${html}<small id="requestsBannerSub"></small>`;
    const sub = document.getElementById('requestsBannerSub');
    if (sub) {
        sub.textContent = [
            ...reqsZp.map(r => `${r.employeeName} (ЗП)`),
            ...reqsAdv.map(r => `${r.employeeName} (Аванс)`)
        ].join(' · ');
    }

    if (!btn) return;

    btn.onclick = () => {
        if (reqsZp.length === 1 && reqsAdv.length === 0) window.showRequestDetails(reqsZp[0].id);
        else if (reqsAdv.length === 1 && reqsZp.length === 0) window.showAdvanceDetails(reqsAdv[0].id);
        else showAllRequestsList(reqsZp, reqsAdv);
    };
}
function pluralizeRequests(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return 'активный запрос';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return 'активных запроса';
    return 'активных запросов';
}

function showRequestsList(requests) {
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;

    title.textContent = '💰 Активные запросы';
    sub.textContent = `Всего: ${requests.length}`;

    body.innerHTML = requests.map(r => {
        const amount = (typeof r.netPay === 'number') ? r.netPay : (r.finalPay || 0);
        const dedBadge = r.deductionApplied
            ? `<div style="font-size:.65rem; color:var(--teal); margin-top:2px;">после вычета −${r.deductRatePercent ?? 20}%</div>`
            : '';
        return `
        <div style="background:rgba(62,207,168,.08); border:1px solid var(--teal); 
                    border-radius:10px; padding:12px; margin-bottom:10px;
                    display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap;">
            <div style="flex:1; min-width:0;">
                <div style="font-weight:bold;">${r.employeeName}</div>
                <div style="font-size:.75rem; color:var(--mut);">${r.weekRange} · ${r.days} дн. / ${r.totalHours?.toFixed(1) || '?'} ч</div>
                ${dedBadge}
            </div>
            <div style="text-align:right;">
                <div style="font-weight:bold; color:var(--teal); font-size:1.1rem; font-family:var(--mono);">
                    ${Math.round(amount).toLocaleString()} ₽
                </div>
                <button class="btn-sm teal" style="margin-top:6px; padding:8px 16px; min-height:36px;"
                        onclick="document.getElementById('modalOverlay').classList.remove('active'); 
                                 window.showRequestDetails('${r.id}')">
                    Открыть →
                </button>
            </div>
        </div>
    `;
    }).join('');

    actions.innerHTML = `<button class="btn btn-ghost" id="closeListBtn">Закрыть</button>`;
    modal.classList.add('active');
    document.getElementById('closeListBtn').addEventListener('click', () => modal.classList.remove('active'));
}

// ============================================
// ★ КНОПКА ОТПРАВКИ В BITRIX24
// ============================================
async function sendBitrixReport() {
    const btn = document.getElementById('sendBitrixBtn');
    if (!btn) return;

    const { start, end, weekKey, dates } = getWeekRange(currentSalaryWeek);
    const dateRange = `${formatDateShort(start)} – ${formatDateShort(end)}`;

    if (!confirm(`📤 Отправить отчёт за неделю ${dateRange} в Битрикс24?`)) return;

    btn.disabled = true;
    const originalText = btn.textContent;
    btn.textContent = '⏳ Отправка...';
    btn.style.opacity = '0.6';

    try {
        const docRef = doc(db, 'settings', 'bitrix24');
        const docSnap = await getDoc(docRef);

        if (!docSnap.exists()) {
            showNotification('❌ Настройки Битрикс24 не найдены в Firebase!', true);
            return;
        }

        const webhookData = docSnap.data();
        const webhook = webhookData.webhook;
        const chatId = webhookData.chatId || 'chat1104';

        if (!webhook) {
            showNotification('❌ Вебхук не указан в настройках!', true);
            return;
        }

        const reportData = [];
        let totalSalary = 0;
        let totalEmployees = 0;

        for (const emp of allEmployees) {
            const weekData = getWeekDataForEmployee(emp.id, weekKey, dates);
            if (!weekData.anyData) continue;

            const settings = getEmployeeSettings(emp.id);
            const stats = calculateWeekPay(weekData, settings);
            const activeAdv = Number(allAdvances[emp.id]?.total) || 0;  // ★ остаток аванса
            const payroll = calculatePayroll({
                employeeId: emp.id,
                settings,
                stats,
                weekKey,
                activeAdvance: activeAdv,
                useAdvance: true
            });

            reportData.push({
                name: emp.name || 'Без имени',
                days: stats.days,
                totalHours: stats.totalHours,
                salary: payroll.grossTotal,
                net: payroll.netValue,
                hasDed: payroll.hasDed,
                dedRatePercent: payroll.dedRatePercent,
                activeAdv                                                // ★ передаём в отчёт
            });

            totalSalary += payroll.netValue;
            totalEmployees++;
        }

        if (reportData.length === 0) {
            showNotification('❌ Нет данных для отправки', true);
            return;
        }

        let message = `📊 **ОТЧЁТ ЗА НЕДЕЛЮ ${dateRange}**\n`;
        message += `━━━━━━━━━━━━━━━━━━━━━\n\n`;

        reportData.forEach((emp) => {
            const dedMark = emp.hasDed ? ` (−${emp.dedRatePercent}%)` : '';
            const advMark = emp.activeAdv > 0 ? ` (аванс: −${emp.activeAdv.toLocaleString()} ₽)` : '';
            // ★ защита от undefined/NaN — в Битрикс уйдёт 0, а не "NaN ч" / "NaN ₽"
            const sDays = Number.isFinite(Number(emp.days)) ? Number(emp.days) : 0;
            const sHours = Number.isFinite(Number(emp.totalHours)) ? Number(emp.totalHours) : 0;
            const sNet = Number.isFinite(Number(emp.net)) ? Number(emp.net) : 0;
            message += `👤 **${emp.name}**, ${sDays} дн. / ${sHours.toFixed(2)} ч, **${Math.round(sNet).toLocaleString()} ₽**${dedMark}${advMark}\n`;
        });

        message += `\n━━━━━━━━━━━━━━━━━━━━━\n`;
        // ★ защита от undefined/NaN в итоговой сумме
        const safeTotal = Number.isFinite(Number(totalSalary)) ? Number(totalSalary) : 0;
        message += `📊 **ИТОГО:** ${totalEmployees} сотр. · ${Math.round(safeTotal).toLocaleString()} ₽ (к выплате)`;

        const url = webhook + 'im.message.add.json';
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                DIALOG_ID: chatId,
                MESSAGE: message
            })
        });

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const result = await response.json();

        if (result.error) {
            throw new Error(result.error_description || result.error);
        }

        console.log('✅ Отправлено в Битрикс24:', result);
        showNotification(`✅ Отчёт за ${dateRange} отправлен в Битрикс24!`);

    } catch (error) {
        console.error('❌ Ошибка:', error);
        showNotification('❌ Ошибка отправки: ' + error.message, true);
    } finally {
        btn.disabled = false;
        btn.textContent = originalText;
        btn.style.opacity = '1';
    }
}

document.getElementById('sendBitrixBtn')?.addEventListener('click', sendBitrixReport);

// ============================================
// ★ ДЕТАЛИ ЗАПРОСА НА ЗП
// ============================================
// window.showRequestDetails = function(requestId) {
//     const request = Object.values(allRequests).find(r => r.id === requestId);
//     if (!request) {
//         showNotification('❌ Запрос не найден', true);
//         return;
//     }
    
//     const emp = allEmployees.find(e => e.id === request.employeeId);
//     const dates = getWeekDatesUTC(currentSalaryWeek);
//     const weekData = getWeekDataForEmployee(request.employeeId, request.weekKey, dates);
//     const settings = getEmployeeSettings(request.employeeId);
//     const stats = calculateWeekPay(weekData, settings);
    
//     const modal = document.getElementById('modalOverlay');
//     const body = document.getElementById('modalBody');
//     const actions = document.getElementById('modalActions');
//     const title = document.getElementById('modalTitle');
//     const sub = document.getElementById('modalSub');
//     if (!modal || !body) return;
    
//     title.textContent = `💰 Запрос на ЗП`;
//     sub.textContent = `${request.employeeName} · ${request.weekRange}`;
    
//     const grossAfterAdv = Math.max(0, stats.total - (request.advances || 0));
//     const hasDed = hasDeduction(request.employeeId, settings);
//     const netPay = hasDed ? grossAfterAdv * (1 - DEDUCTION_RATE) : grossAfterAdv;
    
//     body.innerHTML = `
//         <div style="background:rgba(62,207,168,.1); padding:14px; border-radius:10px; margin-bottom:16px; border:1px solid var(--teal);">
//             <div style="color:var(--teal); font-size:.75rem; font-weight:bold; margin-bottom:8px;">
//                 💰 СОТРУДНИК ЗАПРАШИВАЕТ ЗАРПЛАТУ
//             </div>
//             <div style="font-size:.7rem; color:var(--mut);">
//                 Запрос создан: ${new Date(request.createdAt).toLocaleString('ru-RU')}
//             </div>
//         </div>
        
//         <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:16px;">
//             <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
//                 <div style="color:var(--mut); font-size:.7rem;">Дней</div>
//                 <div style="font-size:1.4rem; font-weight:bold; color:var(--amber2);">${stats.days}</div>
//             </div>
//             <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
//                 <div style="color:var(--mut); font-size:.7rem;">Часов</div>
//                 <div style="font-size:1.4rem; font-weight:bold; color:var(--amber2);">${stats.totalHours.toFixed(1)}</div>
//             </div>
//             <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
//                 <div style="color:var(--mut); font-size:.7rem;">ЗП (после вычета 20%)</div>
//                 <div style="font-size:1.4rem; font-weight:bold; color:var(--amber);">${Math.round(afterTax).toLocaleString()} ₽</div>
//             </div>
//             <div style="background:rgba(229,72,77,.1); padding:12px; border-radius:8px; text-align:center; border:1px solid var(--red);">
//                 <div style="color:var(--mut); font-size:.7rem;">Остаток аванса</div>
//                 <div style="font-size:1.4rem; font-weight:bold; color:var(--red);">${activeAdv.toLocaleString()} ₽</div>
//             </div>
//         </div>

//         ${activeAdv > 0 ? `
//             <div style="background:rgba(229,72,77,.1); padding:14px; border-radius:10px; border:1px dashed var(--red); margin-bottom:16px;">
//                 <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
//                     <span style="color:var(--txt); font-size:.85rem; font-weight:600;">Сумма аванса к удержанию:</span>
//                     <div style="display:flex; align-items:center; gap:8px;">
//                         <input type="number" id="adminDeductInput" value="${request.deductAmount !== undefined ? request.deductAmount : activeAdv}" min="0" max="${activeAdv}" step="100" style="width:100px; padding:6px 10px; border-radius:6px; border:1px solid var(--line); background:var(--bg2); color:var(--txt); text-align:right; font-family:var(--mono); font-weight:bold;">
//                         <span style="font-size:.85rem; color:var(--mut);">₽</span>
//                     </div>
//                 </div>
//                 <div style="font-size:.7rem; color:var(--mut); text-align:right; margin-bottom:6px;">
//                     (Сотрудник запросил: ${request.deductAmount !== undefined ? request.deductAmount.toLocaleString() : activeAdv.toLocaleString()} ₽)
//                 </div>
//                 <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid rgba(229,72,77,.3); padding-top:8px;">
//                     <span style="color:var(--teal); font-size:.85rem; font-weight:600;">К выплате на руки:</span>
//                     <span id="adminFinalPay" style="color:var(--teal); font-weight:bold; font-size:1.4rem; font-family:var(--mono);">
//                         ${Math.round(Math.max(0, afterTax - (request.deductAmount !== undefined ? request.deductAmount : activeAdv))).toLocaleString()} ₽
//                     </span>
//                 </div>
//             </div>
//         ` : `
//             <div style="background:rgba(62,207,168,.15); padding:14px; border-radius:10px; border:2px solid var(--teal); text-align:center; margin-bottom:16px;">
//                 <div style="color:var(--mut); font-size:.75rem; margin-bottom:4px;">К ВЫПЛАТЕ</div>
//                 <div style="font-size:2rem; font-weight:bold; color:var(--teal);">${Math.round(afterTax).toLocaleString()} ₽</div>
//             </div>
//         `}
        
//         ${stats.sundayBonus > 0 ? `
//             <div style="background:rgba(255,181,46,.15); padding:10px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--amber); text-align:center;">
//                 <span style="color:var(--mut); font-size:.75rem;">🌟 Надбавка за воскресенье:</span>
//                 <span style="color:var(--amber); font-weight:bold; margin-left:8px;">+${stats.sundayBonus.toLocaleString()} ₽</span>
//             </div>
//         ` : ''}
        
//         <div style="border-top:1px solid var(--line); padding-top:12px;">
//             <div style="color:var(--mut); font-size:.7rem; margin-bottom:8px;">По дням:</div>
//             <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:4px;">
//                 ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((d, i) => {
//                     const src = weekData.daySource[i];
//                     const color = src === 'admin' ? 'var(--amber)' : src === 'attendance' ? 'var(--teal)' : 'var(--line)';
//                     const bg = src === 'admin' ? 'rgba(255,181,46,.15)' : src === 'attendance' ? 'rgba(62,207,168,.15)' : 'rgba(255,255,255,.05)';
//                     const icon = src === 'admin' ? '🔒' : src === 'attendance' ? '📌' : '';
//                     return `
//                         <div style="text-align:center; padding:6px 2px; border-radius:6px; background:${bg}; border:1px solid ${color};">
//                             <div style="font-size:.55rem; color:var(--mut);">${d} ${icon}</div>
//                             <div style="font-weight:bold; font-size:.85rem;">${weekData.hours[i]}ч</div>
//                         </div>
//                     `;
//                 }).join('')}
//             </div>
//         </div>
//     `;
    
//     actions.innerHTML = `
//         <button class="btn btn-amber" id="markPaidBtn" style="background:var(--teal); color:#0c1520; font-weight:bold;">
//             ✅ Оплачено
//         </button>
//         <button class="btn btn-ghost" id="closeRequestBtn">Закрыть</button>
//     `;
    
//     const adminDeductInput = document.getElementById('adminDeductInput');
//     const adminFinalPay = document.getElementById('adminFinalPay');
//     if (adminDeductInput && adminFinalPay) {
//         adminDeductInput.oninput = () => {
//             let deduct = parseFloat(adminDeductInput.value) || 0;
//             if (deduct > activeAdv) deduct = activeAdv;
//             if (deduct < 0) deduct = 0;
//             const finalPay = Math.max(0, afterTax - deduct);
//             adminFinalPay.textContent = Math.round(finalPay).toLocaleString() + ' ₽';
//         };
//     }

//     modal.classList.add('active');
    
//     document.getElementById('markPaidBtn').addEventListener('click', async () => {
//         // Получаем сумму, которую админ решил удержать
//         let actualDeduct = activeAdv;
//         const inputEl = document.getElementById('adminDeductInput');
//         if (inputEl) actualDeduct = parseFloat(inputEl.value) || 0;
        
//         const finalPayToConfirm = Math.max(0, afterTax - actualDeduct);

//         if (!confirm(`✅ Подтвердить выплату ${Math.round(finalPayToConfirm).toLocaleString()} ₽?\n(Из них удержано аванса: ${actualDeduct.toLocaleString()} ₽)`)) return;
        
//         try {
//             await updateDoc(doc(db, 'salaryRequests', requestId), {
//                 status: 'paid',
//                 paidAt: new Date().toISOString(),
//                 paidBy: currentUser?.email || 'admin',
//                 paidAmount: Math.round(finalPayToConfirm)
//             });
//             await logAction('salary_paid', { 
//                 employeeName: request.employeeName, 
//                 amount: Math.round(finalPayToConfirm),
//                 deductedAdvance: actualDeduct
//             });
            
//             // ★ ЧАСТИЧНОЕ СПИСАНИЕ АВАНСА
//             if (actualDeduct > 0 && allAdvances[request.employeeId]?.list) {
//                 let remainingToDeduct = actualDeduct;
                
//                 for (const adv of allAdvances[request.employeeId].list) {
//                     if (remainingToDeduct <= 0) break;
                    
//                     const advRemaining = adv.remainingAmount !== undefined ? adv.remainingAmount : adv.amount;
//                     if (advRemaining <= 0) continue;

//                     const deductFromThis = Math.min(advRemaining, remainingToDeduct);
//                     const newRemaining = advRemaining - deductFromThis;
                    
//                     await updateDoc(doc(db, 'salaryAdvances', adv.id), {
//                         remainingAmount: newRemaining,
//                         // Если остаток 0 — закрываем
//                         status: newRemaining === 0 ? 'repaid' : 'active',
//                         repaidAt: newRemaining === 0 ? new Date().toISOString() : null
//                     });
                    
//                     remainingToDeduct -= deductFromThis;
//                 }
//             }

//             modal.classList.remove('active');
//             showNotification(`✅ Выплата ${request.employeeName} подтверждена!`);
            
//             renderSalary();
//             renderRequestsBanner();
//         } catch (error) {
//             showNotification('❌ Ошибка: ' + error.message, true);
//         }
//     });
    
//     document.getElementById('closeRequestBtn').addEventListener('click', () => modal.classList.remove('active'));
// };

function showAllRequestsList(reqsZp, reqsAdv) {
    const modal = document.getElementById('modalOverlay');
    document.getElementById('modalTitle').textContent = 'Активные запросы';
    let html = '';
    reqsZp.forEach(r => {
        html += `<div style="padding:10px; border-bottom:1px solid var(--line); display:flex; justify-content:space-between; align-items:center;">
            <div><b>${r.employeeName}</b> <span style="color:var(--mut); font-size:.8rem;">(ЗП)</span></div>
            <button class="btn-sm teal" onclick="document.getElementById('modalOverlay').classList.remove('active'); window.showRequestDetails('${r.id}')">Открыть</button>
        </div>`;
    });
    reqsAdv.forEach(r => {
        html += `<div style="padding:10px; border-bottom:1px solid var(--line); display:flex; justify-content:space-between; align-items:center;">
            <div><b>${r.employeeName}</b> <span style="color:var(--mut); font-size:.8rem;">(Аванс)</span></div>
            <button class="btn-sm teal" onclick="document.getElementById('modalOverlay').classList.remove('active'); window.showAdvanceDetails('${r.id}')">Открыть</button>
        </div>`;
    });
    document.getElementById('modalBody').innerHTML = html;
    document.getElementById('modalActions').innerHTML = `<button class="btn btn-ghost" onclick="document.getElementById('modalOverlay').classList.remove('active')">Закрыть</button>`;
    modal.classList.add('active');
}

window.showAdvanceDetails = function(requestId) {
    const request = Object.values(allAdvanceRequests).find(r => r.id === requestId);
    if (!request) return;
    
    const modal = document.getElementById('modalOverlay');
    document.getElementById('modalTitle').textContent = `🏦 Запрос на Аванс`;
    document.getElementById('modalSub').textContent = `${request.employeeName} · ${new Date(request.createdAt).toLocaleDateString()}`;
    
    document.getElementById('modalBody').innerHTML = `
        <div style="background:rgba(255,255,255,.05); padding:20px; border-radius:10px; text-align:center; margin-bottom:16px;">
            <div style="color:var(--mut); font-size:.8rem; margin-bottom:8px;">Сумма запроса</div>
            <div style="font-size:2.5rem; font-weight:bold; color:var(--amber);">${request.amount.toLocaleString()} ₽</div>
        </div>
        ${request.comment ? `
            <div style="background:rgba(255,255,255,.02); padding:12px; border-radius:8px; font-size:.85rem; color:var(--mut);">
                💬 <i>${request.comment}</i>
            </div>
        ` : ''}
    `;
    
    document.getElementById('modalActions').innerHTML = `
        <button class="btn btn-amber" id="approveAdvBtn" style="background:var(--teal); color:#0c1520; font-weight:bold;">✅ Выдать аванс</button>
        <button class="btn btn-ghost" id="closeAdvBtn">Закрыть</button>
    `;
    modal.classList.add('active');
    
    document.getElementById('approveAdvBtn').onclick = async () => {
        // if (!confirm(`✅ Подтвердить выдачу аванса ${request.amount.toLocaleString()} ₽?`)) return;
        try {
            await addDoc(collection(db, 'salaryAdvances'), {
                employeeId: request.employeeId,
                employeeName: request.employeeName,
                amount: request.amount,             // Изначальная сумма
                remainingAmount: request.amount,    // ★ Остаток долга
                type: 'advance',
                status: 'active',
                createdAt: new Date().toISOString(),
                comment: request.comment || 'Аванс из системы'
            });
            
            await updateDoc(doc(db, 'salaryAdvanceRequests', requestId), {
                status: 'paid', paidAt: new Date().toISOString()
            });
            await logAction('advance_approved', { 
                employeeName: request.employeeName, 
                amount: request.amount 
            });

            // Уведомление сотруднику о выданном авансе
            createNotification({
                audience: 'employee',
                employeeId: request.employeeId,
                type: 'advance_approved',
                title: 'Аванс выдан',
                body: `${Number(request.amount).toLocaleString('ru-RU')} ₽ зачислено в счёт аванса.`,
                url: 'employee-view.html'
            });

            modal.classList.remove('active');
            showNotification(`✅ Аванс выдан!`);
            renderSalary();
            renderRequestsBanner();
        } catch (e) { showNotification('❌ Ошибка: ' + e.message, true); }
    };
    document.getElementById('closeAdvBtn').onclick = () => modal.classList.remove('active');
};

// ============================================
// ★ ПОДТВЕРЖДЕНИЕ ДЕЙСТВИЙ (без window.confirm)
// Некоторые браузеры/встроенные webview блокируют системные confirm()
// (или пользователь запретил дополнительные диалоги) — тогда клик по кнопке
// «ничего не делает». Рисуем подтверждение прямо в интерфейсе.
// ============================================
function showInlineConfirm(message, { confirmLabel = '✅ Подтвердить', cancelLabel = 'Отмена', danger = false } = {}) {
    const modalBox = document.querySelector('#modalOverlay .modal-box');
    const actions = document.getElementById('modalActions');
    if (!modalBox || !actions) return Promise.resolve(false);

    document.getElementById('inlineConfirmPanel')?.remove();

    const panel = document.createElement('div');
    panel.id = 'inlineConfirmPanel';
    panel.style.cssText = 'background:rgba(255,181,46,.1); border:1px dashed var(--amber); border-radius:10px; padding:14px; margin-top:16px;';
    panel.innerHTML = `
        <div style="font-size:.85rem; line-height:1.5; color:var(--txt); white-space:pre-line; margin-bottom:12px;">${escapeHtml(message)}</div>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
            <button type="button" id="inlineConfirmOk" style="flex:1; min-width:120px; padding:12px; border-radius:10px; border:none; font-weight:700; cursor:pointer; background:${danger ? 'var(--red)' : 'var(--teal)'}; color:${danger ? '#fff' : '#0c1520'};">${escapeHtml(confirmLabel)}</button>
            <button type="button" id="inlineConfirmCancel" style="flex:1; min-width:100px; padding:12px; border-radius:10px; border:1px solid var(--line); background:transparent; color:var(--mut); font-weight:700; cursor:pointer;">${escapeHtml(cancelLabel)}</button>
        </div>
    `;
    modalBox.insertBefore(panel, actions);
    actions.style.display = 'none';

    return new Promise(resolve => {
        const cleanup = (result) => {
            panel.remove();
            actions.style.display = '';
            resolve(result);
        };
        panel.querySelector('#inlineConfirmOk').addEventListener('click', () => cleanup(true));
        panel.querySelector('#inlineConfirmCancel').addEventListener('click', () => cleanup(false));
        // ★ Показываем панель подтверждения сразу: в длинной модалке она внизу.
        modalBox.scrollTop = modalBox.scrollHeight;
        try { panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch {}
    });
}

function showAppConfirm({ title = 'Подтверждение', message = '', confirmLabel = '✅ Подтвердить', cancelLabel = 'Отмена', danger = false } = {}) {
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const titleEl = document.getElementById('modalTitle');
    const subEl = document.getElementById('modalSub');
    if (!modal || !body || !actions || !titleEl) return Promise.resolve(false);

    titleEl.textContent = title;
    if (subEl) subEl.textContent = '';
    body.innerHTML = `<div style="font-size:.9rem; line-height:1.5; white-space:pre-line;">${escapeHtml(message)}</div>`;
    actions.innerHTML = `
        <button type="button" class="btn" id="appConfirmOk" style="flex:1; min-width:120px; padding:12px; border-radius:10px; border:none; font-weight:700; cursor:pointer; background:${danger ? 'var(--red)' : 'var(--teal)'}; color:${danger ? '#fff' : '#0c1520'};">${escapeHtml(confirmLabel)}</button>
        <button type="button" class="btn btn-ghost" id="appConfirmCancel">${escapeHtml(cancelLabel)}</button>
    `;
    modal.classList.add('active');

    return new Promise(resolve => {
        const done = (result) => {
            modal.classList.remove('active');
            resolve(result);
        };
        document.getElementById('appConfirmOk').addEventListener('click', () => done(true));
        document.getElementById('appConfirmCancel').addEventListener('click', () => done(false));
    });
}

function showRequestDetailsImpl(requestId) {
    const request = Object.values(allRequests).find(r => r.id === requestId);
    if (!request) {
        showNotification('❌ Запрос не найден', true);
        return;
    }
    
    const emp = allEmployees.find(e => e.id === request.employeeId);
    const dates = getWeekDatesFromWeekKey(request.weekKey);
    const weekData = getWeekDataForEmployee(request.employeeId, request.weekKey, dates);
    const settings = getEmployeeSettings(request.employeeId);
    const stats = calculateWeekPay(weekData, settings);
    
    const modal = document.getElementById('modalOverlay');
    const body = document.getElementById('modalBody');
    const actions = document.getElementById('modalActions');
    const title = document.getElementById('modalTitle');
    const sub = document.getElementById('modalSub');
    if (!modal || !body) return;
    
    title.textContent = `💰 Запрос на ЗП`;
    sub.textContent = `${request.employeeName} · ${request.weekRange}`;
    
    // ★ РАСЧЁТ: оклад + надбавки/ретушь − процент − ручные вычеты − аванс.
    // Аванс к удержанию берём из запроса сотрудника (request.deductAmount), а не весь остаток:
    // сотрудник мог выбрать 0 или только часть суммы.
    const activeAdv = Number(allAdvances[request.employeeId]?.total) || 0;
    const hasRequestedDeduct = request.deductAmount !== undefined && request.deductAmount !== null;
    const requestedDeductRaw = hasRequestedDeduct ? Number(request.deductAmount) : activeAdv;
    const requestedDeduct = Number.isFinite(requestedDeductRaw) ? Math.max(0, requestedDeductRaw) : 0;
    const initialDeduct = Math.min(requestedDeduct, activeAdv);
    const payroll = calculatePayroll({
        employeeId: request.employeeId,
        settings,
        stats,
        weekKey: request.weekKey,
        activeAdvance: initialDeduct,
        useAdvance: true
    });
    const { hasDed, netValue: netPay } = payroll;
    const manualDeductions = payroll.adjustments.deductionsTotal;
    // Сумма, которую запросил сотрудник (для подсказки в поле «Финальная»)
    const requestedAmountRaw = Number(request.netPay ?? request.finalPay);
    const requestedAmount = Number.isFinite(requestedAmountRaw) ? Math.round(requestedAmountRaw) : Math.round(netPay);
    
    body.innerHTML = `
        <div style="background:rgba(62,207,168,.1); padding:14px; border-radius:10px; margin-bottom:16px; border:1px solid var(--teal);">
            <div style="color:var(--teal); font-size:.75rem; font-weight:bold; margin-bottom:8px;">
                💰 СОТРУДНИК ЗАПРАШИВАЕТ ЗАРПЛАТУ
            </div>
            <div style="font-size:.7rem; color:var(--mut);">
                Запрос создан: ${new Date(request.createdAt).toLocaleString('ru-RU')}
            </div>
        </div>
        
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:16px;">
            <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
                <div style="color:var(--mut); font-size:.7rem;">Дней</div>
                <div style="font-size:1.4rem; font-weight:bold; color:var(--amber2);">${stats.days}</div>
            </div>
            <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
                <div style="color:var(--mut); font-size:.7rem;">Часов</div>
                <div style="font-size:1.4rem; font-weight:bold; color:var(--amber2);">${stats.totalHours.toFixed(1)}</div>
            </div>
            <div style="background:rgba(255,255,255,.05); padding:12px; border-radius:8px; text-align:center;">
                <div style="color:var(--mut); font-size:.7rem;">К выплате до аванса</div>
                <div id="adminAfterTaxDisplay" style="font-size:1.4rem; font-weight:bold; color:var(--amber);">${Math.round(payroll.netBeforeAdvance).toLocaleString()} ₽</div>
            </div>
            <div style="background:rgba(229,72,77,.1); padding:12px; border-radius:8px; text-align:center; border:1px solid var(--red);">
                <div style="color:var(--mut); font-size:.7rem;">Остаток аванса</div>
                <div style="font-size:1.4rem; font-weight:bold; color:var(--red);">${activeAdv.toLocaleString()} ₽</div>
            </div>
        </div>

        ${payoutAdjustmentEditorHtml(payroll.adjustments, settings.role)}

        <!-- ★ Ручная корректировка: только финальная сумма (на руки) -->
        <div style="background:rgba(255,181,46,.08); padding:12px 14px; border-radius:10px; margin-bottom:16px; border:1px dashed var(--amber);">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                <label for="adminFinalPayInput" style="font-size:.8rem; color:var(--teal); font-weight:600;">💵 К выплате на руки (финальная):</label>
                <div style="display:flex; align-items:center; gap:6px;">
                    <input type="number" id="adminFinalPayInput" 
                           value="" 
                           placeholder="${Math.round(netPay)}"
                           min="0" step="100" inputmode="numeric"
                           style="width:140px; padding:8px 10px; border-radius:6px; border:1px solid var(--teal); background:rgba(62,207,168,.08); color:var(--txt); text-align:right; font-family:var(--mono); font-weight:bold; font-size:1rem;">
                    <span style="font-size:.85rem; color:var(--mut);">₽</span>
                </div>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:10px; padding-top:8px; border-top:1px dashed rgba(255,181,46,.3); font-size:.75rem; color:var(--mut);">
                <span>Сумма к начислению (до вычета):</span>
                <b id="adminGrossInfo" style="color:var(--amber2); font-family:var(--mono); white-space:nowrap;">${Math.round(payroll.grossTotal).toLocaleString()} ₽</b>
            </div>
            <div style="font-size:.65rem; color:var(--mut); margin-top:8px;">
                💡 По умолчанию (если поле оставить пустым) — ${Math.round(netPay).toLocaleString()} ₽${requestedAmount !== Math.round(netPay) ? `, сотрудник запросил ${requestedAmount.toLocaleString()} ₽` : ''}. Можно ввести сумму «на руки» вручную — начисление и расшифровка пересчитаются.
            </div>
        </div>

        <div id="adminPayrollBreakdown">${payrollBreakdownHtml(payroll, settings.role)}</div>

        ${activeAdv > 0 ? `
            <div style="background:rgba(229,72,77,.1); padding:14px; border-radius:10px; border:1px dashed var(--red); margin-bottom:16px;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                    <span style="color:var(--txt); font-size:.85rem; font-weight:600;">Сумма аванса к удержанию:</span>
                    <div style="display:flex; align-items:center; gap:8px;">
                        <input type="number" id="adminDeductInput" value="${initialDeduct}" min="0" max="${activeAdv}" step="100" style="width:100px; padding:6px 10px; border-radius:6px; border:1px solid var(--line); background:var(--bg2); color:var(--txt); text-align:right; font-family:var(--mono); font-weight:bold;">
                        <span style="font-size:.85rem; color:var(--mut);">₽</span>
                    </div>
                </div>
                <div style="font-size:.7rem; color:var(--mut); text-align:right; margin-bottom:6px;">
                    (Сотрудник запросил: ${requestedDeduct.toLocaleString()} ₽)
                </div>
                <div style="display:flex; justify-content:space-between; align-items:center; border-top:1px solid rgba(229,72,77,.3); padding-top:8px;">
                    <span style="color:var(--teal); font-size:.85rem; font-weight:600;">К выплате на руки:</span>
                    <span id="adminFinalPay" style="color:var(--teal); font-weight:bold; font-size:1.4rem; font-family:var(--mono);">
                        ${Math.round(netPay).toLocaleString()} ₽
                    </span>
                </div>
            </div>
        ` : `
            <div style="background:rgba(62,207,168,.15); padding:14px; border-radius:10px; border:2px solid var(--teal); text-align:center; margin-bottom:16px;">
                <div style="color:var(--mut); font-size:.75rem; margin-bottom:4px;">К ВЫПЛАТЕ</div>
                <div id="adminFinalPayBig" style="font-size:2rem; font-weight:bold; color:var(--teal);">${Math.round(netPay).toLocaleString()} ₽</div>
            </div>
        `}
        
        ${stats.sundayBonus > 0 ? `
            <div style="background:rgba(255,181,46,.15); padding:10px; border-radius:8px; margin-bottom:12px; border:1px dashed var(--amber); text-align:center;">
                <span style="color:var(--mut); font-size:.75rem;">🌟 Надбавка за воскресенье:</span>
                <span style="color:var(--amber); font-weight:bold; margin-left:8px;">+${stats.sundayBonus.toLocaleString()} ₽</span>
            </div>
        ` : ''}
        
        <div style="border-top:1px solid var(--line); padding-top:12px;">
            <div style="color:var(--mut); font-size:.7rem; margin-bottom:8px;">По дням:</div>
            <div style="display:grid; grid-template-columns:repeat(7,1fr); gap:4px;">
                ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((d, i) => {
                    const src = weekData.daySource[i];
                    const color = src === 'admin' ? 'var(--amber)' : src === 'attendance' ? 'var(--teal)' : 'var(--line)';
                    const bg = src === 'admin' ? 'rgba(255,181,46,.15)' : src === 'attendance' ? 'rgba(62,207,168,.15)' : 'rgba(255,255,255,.05)';
                    const icon = src === 'admin' ? '🔒' : src === 'attendance' ? '📌' : '';
                    return `
                        <div style="text-align:center; padding:6px 2px; border-radius:6px; background:${bg}; border:1px solid ${color};">
                            <div style="font-size:.55rem; color:var(--mut);">${d} ${icon}</div>
                            <div style="font-weight:bold; font-size:.85rem;">${weekData.hours[i]}ч</div>
                        </div>
                    `;
                }).join('')}
            </div>
        </div>
    `;
    
    actions.innerHTML = `
        <button class="btn btn-amber" id="markPaidBtn" style="background:var(--teal); color:#0c1520; font-weight:bold;">
            ✅ Оплачено
        </button>
        <button class="btn btn-red" id="cancelRequestBtn" style="background:var(--red); color:#fff; border-color:var(--red);">
            ❌ Отменить
        </button>
        <button class="btn btn-ghost" id="closeRequestBtn">Закрыть</button>
    `;
    
    // ★ Черновик надбавок/вычетов/ретуши из редактора модалки
    function readDraftAdjustments() {
        const bonusLines = readAdjustmentLines('bonus');
        const sysadminLine = readSysadminBonusLineFromEditor();
        if (sysadminLine) bonusLines.push(sysadminLine);
        return {
            deductions: readAdjustmentLines('deduction'),
            bonuses: bonusLines,
            retouch: readRetouchDraft()
        };
    }

    function getDraftTotals() {
        return getAdjustmentTotals(readDraftAdjustments());
    }

    function renderAdminBreakdown(draftTotals, gross) {
        const bd = document.getElementById('adminPayrollBreakdown');
        if (!bd) return;
        const percentDeduction = payroll.dedRate > 0
            ? getDeductionBase(gross, draftTotals.retouchAmount, draftTotals.bonusesTotal) * payroll.dedRate
            : 0;
        bd.innerHTML = payrollBreakdownHtml({
            adjustments: draftTotals,
            percentDeduction,
            dedRatePercent: payroll.dedRatePercent
        }, settings.role);
    }

    // ★ Надбавка «6% САМОЗАНЯТОСТЬ»: строка-надбавка, сумма которой считается автоматически
    function getSelfEmploymentRow() {
        return document.querySelector('#adjBonusesList .adj-line[data-self-employment="1"]');
    }

    function syncSelfEmploymentUI() {
        const btn = document.getElementById('selfEmploymentBtn');
        if (!btn) return;
        const active = !!getSelfEmploymentRow();
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        const icon = btn.querySelector('.se-icon');
        if (icon) icon.textContent = active ? '✓' : '＋';
    }

    function calcSelfEmploymentBase() {
        const retouch = readRetouchDraft();
        const retouchAmount = retouch.enabled ? (Number(retouch.rate) || 0) * (Number(retouch.count) || 0) : 0;
        const selfRow = getSelfEmploymentRow();
        let otherBonuses = 0;
        document.querySelectorAll('#adjBonusesList .adj-line').forEach(row => {
            if (row === selfRow) return;
            otherBonuses += parseFloat(row.querySelector('.adj-amount')?.value) || 0;
        });
        const sysadminLine = readSysadminBonusLineFromEditor();
        if (sysadminLine) otherBonuses += Number(sysadminLine.amount) || 0;
        return Math.max(0, (Number(stats.total) || 0) + otherBonuses + retouchAmount);
    }

    function applySelfEmploymentAmount() {
        const row = getSelfEmploymentRow();
        if (!row) return;
        const amount = Math.round(calcSelfEmploymentBase() * SELF_EMPLOYMENT_RATE);
        const amountInput = row.querySelector('.adj-amount');
        if (amountInput) amountInput.value = amount;
    }

    function recalcAdminTotals(source) {
        // source = 'gross' (изменились надбавки/вычеты/ретушь/аванс) | 'final' (админ ввёл сумму на руки)
        const finalInputEl = document.getElementById('adminFinalPayInput');
        const afterTaxEl = document.getElementById('adminAfterTaxDisplay');
        const finalPayEl = document.getElementById('adminFinalPay');
        const finalPayBigEl = document.getElementById('adminFinalPayBig');
        const grossInfoEl = document.getElementById('adminGrossInfo');
        const deductEl = document.getElementById('adminDeductInput');

        const taxRate = payroll.dedRate;
        const draftTotals = getDraftTotals();
        const manualDeduction = draftTotals.deductionsTotal;
        // ★ Ретушь и надбавки администратора не облагаются вычетом — учитываем их отдельно.
        const retouchAmount = Number(draftTotals.retouchAmount) || 0;
        const bonusesAmount = Number(draftTotals.bonusesTotal) || 0;
        const nonDeductibleAmount = retouchAmount + bonusesAmount;
        const afterTaxFor = (grossValue) => grossValue - getDeductionBase(grossValue, retouchAmount, bonusesAmount) * taxRate;

        const autoGross = (Number(stats.total) || 0) + draftTotals.additionsTotal;
        let gross = autoGross;
        let deduct = parseFloat(deductEl?.value) || 0;
        deduct = Math.min(Math.max(deduct, 0), activeAdv);
        const autoFinalPay = Math.max(0, afterTaxFor(autoGross) - manualDeduction - deduct);

        // ★ Пустое поле = выплатить автоматически рассчитанную сумму (без ручного переопределения).
        // Значение в поле — только явный ручной ввод администратора.
        const finalRaw = finalInputEl ? String(finalInputEl.value ?? '').trim() : '';
        const manualFinalVal = finalRaw === '' ? NaN : Number(finalRaw);
        const hasManualFinal = finalRaw !== '' && Number.isFinite(manualFinalVal) && manualFinalVal >= 0;
        let finalPay;

        if (source === 'final' && hasManualFinal) {
            // Админ ввёл финальную сумму → считаем gross обратным ходом (для расшифровки)
            // final + deduct + manual = gross − (gross − ретушь − надбавки) × rate
            finalPay = Math.max(0, manualFinalVal);
            const afterTax = finalPay + deduct + manualDeduction;
            const rateLeft = 1 - taxRate;
            gross = rateLeft > 0
                ? (afterTax - nonDeductibleAmount * taxRate) / rateLeft
                : afterTax;
            gross = Math.max(0, gross);
        } else if (hasManualFinal) {
            // Изменились надбавки/вычеты/ретушь/аванс → пересчитываем сумму,
            // сохраняя ручной ввод только если он был задан явно
            gross = autoGross;
            finalPay = autoFinalPay;
            if (finalInputEl) finalInputEl.value = Math.round(finalPay);
        } else {
            // Поле пустое — финальная сумма рассчитывается автоматически
            gross = autoGross;
            finalPay = autoFinalPay;
        }

        // Обновляем отображение
        if (finalInputEl) finalInputEl.placeholder = String(Math.round(autoFinalPay));
        const newAfterTax = Math.max(0, afterTaxFor(gross) - manualDeduction);
        if (afterTaxEl) afterTaxEl.textContent = Math.round(newAfterTax).toLocaleString() + ' ₽';
        if (finalPayEl) finalPayEl.textContent = Math.round(finalPay).toLocaleString() + ' ₽';
        if (finalPayBigEl) finalPayBigEl.textContent = Math.round(finalPay).toLocaleString() + ' ₽';
        if (grossInfoEl) grossInfoEl.textContent = Math.round(gross).toLocaleString() + ' ₽';

        renderAdminBreakdown(draftTotals, gross);
    }

    // ★ Изменение надбавок/вычетов/ретуши → пересчёт начисления и финальной суммы
    function onAdjustmentsChanged() {
        applySelfEmploymentAmount();
        syncSelfEmploymentUI();
        const draftTotals = getDraftTotals();
        updateRetouchTotal();
        recalcAdminTotals('gross');
    }

    // ★ Кнопка «6% САМОЗАНЯТОСТЬ»: включает/выключает надбавку и пересчитывает сумму
    function toggleSelfEmployment() {
        const list = document.getElementById('adjBonusesList');
        if (!list) return;
        const existing = getSelfEmploymentRow();
        if (existing) {
            existing.remove();
        } else {
            const draft = list.querySelector('.adj-line-draft');
            const rowHtml = adjustmentLineHtml('bonus', {
                label: SELF_EMPLOYMENT_LABEL,
                amount: 0
            }, { selfEmployment: true });
            if (draft) draft.insertAdjacentHTML('beforebegin', rowHtml);
            else list.insertAdjacentHTML('beforeend', rowHtml);
        }
        onAdjustmentsChanged();
    }

    document.getElementById('adminFinalPayInput')?.addEventListener('input', () => recalcAdminTotals('final'));
    document.getElementById('adminDeductInput')?.addEventListener('input', () => recalcAdminTotals('gross'));
    document.getElementById('selfEmploymentBtn')?.addEventListener('click', toggleSelfEmployment);

    const payoutEditor = document.getElementById('payoutAdjustmentEditor');
    payoutEditor?.addEventListener('input', onAdjustmentsChanged);
    payoutEditor?.addEventListener('change', onAdjustmentsChanged);

    modal.classList.add('active');
    
    const markPaidBtn = document.getElementById('markPaidBtn');
    const cancelRequestBtn = document.getElementById('cancelRequestBtn');
    const resetActionButtons = () => {
        if (markPaidBtn) {
            markPaidBtn.disabled = false;
            markPaidBtn.dataset.busy = '';
            markPaidBtn.textContent = '✅ Оплачено';
        }
        if (cancelRequestBtn) {
            cancelRequestBtn.disabled = false;
            cancelRequestBtn.dataset.busy = '';
            cancelRequestBtn.textContent = '❌ Отменить';
        }
    };

    markPaidBtn.addEventListener('click', async () => {
        if (markPaidBtn.dataset.busy === '1') return;
        try {
            // ★ Финальная сумма к выплате: поле может быть пустым (тогда считаем автоматически).
            // Непустое поле трактуем как ручной ввод администратора только если это корректное число.
            const finalInputEl = document.getElementById('adminFinalPayInput');
            const finalRaw = finalInputEl ? String(finalInputEl.value ?? '').trim() : '';
            const manualFinalVal = finalRaw === '' ? NaN : Number(finalRaw);
            const hasManualFinal = finalRaw !== '' && Number.isFinite(manualFinalVal) && manualFinalVal >= 0;

            // Удержание аванса
            let actualDeduct = activeAdv;
            const deductInputEl = document.getElementById('adminDeductInput');
            if (deductInputEl) actualDeduct = parseFloat(deductInputEl.value) || 0;
            actualDeduct = Math.min(Math.max(actualDeduct, 0), activeAdv);

            const taxRate = payroll.dedRate;
            const draftTotals = getDraftTotals();
            const draftAdjustments = {
                deductions: draftTotals.deductions,
                bonuses: draftTotals.bonuses,
                retouch: draftTotals.retouch
            };
            const manualDeduction = draftTotals.deductionsTotal;
            // ★ Ретушь и надбавки администратора не облагаются вычетом — исключаем их из базы.
            const retouchAmount = Number(draftTotals.retouchAmount) || 0;
            const bonusesAmount = Number(draftTotals.bonusesTotal) || 0;
            const nonDeductibleAmount = retouchAmount + bonusesAmount;
            const calculatedTotal = (Number(stats.total) || 0) + draftTotals.additionsTotal;
            const calculatedAfterTax = calculatedTotal - getDeductionBase(calculatedTotal, retouchAmount, bonusesAmount) * taxRate;

            // ★ Финальная сумма на руки: если админ ввёл вручную — берём её, иначе считаем автоматически
            let finalPayToConfirm;
            if (hasManualFinal) {
                finalPayToConfirm = Math.round(manualFinalVal);
            } else {
                finalPayToConfirm = Math.round(Math.max(0, calculatedAfterTax - manualDeduction - actualDeduct));
            }

            // ★ Без ручного переопределения сохраняем точное начисление (без обратного пересчёта с округлением)
            let finalTotal = calculatedTotal;
            let wasOverridden = false;
            if (hasManualFinal) {
                // final + deduct + manual = gross − (gross − ретушь − надбавки) × rate
                const finalAfterTax = finalPayToConfirm + actualDeduct + manualDeduction;
                const rateLeft = 1 - taxRate;
                finalTotal = rateLeft > 0
                    ? (finalAfterTax - nonDeductibleAmount * taxRate) / rateLeft
                    : finalAfterTax;
                wasOverridden = Math.round(finalTotal) !== Math.round(calculatedTotal);
            }
            const percentDeductionToStore = taxRate > 0
                ? Math.round(getDeductionBase(finalTotal, retouchAmount, bonusesAmount) * taxRate)
                : 0;

            const remainingAdv = Math.max(0, activeAdv - actualDeduct);

            let confirmText = `✅ Подтвердить выплату ${finalPayToConfirm.toLocaleString()} ₽?\n\n`;
            if (wasOverridden) {
                confirmText += `⚠️ Сумма изменена вручную:\n` +
                               `   Автоматически: ${Math.round(calculatedTotal).toLocaleString()} ₽\n` +
                               `   Стало: ${Math.round(finalTotal).toLocaleString()} ₽ (до вычета)\n\n`;
            }
            confirmText += `Удержано аванса: ${actualDeduct.toLocaleString()} ₽\n` +
                           `Остаток аванса: ${remainingAdv.toLocaleString()} ₽\n\n` +
                           (remainingAdv > 0
                               ? `⚠️ Остаток ${remainingAdv.toLocaleString()} ₽ перенесётся на будущие недели.`
                               : `✅ Аванс будет полностью погашен.`);

            // ★ Подтверждение рисуем внутри модалки (window.confirm могут блокировать браузеры/webview)
            const confirmed = await showInlineConfirm(confirmText, {
                confirmLabel: `✅ Подтвердить выплату ${finalPayToConfirm.toLocaleString()} ₽`
            });
            if (!confirmed) return;

            markPaidBtn.dataset.busy = '1';
            markPaidBtn.disabled = true;
            markPaidBtn.textContent = '⏳ Выплата...';
            if (cancelRequestBtn) cancelRequestBtn.disabled = true;

            try {
                // ★ Сохраняем надбавки/вычеты/ретушь именно за эту неделю
                const adjustmentPayload = toFirestoreAdjustments(draftAdjustments);
                const adjustmentHasData = adjustmentPayload.deductions.length > 0
                    || adjustmentPayload.bonuses.length > 0
                    || (adjustmentPayload.retouch.enabled && adjustmentPayload.retouch.count > 0);
                const adjustmentRef = doc(db, 'salaryAdjustments', `${request.employeeId}_${request.weekKey}`);

                if (adjustmentHasData) {
                    await setDoc(adjustmentRef, {
                        employeeId: request.employeeId,
                        employeeName: request.employeeName,
                        weekKey: request.weekKey,
                        deductions: adjustmentPayload.deductions,
                        bonuses: adjustmentPayload.bonuses,
                        retouch: { ...adjustmentPayload.retouch, source: 'manual' },
                        updatedAt: new Date().toISOString()
                    }, { merge: true });
                } else {
                    try { await deleteDoc(adjustmentRef); } catch (e) { /* документа могло не быть */ }
                }

                await updateDoc(doc(db, 'salaryRequests', requestId), {
                    status: 'paid',
                    paidAt: new Date().toISOString(),
                    paidBy: currentUser?.email || 'admin',
                    paidAmount: Math.round(finalPayToConfirm),
                    deductAmount: actualDeduct,
                    // ★ Сохраняем фактическую и рассчитанную суммы для аудита
                    total: Math.round(finalTotal),
                    calculatedTotal: Math.round(calculatedTotal),
                    manualOverride: wasOverridden,
                    deductionApplied: hasDed,
                    deductRatePercent: payroll.dedRatePercent,
                    percentDeduction: percentDeductionToStore,
                    bonusesTotal: Math.round(draftTotals.bonusesTotal + draftTotals.retouchAmount),
                    manualDeductionsTotal: Math.round(manualDeduction),
                    retouchAmount: Math.round(draftTotals.retouchAmount),
                    retouchCount: draftTotals.retouch.count,
                    retouchRate: draftTotals.retouch.rate,
                    bonuses: draftTotals.bonuses,
                    deductions: draftTotals.deductions,
                    adjustments: draftAdjustments
                });
                await logAction('salary_paid', { 
                    employeeName: request.employeeName, 
                    amount: Math.round(finalPayToConfirm),
                    deductedAdvance: actualDeduct
                });
                // ★ Убираем уведомление о запросе ЗП у админа (прочитано/скрыто)
                markAdminSalaryNotificationsRead(request);

                // Уведомление сотруднику о выплате
                createNotification({
                    audience: 'employee',
                    employeeId: request.employeeId,
                    type: 'salary_paid',
                    title: 'Зарплата выплачена',
                    body: `${request.employeeName}: ${Math.round(finalPayToConfirm).toLocaleString('ru-RU')} ₽ за неделю${request.weekKey ? ' ' + request.weekKey : ''}.`,
                    url: 'employee-view.html'
                });
                
                // ★ ЧАСТИЧНОЕ СПИСАНИЕ АВАНСА
                if (actualDeduct > 0 && allAdvances[request.employeeId]?.list) {
                    let remainingToDeduct = actualDeduct;
                    
                    for (const adv of allAdvances[request.employeeId].list) {
                        if (remainingToDeduct <= 0) break;
                        
                        const advRemaining = adv.remainingAmount !== undefined ? adv.remainingAmount : adv.amount;
                        if (advRemaining <= 0) continue;

                        const deductFromThis = Math.min(advRemaining, remainingToDeduct);
                        const newRemaining = advRemaining - deductFromThis;
                        
                        await updateDoc(doc(db, 'salaryAdvances', adv.id), {
                            remainingAmount: newRemaining,
                            // Если остаток 0 — закрываем
                            status: newRemaining === 0 ? 'repaid' : 'active',
                            repaidAt: newRemaining === 0 ? new Date().toISOString() : null
                        });
                        
                        remainingToDeduct -= deductFromThis;
                    }
                }

                modal.classList.remove('active');
                // ★ Добавляем инфу про перенос в уведомление
                const notifText = remainingAdv > 0 
                    ? `✅ Выплачено! Остаток аванса ${remainingAdv.toLocaleString()} ₽ перенесён на след. недели.`
                    : `✅ Выплата ${request.employeeName} подтверждена!`;
                showNotification(notifText);
                
                renderSalary();
                renderRequestsBanner();
                refreshAdminNotifications();
            } catch (error) {
                console.error('Ошибка выплаты:', error);
                showNotification('❌ Ошибка: ' + (error?.message || String(error)), true);
                resetActionButtons();
            }
        } catch (error) {
            console.error('Ошибка подготовки выплаты:', error);
            showNotification('❌ Ошибка: ' + (error?.message || String(error)), true);
        }
    });
    
    // ★ Логика отмены запроса
    cancelRequestBtn.addEventListener('click', async () => {
        if (cancelRequestBtn.dataset.busy === '1') return;
        const isPaid = request.status === 'paid';
        const confirmMsg = isPaid 
            ? '⚠️ Эта выплата уже подтверждена!\n\nОтменить её, вернуть в статус «Ожидает» и восстановить списанный аванс?'
            : '❌ Отменить этот запрос на ЗП?\n\nОн будет полностью удалён из системы.';

        const confirmed = await showInlineConfirm(confirmMsg, {
            confirmLabel: isPaid ? '🔄 Вернуть в «Ожидает»' : '🗑️ Удалить запрос',
            cancelLabel: 'Назад',
            danger: true
        });
        if (!confirmed) return;

        cancelRequestBtn.dataset.busy = '1';
        cancelRequestBtn.disabled = true;
        cancelRequestBtn.textContent = '⏳...';
        if (markPaidBtn) markPaidBtn.disabled = true;
        
        try {
            if (isPaid) {
                // Возвращаем в ожидание
                await updateDoc(doc(db, 'salaryRequests', requestId), {
                    status: 'pending',
                    paidAt: null,
                    paidAmount: 0
                });
                
                // Восстанавливаем аванс
                const deductAmount = Number(request.deductAmount || 0);
                if (deductAmount > 0) {
                    const advList = allAdvances[request.employeeId]?.list || [];
                    if (advList.length > 0) {
                        const adv = advList[0];
                        const advRemaining = adv.remainingAmount !== undefined ? adv.remainingAmount : adv.amount;
                        await updateDoc(doc(db, 'salaryAdvances', adv.id), {
                            remainingAmount: advRemaining + deductAmount,
                            status: 'active',
                            repaidAt: null
                        });
                    } else {
                        await addDoc(collection(db, 'salaryAdvances'), {
                            employeeId: request.employeeId,
                            employeeName: request.employeeName,
                            amount: deductAmount,
                            remainingAmount: deductAmount,
                            type: 'advance_restore',
                            status: 'active',
                            createdAt: new Date().toISOString(),
                            comment: 'Восстановление при отмене выплаты'
                        });
                    }
                }
                showNotification('🔄 Выплата отменена, аванс восстановлен. Статус: Ожидает.');
            } else {
                // Удаляем, если ожидает
                await deleteDoc(doc(db, 'salaryRequests', requestId));
                showNotification('🗑️ Запрос на ЗП успешно отменён.');
            }
            modal.classList.remove('active');
            renderSalary();
            renderRequestsBanner();
        } catch (error) {
            console.error(error);
            showNotification('❌ Ошибка отмены: ' + (error?.message || String(error)), true);
            resetActionButtons();
        }
    });

    document.getElementById('closeRequestBtn').addEventListener('click', () => modal.classList.remove('active'));
}

// ★ Обёртка: любая ошибка открытия окна запроса показывается пользователю,
// а не молча теряется в консоли.
window.showRequestDetails = function(requestId) {
    try {
        showRequestDetailsImpl(requestId);
    } catch (error) {
        console.error('Ошибка открытия запроса:', error);
        showNotification('❌ Ошибка открытия запроса: ' + (error?.message || String(error)), true);
    }
};


// ============================================
// ★ РУЧНАЯ ВЫПЛАТА (без запроса от сотрудника)
// ============================================
window.manualPayout = async function(employeeId, weekKey, total, days, totalHours) {
    const emp = allEmployees.find(e => e.id === employeeId);
    if (!emp) { showNotification('❌ Сотрудник не найден', true); return; }

    const dates = getWeekDatesUTC(currentSalaryWeek);
    const weekRange = `${formatDateDisplay(dates[0])} – ${formatDateDisplay(dates[6])}`;

    const weekData = getWeekDataForEmployee(employeeId, weekKey, dates);
    const settings = getEmployeeSettings(employeeId);
    const stats = calculateWeekPay(weekData, settings);
    const activeAdv = allAdvances[employeeId]?.total || 0;
    // Аванс по умолчанию не удерживаем: его можно указать в окне подтверждения выплаты
    const payroll = calculatePayroll({
        employeeId,
        settings,
        stats,
        weekKey,
        activeAdvance: activeAdv,
        useAdvance: false
    });

    // ★ Подтверждение рисуем внутри приложения (window.confirm могут блокировать браузеры/webview)
    const confirmed = await showAppConfirm({
        title: '💸 Создание выплаты',
        message: `Создать выплату для «${emp.name}» за ${weekRange}?\n\nНачислено: ${Math.round(payroll.grossTotal).toLocaleString()} ₽\nК выплате: ${Math.round(payroll.netValue).toLocaleString()} ₽\nДней: ${days}, Часов: ${totalHours.toFixed(1)}\n\nПосле этого откроется окно подтверждения, где можно удержать аванс.`,
        confirmLabel: '💸 Создать выплату'
    });
    if (!confirmed) return;

    try {
        // Создаём запрос со статусом pending (имитация того, что сотрудник запросил)
        const docRef = await addDoc(collection(db, 'salaryRequests'), {
            employeeId: employeeId,
            employeeName: emp.name,
            weekKey: weekKey,
            weekRange: weekRange,
            days: days,
            totalHours: totalHours,
            total: Math.round(payroll.grossTotal),
            baseTotal: Math.round(stats.total),
            bonusesTotal: Math.round(payroll.adjustments.bonusesTotal + payroll.adjustments.retouchAmount),
            retouchAmount: Math.round(payroll.adjustments.retouchAmount),
            deductionsTotal: Math.round(payroll.adjustments.deductionsTotal),
            deductRatePercent: payroll.dedRatePercent,
            percentDeduction: Math.round(payroll.percentDeduction),
            adjustments: payroll.adjustments,
            sundayBonus: stats.sundayBonus || 0,
            advances: activeAdv,
            deductAmount: 0,
            finalPay: Math.round(payroll.netValue),   // ★ без float-хвоста
            deductionApplied: payroll.hasDed,
            netPay: Math.round(payroll.netValue),
            status: 'pending',
            createdAt: new Date().toISOString(),
            paidAt: null,
            createdByAdmin: true  // ★ Пометка, что создано админом
        });

        showNotification('✅ Выплата создана. Открываем окно подтверждения...');

        // ★ Ждём, пока onSnapshot подхватит новый запрос, и только потом открываем модалку.
        // Раньше был фиксированный setTimeout(600ms) — на медленной сети запрос не успевал
        // появиться в allRequests, и showRequestDetails писал «Запрос не найден».
        const targetKey = employeeId + '_' + weekKey;
        const findCreated = () => {
            const direct = allRequests[targetKey];
            if (direct && direct.id === docRef.id) return direct;
            return Object.values(allRequests).find(r => r.id === docRef.id) || null;
        };
        let waited = 0;
        const POLL_STEP = 150;
        const POLL_MAX = 6000;
        const tryOpen = () => {
            if (findCreated()) {
                window.showRequestDetails(docRef.id);
                return;
            }
            waited += POLL_STEP;
            if (waited >= POLL_MAX) {
                showNotification('⚠️ Запрос создан, но не удалось открыть окно подтверждения. Обновите страницу и нажмите «💰 ЗП».', true);
                renderSalary();
                renderRequestsBanner();
                return;
            }
            setTimeout(tryOpen, POLL_STEP);
        };
        setTimeout(tryOpen, POLL_STEP);
    } catch (e) {
        showNotification('❌ Ошибка: ' + (e?.message || String(e)), true);
    }
};

// ★ Переключатель аванса
window.toggleAdminAdvance = function(isChecked) {
    useAdvanceInAdminCalc = isChecked;
    localStorage.setItem('admin_useAdvanceInAdminCalc', isChecked); // зеркало для мгновенного рендера
    renderSalary();
    renderAdvanceToggle();
    // Сохраняем выбор в БД, чтобы он действовал во всех браузерах
    setDoc(doc(db, 'settings', 'bitrix24'), { adminUseAdvanceInAdminCalc: !!isChecked }, { merge: true })
        .catch((error) => {
            console.error('Ошибка сохранения настройки аванса в БД:', error);
            showNotification('❌ Не удалось сохранить настройку аванса в БД: ' + (error?.message || error), true);
        });
};

console.log('✅ Админ-панель загружена');
