// employee-view.js
// Просмотр зарплаты сотрудником (только чтение).
//
// ЛОГИКА (совпадает с admin-dashboard.js):
// - Для каждого дня отдельно:
//     • adminEditedDays[i] === true → данные админа (в т.ч. 0ч = отмена дня)
//     • иначе → данные из отметок
// - Ничего в БД НЕ записываем.
//
// ★ ДОБАВЛЕНО: Календарь-расписание сотрудников
// ★ ДОБАВЛЕНО: Красивая модалка «Запросить ЗП»
// ★ ДОБАВЛЕНО: Отправка уведомления в Битрикс24
// ★ ИСПРАВЛЕНО: Дублирующая отправка в Битрикс, защита от undefined/NaN

import { calculateWeekPay } from './modules/calculator.js';
import { calculateDayHoursFromLogs } from './modules/attendance.js';
import { getDeductionRate, getDeductionBase } from './modules/deductions.js?v=20261223';
import {
    getAdjustmentTotals,
    normalizeAdjustments,
    createAdjustmentLine,
    isSysadminBonusLine,
    SYSADMIN_BONUS_KEY,
    SYSADMIN_BONUS_DEFAULT_LABEL,
    RETOUCH_DEFAULT_RATE,
    SELF_EMPLOYMENT_RATE,
    SELF_EMPLOYMENT_LABEL,
    isSelfEmploymentBonus,
    withComputedSelfEmployment,
    withCarryBonuses,
    normalizeCarryBonuses
} from './modules/adjustments.js?v=20261230b';
import { calculateOrderedPayroll, normalizePayrollRowOrder } from './modules/payroll.js?v=20261230b';
import {
    ADVANCE_REPAY_WEEKS,
    getAdvanceRemaining,
    getAdvanceScheduleInfo,
    getScheduledAdvanceDeduction
} from './modules/advances.js?v=20261227';
import { canReportLayouts, getRoleByKey, isSysadminRole } from './modules/roles.js?v=20261223';
import { buildPayslipImageData } from './modules/payslip.js?v=20261220';
import { createNotification } from './modules/notifications.js';
import { initNotificationCenter } from './modules/notification-center.js?v=20261220e';

const { db, doc, getDoc, getDocFromServer, setDoc, collection, query, where, getDocs, addDoc } = window;

const urlParams = new URLSearchParams(window.location.search);
const ADMIN_PREVIEW = urlParams.get('admin') === '1';
const SESSION_KEY = 'employeeSession';

function readEmployeeSession() {
    try {
        const raw = localStorage.getItem(SESSION_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

const employeeSession = readEmployeeSession();
const requestedId = urlParams.get('id');
// Сотрудник всегда смотрит только свой ID. Админ может открыть любого через ?admin=1.
let EMPLOYEE_ID = ADMIN_PREVIEW ? requestedId : (employeeSession?.id || null);

if (!EMPLOYEE_ID) {
    location.replace('mobile.html?role=employee');
    throw new Error('No employee session');
}

// ★ Кому кол-во макетов автоматически подставляется из «Аналитики заказов»
// (Firestore: madeLayouts/<Bitrix ID>). Ключ — ID сотрудника в timetable.
// ids: один ID — его личные макеты; несколько — сумма макетов этих сотрудников.
const MADE_LAYOUTS_SOURCES = {
    'YaEeq4w5xFN2xLB3UcrS': { // Кашина Е. — Екатерина Кашина (Bitrix ID 176)
        ids: ['176'],
        note: ''
    },
    'nbBjsOTTSRIO6aBsslAN': { // Горбунов А. — Андрей Горбунов (Bitrix ID 178)
        ids: ['178'],
        note: ''
    },
    'EwPaXhVLfPxrlh99icvi': { // Кондратьев И. — общая цифра готовых макетов команды
        ids: ['176', '178', '66'], // Кашина + Горбунов + Каюдина
        note: 'Горбунов + Кашина + Каюдина'
    }
};

function getMadeLayoutsSource() {
    return Object.prototype.hasOwnProperty.call(MADE_LAYOUTS_SOURCES, EMPLOYEE_ID)
        ? MADE_LAYOUTS_SOURCES[EMPLOYEE_ID]
        : null;
}

// Выход из аккаунта сотрудника
async function logoutEmployee() {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem('selectedEmployeeId');
    try { localStorage.removeItem(VIEW_CACHE_KEY); } catch {}
    try { await window.MobileApp?.refreshDeviceToken?.(); } catch {}
    location.replace('mobile.html?role=employee');
}
document.getElementById('employeeLogout')?.addEventListener('click', logoutEmployee);

// Админ открыл карточку сотрудника на просмотр — даём вернуться в панель
if (ADMIN_PREVIEW) {
    const logoutBtn = document.getElementById('employeeLogout');
    if (logoutBtn) logoutBtn.style.display = 'none';
    const chips = document.querySelector('header .chips');
    if (chips) {
        const back = document.createElement('a');
        back.href = 'admin-dashboard.html';
        back.className = 'chip';
        back.textContent = '← Назад в панель';
        back.style.cssText = 'cursor:pointer;color:var(--amber2);border-color:rgba(255,181,46,.4);background:rgba(255,181,46,.1);font-family:var(--mono);text-decoration:none;';
        chips.prepend(back);
    }
}

// ============================================
// СОСТОЯНИЕ
// ============================================

let useAdvanceInCalc = false;

let currentWeekOffset = 0;
let currentData = null;
let currentAdjustments = normalizeAdjustments({});
let currentAdjustmentsRaw = null;
let currentLayoutsSource = 'manual'; // 'analytics' — цифра подставлена из madeLayouts
let currentPaidRequest = null;
let currentPayrollResult = null;
let employeeName = 'Сотрудник';
let allAttendance = {};
let settings = { 
    payType: 'daily', hourlyRate: 0,
    rDay: 3000, rExtra: 3500, rOt1: 400, rOt2: 800, otLimit: 5, hpd: 8,
    sundayBonusEnabled: false, sundayBonusAmount: 1000,
    deductionDisabled: false,
    role: '',
    rowOrder: normalizePayrollRowOrder([]),
    advanceRepay4Weeks: true,
    carryBonuses: []
};

// Для календаря
let scheduleWeekOffset = 0;
let allEmployees = [];
let scheduleData = {};
let employeesAttendance = {};
let attendanceCacheLoaded = false;
let currentWeekKey = null;
let currentWeekDoc = null;
let pendingRequestForWeek = false;
let activeAdvances = [];
let activeAdvanceTotal = 0;
let isRefreshingAll = false;
let weekRefreshSeq = 0;
let lastRefreshStartedAt = 0;

const DAY_NAMES = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const FULL_DAY_NAMES = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];

// ============================================
// КЭШ ОСНОВНОЙ ИНФОРМАЦИИ (localStorage)
// Страница сразу рисуется из кэша, затем тихо обновляется из Firestore.
// ============================================
const VIEW_CACHE_KEY = `employeeViewCache:v2:${EMPLOYEE_ID}`;

function defaultViewCache() {
    return {
        v: 2,
        employeeId: EMPLOYEE_ID,
        updatedAt: 0,
        employeeName: '',
        settings: null,
        attendance: null,
        advances: null,
        weeks: {}
    };
}

function loadViewCache() {
    try {
        const raw = localStorage.getItem(VIEW_CACHE_KEY);
        if (!raw) return defaultViewCache();
        const parsed = JSON.parse(raw);
        if (!parsed || parsed.v !== 2 || parsed.employeeId !== EMPLOYEE_ID) return defaultViewCache();
        if (!parsed.weeks || typeof parsed.weeks !== 'object') parsed.weeks = {};
        return parsed;
    } catch (e) {
        console.warn('Не удалось прочитать кэш employee-view:', e);
        return defaultViewCache();
    }
}

let viewCache = loadViewCache();

function saveViewCache() {
    try {
        viewCache.v = 2;
        viewCache.employeeId = EMPLOYEE_ID;
        viewCache.updatedAt = Date.now();
        localStorage.setItem(VIEW_CACHE_KEY, JSON.stringify(viewCache));
    } catch (e) {
        console.warn('Не удалось сохранить кэш employee-view:', e);
    }
}

function cacheCurrentWeek() {
    if (!currentWeekKey || !currentData) return;
    viewCache.weeks[currentWeekKey] = {
        weekDoc: currentWeekDoc,
        adjustmentsRaw: currentAdjustmentsRaw,
        paidRequest: currentPaidRequest,
        pendingRequest: pendingRequestForWeek === true,
        layoutsSource: currentLayoutsSource || 'manual',
        savedAt: Date.now()
    };
    // Держим в кэше только 8 последних недель
    const keys = Object.keys(viewCache.weeks);
    if (keys.length > 8) {
        keys.sort();
        keys.slice(0, keys.length - 8).forEach((k) => delete viewCache.weeks[k]);
    }
    saveViewCache();
}

// ============================================
// УТИЛИТЫ
// ============================================
function getUTCDateStr(date) { 
    return new Date(date).toISOString().slice(0, 10); 
}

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

function formatDateDisplay(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}
function formatDateFull(d) {
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' });
}
function formatHours(h) {
    return Number(h).toFixed(2).replace('.', ',');
}
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/** Строки расшифровки в порядке строк, заданном для сотрудника */
function buildPayrollExtraRowsHtml(payroll, role = '', layoutsReporter = null) {
    const adj = payroll.adjustments;
    const rows = [];
    const green = 'var(--teal)';
    const red = 'var(--red)';
    const amber = 'var(--amber2)';
    const isPrinter = layoutsReporter === null ? canReportLayouts(role) : layoutsReporter;

    const addRow = (label, qty, value, color) => {
        rows.push(`
            <div class="row">
                <span class="lbl">${label}</span>
                <span class="qty">${qty}</span>
                <span class="dots"></span>
                <span class="val" style="color:${color};">${value}</span>
            </div>
        `);
    };

    // ── Надбавка за воскресенье входит в основную ЗП (показываем сразу после базы) ──
    if (payroll.sundayBonus > 0) {
        addRow('🌟 Надбавка за воскресенье', 'надбавка',
            '+' + Math.round(payroll.sundayBonus).toLocaleString() + ' ₽', green);
    }

    const order = normalizePayrollRowOrder(payroll.rowOrder);
    const selfAmount = Number(payroll.selfEmploymentAmount ?? adj.selfEmploymentAmount) || 0;

    for (const key of order) {
        if (key === 'base') continue;

        if (key === 'percent') {
            if (payroll.percentDeduction > 0) {
                addRow('💰 Вычет', `${payroll.dedRatePercent}%`,
                    '−' + Math.round(payroll.percentDeduction).toLocaleString() + ' ₽', red);
            }
        } else if (key === 'deductions') {
            adj.deductions.filter(line => line.amount > 0).forEach(line => {
                addRow(`➖ ${escapeHtml(line.label || 'Вычет')}`, 'удержано',
                    '−' + Math.round(line.amount).toLocaleString() + ' ₽', red);
            });
        } else if (key === 'bonuses') {
            // ★ Надбавки администратора и ретушь — зелёным.
            // Надбавку сис-админа показываем отдельной редактируемой строкой под макетами.
            const showSysadminRow = isSysadminRole(role);
            adj.bonuses
                .filter(line => line.amount > 0
                    && !isSelfEmploymentBonus(line)
                    && !(showSysadminRow && isSysadminBonusLine(line)))
                .forEach(line => {
                    addRow(`🌟 ${escapeHtml(line.label || 'Надбавка')}`, 'надбавка',
                        '+' + Math.round(line.amount).toLocaleString() + ' ₽', green);
                });
            if (adj.retouchAmount > 0 && !isPrinter) {
                addRow('🖌 Ретушь',
                    `${adj.retouch.count} макет(ов) × ${adj.retouch.rate.toLocaleString()} ₽`,
                    '+' + Math.round(adj.retouchAmount).toLocaleString() + ' ₽', green);
            }
        } else if (key === 'advance') {
            if (payroll.advance > 0) {
                addRow(payroll.advanceRepay4Weeks ? '💳 Возврат аванса (25%)' : '💳 Аванс', 'удержано',
                    '−' + Math.round(payroll.advance).toLocaleString() + ' ₽', red);
            }
        } else if (key === 'selfEmployment') {
            if (selfAmount > 0) {
                addRow(`➕ ${SELF_EMPLOYMENT_LABEL}`, 'надбавка',
                    '+' + Math.round(selfAmount).toLocaleString() + ' ₽', amber);
            }
        }
    }

    return rows.join('');
}

function isPastDate(dateStr) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const d = new Date(dateStr + 'T00:00:00Z');
    return d < today;
}
function isTodayDate(dateStr) {
    return dateStr === new Date().toISOString().slice(0, 10);
}

// ============================================
// ЗАГРУЗКА
// ============================================
function renderEmployeeBadge() {
    if (!employeeName) return;
    const badge = document.getElementById('userBadge');
    const nameEl = document.getElementById('userName');
    const avatarEl = document.getElementById('userAvatar');
    const idLabelEl = document.getElementById('userIdLabel');
    if (badge) { badge.style.display = 'flex'; badge.title = `ID: ${EMPLOYEE_ID}`; }
    if (nameEl) nameEl.textContent = employeeName;
    if (avatarEl) avatarEl.textContent = employeeName.charAt(0).toUpperCase();
    if (idLabelEl) idLabelEl.textContent = `ID: ${EMPLOYEE_ID.substring(0, 8)}...`;
}

async function loadEmployeeInfo() {
    try {
        const d = await getDoc(doc(db, 'salaryEmployees', EMPLOYEE_ID));
        if (d.exists()) {
            const data = d.data();
            if (!ADMIN_PREVIEW) {
                if (data.approved === false) {
                    localStorage.removeItem(SESSION_KEY);
                    location.replace('mobile.html?role=employee');
                    return false;
                }
                if (employeeSession?.pin && data.pin && String(data.pin) !== String(employeeSession.pin)) {
                    localStorage.removeItem(SESSION_KEY);
                    location.replace('mobile.html?role=employee');
                    return false;
                }
            }
            employeeName = data.name || 'Сотрудник';
            viewCache.employeeName = employeeName;
            renderEmployeeBadge();
            saveViewCache();
        }
        return true;
    } catch (e) {
        console.warn(e);
        // При ошибке сети оставляем кэшированные данные на экране
        return true;
    }
}

function updateSettingsInputs() {
    const ids = ['rDay','rExtra','rOt1','rOt2','otLimit'];
    ids.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = settings[id];
    });
}

