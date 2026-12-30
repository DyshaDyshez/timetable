// modules/adjustments.js
// Дополнительные начисления и удержания администратора за конкретную неделю.
// Хранятся в salaryAdjustments/<employeeId>_<weekKey>.
//
// Структура документа:
// {
//   employeeId, employeeName, weekKey,
//   deductions: [{ id, label, amount }],  // ручные вычеты
//   bonuses:    [{ id, label, amount }],  // надбавки / премии
//   retouch:    { enabled, rate, count }   // ретушь: ставка за макет × кол-во
// }

export const RETOUCH_DEFAULT_RATE = 100;

// ★ Надбавка с ролью «Сис-админ»: сотрудник сам вводит сумму в employee-view.
// Хранится в bonuses с ключом, чтобы админ мог переименовать/изменить сумму.
export const SYSADMIN_BONUS_KEY = 'sysadmin_revenue';
export const SYSADMIN_BONUS_DEFAULT_LABEL = '% от выручки';

// ★ Надбавка «6% САМОЗАНЯТОСТЬ» — хранится обычной строкой в bonuses,
// но в расчёте выделяется в отдельную перемещаемую строку.
export const SELF_EMPLOYMENT_LABEL = '6% САМОЗАНЯТОСТЬ';
export const SELF_EMPLOYMENT_RATE = 0.06;

export function isSysadminBonusLine(line) {
    return line?.key === SYSADMIN_BONUS_KEY;
}

export function normalizeBonusLabel(label) {
    return String(label || '').replace(/\s+/g, ' ').trim().toUpperCase();
}

export function isSelfEmploymentBonus(line) {
    return normalizeBonusLabel(line?.label) === SELF_EMPLOYMENT_LABEL;
}

export const DEDUCTION_TEMPLATES = [
    'Удержано за прогул',
    'Удержано за опоздание',
    'Удержано за порчу',
    'Штраф'
];

export const BONUS_TEMPLATES = [
    'Премия',
    'Надбавка за качество',
    'Надбавка за наставничество',
    'Бонус'
];

function makeId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return 'adj_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

function normalizeLine(line, index) {
    const amount = Number(line?.amount);
    const normalized = {
        id: line?.id || `line_${index}`,
        label: String(line?.label || '').trim(),
        amount: Number.isFinite(amount) ? Math.max(0, amount) : 0
    };
    if (line?.key) normalized.key = String(line.key);
    return normalized;
}

/** Приводит настройки к единому виду и убирает пустые строки */
export function normalizeAdjustments(data = {}) {
    const deductions = (Array.isArray(data?.deductions) ? data.deductions : [])
        .map(normalizeLine)
        .filter(line => line.amount > 0 || line.label);

    const bonuses = (Array.isArray(data?.bonuses) ? data.bonuses : [])
        .map(normalizeLine)
        .filter(line => line.amount > 0 || line.label);

    const retouchData = data?.retouch || {};
    const retouchCount = Number(retouchData.count);
    const retouchRate = Number(retouchData.rate);

    return {
        deductions,
        bonuses,
        retouch: {
            enabled: retouchData.enabled === true || (Number.isFinite(retouchCount) && retouchCount > 0),
            rate: Number.isFinite(retouchRate) ? Math.max(0, retouchRate) : RETOUCH_DEFAULT_RATE,
            count: Number.isFinite(retouchCount) ? Math.max(0, retouchCount) : 0
        }
    };
}

/** Итоги по дополнительным начислениям/удержаниям */
export function getAdjustmentTotals(data = {}) {
    const adjustments = normalizeAdjustments(data);
    const bonusesTotal = adjustments.bonuses.reduce((sum, line) => sum + line.amount, 0);
    const deductionsTotal = adjustments.deductions.reduce((sum, line) => sum + line.amount, 0);
    const retouchAmount = adjustments.retouch.enabled
        ? adjustments.retouch.rate * adjustments.retouch.count
        : 0;
    const selfEmploymentLines = adjustments.bonuses.filter(isSelfEmploymentBonus);
    const selfEmploymentAmount = selfEmploymentLines.reduce((sum, line) => sum + line.amount, 0);
    // Надбавки без «6% САМОЗАНЯТОСТЬ» (она теперь отдельная строка расчёта)
    const regularBonusesTotal = Math.max(0, bonusesTotal - selfEmploymentAmount);
    const additionsTotal = bonusesTotal + retouchAmount;

    return {
        ...adjustments,
        bonusesTotal,
        regularBonusesTotal,
        selfEmploymentAmount,
        // ★ Флаг включённой строки: хранимая сумма может быть 0/устаревшей,
        // фактическая сумма 6% всегда пересчитывается в calculateOrderedPayroll.
        selfEmploymentActive: selfEmploymentLines.length > 0,
        deductionsTotal,
        retouchAmount,
        additionsTotal,
        hasAny: additionsTotal > 0 || deductionsTotal > 0
    };
}

