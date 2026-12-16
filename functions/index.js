// functions/index.js
// Отправка push-уведомлений на Android при появлении записи в коллекции notifications.
//
// Что делает:
//  - слушает новые документы в notifications;
//  - выбирает deviceTokens по аудитории (admin / employee / конкретный сотрудник);
//  - отправляет FCM-уведомление на все найденные токены;
//  - удаляет недействительные токены.
//
// Деплой: firebase deploy --only functions (нужен план Blaze).

const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');

initializeApp();
const db = getFirestore();

async function tokensFor(audience, employeeId) {
    const snap = await db.collection('deviceTokens').get();
    const tokens = [];
    snap.forEach((doc) => {
        const data = doc.data() || {};
        if (!data.token) return;
        if (audience === 'admin' && data.role !== 'admin') return;
        if (audience === 'employee') {
            const isEmployee = data.role === 'employee';
            const matches = !employeeId || data.employeeId === employeeId;
            if (!isEmployee || !matches) return;
        }
        tokens.push({ id: doc.id, token: data.token });
    });
    return tokens;
}

exports.pushOnNotification = onDocumentCreated(
    { document: 'notifications/{id}', region: 'europe-west1' },
    async (event) => {
        const data = event.data?.data();
        if (!data) return;

        const audience = data.audience;
        const employeeId = data.employeeId || '';
        const title = data.title || 'Табель и зарплата';
        const body = data.body || '';

        const tokenDocs = await tokensFor(audience, employeeId);
        if (!tokenDocs.length) return;

        const invalid = [];
        await Promise.all(tokenDocs.map(async ({ id, token }) => {
            try {
                await getMessaging().send({
                    token,
                    notification: { title, body },
                    data: {
                        type: String(data.type || 'info'),
                        url: String(data.url || ''),
                        notificationId: event.params.id
                    },
                    android: {
                        priority: 'high',
                        notification: {
                            channelId: 'timetable',
                            color: '#ffb52e'
                        }
                    }
                });
            } catch (err) {
                const code = err?.errorInfo?.code || err?.code || '';
                if (code.includes('registration-token-not-registered') ||
                    code.includes('invalid-argument')) {
                    invalid.push(id);
                } else {
                    console.warn('FCM send failed:', id, code, err.message);
                }
            }
        }));

        await Promise.all(invalid.map((id) => db.collection('deviceTokens').doc(id).delete().catch(() => {})));
    }
);
