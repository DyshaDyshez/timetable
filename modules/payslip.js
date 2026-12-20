// modules/payslip.js
// ★ Картинка «Расчётная ведомость» (PNG) для отправки в Битрикс24.
// Рисуем вручную на canvas в стиле бумажной ведомости из employee-view,
// без внешних библиотек (html2canvas и т.п.).

const PAPER_COLORS = {
    paper: '#f5efdd',
    ink: '#262015',
    inkSoft: '#2f2820',
    muted: '#6d6249',
    green: '#0f7a63',
    red: '#b23a2c',
    amber: '#e2a52c',
    dark: '#1d1810',
};

function roundRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
}

function fitCanvasText(ctx, text, maxWidth) {
    const str = String(text ?? '');
    if (!(maxWidth > 0)) return '';
    if (ctx.measureText(str).width <= maxWidth) return str;
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (ctx.measureText(str.slice(0, mid) + '…').width <= maxWidth) lo = mid;
        else hi = mid - 1;
    }
    return str.slice(0, Math.max(0, lo)).trimEnd() + '…';
}

function moneyText(value) {
    return Math.round(Number(value) || 0).toLocaleString('ru-RU') + ' ₽';
}

function signedMoneyText(value, sign) {
    const num = Math.abs(Math.round(Number(value) || 0)).toLocaleString('ru-RU');
    return (sign === '-' ? '−' : '+') + num + ' ₽';
}

function hoursText(value, digits = 2) {
    return (Number(value) || 0).toFixed(digits).replace('.', ',');
}

function intText(value) {
    return Math.round(Number(value) || 0).toLocaleString('ru-RU');
}

function drawPayslipItem(ctx, row, leftX, rightX, baseline) {
    const C = PAPER_COLORS;
    const monoFont = '700 17px "Cascadia Mono", Consolas, "SF Mono", Menlo, monospace';
    const labelFont = '400 16px "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
    const qtyFont = '400 12px "Cascadia Mono", Consolas, "SF Mono", Menlo, monospace';

    // Значение справа
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.font = monoFont;
    ctx.fillStyle = row.color || C.ink;
    const valueW = ctx.measureText(row.value).width;
    ctx.fillText(row.value, rightX, baseline);

    const availLeft = (rightX - leftX) - valueW - 20;
    let labelText = row.label;
    let qtyText = row.qty || '';
    const gap = qtyText ? 8 : 0;

    ctx.textAlign = 'left';
    ctx.font = labelFont;
    let labelW = ctx.measureText(labelText).width;
    ctx.font = qtyFont;
    let qtyW = qtyText ? ctx.measureText(qtyText).width : 0;

    if (labelW + gap + qtyW > availLeft) {
        // Сначала ужимаем подпись, оставляя место под количество
        const reserveQty = qtyText ? Math.min(qtyW, 150) + gap : 0;
        const maxLabelW = Math.max(80, availLeft - reserveQty);
        ctx.font = labelFont;
        labelText = fitCanvasText(ctx, labelText, maxLabelW);
        labelW = ctx.measureText(labelText).width;

        if (qtyText) {
            ctx.font = qtyFont;
            const maxQtyW = Math.max(0, availLeft - labelW - gap);
            if (qtyW > maxQtyW) {
                qtyText = maxQtyW > 40 ? fitCanvasText(ctx, qtyText, maxQtyW) : '';
                qtyW = qtyText ? ctx.measureText(qtyText).width : 0;
            }
        }
    }

    // Подпись
    ctx.font = labelFont;
    ctx.fillStyle = C.inkSoft;
    ctx.fillText(labelText, leftX, baseline);

    // Количество / пояснение мелким шрифтом
    let dotsStart = leftX + labelW + 6;
    if (qtyText) {
        ctx.font = qtyFont;
        ctx.fillStyle = C.muted;
        const qx = leftX + labelW + 8;
        ctx.fillText(qtyText, qx, baseline - 1);
        dotsStart = qx + qtyW + 8;
    }

    // Пунктирный «мостик» до суммы
    const dotsEnd = rightX - valueW - 10;
    if (dotsEnd - dotsStart > 12) {
        ctx.save();
        ctx.strokeStyle = 'rgba(38, 32, 21, 0.30)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([1.5, 4]);
        ctx.beginPath();
        ctx.moveTo(dotsStart, baseline - 4);
        ctx.lineTo(dotsEnd, baseline - 4);
        ctx.stroke();
        ctx.restore();
    }
}