function applySettingsData(data) {
    settings = {
        payType: data.payType || 'daily',
        hourlyRate: data.hourlyRate || 0,
        rDay: data.rDay || 3000,
        rExtra: data.rExtra || 3500,
        rOt1: data.rOt1 || 400,
        rOt2: data.rOt2 || 800,
        otLimit: data.otLimit || 5,
        hpd: data.hpd || 8,
        sundayBonusEnabled: data.sundayBonusEnabled === true,
        sundayBonusAmount: data.sundayBonusAmount || 1000,
        deductRate: data.deductRate !== undefined && data.deductRate !== null && data.deductRate !== ''
            ? Number(data.deductRate)
            : undefined,
        deductionDisabled: data.deductionDisabled === true,
        role: data.role || '',
        rowOrder: normalizePayrollRowOrder(data.rowOrder),
        // ★ По умолчанию система вычета аванса 25% включена
        advanceRepay4Weeks: data.advanceRepay4Weeks !== false,
        carryBonuses: normalizeCarryBonuses(data.carryBonuses),
        carryBonusesSourceWeek: data.carryBonusesSourceWeek || ''
    };
}

/** Постоянные надбавки действуют начиная с недели-источника и на следующие */
function getCarryBonusesForWeek(weekKey) {
    const source = settings.carryBonusesSourceWeek || '';
    const week = String(weekKey || '');
    if (source && week && week < String(source)) return [];
    return settings.carryBonuses || [];
}

// ★ Общая настройка: показывать ли в блоке «Как это считается» пункт «Переработка»
const SHOW_OVERTIME_RULE_KEY = 'employeeViewShowOvertimeRule';
let showOvertimeRule = false;
try { showOvertimeRule = localStorage.getItem(SHOW_OVERTIME_RULE_KEY) === 'true'; } catch (e) {}

function applyOvertimeRuleVisibility() {
    const block = document.getElementById('ruleOvertime');
    if (block) block.style.display = showOvertimeRule ? '' : 'none';
    const section = block?.closest('.rules');
    if (!section) return;
    // Перенумеровываем видимые пункты по порядку (01, 02, 03...)
    let index = 1;
    section.querySelectorAll('.rule').forEach(rule => {
        if (rule.style.display === 'none') return;
        const num = rule.querySelector('.num');
        if (num) num.textContent = String(index).padStart(2, '0');
        index++;
    });
}

async function loadGlobalViewSettings() {
    try {
        let snap;
        try {
            snap = await getDocFromServer(doc(db, 'settings', 'bitrix24'));
        } catch (serverError) {
            snap = await getDoc(doc(db, 'settings', 'bitrix24'));
        }
        const mirrorRaw = (() => { try { return localStorage.getItem(SHOW_OVERTIME_RULE_KEY); } catch (e) { return null; } })();
        let enabled;
        if (snap.metadata?.fromCache === true && mirrorRaw !== null) {
            enabled = mirrorRaw === 'true';
        } else {
            enabled = snap.exists() && snap.data()?.showOvertimeRule === true;
            try { localStorage.setItem(SHOW_OVERTIME_RULE_KEY, String(enabled)); } catch (e) {}
        }
        showOvertimeRule = enabled;
    } catch (e) {
        console.warn('Не удалось загрузить общую настройку employee-view:', e);
    }
    applyOvertimeRuleVisibility();
}

async function loadSettings() {
    try {
        const d = await getDoc(doc(db, 'salarySettings', EMPLOYEE_ID));
        // Офлайн-ответ из кэша Firestore не должен затирать наш localStorage-кэш
        if (d.metadata?.fromCache === true && viewCache.settings) return false;
        if (d.exists()) {
            applySettingsData(d.data());
        } else {
            applySettingsData({});
        }
        updateSettingsInputs();
        viewCache.settings = settings;
        saveViewCache();
        renderAdvancesBlock();
        return true;
    } catch (e) { console.warn(e); return false; }
}

async function loadAttendance() {
    try {
        const q = query(collection(db, 'attendance'), where('employeeId', '==', EMPLOYEE_ID));
        const snap = await getDocs(q);
        const fromCache = snap.metadata?.fromCache === true;
        const cached = viewCache.attendance;
        const hasCached = cached && typeof cached === 'object' && Object.keys(cached).length > 0;
        if (fromCache && hasCached) {
            // Офлайн: оставляем данные из нашего кэша
            return false;
        }
        allAttendance = {};
        snap.forEach(d => {
            const data = d.data();
            const date = data.date || 'unknown';
            if (!allAttendance[date]) allAttendance[date] = [];
            allAttendance[date].push({ id: d.id, ...data });
        });
        viewCache.attendance = allAttendance;
        saveViewCache();
        return true;
    } catch (e) {
        console.error(e);
        // Не затираем кэш при ошибке сети — показываем последние сохранённые данные
        return false;
    }
}

async function fetchWeekBundle(weekKey) {
    const [weekSnap, adjSnap, paidSnap, pendingSnap] = await Promise.all([
        getDoc(doc(db, 'salaryWeeks', `${EMPLOYEE_ID}_${weekKey}`)),
        getDoc(doc(db, 'salaryAdjustments', `${EMPLOYEE_ID}_${weekKey}`)),
        getDocs(query(
            collection(db, 'salaryRequests'),
            where('employeeId', '==', EMPLOYEE_ID),
            where('weekKey', '==', weekKey),
            where('status', '==', 'paid')
        )),
        getDocs(query(
            collection(db, 'salaryRequests'),
            where('employeeId', '==', EMPLOYEE_ID),
            where('weekKey', '==', weekKey),
            where('status', '==', 'pending')
        ))
    ]);
    const dbWeek = weekSnap.exists() ? { id: weekSnap.id, ...weekSnap.data() } : null;
    const adjustmentsRaw = adjSnap.exists() ? adjSnap.data() : null;
    const paidRequests = [];
    paidSnap.forEach(d => paidRequests.push({ id: d.id, ...d.data() }));
    paidRequests.sort((a, b) => String(b.paidAt || '').localeCompare(String(a.paidAt || '')));
    const fromCache = [weekSnap, adjSnap, paidSnap, pendingSnap]
        .some(s => s.metadata?.fromCache === true);
    return {
        weekDoc: dbWeek,
        adjustmentsRaw,
        paidRequest: paidRequests[0] || null,
        pendingRequest: !pendingSnap.empty,
        fromCache
    };
}

// ============================================
// ★ РОЛЬ И МАКЕТЫ (для печатника)
// ============================================

/** Строка «Сделано макетов» доступна печатникам и сотрудникам из madeLayouts */
function canEditLayouts() {
    return canReportLayouts(settings.role) || !!getMadeLayoutsSource();
}

/** Значение макетов из одного документа madeLayouts за неделю (или null) */
async function loadMadeLayoutsDocWeek(docId, mondayStr) {
    const snap = await getDoc(doc(db, 'madeLayouts', docId));
    if (!snap.exists()) return null;
    const data = snap.data() || {};
    const weeks = data.weeks && typeof data.weeks === 'object' ? data.weeks : {};
    const entry = weeks[mondayStr];
    if (entry === undefined || entry === null) return null;
    const rawValue = typeof entry === 'object' ? entry.value : entry;
    const value = Number(rawValue);
    if (!Number.isFinite(value)) return null;
    return Math.max(0, Math.floor(value));
}

/**
 * Возвращает число макетов из madeLayouts за неделю (понедельник YYYY-MM-DD).
 * Для одного ID — его значение, для нескольких — сумму значений.
 */
async function loadMadeLayoutsForWeek(mondayStr) {
    const source = getMadeLayoutsSource();
    if (!source || !Array.isArray(source.ids) || source.ids.length === 0) return null;
    try {
        const values = await Promise.all(source.ids.map(async id => {
            try {
                return await loadMadeLayoutsDocWeek(id, mondayStr);
            } catch (e) {
                console.warn(`Не удалось загрузить макеты из аналитики (${id}):`, e);
                return undefined; // ошибка загрузки
            }
        }));
        if (values.some(v => v === undefined)) return null;
        const present = values.filter(v => v !== null);
        if (present.length === 0) return null;
        return present.reduce((sum, v) => sum + v, 0);
    } catch (e) {
        console.warn('Не удалось загрузить макеты из аналитики:', e);
        return null;
    }
}

/**
 * Подставляет кол-во макетов из madeLayouts, если за неделю ещё нет
 * сохранённого вручную значения. Авто-значение сохраняется в salaryAdjustments
 * с пометкой source: 'madeLayouts', чтобы админ видел ту же цифру и она
 * обновлялась при изменении данных в «Аналитике заказов».
 */
async function syncMadeLayoutsForWeek(weekKey, mondayStr) {
    currentLayoutsSource = 'manual';
    if (!getMadeLayoutsSource()) return;
    if (currentPaidRequest) return;

    const autoValue = await loadMadeLayoutsForWeek(mondayStr);
    if (autoValue === null) return;

    const savedRetouch = currentAdjustmentsRaw?.retouch || null;
    const hasSavedCount = !!savedRetouch
        && savedRetouch.count !== undefined && savedRetouch.count !== null && savedRetouch.count !== ''
        && Number.isFinite(Number(savedRetouch.count));
    // Авто-значение узнаём по метке source + совпадению count с autoValue:
    // так даже правка админа в старой версии дашборда не перезатрётся.
    const isAutoSaved = savedRetouch?.source === 'madeLayouts'
        && savedRetouch?.autoValue !== undefined
        && Number(savedRetouch.count) === Number(savedRetouch.autoValue)
        && currentAdjustmentsRaw?.updatedBy !== 'employee';

    // Значение, введённое вручную (сотрудником или админом), не трогаем
    if (hasSavedCount && !isAutoSaved) return;

    const rate = Number(savedRetouch?.rate)
        || Number(currentAdjustments?.retouch?.rate)
        || RETOUCH_DEFAULT_RATE;
    const retouch = {
        enabled: autoValue > 0,
        rate,
        count: autoValue,
        source: 'madeLayouts',
        autoValue
    };

    currentAdjustments = normalizeAdjustments({
        ...(currentAdjustmentsRaw || {}),
        retouch
    });
    currentLayoutsSource = 'analytics';

    const savedCount = hasSavedCount ? Number(savedRetouch.count) : null;
    if (savedCount === autoValue && isAutoSaved) return;
    // Нулевую авто-цифру не создаём отдельным документом, если его ещё нет
    if (autoValue === 0 && !isAutoSaved) return;

    const docRef = doc(db, 'salaryAdjustments', `${EMPLOYEE_ID}_${weekKey}`);
    try {
        const updatedAt = new Date().toISOString();
        await setDoc(docRef, {
            employeeId: EMPLOYEE_ID,
            employeeName,
            weekKey,
            retouch,
            updatedAt,
            updatedBy: 'analytics'
        }, { merge: true });
        currentAdjustmentsRaw = {
            ...(currentAdjustmentsRaw || {}),
            employeeId: EMPLOYEE_ID,
            employeeName,
            weekKey,
            retouch,
            updatedAt,
            updatedBy: 'analytics'
        };
    } catch (e) {
        console.warn('Не удалось сохранить макеты из аналитики:', e);
    }
}

function renderRoleChip() {
    const chip = document.getElementById('roleChip');
    const label = document.getElementById('roleChipLabel');
    if (!chip || !label) return;
    const role = getRoleByKey(settings.role);
    if (!role) {
        chip.style.display = 'none';
        return;
    }
    label.textContent = role.label;
    chip.style.display = '';
}

function layoutsRate() {
    return Number(currentAdjustments?.retouch?.rate) || RETOUCH_DEFAULT_RATE;
}

function updateLayoutsAmountPreview() {
    const input = document.getElementById('layoutsCountInput');
    const amountEl = document.getElementById('layoutsAmount');
    if (!input || !amountEl) return;
    const count = Math.max(0, Math.floor(Number(input.value) || 0));
    amountEl.textContent = Math.round(layoutsRate() * count).toLocaleString() + ' ₽';
}

