// modules/deductions.js
// Единый список сотрудников с вычетом по умолчанию + утилиты.
// Флаг "убрать вычет" хранится в salarySettings/<id>.deductionDisabled === true
// Процент вычета хранится в salarySettings/<id>.deductRate (в процентах, например 20).

export const DEDUCTION_EMPLOYEES = [
    'UD6ZrvVxPkm4CmKGWDiX', '69bXsB9wPyUjffVUuLFN', 'Ko5LMP5SQKGfFoB4yIx7',
    'U4x9Kr0bpfdx7naoulpM', 'nbBjsOTTSRIO6aBsslAN', 'ZflATZ6egxRkx5fhpJ5o',
    'NitjpMhCI9HqnjU1vyva', 'Uw59jW8WV5IehKtJ3ZnG', '4Wl858egRyTOWKRABwJn',
    'YaEeq4w5xFN2xLB3UcrS', 'IjqWMErzDg5Vrq4WRy57',
    'U4ph0Kduj2KJUPF0eCC4', 'Es8V40MRBaxZpFCSmK0j',
    // сюда добавляй новые ID через запятую:
    // 'Es8V40MRBaxZpFCSmK0j',
];

/** Ставка по умолчанию (доля: 0.2 = 20%) */
export const DEDUCTION_RATE = 0.2;

/**
 * Процент вычета в долях (0.2 = 20%).
 * Приоритет: сохранённый deductRate → ставка по умолчанию для сотрудников из списка.
 */
export function getDeductionRate(employeeId, settings = null) {
    if (settings && settings.deductionDisabled === true) return 0;

    if (settings && settings.deductRate !== undefined && settings.deductRate !== null && settings.deductRate !== '') {
        const percent = Number(settings.deductRate);
        if (Number.isFinite(percent)) {
            return Math.min(Math.max(percent, 0), 100) / 100;
        }
    }

    return DEDUCTION_EMPLOYEES.includes(employeeId) ? DEDUCTION_RATE : 0;
}

/** Применяется ли вычет к сотруднику */
export function hasDeduction(employeeId, settings = null) {
    return getDeductionRate(employeeId, settings) > 0;
}

/**
 * База для процентного вычета.
 * Ретушь (макеты) и надбавки/премии администратора не облагаются вычетом 20%,
 * поэтому из общего начисления они исключаются.
 */
export function getDeductionBase(gross, retouchAmount = 0, bonusesAmount = 0) {
    const total = Number(gross) || 0;
    const retouch = Number(retouchAmount) || 0;
    const bonuses = Number(bonusesAmount) || 0;
    return Math.max(0, total - retouch - bonuses);
}

/** Сумма к выплате (net) с учётом вычета */
export function applyDeduction(gross, employeeId, settings = null) {
    return gross * (1 - getDeductionRate(employeeId, settings));
}
