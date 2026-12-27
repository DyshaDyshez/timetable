// modules/advances.js
// Система возврата аванса за 4 недели (4 зарплаты) по 25% от суммы аванса.
// Хранится в документах salaryAdvances/<id>:
//   amount            — изначальная сумма аванса
//   remainingAmount   — остаток долга
//   repaymentWeeksPaid — сколько зарплатных недель уже удержано (0..4)
//   repaymentWeeksTotal — всего недель (4)
// Если поле repaymentWeeksPaid отсутствует (старые авансы), оно вычисляется
// из уже погашенной части, чтобы не сломать существующие данные.

export const ADVANCE_REPAY_WEEKS = 4;

export function roundAdvanceMoney(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.round((Math.max(0, n) + Number.EPSILON) * 100) / 100;
}

export function getAdvanceRemaining(adv) {
    const amount = Math.max(0, Number(adv?.amount) || 0);
    if (adv?.remainingAmount === undefined || adv?.remainingAmount === null || adv?.remainingAmount === '') {
        return amount;
    }
    const remaining = Number(adv.remainingAmount);
    return Number.isFinite(remaining) ? Math.max(0, remaining) : amount;
}

export function getAdvanceWeeksPaid(adv) {
    const raw = Number(adv?.repaymentWeeksPaid);
    if (Number.isFinite(raw) && raw >= 0) {
        return Math.min(ADVANCE_REPAY_WEEKS, Math.floor(raw));
    }
    const amount = Math.max(0, Number(adv?.amount) || 0);
    if (amount <= 0) return 0;
    const installment = amount / ADVANCE_REPAY_WEEKS;
    if (installment <= 0) return 0;
    const paid = Math.max(0, amount - getAdvanceRemaining(adv));
    return Math.min(ADVANCE_REPAY_WEEKS, Math.max(0, Math.floor(paid / installment + 1e-6)));
}

export function getAdvanceInstallment(adv) {
    const amount = Math.max(0, Number(adv?.amount) || 0);
    return roundAdvanceMoney(amount / ADVANCE_REPAY_WEEKS);
}

/**
 * Сколько нужно удержать с этого аванса на ближайшей зарплате:
 * первые 3 недели — 25% от исходной суммы, 4-я — весь остаток
 * (чтобы не оставалось копеечных хвостов от округления).
 * Если после 4 недель что-то осталось (например, не хватило зарплаты),
 * следующая выплата гасит весь остаток.
 */
export function getAdvanceScheduledDue(adv) {
    const remaining = getAdvanceRemaining(adv);
    if (remaining <= 0) return 0;
    const weeksPaid = getAdvanceWeeksPaid(adv);
    if (weeksPaid >= ADVANCE_REPAY_WEEKS - 1) return roundAdvanceMoney(remaining);
    const installment = getAdvanceInstallment(adv);
    if (installment <= 0) return roundAdvanceMoney(remaining);
    return roundAdvanceMoney(Math.min(remaining, installment));
}

/** Общая сумма плановых удержаний аванса за одну зарплатную неделю */
export function getScheduledAdvanceDeduction(advances = []) {
    const list = Array.isArray(advances) ? advances : [];
    const items = [];
    let totalDue = 0;
    for (const adv of list) {
        const remaining = getAdvanceRemaining(adv);
        if (remaining <= 0) continue;
        const due = getAdvanceScheduledDue(adv);
        if (due <= 0) continue;
        totalDue += due;
        items.push({ advance: adv, due, remaining });
    }
    return {
        totalDue: roundAdvanceMoney(totalDue),
        items
    };
}

/** Подробная информация по расписанию (для отображения и объяснений) */
export function getAdvanceScheduleInfo(adv) {
    const amount = Math.max(0, Number(adv?.amount) || 0);
    const remaining = getAdvanceRemaining(adv);
    const installment = getAdvanceInstallment(adv);
    const weeksPaid = getAdvanceWeeksPaid(adv);
    let weeksLeft = 0;
    if (remaining > 0) {
        if (weeksPaid >= ADVANCE_REPAY_WEEKS - 1) weeksLeft = 1;
        else if (installment > 0) weeksLeft = Math.min(ADVANCE_REPAY_WEEKS - weeksPaid, Math.max(1, Math.ceil(remaining / installment - 1e-6)));
        else weeksLeft = 1;
    }
    return {
        amount,
        remaining,
        installment,
        weeksPaid,
        weeksLeft,
        weeksTotal: ADVANCE_REPAY_WEEKS,
        nextDue: getAdvanceScheduledDue(adv)
    };
}