function renderLayoutsRow() {
    const row = document.getElementById('layoutsRow');
    if (!row) return;

    if (!canEditLayouts()) {
        row.style.display = 'none';
        const hint = document.getElementById('layoutsHint');
        if (hint) hint.style.display = 'none';
        return;
    }

    row.style.display = '';

    const input = document.getElementById('layoutsCountInput');
    const rateEl = document.getElementById('layoutsRate');
    const hint = document.getElementById('layoutsHint');
    const count = Number(currentAdjustments?.retouch?.count) || 0;
    const rate = layoutsRate();
    const isPaid = !!currentPaidRequest;
    const isAuto = currentLayoutsSource === 'analytics' && !isPaid;
    const sourceNote = getMadeLayoutsSource()?.note || '';
    const autoHint = sourceNote
        ? `🤖 Подставлена общая цифра готовых макетов (${sourceNote}) — можно изменить вручную`
        : '🤖 Количество подставлено из «Аналитики заказов» — можно изменить вручную';
    const autoTitle = sourceNote
        ? `Общая цифра макетов: ${sourceNote}. Можно изменить вручную.`
        : 'Значение из «Аналитики заказов». Можно изменить вручную.';

    if (rateEl) rateEl.textContent = `× ${rate.toLocaleString()} ₽${isPaid ? ' · оплачено' : ''}`;
    if (hint) {
        hint.style.display = isAuto ? '' : 'none';
        if (isAuto) hint.textContent = autoHint;
    }
    if (input) {
        if (document.activeElement !== input) input.value = count;
        input.disabled = isPaid;
        input.title = isPaid
            ? 'Неделя уже оплачена — изменение недоступно'
            : (isAuto ? autoTitle : '');
    }

    updateLayoutsAmountPreview();
}

async function saveLayoutsCount() {
    if (!canEditLayouts()) return;
    if (currentPaidRequest) {
        showToast('🔒 Неделя уже оплачена — изменить нельзя');
        return;
    }

    const input = document.getElementById('layoutsCountInput');
    if (!input) return;

    const count = Math.max(0, Math.floor(Number(input.value) || 0));
    input.value = count;

    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);
    const docRef = doc(db, 'salaryAdjustments', `${EMPLOYEE_ID}_${weekKey}`);

    try {
        const snap = await getDoc(docRef);
        const existingRaw = withCarryBonuses(snap.exists() ? snap.data() : {}, getCarryBonusesForWeek(weekKey)) || {};
        const existingRetouch = existingRaw.retouch || {};
        // Ставку задаёт админ — сохраняем её, меняем только количество.
        const rate = Number(existingRetouch.rate)
            || Number(currentAdjustments?.retouch?.rate)
            || RETOUCH_DEFAULT_RATE;
        const retouch = {
            enabled: count > 0,
            rate,
            count,
            source: 'manual'
        };
        const updatedAt = new Date().toISOString();

        await setDoc(docRef, {
            employeeId: EMPLOYEE_ID,
            employeeName,
            weekKey,
            retouch,
            updatedAt,
            updatedBy: 'employee'
        }, { merge: true });

        currentAdjustments = normalizeAdjustments({
            ...existingRaw,
            retouch
        });
        currentAdjustmentsRaw = {
            ...existingRaw,
            employeeId: EMPLOYEE_ID,
            employeeName,
            weekKey,
            retouch,
            updatedAt,
            updatedBy: 'employee'
        };
        currentLayoutsSource = 'manual';

        await update();
        cacheCurrentWeek();
        showToast('✅ Количество макетов сохранено');
    } catch (e) {
        console.error('Не удалось сохранить количество макетов:', e);
        showToast('❌ Не удалось сохранить макеты');
    }
}

// ============================================
// ★ СИС-АДМИН: надбавка «% от выручки»
// ============================================
function getSysadminBonusLine() {
    return (currentAdjustments?.bonuses || []).find(isSysadminBonusLine) || null;
}

function sysadminBonusLabel() {
    const line = getSysadminBonusLine();
    return String(line?.label || '').trim() || SYSADMIN_BONUS_DEFAULT_LABEL;
}

function updateSysadminBonusPreview() {
    const input = document.getElementById('sysadminBonusInput');
    const amountEl = document.getElementById('sysadminBonusAmount');
    if (!input || !amountEl) return;
    const amount = Math.max(0, Math.round(Number(input.value) || 0));
    amountEl.textContent = (amount > 0 ? '+' : '') + amount.toLocaleString() + ' ₽';
}

function renderSysadminBonusRow() {
    const row = document.getElementById('sysadminBonusRow');
    if (!row) return;

    if (!isSysadminRole(settings.role)) {
        row.style.display = 'none';
        return;
    }

    row.style.display = '';
    const labelEl = document.getElementById('sysadminBonusLabel');
    const input = document.getElementById('sysadminBonusInput');
    const line = getSysadminBonusLine();
    const amount = Number(line?.amount) || 0;
    const isPaid = !!currentPaidRequest;

    if (labelEl) {
        labelEl.textContent = sysadminBonusLabel();
        labelEl.title = sysadminBonusLabel();
    }
    if (input) {
        if (document.activeElement !== input) input.value = amount > 0 ? amount : '';
        input.disabled = isPaid;
        input.title = isPaid
            ? 'Неделя уже оплачена — изменение недоступно'
            : 'Введите сумму надбавки';
    }
    updateSysadminBonusPreview();
}

async function saveSysadminBonus() {
    if (!isSysadminRole(settings.role)) return;
    if (currentPaidRequest) {
        showToast('🔒 Неделя уже оплачена — изменить нельзя');
        renderSysadminBonusRow();
        return;
    }

    const input = document.getElementById('sysadminBonusInput');
    if (!input) return;

    const amount = Math.max(0, Math.round(Number(input.value) || 0));
    input.value = amount > 0 ? amount : '';

    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);
    const docRef = doc(db, 'salaryAdjustments', `${EMPLOYEE_ID}_${weekKey}`);

    try {
        const snap = await getDoc(docRef);
        const existing = withCarryBonuses(snap.exists() ? snap.data() : {}, getCarryBonusesForWeek(weekKey)) || {};
        const existingNorm = normalizeAdjustments(existing);
        const bonuses = existingNorm.bonuses.map(line => ({ ...line }));
        const idx = bonuses.findIndex(isSysadminBonusLine);
        const existingLine = idx >= 0 ? bonuses[idx] : null;

        if (amount <= 0 && !existingLine) {
            updateSysadminBonusPreview();
            return;
        }

        const updatedLine = {
            id: existingLine?.id || createAdjustmentLine().id,
            label: String(existingLine?.label || '').trim() || SYSADMIN_BONUS_DEFAULT_LABEL,
            amount,
            key: SYSADMIN_BONUS_KEY
        };
        if (idx >= 0) bonuses[idx] = updatedLine;
        else bonuses.push(updatedLine);

        const updatedAt = new Date().toISOString();
        // ★ Не меняем updatedBy у авто-ретуши, чтобы макеты из аналитики продолжали обновляться
        const updatedBy = existing.updatedBy || 'employee';

        await setDoc(docRef, {
            employeeId: EMPLOYEE_ID,
            employeeName,
            weekKey,
            bonuses,
            updatedAt,
            updatedBy
        }, { merge: true });

        currentAdjustmentsRaw = {
            ...existing,
            employeeId: EMPLOYEE_ID,
            employeeName,
            weekKey,
            bonuses,
            updatedAt,
            updatedBy
        };
        currentAdjustments = normalizeAdjustments(currentAdjustmentsRaw);

        await update();
        cacheCurrentWeek();
        showToast('✅ Сумма надбавки сохранена');
    } catch (e) {
        console.error('Не удалось сохранить надбавку сис-админа:', e);
        showToast('❌ Не удалось сохранить надбавку');
        renderSysadminBonusRow();
    }
}

// ============================================
// ★ ГЛАВНАЯ: смешивание по дням
// ============================================
function buildWeekData(dbWeek, weekDates) {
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
        const dateStr = getUTCDateStr(dateObj);
        const logs = allAttendance[dateStr] || [];

        if (adminEditedDays && adminEditedDays[i] === true) {
            const h = Number(adminHours?.[i]) || 0;
            workDays[i] = h > 0;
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
    if (daySource.includes('admin')) source = 'admin';
    else if (daySource.includes('attendance')) source = 'attendance';

    return { workDays, hours, workStart, workEnd, daySource, source, anyData };
}

// ============================================
// UI
// ============================================
function buildUI() {
    const daysBox = document.getElementById('days');
    daysBox.innerHTML = '';
    DAY_NAMES.forEach((n, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'day';
        b.dataset.i = i;
        b.innerHTML = `<b>${n}</b><i></i>`;
        b.disabled = true;
        b.style.cursor = 'default';
        b.style.opacity = '0.6';
        daysBox.appendChild(b);
    });

    const timeGroup = document.getElementById('dayTimeGroup');
    timeGroup.innerHTML = '';
    DAY_NAMES.forEach((n, i) => {
        const div = document.createElement('div');
        div.className = 'day-time-item';
        div.innerHTML = `
            <span class="day-label">${n}</span>
            <span class="time-box time-start"></span>
            <span class="time-box time-end"></span>
            <span class="time-hours">⏱ <strong>0</strong> ч</span>
            <span class="time-from-attendance" style="font-size:.45rem;color:var(--teal);font-family:var(--mono);margin-top:1px;display:none;"></span>
        `;
        timeGroup.appendChild(div);
    });
}

function updateWeekLabel(dates) {
    const mon = dates[0], sun = dates[6];
    const weekKey = getWeekKeyUTC(mon);
    const todayWeek = getWeekKeyUTC(new Date());
    const isCurrent = weekKey === todayWeek;
    document.getElementById('weekRange').textContent = `${formatDateDisplay(mon)} – ${formatDateDisplay(sun)}`;
    document.getElementById('weekSub').textContent = isCurrent ? 'текущая неделя' : weekKey;
}

function updateTimeInputs() {
    if (!currentData) return;
    const { workDays, hours, workStart, workEnd, daySource } = currentData;
    const items = document.querySelectorAll('.day-time-item');
    const dates = getWeekDatesUTC(currentWeekOffset);

    items.forEach((item, i) => {
        const startInput = item.querySelector('.time-start');
        const endInput = item.querySelector('.time-end');
        const hoursDisplay = item.querySelector('.time-hours strong');
        const attDisplay = item.querySelector('.time-from-attendance');

        item.classList.remove('work-day', 'extra-day', 'sunday-bonus-day');
        attDisplay.style.display = 'none';
        attDisplay.textContent = '';

        const dateStr = getUTCDateStr(dates[i]);
        const attLogs = allAttendance[dateStr] || [];

        if (attLogs.length > 0) {
            const sorted = [...attLogs].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
            const times = sorted.map(l => {
                const t = new Date(l.timestamp);
                const icon = l.type === 'in' ? '✅' : '🚪';
                const label = l.type === 'in' ? 'пришёл' : 'ушёл';
                return `${icon} ${t.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })} (${label})`;
            });
            attDisplay.textContent = `📌 ${times.join(' → ')}`;
            attDisplay.style.display = 'block';
            attDisplay.style.color = 'var(--teal)';
        }

        const isWorkDay = workDays[i] === true;
        const plannedHrs = Number(hours[i]) || 0;

        if (isWorkDay && plannedHrs > 0) {
            startInput.textContent = workStart[i] || '';
            endInput.textContent = workEnd[i] || '';
            hoursDisplay.textContent = formatHours(plannedHrs);

            if (daySource[i] === 'admin' && !attDisplay.textContent) {
                attDisplay.textContent = '🔒 правка администратора';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--amber)';
            } else if (daySource[i] === 'attendance' && !attDisplay.textContent) {
                attDisplay.textContent = '📊 из отметок';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--teal)';
            }

            const dayIndex = workDays.slice(0, i).filter(Boolean).length;
            item.classList.add('work-day');
            if (dayIndex > 5) item.classList.add('extra-day');

            if (i === 6 && settings.sundayBonusEnabled) {
                item.classList.add('sunday-bonus-day');
            }
        } else {
            startInput.textContent = '';
            endInput.textContent = '';
            hoursDisplay.textContent = '0';
            if (daySource[i] === 'admin') {
                attDisplay.textContent = '🔒 отменён админом';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--amber)';
            } else if (!attDisplay.textContent) {
                attDisplay.textContent = '🚫 выходной';
                attDisplay.style.display = 'block';
                attDisplay.style.color = 'var(--mut)';
            }
        }
    });
}