function drawPayslipStripe(ctx, y, width, height) {
    const C = PAPER_COLORS;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y, width, height);
    ctx.clip();
    ctx.fillStyle = C.dark;
    ctx.fillRect(0, y, width, height);
    ctx.fillStyle = C.amber;
    for (let x = -height; x < width + height; x += 28) {
        ctx.beginPath();
        ctx.moveTo(x, y + height);
        ctx.lineTo(x + height, y);
        ctx.lineTo(x + height + 14, y);
        ctx.lineTo(x + 14, y + height);
        ctx.closePath();
        ctx.fill();
    }
    ctx.restore();
}

/**
 * Рисует «Расчётную ведомость» и возвращает PNG в base64 (без префикса data:).
 *
 * @param {Object} input
 * @param {string} input.employeeName
 * @param {string} input.weekKey
 * @param {string} input.weekRange
 * @param {Object} input.stats - результат calculateWeekPay
 * @param {Object} input.adjustmentTotals - результат getAdjustmentTotals
 * @param {Object} input.settings - настройки сотрудника
 * @param {number} input.grossTotal
 * @param {number} input.percentDeduction
 * @param {number} input.dedRatePercent
 * @param {boolean} input.hasDeduction
 * @param {number} input.deductAmount - сколько сотрудник решил удержать из аванса
 * @param {number} input.totalAdvances - остаток активных авансов
 * @param {number} input.netPay - итоговая сумма к выплате
 * @param {string} [input.roleLabel]
 * @param {boolean} [input.isLayoutsReporter]
 * @returns {{ base64: string, fileName: string, width: number, height: number, sizeBytes: number }}
 */
