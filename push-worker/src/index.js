// Cloudflare Worker: отправка FCM push при появлении новых записей в коллекции notifications.
//
// Работает без тарифа Blaze:
//  - Cron Trigger раз в минуту проверяет коллекцию notifications на неотправленные записи;
//  - POST /trigger запускает проверку сразу (вызывается сайтом после создания уведомления);
//  - для доступа к Firestore и FCM используется сервисный аккаунт Firebase (секрет FIREBASE_SERVICE_ACCOUNT).

const PROJECT_ID = 'justlink-task';
const API_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const FCM_URL = `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`;
const SCOPE = 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging';

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
};

// Кэш OAuth-токена и распарсенного ключа (живёт в пределах изолята)
let tokenCache = null; // { token, exp }
let keyCache = null;   // { email, key, tokenUri }

function toBase64Url(input) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToArrayBuffer(pem) {
    const clean = String(pem || '')
        .replace(/\\n/g, '\n')
        .replace(/-----BEGIN PRIVATE KEY-----/, '')
        .replace(/-----END PRIVATE KEY-----/, '')
        .replace(/\s+/g, '');
    const bin = atob(clean);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return buf.buffer;
}

function serviceAccount(env) {
    const raw = typeof env.FIREBASE_SERVICE_ACCOUNT === 'string'
        ? env.FIREBASE_SERVICE_ACCOUNT
        : JSON.stringify(env.FIREBASE_SERVICE_ACCOUNT || {});
    return JSON.parse(raw);
}

async function getAccessToken(env) {
    if (tokenCache && tokenCache.exp > Date.now() + 60_000) return tokenCache.token;

    const sa = serviceAccount(env);
    if (!sa.client_email || !sa.private_key) {
        throw new Error('FIREBASE_SERVICE_ACCOUNT is not configured');
    }

    let keyInfo = keyCache;
    if (!keyInfo || keyInfo.email !== sa.client_email) {
        const key = await crypto.subtle.importKey(
            'pkcs8',
            pemToArrayBuffer(sa.private_key),
            { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
            false,
            ['sign']
        );
        keyInfo = {
            email: sa.client_email,
            key,
            tokenUri: sa.token_uri || 'https://oauth2.googleapis.com/token'
        };
        keyCache = keyInfo;
    }

    const now = Math.floor(Date.now() / 1000);
    const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = toBase64Url(JSON.stringify({
        iss: sa.client_email,
        scope: SCOPE,
        aud: keyInfo.tokenUri,
        iat: now,
        exp: now + 3600
    }));
    const unsigned = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        keyInfo.key,
        new TextEncoder().encode(unsigned)
    );
    const jwt = `${unsigned}.${toBase64Url(new Uint8Array(signature))}`;

    const res = await fetch(keyInfo.tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: jwt
        })
    });

    if (!res.ok) {
        throw new Error(`OAuth token error ${res.status}: ${await res.text()}`);
    }
    const data = await res.json();
    tokenCache = {
        token: data.access_token,
        exp: Date.now() + (Number(data.expires_in) || 3600) * 1000
    };
    return tokenCache.token;
}

const str = (v) => (v && typeof v.stringValue === 'string' ? v.stringValue : '');
const bool = (v) => !!(v && v.booleanValue === true);

async function listDocs(token, collection) {
    const docs = [];
    let pageToken = '';
    for (let page = 0; page < 20; page++) {
        const params = new URLSearchParams({ pageSize: '300' });
        if (pageToken) params.set('pageToken', pageToken);
        const res = await fetch(`${API_BASE}/${collection}?${params}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (!res.ok) {
            throw new Error(`Firestore list ${collection} ${res.status}: ${await res.text()}`);
        }
        const data = await res.json();
        docs.push(...(data.documents || []));
        if (!data.nextPageToken) break;
        pageToken = data.nextPageToken;
    }
    return docs;
}

function docId(doc) {
    return String(doc.name || '').split('/').pop();
}

function docPath(doc) {
    const name = String(doc.name || '');
    const idx = name.indexOf('/documents/');
    return idx >= 0 ? name.slice(idx + '/documents/'.length) : '';
}

async function patchDoc(token, path, fields, mask, updateTime) {
    const params = new URLSearchParams();
    for (const f of mask) params.append('updateMask.fieldPaths', f);
    if (updateTime) params.set('currentDocument.updateTime', updateTime);
    return fetch(`${API_BASE}/${path}?${params}`, {
        method: 'PATCH',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields })
    });
}

async function deleteDoc(token, path) {
    return fetch(`${API_BASE}/${path}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
    });
}