function update() {
    if (!currentData) return;
    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);

    const stats = calculateWeekPay(currentData, settings);
    const { days, totalHours, norm, ot, ot1, ot2, payBase, payExtra, payOt1, payOt2, total } = stats;

    document.querySelectorAll('#days .day').forEach((b, i) => {
        const on = currentData.workDays[i];
        b.classList.toggle('on', on);
        const dayIndex = currentData.workDays.slice(0, i).filter(Boolean).length;
        const isExtra = on && dayIndex > 5;
        b.classList.toggle('extra', isExtra);
        const rate = isExtra ? settings.rExtra : settings.rDay;
        b.querySelector('i').textContent = rate.toLocaleString() + ' ₽';
    });

    updateTimeInputs();

    document.getElementById('dOut').textContent = days;
    document.getElementById('normOut').textContent =
        `норма: ${norm.toFixed(1).replace('.', ',')} ч (${days} дн × ${settings.hpd} ч)`;

    const otB = document.getElementById('otBadge');
    const uwB = document.getElementById('uwBadge');
    if (ot > 0) {
        otB.hidden = false;
        otB.textContent = `переработка +${formatHours(ot)} ч`;
        otB.className = 'badge ' + (ot2 > 0 ? 'hot' : 'ot');
    } else otB.hidden = true;
    if (days > 0 && totalHours < norm) {
        uwB.hidden = false;
        uwB.textContent = `меньше нормы на ${formatHours(norm - totalHours)} ч`;
    } else uwB.hidden = true;

    // ★ Логика отображения для почасовика
    if (settings.payType === 'hourly') {
        // ★ Используем billedHours (часы к оплате), если они есть
        const displayHours = stats.billedHours !== undefined ? stats.billedHours : totalHours;
        document.getElementById('rowBase').querySelector('.lbl').textContent = 'Почасовая оплата (мин. 1 ч/день)';
        document.getElementById('qBase').textContent =
            `${formatHours(displayHours)} ч × ${(settings.hourlyRate || 0).toLocaleString()} ₽`;
    } else {
        document.getElementById('rowBase').querySelector('.lbl').textContent = 'Основные дни (1–5 рабочие)';
        document.getElementById('qBase').textContent =
            `${days} дн × ${settings.rDay.toLocaleString()} ₽ (пропорционально)`;
    }
    document.getElementById('vBase').textContent = payBase.toLocaleString() + ' ₽';

    // Для почасовика скрываем переработку и 6-7 дни (они не применяются)
    if (settings.payType === 'hourly') {
        document.getElementById('rowExtra').classList.add('gone');
        document.getElementById('rowOt1').classList.add('gone');
        document.getElementById('rowOt2').classList.add('gone');
    }

    const rowExtra = document.getElementById('rowExtra');
    const extraDaysCount = Math.max(0, Math.min(2, days - 5));
    if (extraDaysCount === 0) rowExtra.classList.add('gone');
    else {
        rowExtra.classList.remove('gone');
        document.getElementById('qExtra').textContent =
            `${extraDaysCount} дн × ${settings.rExtra.toLocaleString()} ₽`;
        document.getElementById('vExtra').textContent = payExtra.toLocaleString() + ' ₽';
    }

    const rowOt1 = document.getElementById('rowOt1');
    if (ot1 === 0) rowOt1.classList.add('gone');
    else {
        rowOt1.classList.remove('gone');
        document.getElementById('qOt1').textContent =
            `${formatHours(ot1)} ч × ${settings.rOt1.toLocaleString()} ₽`;
        document.getElementById('vOt1').textContent = payOt1.toLocaleString() + ' ₽';
    }

    const rowOt2 = document.getElementById('rowOt2');
    if (ot2 === 0) rowOt2.classList.add('gone');
    else {
        rowOt2.classList.remove('gone');
        document.getElementById('qOt2').textContent =
            `${formatHours(ot2)} ч × ${settings.rOt2.toLocaleString()} ₽`;
        document.getElementById('vOt2').textContent = payOt2.toLocaleString() + ' ₽';
    }

    const scale = Math.max(totalHours, norm, 1);
    document.getElementById('bNorm').style.width = (Math.min(totalHours, norm) / scale * 100) + '%';
    document.getElementById('bOt1').style.width = (ot1 / scale * 100) + '%';
    document.getElementById('bOt2').style.width = (ot2 / scale * 100) + '%';
    document.getElementById('lNorm').textContent = formatHours(Math.min(totalHours, norm)) + ' ч';
    document.getElementById('lOt1').textContent = formatHours(ot1) + ' ч';
    document.getElementById('lOt2').textContent = formatHours(ot2) + ' ч';

    // ★ Дополнительные вычеты / надбавки / ретушь от администратора
    let adjustmentTotals = getAdjustmentTotals(currentAdjustments);
    const orderedInput = {
        baseAmount: Number(total) || 0,
        bonusesAmount: (Number(adjustmentTotals.regularBonusesTotal) || 0) + (Number(adjustmentTotals.retouchAmount) || 0),
        deductionsTotal: Number(adjustmentTotals.deductionsTotal) || 0,
        selfEmploymentAmount: 0,
        selfEmploymentRate: adjustmentTotals.selfEmploymentActive ? SELF_EMPLOYMENT_RATE : 0,
        percentRate: getDeductionRate(EMPLOYEE_ID, settings),
        rowOrder: normalizePayrollRowOrder(settings.rowOrder)
    };

    // ★ Активный аванс берём из уже загруженного состояния/кэша (без запроса к Firestore)
    const advanceBlock = document.getElementById('advanceBlock');
    const activeAdvance = activeAdvanceTotal;
    const advanceSystem = settings.advanceRepay4Weeks === true;
    const scheduledAdvanceDue = activeAdvance > 0 && advanceSystem
        ? Math.min(getScheduledAdvanceDeduction(activeAdvances).totalDue, activeAdvance)
        : 0;
    const useAdvanceCheckboxEl = document.getElementById('useAdvanceCheckbox');

    if (activeAdvance > 0) {
        if (advanceBlock) {
            advanceBlock.style.display = 'block';
            document.getElementById('advanceAmountLabel').textContent =
                (advanceSystem ? scheduledAdvanceDue : activeAdvance).toLocaleString() + ' ₽';
        }
        if (advanceSystem) useAdvanceInCalc = true;
        if (useAdvanceCheckboxEl) {
            useAdvanceCheckboxEl.checked = useAdvanceInCalc;
            useAdvanceCheckboxEl.disabled = advanceSystem;
        }
    } else {
        if (advanceBlock) advanceBlock.style.display = 'none';
        useAdvanceInCalc = false;
        if (useAdvanceCheckboxEl) {
            useAdvanceCheckboxEl.checked = false;
            useAdvanceCheckboxEl.disabled = false;
        }
    }

    const appliedAdvance = activeAdvance > 0
        ? (advanceSystem ? scheduledAdvanceDue : (useAdvanceInCalc ? activeAdvance : 0))
        : 0;
    const ordered = calculateOrderedPayroll({ ...orderedInput, advanceDeduction: appliedAdvance });
    const beforeAdvance = calculateOrderedPayroll({ ...orderedInput, advanceDeduction: 0 });
    // ★ 6% самозанятости — от суммы после вычета 20% и остальных строк
    adjustmentTotals = withComputedSelfEmployment(adjustmentTotals, ordered.selfEmploymentAmount);
    const grossTotal = ordered.grossTotal;
    const dedRate = ordered.percentRate;
    const dedRatePercent = ordered.percentRatePercent;
    const percentDeduction = ordered.percentDeduction;
    const netBeforeAdvance = beforeAdvance.netValue;
    const netTotal = ordered.netValue;

    currentPayrollResult = {
        grossTotal,
        adjustmentTotals,
        dedRate,
        dedRatePercent,
        percentDeduction,
        netBeforeAdvance,
        activeAdvance,
        scheduledAdvanceDue,
        appliedAdvance: ordered.advanceDeduction,
        advanceSystem,
        ordered,
        netValue: netTotal
    };

    // ★ Строки расшифровки рисуются в индивидуальном порядке сотрудника
    const extraRowsEl = document.getElementById('payrollExtraRows');
    if (extraRowsEl) {
        extraRowsEl.innerHTML = buildPayrollExtraRowsHtml({
            adjustments: adjustmentTotals,
            sundayBonus: stats.sundayBonus || 0,
            advance: ordered.advanceDeduction,
            advanceRepay4Weeks: advanceSystem,
            selfEmploymentAmount: adjustmentTotals.selfEmploymentAmount,
            rowOrder: ordered.rowOrder,
            percentDeduction,
            dedRatePercent
        }, settings.role, canEditLayouts());
    }

    // ★ Печатник: строка «Сделано макетов» с возможностью редактирования
    renderLayoutsRow();
    // ★ Сис-админ: строка «% от выручки» с вводом суммы надбавки
    renderSysadminBonusRow();

    // ★ Финальная сумма (после вычетов и аванса)
    document.getElementById('totalOut').textContent = Math.round(netTotal).toLocaleString();
    const stamp = document.getElementById('stamp');
    stamp.classList.remove('pop');
    void stamp.offsetWidth;
    stamp.classList.add('pop');

    // Старый блок «К выплате на руки» больше не нужен — итог уже финальный
    document.getElementById('netSalaryBlock')?.remove();

    // ★ Финальная сумма, фактически выплаченная через админ-панель
    const paidBlock = document.getElementById('adminPaidBlock');
    if (paidBlock) {
        if (currentPaidRequest) {
            const paidAmount = Number(currentPaidRequest.paidAmount ?? currentPaidRequest.netPay ?? currentPaidRequest.finalPay) || 0;
            document.getElementById('adminPaidAmount').textContent = Math.round(paidAmount).toLocaleString() + ' ₽';
            const paidDate = currentPaidRequest.paidAt
                ? new Date(currentPaidRequest.paidAt).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' })
                : '';
            document.getElementById('adminPaidDate').textContent = paidDate ? `от ${paidDate}` : '';
            paidBlock.style.display = 'block';
        } else {
            paidBlock.style.display = 'none';
        }
    }

    document.getElementById('metaLine').textContent =
        `отработано ${formatHours(totalHours)} ч · норма ${formatHours(norm)} ч`;

        if (settings.payType === 'hourly') {
            document.getElementById('chip1').textContent = `Почасовка · ${(settings.hourlyRate || 0).toLocaleString()} ₽/ч`;
            document.getElementById('chip2').style.display = 'none';
            document.getElementById('chip3').style.display = 'none';
        } else {
            document.getElementById('chip1').textContent = `1–5 день · ${settings.rDay.toLocaleString()} ₽`;
            document.getElementById('chip2').textContent = `6–7 день · ${settings.rExtra.toLocaleString()} ₽`;
            document.getElementById('chip3').textContent =
                `переработка · ${settings.rOt1.toLocaleString()} / ${settings.rOt2.toLocaleString()} ₽/ч`;
            document.getElementById('chip2').style.display = '';
            document.getElementById('chip3').style.display = '';
        }

    const weekLabel = `неделя №${weekKey.replace('W', '')} · ${formatDateDisplay(dates[0])} – ${formatDateDisplay(dates[6])}`;
    document.getElementById('eyebrow').textContent = `Табель · ${weekLabel}`;
    document.getElementById('wk').textContent = weekLabel;

    const subEl = document.querySelector('.sub');
    if (subEl) {
        const hasAdmin = currentData.daySource.includes('admin');
        const hasAtt = currentData.daySource.includes('attendance');
        let text = '';
        if (hasAdmin && hasAtt) text = '📊 Смешанные данные: правки администратора + отметки.';
        else if (hasAdmin) text = '📋 Данные правлены администратором.';
        else if (hasAtt) text = '📊 Данные построены из отметок. ✅ Актуально';
        else text = '📋 Отметок за эту неделю нет. Обратитесь к руководителю.';
        subEl.innerHTML = `${text} <span class="view-only-badge">🔒 Только просмотр</span>`;
    }
}

// ============================================
// ★ КАЛЕНДАРЬ-РАСПИСАНИЕ
// ============================================

async function loadAllEmployees() {
    try {
        const snap = await getDocs(collection(db, 'salaryEmployees'));
        allEmployees = [];
        snap.forEach(d => {
            allEmployees.push({ id: d.id, ...d.data() });
        });
        allEmployees.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    } catch (e) {
        console.error('Ошибка загрузки сотрудников:', e);
        allEmployees = [];
    }
}

async function loadScheduleData(weekKey) {
    try {
        const q = query(
            collection(db, 'employeeSchedule'),
            where('weekKey', '==', weekKey)
        );
        const snap = await getDocs(q);
        scheduleData = {};
        snap.forEach(d => {
            const data = d.data();
            const key = data.employeeId + '_' + data.weekKey;
            scheduleData[key] = { id: d.id, ...data };
        });
    } catch (e) {
        console.error('Ошибка загрузки расписания:', e);
        scheduleData = {};
    }
}

async function loadAllAttendanceForWeeks() {
    if (attendanceCacheLoaded) return;

    try {
        console.log('📋 Загружаем attendance всех сотрудников...');
        const snap = await getDocs(collection(db, 'attendance'));
        employeesAttendance = {};
        snap.forEach(d => {
            const data = d.data();
            const key = data.employeeId + '_' + data.date;
            if (!employeesAttendance[key]) employeesAttendance[key] = 0;
            employeesAttendance[key] += 1;
        });
        attendanceCacheLoaded = true;
        console.log('📋 Загружено attendance записей:', snap.size);
    } catch (e) {
        console.error('Ошибка загрузки attendance:', e);
        employeesAttendance = {};
    }
}