/**
 * Распределяет фактически удержанную сумму по активным авансам.
 * scheduled=true — по 25%-ному графику (система 4 недель);
 * scheduled=false — ручной режим (гасим остатки по порядку).
 * Возвращает список обновлений документов и аллокаций (для отмены выплаты).
 */
export function buildAdvanceRepayment(advances = [], actualDeduct = 0, { scheduled = true } = {}) {
    const list = (Array.isArray(advances) ? [...advances] : [])
        .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    let left = roundAdvanceMoney(actualDeduct);
    const allocations = [];
    const updates = [];

    const entries = list
        .map(adv => {
            const remainingBefore = getAdvanceRemaining(adv);
            return {
                adv,
                remainingBefore,
                weeksPaidBefore: getAdvanceWeeksPaid(adv),
                due: remainingBefore > 0
                    ? (scheduled ? getAdvanceScheduledDue(adv) : remainingBefore)
                    : 0,
                paid: 0
            };
        })
        .filter(entry => entry.remainingBefore > 0);

    if (scheduled) {
        // 1) Плановые 25% по каждому авансу
        for (const entry of entries) {
            if (left <= 0.004) break;
            if (entry.due <= 0) continue;
            const pay = roundAdvanceMoney(Math.min(entry.remainingBefore, entry.due, left));
            if (pay <= 0) continue;
            entry.paid = roundAdvanceMoney(entry.paid + pay);
            left = roundAdvanceMoney(Math.max(0, left - pay));
        }
        // 2) Досрочное погашение: если удержано больше плановых 25%,
        //    остаток сверх графика гасит текущие авансы по порядку
        for (const entry of entries) {
            if (left <= 0.004) break;
            const remaining = roundAdvanceMoney(Math.max(0, entry.remainingBefore - entry.paid));
            if (remaining <= 0.004) continue;
            const pay = roundAdvanceMoney(Math.min(remaining, left));
            if (pay <= 0) continue;
            entry.paid = roundAdvanceMoney(entry.paid + pay);
            left = roundAdvanceMoney(Math.max(0, left - pay));
        }
    } else {
        for (const entry of entries) {
            if (left <= 0.004) break;
            const pay = roundAdvanceMoney(Math.min(entry.remainingBefore, left));
            if (pay <= 0) continue;
            entry.paid = roundAdvanceMoney(pay);
            left = roundAdvanceMoney(Math.max(0, left - pay));
        }
    }

    for (const entry of entries) {
        if (entry.paid <= 0.004) continue;
        const { adv, remainingBefore, weeksPaidBefore, paid } = entry;
        const remainingAfter = roundAdvanceMoney(Math.max(0, remainingBefore - paid));
        const repaid = remainingAfter <= 0.009;
        const weeksPaidAfter = scheduled
            ? Math.min(ADVANCE_REPAY_WEEKS, weeksPaidBefore + 1)
            : weeksPaidBefore;
        allocations.push({
            id: adv.id,
            amount: paid,
            remainingBefore,
            remainingAfter: repaid ? 0 : remainingAfter,
            weeksPaidBefore,
            weeksPaidAfter
        });
        updates.push({
            id: adv.id,
            remainingAmount: repaid ? 0 : remainingAfter,
            status: repaid ? 'repaid' : 'active',
            repaidAt: repaid ? new Date().toISOString() : null,
            repaymentWeeksPaid: weeksPaidAfter,
            repaymentWeeksTotal: ADVANCE_REPAY_WEEKS
        });
    }

    return {
        allocations,
        updates,
        applied: roundAdvanceMoney((Number(actualDeduct) || 0) - left)
    };
}