/**
 * Подставляет фактически рассчитанную сумму 6% самозанятости
 * в снимок итогов и в саму строку bonuses (для сохранения/отображения/ведомости).
 */
export function withComputedSelfEmployment(totals = {}, computedAmount = 0) {
    const source = totals && typeof totals === 'object' ? totals : {};
    const amount = Math.max(0, Math.round((Number(computedAmount) || 0) * 100) / 100);
    const bonuses = (Array.isArray(source.bonuses) ? source.bonuses : [])
        .map(line => isSelfEmploymentBonus(line) ? { ...line, amount } : line);
    const regularBonusesTotal = Math.max(0, Number(source.regularBonusesTotal) || 0);
    const retouchAmount = Math.max(0, Number(source.retouchAmount) || 0);
    const deductionsTotal = Math.max(0, Number(source.deductionsTotal) || 0);
    const bonusesTotal = regularBonusesTotal + amount;
    const additionsTotal = bonusesTotal + retouchAmount;
    return {
        ...source,
        bonuses,
        selfEmploymentAmount: amount,
        selfEmploymentActive: bonuses.some(isSelfEmploymentBonus),
        bonusesTotal,
        regularBonusesTotal,
        additionsTotal,
        hasAny: additionsTotal > 0 || deductionsTotal > 0
    };
}

/**
 * Постоянные (переносимые на следующую неделю) ручные надбавки сотрудника.
 * Не включает надбавку сис-админа и «6% САМОЗАНЯТОСТЬ» — они ведутся отдельно.
 */
export function normalizeCarryBonuses(list = []) {
    return normalizeAdjustments({ bonuses: Array.isArray(list) ? list : [] }).bonuses
        .filter(line => line.amount > 0 && line.label && !isSysadminBonusLine(line) && !isSelfEmploymentBonus(line))
        .map(line => ({ id: line.id, label: line.label, amount: line.amount }));
}

/** Готовит список постоянных надбавок из редактора/итогов за неделю */
export function toCarryBonuses(data = {}) {
    const list = Array.isArray(data) ? data : (Array.isArray(data?.bonuses) ? data.bonuses : []);
    return normalizeCarryBonuses(list);
}

/** Создаёт новую пустую строку для редактора */
export function withCarryBonuses(data, carryBonuses = []) {
    const base = data && typeof data === 'object' ? { ...data } : null;
    const carry = normalizeCarryBonuses(carryBonuses);
    if (carry.length === 0) return base;

    const normalized = normalizeAdjustments(base || {});
    const weeklyBonuses = normalized.bonuses;
    const manual = weeklyBonuses.filter(line => !isSysadminBonusLine(line) && !isSelfEmploymentBonus(line));
    if (manual.length > 0) return base;

    const special = weeklyBonuses.filter(line => isSysadminBonusLine(line) || isSelfEmploymentBonus(line));
    return {
        ...(base || {}),
        bonuses: [...carry, ...special]
    };
}

/** Создаёт новую пустую строку для редактора */
export function createAdjustmentLine(label = '') {
    return { id: makeId(), label, amount: 0 };
}

/** Готовит данные для сохранения в Firestore (только строки с суммой) */
export function toFirestoreAdjustments(data = {}) {
    const adjustments = normalizeAdjustments(data);
    return {
        deductions: adjustments.deductions.filter(line => line.amount > 0),
        // ★ Строку сис-админа и строку «6% САМОЗАНЯТОСТЬ» сохраняем даже с нулевой суммой,
        // чтобы не потерять переименование/включённый тумблер.
        bonuses: adjustments.bonuses.filter(line => line.amount > 0
            || (isSysadminBonusLine(line) && line.label)
            || isSelfEmploymentBonus(line)),
        retouch: {
            enabled: adjustments.retouch.enabled && adjustments.retouch.count > 0,
            rate: adjustments.retouch.rate,
            count: adjustments.retouch.count
        }
    };
}