async function renderSchedule() {
    const wrap = document.getElementById('scheduleTableWrap');
    const label = document.getElementById('scheduleWeekLabel');
    if (!wrap) return;

    const dates = getWeekDatesUTC(scheduleWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);

    if (label) {
        label.textContent = `${formatDateDisplay(dates[0])} – ${formatDateDisplay(dates[6])} (${weekKey})`;
    }

    await loadScheduleData(weekKey);
    await loadAllAttendanceForWeeks();

    const today = new Date();
    const todayWeekKey = getWeekKeyUTC(today);
    const isCurrentWeek = weekKey === todayWeekKey;
    const isFutureWeek = weekKey > todayWeekKey;
    const isEditableWeek = isCurrentWeek || isFutureWeek;

    let html = `<table class="schedule-table">
        <thead>
            <tr>
                <th>Сотрудник</th>
                ${DAY_NAMES.map((d, i) => {
                    const isWeekend = i >= 5;
                    const isTodayCol = isTodayDate(getUTCDateStr(dates[i]));
                    return `<th class="${isWeekend ? 'weekend' : ''} ${isTodayCol ? 'today' : ''}">${d}</th>`;
                }).join('')}
            </tr>
        </thead>
        <tbody>`;

    for (const emp of allEmployees) {
        const isSelf = emp.id === EMPLOYEE_ID;
        html += `<tr class="${isSelf ? 'self-row' : ''}">`;
        html += `<td>${isSelf ? '👤 ' : ''}${emp.name || 'Без имени'}</td>`;

        for (let i = 0; i < 7; i++) {
            const dateObj = dates[i];
            const dateStr = getUTCDateStr(dateObj);
            const dayIndex = i;

            const isPast = isPastDate(dateStr);

            let status = 'empty';
            let editable = false;

            if (isPast) {
                const attKey = emp.id + '_' + dateStr;
                const hasAtt = employeesAttendance[attKey] > 0;
                status = hasAtt ? 'past-work' : 'past-off';
                editable = false;
            } else {
                const scheduleKey = emp.id + '_' + weekKey;
                const schedule = scheduleData[scheduleKey];
                if (schedule && schedule.days && schedule.days[dayIndex]) {
                    status = schedule.days[dayIndex];
                }
                editable = isSelf && isEditableWeek;
            }

            let symbol = '⚪';
            if (status === 'work' || status === 'past-work') symbol = '🟢';
            else if (status === 'off' || status === 'past-off') symbol = '🔴';

            const cls = `${status} ${editable ? 'editable' : ''}`;

            html += `<td>
                <div class="schedule-day ${cls}" 
                     data-employee="${emp.id}" 
                     data-date="${dateStr}"
                     data-day="${dayIndex}"
                     data-week="${weekKey}"
                     data-editable="${editable}"
                     ${editable ? `onclick="window.openDayPicker(event, this)"` : ''}>
                    ${symbol}
                </div>
            </td>`;
        }

        html += `</tr>`;
    }

    html += `</tbody></table>`;
    wrap.innerHTML = html;

    const hintEl = document.getElementById('scheduleHint');
    if (hintEl) {
        if (!isEditableWeek) {
            hintEl.textContent = '🔒 Прошлые недели только для чтения';
            hintEl.style.color = 'var(--mut)';
        } else {
            hintEl.textContent = '💡 Нажмите на свой день (в своей строке) — 🟢 работает / 🔴 выходной';
            hintEl.style.color = 'var(--amber2)';
        }
    }
}

function initMinimap() {
    const btn = document.getElementById('minimapBtn');
    const modal = document.getElementById('scheduleModal');
    const closeBtn = document.getElementById('scheduleClose');
    const prevBtn = document.getElementById('scheduleWeekPrev');
    const nextBtn = document.getElementById('scheduleWeekNext');
    const todayBtn = document.getElementById('scheduleWeekToday');

    if (!btn || !modal) return;

    btn.addEventListener('click', async () => {
        modal.classList.add('active');
        document.body.classList.add('schedule-open');
        if (allEmployees.length === 0) {
            await loadAllEmployees();
        }
        await renderSchedule();
    });

    const closeSchedule = () => {
        modal.classList.remove('active');
        document.body.classList.remove('schedule-open');
    };

    closeBtn?.addEventListener('click', closeSchedule);

    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            closeSchedule();
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.classList.contains('active')) {
            closeSchedule();
        }
    });

    prevBtn?.addEventListener('click', async () => {
        if (scheduleWeekOffset <= 0) return;
        scheduleWeekOffset--;
        await renderSchedule();
    });

    nextBtn?.addEventListener('click', async () => {
        if (scheduleWeekOffset >= 2) return;
        scheduleWeekOffset++;
        await renderSchedule();
    });

    todayBtn?.addEventListener('click', async () => {
        scheduleWeekOffset = 0;
        await renderSchedule();
    });
}

let currentPicker = null;

window.openDayPicker = function(event, el) {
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
            await saveDayStatus(employeeId, weekKey, dayIndex, newStatus);
            picker.remove();
            currentPicker = null;
            await renderSchedule();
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

async function saveDayStatus(employeeId, weekKey, dayIndex, status) {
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

        console.log(`✅ Сохранено: ${employeeId} ${weekKey} день ${dayIndex} = ${status}`);
    } catch (e) {
        console.error('Ошибка сохранения:', e);
        alert('❌ Не удалось сохранить. Попробуйте снова.');
    }
}

// ============================================
// НАВИГАЦИЯ
// ============================================
function applyWeekBundle(weekKey, dates, bundle) {
    const safe = bundle || {};
    currentWeekKey = weekKey;
    currentWeekDoc = safe.weekDoc || null;
    // Постоянные ручные надбавки переносятся на следующую неделю
    currentAdjustmentsRaw = withCarryBonuses(safe.adjustmentsRaw, getCarryBonusesForWeek(weekKey));
    currentAdjustments = normalizeAdjustments(currentAdjustmentsRaw || {});
    currentPaidRequest = safe.paidRequest || null;
    pendingRequestForWeek = safe.pendingRequest === true;
    currentLayoutsSource = safe.layoutsSource || 'manual';
    currentData = buildWeekData(currentWeekDoc, dates);
}

async function refreshWeek() {
    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);
    const mondayStr = getUTCDateStr(dates[0]);
    const seq = ++weekRefreshSeq;
    updateWeekLabel(dates);

    // Мгновенно рисуем кэш недели (если есть), не дожидаясь Firestore
    const cached = viewCache.weeks?.[weekKey];
    if (cached) {
        applyWeekBundle(weekKey, dates, cached);
        update();
        applyPendingRequestState();
    }

    let bundle = null;
    try {
        bundle = await fetchWeekBundle(weekKey);
    } catch (e) {
        console.warn('Не удалось обновить неделю:', e);
    }
    if (seq !== weekRefreshSeq) return;

    if (bundle && !(bundle.fromCache && cached)) {
        applyWeekBundle(weekKey, dates, { ...bundle, layoutsSource: 'manual' });
        await syncMadeLayoutsForWeek(weekKey, mondayStr);
        if (seq !== weekRefreshSeq) return;
        update();
        applyPendingRequestState();
        cacheCurrentWeek();
    } else if (!cached && bundle) {
        // Нет localStorage-кэша, но есть ответ Firestore (в т.ч. офлайн-кэш)
        applyWeekBundle(weekKey, dates, { ...bundle, layoutsSource: 'manual' });
        await syncMadeLayoutsForWeek(weekKey, mondayStr);
        if (seq !== weekRefreshSeq) return;
        update();
        applyPendingRequestState();
        cacheCurrentWeek();
    } else if (!bundle && !cached) {
        // Нет ни сети, ни кэша — показываем неделю по доступным отметкам
        applyWeekBundle(weekKey, dates, { layoutsSource: 'manual' });
        update();
        applyPendingRequestState();
    }
}

const AUTO_REFRESH_MIN_GAP = 1500;

async function refreshAll({ force = false } = {}) {
    if (isRefreshingAll) return;
    const now = Date.now();
    if (force && now - lastRefreshStartedAt < AUTO_REFRESH_MIN_GAP) return;
    if (!force && (document.visibilityState === 'hidden' || now - lastRefreshStartedAt < 5000)) return;

    isRefreshingAll = true;
    lastRefreshStartedAt = now;
    try {
        const [employeeOk] = await Promise.all([
            loadEmployeeInfo(),
            loadSettings(),
            loadAttendance(),
            loadMyAdvances(),
            loadGlobalViewSettings()
        ]);
        if (employeeOk === false) return; // сессия недействительна — уже перенаправляем на вход
        renderRoleChip();
        await refreshWeek();
    } catch (e) {
        console.warn('Ошибка автообновления employee-view:', e);
    } finally {
        isRefreshingAll = false;
    }
}

function setupAutoRefresh() {
    const trigger = () => {
        if (document.visibilityState === 'hidden') return;
        refreshAll({ force: true });
    };

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) trigger();
    });
    window.addEventListener('pageshow', (e) => {
        if (e.persisted) trigger();
    });
    window.addEventListener('online', trigger);

    try {
        const Cap = window.Capacitor;
        if (Cap?.isNativePlatform?.()) {
            Cap.Plugins?.App?.addListener?.('appStateChange', ({ isActive }) => {
                if (isActive) trigger();
            });
        }
    } catch (e) {}
}

function restoreCachedData() {
    applyOvertimeRuleVisibility();
    if (viewCache.employeeName) {
        employeeName = viewCache.employeeName;
        renderEmployeeBadge();
    }
    if (viewCache.settings && typeof viewCache.settings === 'object') {
        settings = { ...settings, ...viewCache.settings };
    }
    updateSettingsInputs();

    if (viewCache.attendance && typeof viewCache.attendance === 'object') {
        allAttendance = viewCache.attendance;
    }
    if (Array.isArray(viewCache.advances)) {
        setAdvances(viewCache.advances, { persist: false });
    } else {
        renderAdvancesBlock();
    }

    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);
    const cachedWeek = viewCache.weeks?.[weekKey];
    updateWeekLabel(dates);

    if (cachedWeek) {
        applyWeekBundle(weekKey, dates, cachedWeek);
    } else {
        applyWeekBundle(weekKey, dates, { layoutsSource: 'manual' });
    }
    update();
    applyPendingRequestState();
}

async function init() {
    console.log('🚀 employee-view init. EMPLOYEE_ID:', EMPLOYEE_ID);
    if (!ADMIN_PREVIEW) initNotificationCenter({ audience: 'employee', employeeId: EMPLOYEE_ID });

    buildUI();
    renderRoleChip();
    initMinimap();
    initSalaryModal();
    initAdvanceModal();

    // ★ Печатник: сохранение количества сделанных макетов
    const layoutsInput = document.getElementById('layoutsCountInput');
    if (layoutsInput) {
        layoutsInput.addEventListener('input', updateLayoutsAmountPreview);
        layoutsInput.addEventListener('change', saveLayoutsCount);
    }

    // ★ Сис-админ: сохранение суммы надбавки «% от выручки»
    const sysadminBonusInput = document.getElementById('sysadminBonusInput');
    if (sysadminBonusInput) {
        sysadminBonusInput.addEventListener('input', updateSysadminBonusPreview);
        sysadminBonusInput.addEventListener('change', saveSysadminBonus);
    }

    // ★ Сразу показываем кэш (имя, настройки, отметки, неделя, авансы), затем обновляем из сети
    restoreCachedData();
    renderRoleChip();

    document.getElementById('useAdvanceCheckbox')?.addEventListener('change', (e) => {
        useAdvanceInCalc = e.target.checked;
        update();
    });

    document.getElementById('weekPrev').addEventListener('click', async () => { currentWeekOffset--; await refreshWeek(); });
    document.getElementById('weekNext').addEventListener('click', async () => { currentWeekOffset++; await refreshWeek(); });
    document.getElementById('weekToday').addEventListener('click', async () => { currentWeekOffset = 0; await refreshWeek(); });

    document.getElementById('copyBtn').addEventListener('click', async () => {
        if (!currentData) {
            showToast('❌ Данные ещё не загружены');
            return;
        }

        const finalAmount = Math.round(currentPayrollResult?.netValue ?? 0);
        const text = finalAmount.toString();

        try {
            await navigator.clipboard.writeText(text);
            const btn = document.getElementById('copyBtn');
            const oldText = btn.textContent;
            btn.textContent = '✓ Скопировано';
            setTimeout(() => btn.textContent = oldText, 1500);
            showToast('✅ Сумма скопирована');
        } catch (e) {
            console.error('Ошибка копирования:', e);
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
            showToast('✅ Сумма скопирована');
        }
    });

    setupAutoRefresh();

    // Автоматическое обновление при открытии страницы
    await refreshAll({ force: true });

    console.log('✅ employee-view готов');
}

// ============================================
// ★ ЗАПРОС ЗАРПЛАТЫ (с отправкой в Битрикс)
// ============================================

function initSalaryModal() {
    const btn = document.getElementById('requestSalaryBtn');
    if (!btn) return;

    btn.addEventListener('click', openSalaryModal);

    document.getElementById('salaryModalCancel')?.addEventListener('click', closeSalaryModal);
    document.getElementById('salaryModalConfirm')?.addEventListener('click', confirmSalaryRequest);

    document.getElementById('salaryModalOverlay')?.addEventListener('click', (e) => {
        if (e.target.id === 'salaryModalOverlay') closeSalaryModal();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeSalaryModal();
    });
}

let _modalData = null;