export function buildPayslipImageData(input = {}) {
    if (typeof document === 'undefined') {
        throw new Error('Canvas недоступен в текущем окружении');
    }

    const C = PAPER_COLORS;
    const {
        employeeName = 'Сотрудник',
        weekKey = '',
        weekRange = '',
        stats,
        adjustmentTotals,
        settings,
        grossTotal,
        percentDeduction = 0,
        dedRatePercent = 0,
        hasDeduction = false,
        deductAmount = 0,
        totalAdvances = 0,
        netPay,
        roleLabel = '',
        isLayoutsReporter = false,
    } = input;

    const s = stats || {};
    const adj = adjustmentTotals || {};
    const opt = settings || {};

    const W = 760;
    const PAD = 46;
    const INNER = W - PAD * 2;
    const SCALE = 2;
    const STRIPE_H = 12;
    const HEADER_H = 178; // от верха canvas до начала строк ведомости
    const FOOTER_H = 92;
    const SANS = '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
    const MONO = '"Cascadia Mono", Consolas, "SF Mono", Menlo, monospace';

    // ── Строки ведомости ──────────────────────────────────────────
    const blocks = [];
    const push = (list, label, qty, value, color) => {
        list.push({ label: String(label), qty: qty ? String(qty) : '', value: String(value), color: color || C.ink });
    };

    const earnings = [];
    if (opt.payType === 'hourly') {
        const billed = (s.billedHours !== undefined && s.billedHours !== null) ? s.billedHours : (s.totalHours || 0);
        push(earnings, 'Почасовая оплата (мин. 1 ч/день)',
            `${hoursText(billed)} ч × ${intText(opt.hourlyRate || 0)} ₽`,
            moneyText(s.payBase));
    } else {
        const days = Math.max(0, Number(s.days) || 0);
        const extraDays = Math.max(0, Math.min(2, days - 5));
        const baseDays = Math.max(0, days - extraDays);
        push(earnings, 'Основные дни (1–5)',
            `${baseDays} дн × ${intText(opt.rDay || 0)} ₽`,
            moneyText(s.payBase));
    }
    if ((Number(s.payExtra) || 0) > 0) {
        const days = Math.max(0, Number(s.days) || 0);
        const extraDays = Math.max(0, Math.min(2, days - 5));
        push(earnings, 'Дни 6–7 (повышенная ставка)',
            `${extraDays} дн × ${intText(opt.rExtra || 0)} ₽`,
            moneyText(s.payExtra));
    }
    if ((Number(s.ot1) || 0) > 0) {
        push(earnings, 'Переработка (до лимита)',
            `${hoursText(s.ot1)} ч × ${intText(opt.rOt1 || 0)} ₽`,
            moneyText(s.payOt1));
    }
    if ((Number(s.ot2) || 0) > 0) {
        push(earnings, 'Переработка (сверх лимита)',
            `${hoursText(s.ot2)} ч × ${intText(opt.rOt2 || 0)} ₽`,
            moneyText(s.payOt2));
    }
    if ((Number(s.sundayBonus) || 0) > 0) {
        push(earnings, 'Надбавка за воскресенье', 'надбавка',
            signedMoneyText(s.sundayBonus, '+'), C.green);
    }
    if (earnings.length) blocks.push({ title: '', items: earnings });

    const deductions = [];
    (Array.isArray(adj.deductions) ? adj.deductions : [])
        .filter(line => Number(line?.amount) > 0)
        .forEach(line => {
            const label = String(line?.label || 'Вычет').trim() || 'Вычет';
            push(deductions, `➖ ${label}`, 'удержано',
                signedMoneyText(line.amount, '-'), C.red);
        });
    if ((Number(percentDeduction) || 0) > 0) {
        const label = (hasDeduction && dedRatePercent) ? `💰 Вычет ${dedRatePercent}%` : '💰 Вычет';
        push(deductions, label, 'от начисления',
            signedMoneyText(percentDeduction, '-'), C.red);
    }
    const safeDeduct = Math.max(0, Number(deductAmount) || 0);
    const safeTotalAdv = Math.max(0, Number(totalAdvances) || 0);
    if (safeDeduct > 0) {
        push(deductions, '💳 Удержание аванса',
            safeTotalAdv > 0 ? `из ${moneyText(safeTotalAdv)}` : 'аванс',
            signedMoneyText(safeDeduct, '-'), C.red);
    }
    if (deductions.length) blocks.push({ title: 'УДЕРЖАНО', items: deductions });

    const additions = [];
    (Array.isArray(adj.bonuses) ? adj.bonuses : [])
        .filter(line => Number(line?.amount) > 0)
        .forEach(line => {
            const label = String(line?.label || 'Надбавка').trim() || 'Надбавка';
            push(additions, `🌟 ${label}`, 'надбавка',
                signedMoneyText(line.amount, '+'), C.green);
        });
    if ((Number(adj.retouchAmount) || 0) > 0) {
        const retouch = adj.retouch || {};
        push(additions, isLayoutsReporter ? '🖌 Сделано макетов' : '🖌 Ретушь',
            `${Number(retouch.count) || 0} м. × ${intText(retouch.rate || 0)} ₽`,
            signedMoneyText(adj.retouchAmount, '+'), C.green);
    }
    if (additions.length) blocks.push({ title: 'НАДБАВКИ И ДОПОЛНИТЕЛЬНО', items: additions });

    if (safeTotalAdv > 0 && safeDeduct <= 0) {
        blocks.push({
            title: '',
            items: [{
                label: '💳 Аванс',
                qty: `остаток ${moneyText(safeTotalAdv)} — не удерживается`,
                value: '0 ₽',
                color: C.muted,
            }],
        });
    }

    // ── Итоги ─────────────────────────────────────────────────────
    const gross = Number.isFinite(Number(grossTotal)) ? Number(grossTotal) : (Number(s.total) || 0);
    const finalNet = Number.isFinite(Number(netPay))
        ? Number(netPay)
        : Math.max(0, gross
            - (Number(percentDeduction) || 0)
            - (Number(adj.deductionsTotal) || 0)
            - safeDeduct);
    const withheld = Math.max(0, Math.round(gross) - Math.round(finalNet));

    // ── Разметка (высоты строк) ───────────────────────────────────
    const rows = [];
    blocks.forEach((block, bi) => {
        if (block.title) {
            rows.push({ type: 'title', text: block.title, h: bi === 0 ? 34 : 44 });
        } else if (bi > 0) {
            rows.push({ type: 'gap', h: 6 });
        }
        block.items.forEach(it => rows.push({ type: 'item', ...it, h: 33 }));
    });
    rows.push({ type: 'gap', h: 4 });
    rows.push({ type: 'divider', h: 16 });
    rows.push({ type: 'total', label: 'Начислено', value: moneyText(gross), color: C.ink, h: 30 });
    if (withheld > 0) {
        rows.push({ type: 'total', label: 'Удержано', value: '−' + withheld.toLocaleString('ru-RU') + ' ₽', color: C.red, h: 30 });
    }
    rows.push({ type: 'divider', h: 18 });
    rows.push({ type: 'final', label: 'К ВЫПЛАТЕ НА РУКИ', value: moneyText(finalNet), h: 54 });

    const rowsHeight = rows.reduce((sum, r) => sum + r.h, 0);
    const H = HEADER_H + rowsHeight + FOOTER_H + STRIPE_H;

    // ── Canvas ────────────────────────────────────────────────────
    const canvas = document.createElement('canvas');
    canvas.width = W * SCALE;
    canvas.height = H * SCALE;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Не удалось получить 2D-контекст canvas');
    ctx.scale(SCALE, SCALE);
    ctx.textBaseline = 'alphabetic';

    // Бумага
    ctx.fillStyle = C.paper;
    ctx.fillRect(0, 0, W, H);

    // Лёгкая текстура бумаги (детерминированная)
    let seed = 20261220;
    const rnd = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
    for (let i = 0; i < 650; i++) {
        ctx.fillStyle = rnd() > 0.5 ? 'rgba(120, 95, 50, 0.05)' : 'rgba(255, 255, 255, 0.28)';
        ctx.beginPath();
        ctx.arc(rnd() * W, rnd() * H, 0.5 + rnd() * 1.5, 0, Math.PI * 2);
        ctx.fill();
    }

    // Полосы сверху и снизу
    drawPayslipStripe(ctx, 0, W, STRIPE_H);
    drawPayslipStripe(ctx, H - STRIPE_H, W, STRIPE_H);

    // ── Шапка ─────────────────────────────────────────────────────
    ctx.textAlign = 'left';
    ctx.fillStyle = C.ink;
    ctx.font = `900 30px "Arial Black", Impact, ${SANS}`;
    ctx.fillText('РАСЧЁТНАЯ ВЕДОМОСТЬ', PAD, 62);

    // Чип с номером недели
    const chipText = String(weekKey || '—');
    ctx.font = `700 15px ${MONO}`;
    const chipW = Math.max(54, ctx.measureText(chipText).width + 24);
    const chipX = W - PAD - chipW;
    ctx.strokeStyle = C.ink;
    ctx.lineWidth = 1.5;
    roundRectPath(ctx, chipX, 36, chipW, 30, 6);
    ctx.stroke();
    ctx.fillStyle = C.ink;
    ctx.textAlign = 'center';
    ctx.fillText(chipText, chipX + chipW / 2, 57);
    ctx.textAlign = 'left';

    // Сотрудник
    ctx.fillStyle = C.ink;
    ctx.font = `700 21px ${SANS}`;
    ctx.fillText(fitCanvasText(ctx, String(employeeName || 'Сотрудник'), INNER - 70), PAD, 100);

    // Период
    ctx.fillStyle = C.muted;
    ctx.font = `400 15px ${SANS}`;
    ctx.fillText(fitCanvasText(ctx, `Период: ${weekRange || '—'}`, INNER), PAD, 124);

    // Мета-строка
    const metaParts = [
        `Отработано ${hoursText(s.totalHours)} ч`,
        `Норма ${hoursText(s.norm, 1)} ч`,
        `Дней ${Number(s.days) || 0}`,
    ];
    if (roleLabel) metaParts.push(`Роль: ${roleLabel}`);
    ctx.fillStyle = C.muted;
    ctx.font = `400 12.5px ${MONO}`;
    ctx.fillText(fitCanvasText(ctx, metaParts.join('  ·  '), INNER), PAD, 148);

    // Линия под шапкой
    ctx.strokeStyle = C.ink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(PAD, 162);
    ctx.lineTo(W - PAD, 162);
    ctx.stroke();

    // ── Строки ────────────────────────────────────────────────────
    let y = HEADER_H;
    for (const row of rows) {
        if (row.type === 'gap') {
            y += row.h;
            continue;
        }
        if (row.type === 'title') {
            const baseline = y + row.h - 12;
            ctx.textAlign = 'left';
            ctx.font = `700 11.5px ${MONO}`;
            ctx.fillStyle = C.muted;
            ctx.fillText(row.text, PAD, baseline);
            const tw = ctx.measureText(row.text).width;
            ctx.strokeStyle = 'rgba(38, 32, 21, 0.22)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(PAD + tw + 12, baseline - 4);
            ctx.lineTo(W - PAD, baseline - 4);
            ctx.stroke();
            y += row.h;
            continue;
        }
        if (row.type === 'item') {
            drawPayslipItem(ctx, row, PAD, W - PAD, y + 21);
            y += row.h;
            continue;
        }
        if (row.type === 'divider') {
            const dy = y + row.h / 2;
            ctx.save();
            ctx.strokeStyle = 'rgba(38, 32, 21, 0.35)';
            ctx.lineWidth = 1.5;
            ctx.setLineDash([4, 5]);
            ctx.beginPath();
            ctx.moveTo(PAD, dy);
            ctx.lineTo(W - PAD, dy);
            ctx.stroke();
            ctx.restore();
            y += row.h;
            continue;
        }
        if (row.type === 'total') {
            const baseline = y + row.h - 8;
            ctx.textAlign = 'left';
            ctx.font = `400 16px ${SANS}`;
            ctx.fillStyle = row.color === C.ink ? C.muted : row.color;
            ctx.fillText(row.label, PAD, baseline);
            ctx.textAlign = 'right';
            ctx.font = `700 17px ${MONO}`;
            ctx.fillStyle = row.color;
            ctx.fillText(row.value, W - PAD, baseline);
            y += row.h;
            continue;
        }
        if (row.type === 'final') {
            const baseline = y + row.h - 12;
            ctx.textAlign = 'left';
            ctx.font = `700 12.5px ${MONO}`;
            ctx.fillStyle = C.muted;
            ctx.fillText(row.label, PAD, baseline - 4);
            ctx.textAlign = 'right';
            ctx.font = `700 31px ${MONO}`;
            ctx.fillStyle = C.green;
            ctx.fillText(row.value, W - PAD, baseline + 4);
            y += row.h;
            continue;
        }
    }

    // ── Подвал и печать ───────────────────────────────────────────
    const footerTop = y + 4;
    ctx.save();
    ctx.strokeStyle = 'rgba(38, 32, 21, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.moveTo(PAD, footerTop + 8);
    ctx.lineTo(W - PAD, footerTop + 8);
    ctx.stroke();
    ctx.restore();

    const now = new Date();
    const dateStr = now.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' });
    const timeStr = now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    ctx.textAlign = 'left';
    ctx.fillStyle = C.muted;
    ctx.font = `400 12px ${MONO}`;
    ctx.fillText(`Сформировано: ${dateStr}, ${timeStr}`, PAD, footerTop + 38);
    ctx.fillText('Запрос на выплату зарплаты · личный кабинет', PAD, footerTop + 56);

    // Печать «ЗАПРОС ЗП»
    const stampW = 176;
    const stampH = 56;
    const stampCx = W - PAD - stampW / 2 - 2;
    const stampCy = footerTop + 42;
    ctx.save();
    ctx.translate(stampCx, stampCy);
    ctx.rotate((-6 * Math.PI) / 180);
    ctx.globalAlpha = 0.88;
    ctx.strokeStyle = C.red;
    ctx.lineWidth = 3;
    roundRectPath(ctx, -stampW / 2, -stampH / 2, stampW, stampH, 8);
    ctx.stroke();
    ctx.lineWidth = 1.25;
    roundRectPath(ctx, -stampW / 2 + 5, -stampH / 2 + 5, stampW - 10, stampH - 10, 5);
    ctx.stroke();
    ctx.fillStyle = C.red;
    ctx.textAlign = 'center';
    ctx.font = `900 19px "Arial Black", Impact, ${SANS}`;
    ctx.fillText('ЗАПРОС ЗП', 0, -1);
    ctx.font = `700 10.5px ${MONO}`;
    ctx.fillText(String(weekKey || ''), 0, 16);
    ctx.restore();

    // ── PNG → base64 ──────────────────────────────────────────────
    let base64 = '';
    try {
        const dataUrl = canvas.toDataURL('image/png');
        base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    } catch (e) {
        throw new Error('Не удалось сохранить ведомость в PNG: ' + (e?.message || e));
    }
    if (!base64) throw new Error('Получилось пустое изображение ведомости');

    const safeWeek = String(weekKey || 'week').replace(/[^A-Za-z0-9_-]/g, '') || 'week';
    return {
        base64,
        fileName: `raschetnaya-vedomost-${safeWeek}.png`,
        width: W,
        height: H,
        sizeBytes: Math.round(base64.length * 0.75),
    };
}

// Экспорт хелперов для тестов/переиспользования
export const __payslipTestUtils = { fitCanvasText, moneyText, signedMoneyText, hoursText };
