// modules/notifications.js
// Единая точка создания и чтения уведомлений в Firestore.
// Коллекция notifications:
//   audience: 'admin' | 'employee'
//   employeeId: ID сотрудника (для адресных)
//   type, title, body, url, read, createdAt
//
// ВАЖНО: Firestore инициализируется лениво — только в момент первого вызова.
// Иначе admin-dashboard.js не сможет применить persistentLocalCache.

import { firebaseConfig } from '../config.js';
import { initializeApp, getApps } from '../vendor/firebase/firebase-app.js';
import {
    getFirestore, collection, addDoc, doc, updateDoc,
    query, where, onSnapshot
} from '../vendor/firebase/firebase-firestore.js';

const COL = 'notifications';
let _db = null;

function getDb() {
    if (_db) return _db;
    const app = getApps()[0] || initializeApp(firebaseConfig);
    _db = getFirestore(app);
    return _db;
}

export async function createNotification({
    audience,
    employeeId = '',
    type = 'info',
    title,
    body = '',
    url = '',
    data = {}
}) {
    if (!audience || !title) return null;
    try {
        const db = getDb();
        return await addDoc(collection(db, COL), {
            audience,
            employeeId,
            type,
            title,
            body,
            url,
            data,
            read: false,
            createdAt: new Date().toISOString()
        });
    } catch (err) {
        console.warn('createNotification:', err);
        return null;
    }
}

export function listenNotifications({ audience, employeeId = '', onItems }) {
    const db = getDb();
    const q = query(collection(db, COL), where('audience', '==', audience));
    return onSnapshot(q, (snap) => {
        let items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        if (employeeId) {
            items = items.filter((n) => !n.employeeId || n.employeeId === employeeId);
        }
        items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        onItems(items.slice(0, 60));
    }, (err) => {
        console.warn('listenNotifications:', err);
        onItems([]);
    });
}

export async function markNotificationRead(id) {
    if (!id) return;
    try {
        const db = getDb();
        await updateDoc(doc(db, COL, id), { read: true, readAt: new Date().toISOString() });
    } catch (err) {
        console.warn('markNotificationRead:', err);
    }
}

export async function markAllNotificationsRead(items = []) {
    const unread = items.filter((n) => n.read !== true);
    await Promise.all(unread.map((n) => markNotificationRead(n.id)));
}