async function openSalaryModal() {
    const btn = document.getElementById('requestSalaryBtn');
    if (!btn || btn.disabled) return;

    if (!currentData) {
        showToast('❌ Данные ещё не загружены');
        return;
    }

    const dates = getWeekDatesUTC(currentWeekOffset);
    const weekKey = getWeekKeyUTC(dates[0]);
    const weekRange = `${formatDateDisplay(dates[0])} – ${formatDateDisplay(dates[6])}`;

    const stats = calculateWeekPay(currentData, settings);

    if (stats.days === 0 || stats.total === 0) {
        showToast('❌ Нет данных для запроса. Обратитесь к руководителю.');
        return;
    }

    if (currentPaidRequest) {
        showToast('✅ ЗП за эту неделю уже выплачена');
        applyPendingRequestState();
        return;
    }

    try {
        const baseFilters = [
            where('employeeId', '==', EMPLOYEE_ID),
            where('weekKey', '==', weekKey)
        ];
        const [pendingSnap, paidSnap] = await Promise.all([
            getDocs(query(
                collection(db, 'salaryRequests'),
                ...baseFilters,
                where('status', '==', 'pending')
            )),
            getDocs(query(
                collection(db, 'salaryRequests'),
                ...baseFilters,
                where('status', '==', 'paid')
            ))
        ]);
        if (!paidSnap.empty) {
            const paidRequests = [];
            paidSnap.forEach(d => paidRequests.push({ id: d.id, ...d.data() }));
            paidRequests.sort((a, b) => String(b.paidAt || '').localeCompare(String(a.paidAt || '')));
            currentPaidRequest = paidRequests[0] || currentPaidRequest;
            showToast('✅ ЗП за эту неделю уже выплачена');
            applyPendingRequestState();
            return;
        }
        if (!pendingSnap.empty) {
            showToast('⏳ ЗП уже запрошена за эту неделю');
            pendingRequestForWeek = true;
            applyPendingRequestState(true);
            return;
        }
    } catch (e) {
        console.warn(e);
    }

    let fetchedAdvances = Array.isArray(activeAdvances) ? [...activeAdvances] : [];
    try {
        const advQ = query(
            collection(db, 'salaryAdvances'),
            where('employeeId', '==', EMPLOYEE_ID),
            where('status', '==', 'active')
        );
        const advSnap = await getDocs(advQ);
        const list = [];
        advSnap.forEach(d => list.push({ id: d.id, ...d.data() }));
        fetchedAdvances = list;
    } catch (e) {
        console.warn('Ошибка загрузки авансов:', e);
    }
    const totalAdvances = fetchedAdvances.reduce((sum, adv) => sum + getAdvanceRemaining(adv), 0);

    let adjustmentTotals = getAdjustmentTotals(currentAdjustments);
    const hasDed = getDeductionRate(EMPLOYEE_ID, settings) > 0;
    const systemEnabled = settings.advanceRepay4Weeks === true;
    const scheduledDue = systemEnabled
        ? Math.min(getScheduledAdvanceDeduction(fetchedAdvances).totalDue, totalAdvances)
        : totalAdvances;
    const defaultDeduct = Math.min(Math.max(scheduledDue, 0), totalAdvances);

    const baseInput = {
        baseAmount: Number(stats.total) || 0,
        bonusesAmount: (Number(adjustmentTotals.regularBonusesTotal) || 0) + (Number(adjustmentTotals.retouchAmount) || 0),
        deductionsTotal: Number(adjustmentTotals.deductionsTotal) || 0,
        selfEmploymentAmount: 0,
        selfEmploymentRate: adjustmentTotals.selfEmploymentActive ? SELF_EMPLOYMENT_RATE : 0,
        percentRate: getDeductionRate(EMPLOYEE_ID, settings),
        rowOrder: normalizePayrollRowOrder(settings.rowOrder)
    };
    const beforeAdvance = calculateOrderedPayroll({ ...baseInput, advanceDeduction: 0 });
    const withAdvance = calculateOrderedPayroll({ ...baseInput, advanceDeduction: defaultDeduct });
    // ★ 6% самозанятости — от суммы после вычета 20% и остальных строк
    adjustmentTotals = withComputedSelfEmployment(adjustmentTotals, withAdvance.selfEmploymentAmount);
    const netBeforeAdvance = beforeAdvance.netValue;
    const netPay = withAdvance.netValue;
    const dedRatePercent = withAdvance.percentRatePercent;
    const percentDeduction = withAdvance.percentDeduction;
    const grossTotal = withAdvance.grossTotal;

    _modalData = {
        weekKey,
        weekRange,
        stats,
        totalAdvances,
        advanceList: fetchedAdvances,
        systemEnabled,
        scheduledDue: defaultDeduct,
        earlyRepay: false,
        baseInput,
        deductAmount: defaultDeduct, // запрошенная сумма к удержанию (25% или досрочно)
        actualDeduct: withAdvance.advanceDeduction,
        hasDeduction: hasDed,
        dedRatePercent,
        percentDeduction,
        adjustmentTotals,
        selfEmploymentAmount: withAdvance.selfEmploymentAmount,
        grossTotal,
        netBeforeAdvance,
        netPay: netPay,
        afterTax: netBeforeAdvance
    };

    document.getElementById('salaryModalPeriod').textContent = weekRange;
    document.getElementById('salaryModalDays').textContent = stats.days;
    document.getElementById('salaryModalHours').textContent = stats.totalHours.toFixed(2).replace('.', ',');
    document.getElementById('salaryModalFinal').textContent = Math.round(netPay).toLocaleString();

    const netRow = document.getElementById('salaryModalNetRow');
    if (netRow) {
        if (hasDed) {
            netRow.style.display = 'flex';
            const netEl = document.getElementById('salaryModalNet');
            if (netEl) netEl.textContent = '−' + dedRatePercent + '% → ' + Math.round(netPay).toLocaleString() + ' ₽';
        } else {
            netRow.style.display = 'none';
        }
    }

    const bonusRow = document.getElementById('salaryModalBonusRow');
    if (stats.sundayBonus > 0) {
        bonusRow.style.display = 'flex';
        document.getElementById('salaryModalBonus').textContent = '+' + stats.sundayBonus.toLocaleString() + ' ₽';
    } else {
        bonusRow.style.display = 'none';
    }

    // ★ Строки надбавок/вычетов/процента/самозанятости — в порядке сотрудника
    const adjRowsEl = document.getElementById('salaryModalAdjustments');
    if (adjRowsEl) {
        const rows = [];
        const order = normalizePayrollRowOrder(settings.rowOrder);
        for (const key of order) {
            if (key === 'percent') {
                if (hasDed) {
                    rows.push(`<div class="salary-extra-row" style="background:rgba(62,207,168,.08); border:1px solid rgba(62,207,168,.25);">
                        <span class="extra-label">💰 Вычет ${dedRatePercent}%</span>
                        <span class="extra-value" style="color:var(--teal);">−${Math.round(percentDeduction).toLocaleString()} ₽</span>
                    </div>`);
                }
            } else if (key === 'deductions') {
                adjustmentTotals.deductions.filter(line => line.amount > 0).forEach(line => {
                    rows.push(`<div class="salary-extra-row" style="background:rgba(229,72,77,.08); border:1px solid rgba(229,72,77,.25);">
                        <span class="extra-label">➖ ${escapeHtml(line.label || 'Вычет')}</span>
                        <span class="extra-value" style="color:var(--red);">−${Math.round(line.amount).toLocaleString()} ₽</span>
                    </div>`);
                });
            } else if (key === 'bonuses') {
                adjustmentTotals.bonuses
                    .filter(line => line.amount > 0 && !isSelfEmploymentBonus(line))
                    .forEach(line => {
                        rows.push(`<div class="salary-extra-row bonus">
                            <span class="extra-label">🌟 ${escapeHtml(line.label || 'Надбавка')}</span>
                            <span class="extra-value">+${Math.round(line.amount).toLocaleString()} ₽</span>
                        </div>`);
                    });
                if (adjustmentTotals.retouchAmount > 0) {
                    rows.push(`<div class="salary-extra-row bonus">
                        <span class="extra-label">🖌 Ретушь (${adjustmentTotals.retouch.count} × ${adjustmentTotals.retouch.rate.toLocaleString()} ₽)</span>
                        <span class="extra-value">+${Math.round(adjustmentTotals.retouchAmount).toLocaleString()} ₽</span>
                    </div>`);
                }
            } else if (key === 'selfEmployment') {
                const selfAmount = Number(adjustmentTotals.selfEmploymentAmount) || 0;
                if (selfAmount > 0) {
                    rows.push(`<div class="salary-extra-row bonus">
                        <span class="extra-label">➕ ${SELF_EMPLOYMENT_LABEL}</span>
                        <span class="extra-value" id="salaryModalSelfEmploymentValue">+${Math.round(selfAmount).toLocaleString()} ₽</span>
                    </div>`);
                }
            }
        }
        adjRowsEl.innerHTML = rows.join('');
    }

    const advanceRow = document.getElementById('salaryModalAdvanceRow');
    const deductInput = document.getElementById('salaryDeductInput');
    const earlyRow = document.getElementById('salaryEarlyRepayRow');
    const earlyCheck = document.getElementById('salaryEarlyRepayCheck');
    const scheduleEl = document.getElementById('salaryModalAdvanceSchedule');
    if (totalAdvances > 0) {
        advanceRow.style.display = 'flex';
        document.getElementById('salaryModalAdvance').textContent = systemEnabled
            ? `${Math.round(defaultDeduct).toLocaleString()} ₽ / нед (остаток ${Math.round(totalAdvances).toLocaleString()} ₽)`
            : totalAdvances.toLocaleString() + ' ₽';
        deductInput.max = totalAdvances;
        deductInput.value = Math.round(defaultDeduct * 100) / 100;
        deductInput.disabled = systemEnabled;
        deductInput.title = systemEnabled
            ? `Система возврата аванса за ${ADVANCE_REPAY_WEEKS} недели: удерживается 25% в неделю`
            : '';
        const labelSpan = deductInput.parentElement?.querySelector('span');
        if (labelSpan) labelSpan.textContent = systemEnabled ? 'Возврат за 4 недели:' : 'Вычесть сейчас:';

        const scheduleLines = fetchedAdvances
            .filter(adv => getAdvanceRemaining(adv) > 0.004)
            .map(adv => {
                const info = getAdvanceScheduleInfo(adv);
                if (systemEnabled) {
                    return `<div>Аванс ${Math.round(info.amount).toLocaleString()} ₽: остаток <b>${Math.round(info.remaining).toLocaleString()} ₽</b> · по 25% = <b>${Math.round(info.installment).toLocaleString()} ₽/нед</b> · осталось недель: <b>${info.weeksLeft}</b> · в след. ЗП: <b>${Math.round(info.nextDue).toLocaleString()} ₽</b></div>`;
                }
                return `<div>Аванс ${Math.round(info.amount).toLocaleString()} ₽: остаток <b>${Math.round(info.remaining).toLocaleString()} ₽</b> · возврат вручную</div>`;
            }).join('');
        const canEarlyRepay = systemEnabled && totalAdvances > defaultDeduct + 0.009;
        const earlyNote = canEarlyRepay
            ? `<div style="color:var(--amber2);">Досрочное погашение: можно удержать больше ${Math.round(defaultDeduct).toLocaleString()} ₽ (до ${Math.round(totalAdvances).toLocaleString()} ₽).</div>`
            : '';
        if (scheduleEl) scheduleEl.innerHTML = scheduleLines + earlyNote;

        const applyDeductValue = (rawDeduct) => {
            let requested = Number.isFinite(Number(rawDeduct)) ? Number(rawDeduct) : 0;
            if (requested > totalAdvances) requested = totalAdvances;
            if (requested < 0) requested = 0;
            const result = calculateOrderedPayroll({ ...baseInput, advanceDeduction: requested });
            document.getElementById('salaryModalFinal').textContent = Math.round(result.netValue).toLocaleString();
            const netEl = document.getElementById('salaryModalNet');
            if (netEl && hasDed) netEl.textContent = '−' + result.percentRatePercent + '% → ' + Math.round(result.netValue).toLocaleString() + ' ₽';
            _modalData.netPay = result.netValue;
            _modalData.deductAmount = requested;
            _modalData.actualDeduct = result.advanceDeduction;
            _modalData.percentDeduction = result.percentDeduction;
            _modalData.dedRatePercent = result.percentRatePercent;
            _modalData.grossTotal = result.grossTotal;
            _modalData.selfEmploymentAmount = result.selfEmploymentAmount;
            _modalData.adjustmentTotals = withComputedSelfEmployment(_modalData.adjustmentTotals, result.selfEmploymentAmount);
            const selfEl = document.getElementById('salaryModalSelfEmploymentValue');
            if (selfEl) selfEl.textContent = '+' + Math.round(result.selfEmploymentAmount).toLocaleString() + ' ₽';
            _modalData.netBeforeAdvance = calculateOrderedPayroll({ ...baseInput, advanceDeduction: 0 }).netValue;
        };

        if (earlyRow && earlyCheck) {
            earlyRow.style.display = canEarlyRepay ? 'flex' : 'none';
            earlyCheck.checked = false;
            earlyCheck.disabled = !canEarlyRepay;
            earlyCheck.onchange = () => {
                const early = earlyCheck.checked;
                _modalData.earlyRepay = early;
                if (early) {
                    deductInput.disabled = false;
                    deductInput.value = Math.round(totalAdvances * 100) / 100;
                    deductInput.title = 'Досрочное погашение: можно удержать больше 25% — до полного остатка';
                    if (labelSpan) labelSpan.textContent = 'Досрочно:';
                } else {
                    deductInput.disabled = systemEnabled;
                    deductInput.value = Math.round(defaultDeduct * 100) / 100;
                    deductInput.title = systemEnabled
                        ? `Система возврата аванса за ${ADVANCE_REPAY_WEEKS} недели: удерживается 25% в неделю`
                        : '';
                    if (labelSpan) labelSpan.textContent = systemEnabled ? 'Возврат за 4 недели:' : 'Вычесть сейчас:';
                }
                applyDeductValue(parseFloat(deductInput.value) || 0);
            };
        } else if (earlyRow) {
            earlyRow.style.display = 'none';
        }

        deductInput.oninput = () => {
            if (systemEnabled && !_modalData.earlyRepay) return;
            applyDeductValue(parseFloat(deductInput.value) || 0);
        };
    } else {
        advanceRow.style.display = 'none';
        if (earlyRow) earlyRow.style.display = 'none';
        if (scheduleEl) scheduleEl.innerHTML = '';
    }

    const daysGrid = document.getElementById('salaryModalDaysGrid');
    daysGrid.innerHTML = DAY_NAMES.map((d, i) => {
        const isWork = currentData.workDays[i] && currentData.hours[i] > 0;
        const isSunday = i === 6 && isWork;
        const cls = isWork ? (isSunday ? 'day-cell work sunday' : 'day-cell work') : 'day-cell';
        const hours = currentData.hours[i] || 0;
        return `
            <div class="${cls}">
                <div class="day-name">${d}</div>
                <div class="day-hours">${isWork ? hours.toFixed(1) : '—'}</div>
            </div>
        `;
    }).join('');

    const overlay = document.getElementById('salaryModalOverlay');
    overlay.classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closeSalaryModal() {
    const overlay = document.getElementById('salaryModalOverlay');
    if (!overlay || !overlay.classList.contains('active')) return;
    overlay.classList.add('closing');
    document.body.style.overflow = '';
    setTimeout(() => {
        overlay.classList.remove('active', 'closing');
    }, 250);
}

/** Внутреннее подтверждение в стиле приложения (для досрочного погашения) */
function confirmEmployeeAction({ title = 'Подтверждение', text = '', confirmLabel = '✅ Подтвердить', cancelLabel = 'Отмена' } = {}) {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'salary-modal-overlay active';
        overlay.style.zIndex = '10050';
        overlay.innerHTML = `
            <div class="salary-modal" style="max-width:380px; padding:22px 18px; text-align:center;">
                <div style="font-size:1.8rem; margin-bottom:8px;">💳</div>
                <div style="font-family:var(--display); font-size:1.12rem; color:var(--amber2); margin-bottom:8px;">${escapeHtml(title)}</div>
                <div style="font-size:.85rem; color:var(--mut); line-height:1.5; margin-bottom:16px;">${text}</div>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                    <button type="button" data-yes class="salary-modal-btn confirm" style="min-height:46px;">${escapeHtml(confirmLabel)}</button>
                    <button type="button" data-no class="salary-modal-btn cancel" style="min-height:46px;">${escapeHtml(cancelLabel)}</button>
                </div>
            </div>
        `;
        document.body.appendChild(overlay);
        const done = (v) => { overlay.remove(); resolve(v); };
        overlay.querySelector('[data-yes]')?.addEventListener('click', () => done(true));
        overlay.querySelector('[data-no]')?.addEventListener('click', () => done(false));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
    });
}