function tokensFor(devices, audience, employeeId) {
    return devices.filter((d) => {
        if (!d.token) return false;
        if (audience === 'admin') return d.role === 'admin';
        if (audience === 'employee') {
            return d.role === 'employee' && (!employeeId || d.employeeId === employeeId);
        }
        return false;
    });
}

async function sendFcm(token, deviceToken, payload) {
    const res = await fetch(FCM_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ message: { token: deviceToken, ...payload } })
    });
    let body = null;
    try { body = await res.json(); } catch {}
    if (res.ok) return { ok: true };
    const fcmCode = body?.error?.details?.find((d) => d && d.errorCode)?.errorCode || '';
    const message = body?.error?.message || '';
    const invalid = res.status === 404 ||
        fcmCode === 'UNREGISTERED' ||
        /registration token/i.test(message) ||
        /not a valid FCM/i.test(message);
    return { ok: false, invalid, status: res.status, code: fcmCode, message };
}

export async function processPending(env) {
    const token = await getAccessToken(env);

    const notifDocs = await listDocs(token, 'notifications');
    const pending = notifDocs
        .filter((doc) => !bool(doc.fields?.sent))
        .sort((a, b) => str(a.fields?.createdAt).localeCompare(str(b.fields?.createdAt)));

    if (!pending.length) {
        return { sent: 0, pending: 0 };
    }

    const tokenDocs = await listDocs(token, 'deviceTokens');
    const devices = tokenDocs.map((doc) => ({
        id: docId(doc),
        path: docPath(doc),
        token: str(doc.fields?.token),
        role: str(doc.fields?.role),
        employeeId: str(doc.fields?.employeeId)
    }));

    let processed = 0;
    let delivered = 0;

    for (const doc of pending) {
        const id = docId(doc);
        const f = doc.fields || {};
        const audience = str(f.audience);
        const employeeId = str(f.employeeId);
        const title = str(f.title) || 'Табель и зарплата';
        const bodyText = str(f.body);
        const type = str(f.type) || 'info';
        const url = str(f.url);

        const targets = tokensFor(devices, audience, employeeId);

        // Захватываем уведомление, чтобы cron и /trigger не отправили его дважды
        const claim = await patchDoc(
            token,
            docPath(doc),
            {
                sent: { booleanValue: true },
                sentAt: { timestampValue: new Date().toISOString() }
            },
            ['sent', 'sentAt'],
            doc.updateTime
        );
        if (!claim.ok) {
            // Документ уже обработан другим запуском
            continue;
        }

        processed++;
        if (!targets.length) continue;

        let failed = false;
        const invalidIds = new Set();

        await Promise.all(targets.map(async (device) => {
            const payload = {
                notification: { title, body: bodyText },
                data: {
                    type: String(type),
                    url: String(url),
                    notificationId: String(id)
                },
                android: {
                    priority: 'HIGH',
                    notification: {
                        channel_id: 'timetable',
                        color: '#FFB52E',
                        sound: 'default'
                    }
                }
            };
            const result = await sendFcm(token, device.token, payload);
            if (result.ok) {
                delivered++;
                return;
            }
            if (result.invalid) {
                invalidIds.add(device.id);
                return;
            }
            failed = true;
            console.warn('FCM send failed:', device.id, result.status, result.code, result.message);
        }));

        for (const invalidId of invalidIds) {
            const device = devices.find((d) => d.id === invalidId);
            if (device?.path) {
                await deleteDoc(token, device.path).catch(() => {});
            }
        }

        // Если была временная ошибка — снимаем отметку, чтобы повторить при следующем запуске
        if (failed) {
            await patchDoc(token, docPath(doc), { sent: { booleanValue: false } }, ['sent']).catch(() => {});
        }
    }

    return { sent: processed, delivered, pending: pending.length };
}

export default {
    async scheduled(event, env, ctx) {
        ctx.waitUntil(
            processPending(env).catch((err) => console.error('push cron error:', err))
        );
    },

    async fetch(request, env) {
        const url = new URL(request.url);

        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS });
        }

        if (url.pathname === '/' || url.pathname === '/health') {
            return new Response(JSON.stringify({ ok: true, service: 'timetable-push' }), {
                headers: { 'Content-Type': 'application/json', ...CORS }
            });
        }

        if (url.pathname === '/trigger' && request.method === 'POST') {
            try {
                const result = await processPending(env);
                return new Response(JSON.stringify({ ok: true, ...result }), {
                    headers: { 'Content-Type': 'application/json', ...CORS }
                });
            } catch (err) {
                console.error('push trigger error:', err);
                return new Response(JSON.stringify({ ok: false, error: String(err?.message || err) }), {
                    status: 500,
                    headers: { 'Content-Type': 'application/json', ...CORS }
                });
            }
        }

        return new Response('Not found', { status: 404, headers: CORS });
    }
};