async function confirmSalaryRequest() {
    const confirmBtn = document.getElementById('salaryModalConfirm');
    const cancelBtn = document.getElementById('salaryModalCancel');
    if (!_modalData || !confirmBtn) return;
    if (currentPaidRequest) {
        closeSalaryModal();
        showToast('✅ ЗП за эту неделю уже выплачена');
        applyPendingRequestState();
        return;
    }

    const {
        weekKey, weekRange, stats, totalAdvances, deductAmount,
        hasDeduction: hasDed, netPay, grossTotal, adjustmentTotals,
        dedRatePercent, percentDeduction
    } = _modalData;

    const earlyRepay = _modalData.systemEnabled === true && _modalData.earlyRepay === true;
    if (earlyRepay) {
        const scheduled = Number(_modalData.scheduledDue) || 0;
        const requested = Number(deductAmount) || 0;
        if (requested <= scheduled + 0.004) {
            showToast(`❌ Для досрочного погашения сумма должна быть больше ${Math.round(scheduled).toLocaleString()} ₽`);
            return;
        }
        const remainingAfter = Math.max(0, totalAdvances - requested);
        const ok = await confirmEmployeeAction({
            title: 'Досрочное погашение аванса?',
            text: `Вы просите удержать <b>${Math.round(requested).toLocaleString('ru-RU')} ₽</b> вместо обычных 25% (<b>${Math.round(scheduled).toLocaleString('ru-RU')} ₽</b>).<br>Остаток аванса после выплаты: <b>${Math.round(remainingAfter).toLocaleString('ru-RU')} ₽</b>.`,
            confirmLabel: '✅ Да, удержать',
            cancelLabel: 'Отмена'
        });
        if (!ok) return;
    }

    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    confirmBtn.textContent = '⏳ Отправка...';

    // ★ защита от undefined/NaN
    const safeNetPay = Number.isFinite(Number(netPay)) ? Math.round(Number(netPay)) : Math.round(stats.total);
    const safeDeductAmount = Number.isFinite(Number(deductAmount)) ? Number(deductAmount) : 0;
    const safeGrossTotal = Number.isFinite(Number(grossTotal)) ? Math.round(Number(grossTotal)) : Math.round(stats.total);

    try {
        // 1. Сохраняем в Firebase
        const requestRef = doc(collection(db, 'salaryRequests'));
        await setDoc(requestRef, {
            employeeId: EMPLOYEE_ID,
            employeeName: employeeName,
            weekKey: weekKey,
            weekRange: weekRange,
            days: stats.days,
            totalHours: stats.totalHours,
            total: safeGrossTotal,
            baseTotal: Math.round(stats.total),
            sundayBonus: stats.sundayBonus || 0,
            bonusesTotal: Math.round(adjustmentTotals.bonusesTotal + adjustmentTotals.retouchAmount),
            retouchAmount: Math.round(adjustmentTotals.retouchAmount),
            deductionsTotal: Math.round(adjustmentTotals.deductionsTotal),
            deductRatePercent: dedRatePercent,
            percentDeduction: Math.round(percentDeduction),
            adjustments: adjustmentTotals,
            advances: totalAdvances,
            advanceRepay4Weeks: _modalData.systemEnabled === true,
            earlyRepayment: earlyRepay,
            rowOrder: normalizePayrollRowOrder(settings.rowOrder),
            deductAmount: safeDeductAmount, // ★ сумма, которую сотрудник решил удержать (или 25% по системе)
            finalPay: safeNetPay,           // ★ сумма к выплате
            deductionApplied: hasDed,
            netPay: safeNetPay,
            status: 'pending',
            createdAt: new Date().toISOString(),
            paidAt: null
        });

        console.log('✅ Запрос на ЗП отправлен. К выплате:', safeNetPay);

        // Уведомление администратору о запросе зарплаты
        createNotification({
            audience: 'admin',
            type: 'salary_request',
            title: 'Запрос зарплаты',
            body: `${employeeName}: ${safeNetPay.toLocaleString('ru-RU')} ₽ за ${weekRange}.`,
            url: 'admin-dashboard.html',
            data: {
                employeeId: EMPLOYEE_ID,
                employeeName,
                weekKey,
                weekRange,
                requestId: requestRef.id
            }
        });

        // 2. ★ ЕДИНСТВЕННЫЙ вызов отправки в Битрикс
        try {
            await sendBitrixSalaryRequestNotification({
                employeeName,
                finalPay: safeNetPay,
                weekRange,
                deductAmount: safeDeductAmount, // ★ передаём сумму удержания
                weekKey,
                stats,
                adjustmentTotals,
                settings: { ...settings },
                grossTotal: safeGrossTotal,
                percentDeduction,
                dedRatePercent,
                hasDeduction: hasDed,
                totalAdvances
            });
        } catch (bitrixError) {
            console.warn('⚠️ Не удалось отправить в Битрикс:', bitrixError);
        }

        // 3. Обновляем кнопку и кэш
        const mainBtn = document.getElementById('requestSalaryBtn');
        if (mainBtn) {
            mainBtn.textContent = '⏳ ЗП запрошена';
            mainBtn.style.background = 'var(--amber)';
            mainBtn.disabled = true;
            mainBtn.style.cursor = 'not-allowed';
        }
        if (weekKey === currentWeekKey) {
            pendingRequestForWeek = true;
            cacheCurrentWeek();
        }

        closeSalaryModal();
        setTimeout(() => showToast('✅ Запрос на зарплату отправлен!'), 250);

    } catch (error) {
        console.error('Ошибка:', error);
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
        confirmBtn.textContent = '💰 Запросить';
        showToast('❌ Ошибка: ' + error.message);
    }
}

// ============================================
// ★ ОТПРАВКА УВЕДОМЛЕНИЯ В БИТРИКС24
// ============================================
async function bitrixRestCall(webhook, method, payload) {
    const base = String(webhook || '').trim().replace(/\/?$/, '/');
    const response = await fetch(`${base}${method}.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {})
    });
    let data = null;
    try {
        data = await response.json();
    } catch (e) {
        data = null;
    }
    if (!response.ok) {
        const details = data?.error_description || data?.error || '';
        throw new Error(`HTTP ${response.status}${details ? ': ' + details : ''}`);
    }
    if (data?.error) {
        throw new Error(data.error_description || data.error);
    }
    return data?.result ?? data;
}

/**
 * Отправляет файл (PNG) в чат Битрикс24 с подписью-сообщением.
 * 1) im.v2.File.upload — современный способ одним вызовом (scope: im).
 * 2) Legacy fallback: im.disk.folder.get → disk.folder.uploadFile → im.disk.file.commit.
 */
async function sendBitrixFileToChat(webhook, { dialogId, base64, fileName, message }) {
    try {
        const result = await bitrixRestCall(webhook, 'im.v2.File.upload', {
            dialogId,
            fields: {
                name: fileName,
                content: base64,
                message
            }
        });
        console.log('✅ Ведомость отправлена в Битрикс (im.v2.File.upload)');
        return { method: 'im.v2.File.upload', result };
    } catch (v2Error) {
        console.warn('⚠️ im.v2.File.upload не сработал, пробуем legacy-загрузку:', v2Error?.message || v2Error);
    }

    try {
        const folder = await bitrixRestCall(webhook, 'im.disk.folder.get', { DIALOG_ID: dialogId });
        const folderId = folder?.ID ?? folder?.id;
        if (!folderId) throw new Error('Не получен ID папки чата');

        const uploaded = await bitrixRestCall(webhook, 'disk.folder.uploadFile', {
            id: folderId,
            data: { NAME: fileName },
            fileContent: [fileName, base64],
            generateUniqueName: true
        });
        const uploadId = uploaded?.ID ?? uploaded?.id ?? uploaded?.FILE_ID;
        if (!uploadId) throw new Error('Не получен ID загруженного файла');

        const result = await bitrixRestCall(webhook, 'im.disk.file.commit', {
            DIALOG_ID: dialogId,
            UPLOAD_ID: [uploadId],
            MESSAGE: message
        });
        console.log('✅ Ведомость отправлена в Битрикс (im.disk.file.commit)');
        return { method: 'im.disk.file.commit', result };
    } catch (legacyError) {
        console.warn('⚠️ Legacy-загрузка файла в Битрикс не сработала:', legacyError?.message || legacyError);
        throw legacyError;
    }
}

async function sendBitrixSalaryRequestNotification({
    employeeName,
    finalPay,
    weekRange,
    deductAmount,
    weekKey,
    stats,
    adjustmentTotals,
    settings: requestSettings,
    grossTotal,
    percentDeduction,
    dedRatePercent,
    hasDeduction,
    totalAdvances
}) {
    try {
        const bitrixRef = doc(db, 'settings', 'bitrix24');
        const bitrixSnap = await getDoc(bitrixRef);

        if (!bitrixSnap.exists()) {
            console.warn('❌ Настройки Битрикс24 не найдены');
            return;
        }

        const bitrixData = bitrixSnap.data();
        const webhook = bitrixData.webhook;
        const chatId = bitrixData.chatId || 'chat1104';

        if (!webhook) {
            console.warn('❌ Вебхук Битрикс24 не указан');
            return;
        }

        // ★ защита от undefined/NaN — в Битрикс уйдёт 0 ₽, а не NaN ₽
        const safePay = Number.isFinite(Number(finalPay)) ? Number(finalPay) : 0;
        const safeDeduct = Number.isFinite(Number(deductAmount)) ? Number(deductAmount) : 0;

        const baseUrl = window.location.origin + window.location.pathname.replace(/\/[^\/]*$/, '/');
        const dashboardUrl = `${baseUrl}admin-dashboard.html`;
        const employeeUrl = `${baseUrl}employee-view.html?id=${EMPLOYEE_ID}`;

        let message = `[URL=${dashboardUrl}]ЗАПРОС ЗП[/URL]\n` +
            `👤 [URL=${employeeUrl}]${employeeName}[/URL]\n` +
            `📅 ${weekRange}\n` +
            `💵 ${safePay.toLocaleString()} ₽`;

        // ★ админ видит, сколько сотрудник решил удержать из аванса
        if (safeDeduct > 0) {
            message += `\n💰 Удержано из аванса: ${safeDeduct.toLocaleString()} ₽`;
        }

        // ★ 1. Пробуем отправить картинку «Расчётная ведомость» (PNG) с подписью
        // (можно выключить тумблером в админ-панели → вкладка «Настройки»)
        const payslipImageEnabled = bitrixData.payslipImageEnabled !== false;
        if (!payslipImageEnabled) {
            console.log('ℹ️ Отправка ведомости картинкой выключена в настройках — отправляем текстом');
        }
        if (payslipImageEnabled) {
            try {
                const roleInfo = getRoleByKey(requestSettings?.role);
                const payslip = buildPayslipImageData({
                    employeeName,
                    weekKey,
                    weekRange,
                    stats,
                    adjustmentTotals,
                    settings: requestSettings || settings,
                    grossTotal,
                    percentDeduction,
                    dedRatePercent,
                    hasDeduction,
                    deductAmount: safeDeduct,
                    totalAdvances,
                    netPay: safePay,
                    roleLabel: roleInfo?.label || '',
                    isLayoutsReporter: canReportLayouts(requestSettings?.role)
                });
                console.log(`🧾 Ведомость PNG: ${payslip.width}×${payslip.height}, ~${Math.round(payslip.sizeBytes / 1024)} КБ`);

                await sendBitrixFileToChat(webhook, {
                    dialogId: chatId,
                    base64: payslip.base64,
                    fileName: payslip.fileName,
                    message
                });
                return;
            } catch (imageError) {
                console.warn('⚠️ Не удалось отправить ведомость картинкой в Битрикс, отправляем текстом:', imageError);
            }
        }

        // ★ 2. Fallback — обычное текстовое сообщение
        await bitrixRestCall(webhook, 'im.message.add', {
            DIALOG_ID: chatId,
            MESSAGE: message
        });

        console.log('✅ Текстовое уведомление о ЗП отправлено в Битрикс');
    } catch (error) {
        console.error('❌ Ошибка отправки в Битрикс:', error);
        throw error;
    }
}

// ============================================
// ★ ОТПРАВКА УВЕДОМЛЕНИЯ ОБ АВАНСЕ В БИТРИКС24
// ============================================
async function sendBitrixAdvanceRequestNotification({ employeeName, amount, comment }) {
    try {
        const bitrixRef = doc(db, 'settings', 'bitrix24');
        const bitrixSnap = await getDoc(bitrixRef);

        if (!bitrixSnap.exists()) {
            console.warn('❌ Настройки Битрикс24 не найдены');
            return;
        }

        const bitrixData = bitrixSnap.data();
        const webhook = bitrixData.webhook;
        const chatId = bitrixData.chatId || 'chat1104';

        if (!webhook) {
            console.warn('❌ Вебхук Битрикс24 не указан');
            return;
        }

        const safeAmount = Number.isFinite(Number(amount)) ? Number(amount) : 0;

        const baseUrl = window.location.origin + window.location.pathname.replace(/\/[^\/]*$/, '/');
        const dashboardUrl = `${baseUrl}admin-dashboard.html`;
        const employeeUrl = `${baseUrl}employee-view.html?id=${EMPLOYEE_ID}`;

        const message = `[URL=${dashboardUrl}]ЗАПРОС АВАНСА[/URL]\n` +
            `👤 [URL=${employeeUrl}]${employeeName}[/URL]\n` +
            `💰 Сумма: **${safeAmount.toLocaleString()} ₽**` +
            (comment ? `\n💬 Комментарий: ${comment}` : '');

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

        console.log('✅ Уведомление об авансе отправлено в Битрикс');
    } catch (error) {
        console.error('❌ Ошибка отправки в Битрикс:', error);
        throw error;
    }
}

function applyPendingRequestState(isPending = pendingRequestForWeek) {
    const btn = document.getElementById('requestSalaryBtn');
    if (!btn) return;

    if (currentPaidRequest) {
        btn.textContent = '✅ ЗП выплачена';
        btn.style.background = 'var(--teal)';
        btn.disabled = true;
        btn.style.opacity = '0.7';
        btn.style.cursor = 'not-allowed';
        return;
    }

    if (isPending) {
        btn.textContent = '⏳ ЗП запрошена';
        btn.style.background = 'var(--amber)';
        btn.disabled = true;
        btn.style.opacity = '0.7';
        btn.style.cursor = 'not-allowed';
    } else {
        btn.textContent = '💰 Запросить ЗП';
        btn.style.background = 'var(--teal)';
        btn.disabled = false;
        btn.style.opacity = '1';
        btn.style.cursor = 'pointer';
    }
}

function showToast(message) {
    let el = document.getElementById('toast');
    if (!el) {
        el = document.createElement('div');
        el.id = 'toast';
        el.style.cssText = `
            position: fixed;
            bottom: max(24px, env(safe-area-inset-bottom));
            left: 50%;
            transform: translateX(-50%) translateY(20px);
            background: var(--teal);
            color: #0c1520;
            padding: 14px 24px;
            border-radius: 14px;
            font-weight: bold;
            font-size: .95rem;
            opacity: 0;
            transition: opacity 0.35s, transform 0.35s;
            z-index: 99999;
            box-shadow: 0 16px 40px rgba(0,0,0,.5), 0 0 0 1px rgba(62,207,168,.3);
            font-family: var(--body);
            pointer-events: none;
            max-width: calc(100vw - 32px);
            text-align: center;
            line-height: 1.4;
        `;
        document.body.appendChild(el);
    }
    el.textContent = message;
    el.style.opacity = '1';
    el.style.transform = 'translateX(-50%) translateY(0)';
    clearTimeout(el._timer);
    el._timer = setTimeout(() => {
        el.style.opacity = '0';
        el.style.transform = 'translateX(-50%) translateY(20px)';
    }, 3200);
}

// ============================================
// ★ СИСТЕМА АВАНСОВ (Запрос у сотрудника)
// ============================================

function initAdvanceModal() {
    const btn = document.getElementById('requestAdvanceBtn');
    if (!btn) return;

    btn.addEventListener('click', () => {
        document.getElementById('advanceAmountInput').value = '';
        document.getElementById('advanceCommentInput').value = '';
        document.getElementById('advanceModalOverlay').classList.add('active');
    });

    const closeModal = () => {
        document.getElementById('advanceModalOverlay').classList.remove('active');
    };

    document.getElementById('advanceModalCancel')?.addEventListener('click', closeModal);

    document.getElementById('advanceModalOverlay')?.addEventListener('click', (e) => {
        if (e.target.id === 'advanceModalOverlay') closeModal();
    });

    document.getElementById('advanceModalConfirm')?.addEventListener('click', submitAdvanceRequest);
}

async function submitAdvanceRequest() {
    const amountInput = document.getElementById('advanceAmountInput');
    const commentInput = document.getElementById('advanceCommentInput');
    const confirmBtn = document.getElementById('advanceModalConfirm');

    const amount = parseFloat(amountInput.value);
    const comment = commentInput.value.trim();

    if (!amount || amount <= 0) {
        alert('❌ Введите корректную сумму');
        return;
    }

    confirmBtn.disabled = true;
    confirmBtn.textContent = '⏳ Отправка...';

    try {
        const q = query(
            collection(db, 'salaryAdvanceRequests'),
            where('employeeId', '==', EMPLOYEE_ID),
            where('status', '==', 'pending')
        );
        const snap = await getDocs(q);
        if (!snap.empty) {
            alert('⏳ У вас уже есть активный запрос на аванс. Дождитесь его рассмотрения.');
            confirmBtn.disabled = false;
            confirmBtn.textContent = '🏦 Запросить';
            return;
        }

        await addDoc(collection(db, 'salaryAdvanceRequests'), {
            employeeId: EMPLOYEE_ID,
            employeeName: employeeName,
            amount: amount,
            comment: comment,
            status: 'pending',
            createdAt: new Date().toISOString()
        });

        console.log('✅ Запрос на аванс отправлен');

        createNotification({
            audience: 'admin',
            type: 'advance_request',
            title: 'Запрос аванса',
            body: `${employeeName}: ${Number(amount).toLocaleString('ru-RU')} ₽${comment ? ' · ' + comment : ''}.`,
            url: 'admin-dashboard.html'
        });

        try {
            await sendBitrixAdvanceRequestNotification({
                employeeName,
                amount,
                comment
            });
        } catch (bitrixError) {
            console.warn('⚠️ Не удалось отправить в Битрикс:', bitrixError);
        }

        document.getElementById('advanceModalOverlay').classList.remove('active');
        showToast('✅ Запрос на аванс отправлен!');

        const mainBtn = document.getElementById('requestAdvanceBtn');
        if (mainBtn) {
            mainBtn.disabled = true;
            mainBtn.style.opacity = '0.5';
            mainBtn.textContent = '⏳ Аванс запрошен';
        }

    } catch (error) {
        console.error('Ошибка запроса аванса:', error);
        alert('❌ Ошибка: ' + error.message);
    } finally {
        confirmBtn.disabled = false;
        confirmBtn.textContent = '🏦 Запросить';
    }
}

// ============================================
// ★ ЗАГРУЗКА И ОТОБРАЖЕНИЕ АВАНСОВ
// ============================================
function computeAdvanceTotal(advances) {
    return (advances || []).reduce((sum, adv) => {
        const initial = Number(adv.amount) || 0;
        const remaining = adv.remainingAmount !== undefined
            ? (Number(adv.remainingAmount) || 0)
            : initial;
        return sum + remaining;
    }, 0);
}

function setAdvances(advances, { persist = true } = {}) {
    const list = Array.isArray(advances) ? advances.map(a => ({ ...a })) : [];
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    activeAdvances = list;
    activeAdvanceTotal = computeAdvanceTotal(list);
    if (persist) {
        viewCache.advances = list;
        saveViewCache();
    }
    renderAdvancesBlock();
}

function renderAdvancesBlock() {
    const block = document.getElementById('myAdvancesBlock');
    const listEl = document.getElementById('advanceList');
    const totalEl = document.getElementById('totalAdvanceAmount');
    if (!block || !listEl || !totalEl) return;

    if (!activeAdvances.length) {
        block.style.display = 'none';
        listEl.innerHTML = '';
        totalEl.textContent = '0 ₽';
        return;
    }

    let total = 0;
    let html = '';

    for (const adv of activeAdvances) {
        const initial = Number(adv.amount) || 0;
        const remaining = adv.remainingAmount !== undefined
            ? (Number(adv.remainingAmount) || 0)
            : initial;
        total += remaining;

        const date = adv.createdAt
            ? new Date(adv.createdAt).toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' })
            : '—';
        const comment = adv.comment || 'Без комментария';

        // ★ Новый формат: не дублируем сумму, показываем «взят → остаток»
        const isPartial = remaining < initial;
        const label = isPartial
            ? `Аванс (взят: ${initial.toLocaleString()} ₽) → остаток`
            : `Аванс`;

        const info = getAdvanceScheduleInfo(adv);
        const systemOn = settings.advanceRepay4Weeks !== false;
        const totalWeeks = info.weeksTotal || ADVANCE_REPAY_WEEKS;
        const dots = Array.from({ length: totalWeeks }, (_, i) => {
            const paid = i < info.weeksPaid;
            const next = i === info.weeksPaid && info.remaining > 0;
            const color = paid ? 'var(--teal)' : (next ? 'var(--amber)' : 'rgba(255,255,255,.14)');
            const title = paid ? 'оплачено' : (next ? 'следующее удержание' : 'ожидает');
            return `<span title="${title}" style="display:inline-block; width:${paid ? 14 : 10}px; height:6px; border-radius:99px; background:${color};"></span>`;
        }).join('');
        const scheduleLine = systemOn
            ? `По 25%: <b>${Math.round(info.installment).toLocaleString()} ₽/нед</b> · осталось недель: <b>${info.weeksLeft}</b> · в след. ЗП: <b style="color:var(--red);">${Math.round(info.nextDue).toLocaleString()} ₽</b>`
            : `Возврат вручную: в запросе ЗП можно указать сумму до <b>${Math.round(info.remaining).toLocaleString()} ₽</b>`;

        html += `
            <div style="display: flex; justify-content: space-between; align-items: flex-start; padding: 9px 10px; background: rgba(255,255,255,.03); border-radius: 6px; font-size: .85rem; gap: 8px;">
                <div style="min-width:0; flex:1;">
                    <div style="font-weight: 600;">${label}</div>
                    <div style="font-size: .7rem; color: var(--mut);">${date} · ${escapeHtml(comment)}</div>
                    <div style="font-size: .68rem; color: var(--mut); margin-top: 5px; line-height: 1.45;">${scheduleLine}</div>
                    <div style="display:flex; gap:4px; align-items:center; margin-top:5px;">${dots}</div>
                </div>
                <div style="font-weight: bold; color: var(--red); font-family: var(--mono); white-space: nowrap;">
                    ${Math.round(info.remaining).toLocaleString()} ₽
                </div>
            </div>
        `;
    }

    listEl.innerHTML = html;
    totalEl.textContent = total.toLocaleString() + ' ₽';
    block.style.display = 'block';
}

async function loadMyAdvances() {
    try {
        const q = query(
            collection(db, 'salaryAdvances'),
            where('employeeId', '==', EMPLOYEE_ID),
            where('status', '==', 'active')
        );
        const snap = await getDocs(q);
        // Офлайн-ответ из кэша Firestore не должен затирать наш localStorage-кэш
        if (snap.metadata?.fromCache === true && Array.isArray(viewCache.advances) && viewCache.advances.length > 0) {
            return false;
        }
        const advances = [];
        snap.forEach(d => advances.push({ id: d.id, ...d.data() }));
        setAdvances(advances);
        return true;
    } catch (error) {
        console.error('Ошибка загрузки авансов:', error);
        // Не затираем кэш при ошибке сети — оставляем последние сохранённые авансы
        renderAdvancesBlock();
        return false;
    }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
