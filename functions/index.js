'use strict';

const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onDocumentUpdated, onDocumentCreated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const crypto = require('crypto');
const webpush = require('web-push');
const PatenteCore = require('./patente-core.js');
const LB = require('./leaderboard-core.js');

admin.initializeApp();
const db = admin.firestore();

const RESEND_API_KEY = defineSecret('RESEND_API_KEY');
const VAPID_PUBLIC_KEY = defineSecret('VAPID_PUBLIC_KEY');
const VAPID_PRIVATE_KEY = defineSecret('VAPID_PRIVATE_KEY');
const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');

const ALLOWED_ORIGINS = [
    'https://dashboard.last-mile.it',
    'https://app.last-mile.it',
    'https://appdriver.last-mile.it',
    'https://dashboard.last-mile.it',
    'https://appdriver.avrlogisticarl.com',
    'https://app.avrlogisticarl.com',
    'https://avr-logistic-dashboard.firebaseapp.com',
    'https://avr-logistic-dashboard.web.app',
];
// NB: host con punto finale (es. "dashboard.last-mile.it.") NON è in whitelist di proposito:
// le pagine fanno redirect all'host canonico, da lì nessuna Function deve rispondere.

// Rate limiting in-memory (resetta ad ogni cold start)
const rateLimitMap = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 5;

function checkRateLimit(email) {
    const now = Date.now();
    const entry = rateLimitMap.get(email);
    if (!entry || (now - entry.windowStart) > RATE_WINDOW_MS) {
        rateLimitMap.set(email, { windowStart: now, count: 1 });
        return true;
    }
    if (entry.count >= RATE_MAX) return false;
    entry.count++;
    return true;
}

exports.requestPasswordReset = onRequest(
    {
        secrets: [RESEND_API_KEY],
        region: 'europe-west1',
        cors: ALLOWED_ORIGINS,
    },
    async (req, res) => {
        const origin = req.headers.origin || '';
        const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];

        res.set('Access-Control-Allow-Origin', allowedOrigin);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type');

        // Preflight
        if (req.method === 'OPTIONS') {
            res.status(204).send('');
            return;
        }

        if (req.method !== 'POST') {
            res.status(405).json({ error: 'Method not allowed' });
            return;
        }

        const email = ((req.body && req.body.email) || '').trim().toLowerCase();

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            res.status(400).json({ error: 'Email non valida' });
            return;
        }

        if (!checkRateLimit(email)) {
            console.warn('[requestPasswordReset] rate limit:', email);
            res.json({ success: true });
            return;
        }

        try {
            const link = await admin.auth().generatePasswordResetLink(email, {
                url: 'https://dashboard.last-mile.it/auth/action/',
                handleCodeInApp: false,
            });
            await sendResendEmail({
                apiKey: RESEND_API_KEY.value(),
                to: email,
                link,
            });
        } catch (err) {
            // Non propagare — no user enumeration
            console.error('[requestPasswordReset] errore:', err.code || err.message);
        }

        // SEMPRE risposta generica
        res.json({ success: true });
    }
);

// ═══════════════════════════════════════════════════════════════════
// INVIA CREDENZIALI DRIVER (admin-only, idempotente)
// Trova o crea l'utente Auth per l'email indicata, genera reset link
// brandizzato e lo manda via Resend. Risolve il bug dove il flow admin
// usava auth.sendPasswordResetEmail del client SDK (mail da dominio
// firebaseapp.com, spesso bloccata da Gmail come spam).
// ═══════════════════════════════════════════════════════════════════
// Autorizzazione "gestione personale" (accessi driver, anagrafica):
// superadmin/staff hardcoded + amministratore/HR attivi dalla collection utenti.
// Allineato alle Firestore rules canManageAnagrafica().
const STAFF_ADMIN_EMAILS = ['amministrazione@avrlogisticarl.com', 'michela@avrlogisticarl.com', 'alessandra@avrlogisticarl.com', 'guido@last-mile.it'];
async function canManageDriverAccess(callerEmail) {
    if (STAFF_ADMIN_EMAILS.includes(callerEmail)) return true;
    try {
        const doc = await db.collection('utenti').doc(callerEmail).get();
        if (!doc.exists) return false;
        const d = doc.data();
        return (d.mansione === 'amministratore' || d.mansione === 'risorse_umane') && d.attivo !== false;
    } catch (e) {
        console.error('[canManageDriverAccess] lookup error:', e.message);
        return false;
    }
}

exports.inviaCredenzialiDriver = onRequest(
    {
        secrets: [RESEND_API_KEY],
        region: 'europe-west1',
        cors: ALLOWED_ORIGINS,
    },
    async (req, res) => {
        const origin = req.headers.origin || '';
        const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
        res.set('Access-Control-Allow-Origin', allowedOrigin);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

        // Verifica caller = admin/staff
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
        let callerEmail = '';
        try {
            const decoded = await admin.auth().verifyIdToken(idToken);
            callerEmail = (decoded.email || '').toLowerCase();
        } catch (e) {
            res.status(401).json({ error: 'Token non valido' });
            return;
        }
        if (!(await canManageDriverAccess(callerEmail))) { res.status(403).json({ error: 'Non autorizzato' }); return; }

        const email = ((req.body && req.body.email) || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            res.status(400).json({ error: 'Email non valida' });
            return;
        }

        try {
            let user;
            let created = false;
            try {
                user = await admin.auth().getUserByEmail(email);
            } catch (e) {
                if (e.code !== 'auth/user-not-found') throw e;
                // Password random — il driver la sostituirà subito col link di reset
                const tempPw = 'LM_' + require('crypto').randomBytes(12).toString('base64').replace(/[+/=]/g, '') + '!';
                user = await admin.auth().createUser({
                    email,
                    password: tempPw,
                    emailVerified: false,
                    disabled: false,
                });
                created = true;
            }

            const link = await admin.auth().generatePasswordResetLink(email, {
                url: 'https://dashboard.last-mile.it/auth/action/',
                handleCodeInApp: false,
            });
            await sendResendEmail({
                apiKey: RESEND_API_KEY.value(),
                to: email,
                link,
            });

            console.log(`[inviaCredenzialiDriver] ${created ? 'creato + inviato' : 'reinviato'} per ${email} (caller=${callerEmail})`);
            res.json({ success: true, created, sent: true, uid: user.uid });
        } catch (err) {
            console.error('[inviaCredenzialiDriver] errore:', err.code || err.message);
            res.status(500).json({ error: err.code || err.message || 'Errore interno' });
        }
    }
);

async function sendResendEmail({ apiKey, to, link }) {
    const html = buildEmailHtml(link);
    const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            from: 'Last Mile <noreply@last-mile.it>',
            to: [to],
            reply_to: 'risorse.umane@last-mile.it',
            subject: 'Reimposta la tua password — Last Mile',
            html,
        }),
    });
    if (!res.ok) {
        const body = await res.text();
        throw new Error(`Resend error: ${res.status} ${body.substring(0, 200)}`);
    }
}

// ═══════════════════════════════════════════════════════════════════
// CREA UTENZA GESTIONALE (superadmin-only)
// Crea account Firebase Auth (se manca), salva doc utenti/{email}
// con mansione + province, manda email di invito con link "imposta password".
// Idempotente: se esiste già, aggiorna solo doc utenti/ e (opzionale) rinvia link.
// ═══════════════════════════════════════════════════════════════════
const VALID_MANSIONI = ['amministratore', 'risorse_umane', 'responsabile'];
const VALID_PROVINCE = ['CT', 'SR', 'ME', 'PA', 'EN'];

exports.creaUtenzaGestionale = onRequest(
    {
        secrets: [RESEND_API_KEY],
        region: 'europe-west1',
        cors: ALLOWED_ORIGINS,
    },
    async (req, res) => {
        const origin = req.headers.origin || '';
        const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
        res.set('Access-Control-Allow-Origin', allowedOrigin);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

        // Verifica caller = superadmin hardcoded
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
        let callerEmail = '';
        try {
            const decoded = await admin.auth().verifyIdToken(idToken);
            callerEmail = (decoded.email || '').toLowerCase();
        } catch (e) {
            res.status(401).json({ error: 'Token non valido' });
            return;
        }
        const SUPERADMIN_EMAILS = ['amministrazione@avrlogisticarl.com', 'guido@last-mile.it'];
        if (!SUPERADMIN_EMAILS.includes(callerEmail)) {
            res.status(403).json({ error: 'Solo il Superadmin può creare utenze' });
            return;
        }

        const body = req.body || {};
        const email = (body.email || '').trim().toLowerCase();
        const nome = (body.nome || '').trim();
        const mansione = (body.mansione || '').trim();
        const province = Array.isArray(body.province) ? body.province.filter(p => VALID_PROVINCE.includes(p)) : [];
        const rinviaSoloEmail = !!body.rinviaSoloEmail;

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { res.status(400).json({ error: 'Email non valida' }); return; }
        if (SUPERADMIN_EMAILS.includes(email)) { res.status(400).json({ error: 'Superadmin gestito hardcoded — non registrabile qui' }); return; }
        if (!nome && !rinviaSoloEmail) { res.status(400).json({ error: 'Nome obbligatorio' }); return; }
        if (!rinviaSoloEmail) {
            if (!VALID_MANSIONI.includes(mansione)) { res.status(400).json({ error: 'Mansione non valida' }); return; }
            if (mansione === 'responsabile' && province.length === 0) {
                res.status(400).json({ error: 'Un Responsabile deve avere almeno una provincia' });
                return;
            }
        }

        try {
            // [1] Crea o recupera account Auth
            let user;
            let created = false;
            try {
                user = await admin.auth().getUserByEmail(email);
            } catch (e) {
                if (e.code !== 'auth/user-not-found') throw e;
                const tempPw = 'LM_' + require('crypto').randomBytes(12).toString('base64').replace(/[+/=]/g, '') + '!';
                user = await admin.auth().createUser({
                    email,
                    password: tempPw,
                    emailVerified: false,
                    disabled: false,
                    displayName: nome || undefined,
                });
                created = true;
            }

            // [2] Aggiorna doc utenti/{email} — solo se non è "rinvia solo email"
            if (!rinviaSoloEmail) {
                const now = admin.firestore.FieldValue.serverTimestamp();
                const docRef = db.collection('utenti').doc(email);
                const existing = await docRef.get();
                const payload = {
                    email,
                    nome,
                    mansione,
                    province,
                    attivo: true,
                    aggiornatoIl: now,
                };
                if (!existing.exists) payload.creatoIl = now;
                await docRef.set(payload, { merge: true });
            }

            // [3] Genera link password reset e manda email di invito
            const link = await admin.auth().generatePasswordResetLink(email, {
                url: 'https://dashboard.last-mile.it/auth/action/',
                handleCodeInApp: false,
            });
            const displayName = nome || email.split('@')[0];
            const mansioneLabel = { amministratore: 'Amministratore', risorse_umane: 'Risorse Umane', responsabile: 'Responsabile' }[mansione] || 'Utente';
            await sendResendInvitoEmail({
                apiKey: RESEND_API_KEY.value(),
                to: email,
                link,
                nome: displayName,
                mansione: mansioneLabel,
                province,
                nuovoAccount: created,
            });

            console.log(`[creaUtenzaGestionale] ${created ? 'creato + inviato' : (rinviaSoloEmail ? 'reinviato link' : 'aggiornato + reinviato')} per ${email} (caller=${callerEmail})`);
            res.json({ success: true, created, uid: user.uid, emailInviata: true });
        } catch (err) {
            console.error('[creaUtenzaGestionale] errore:', err.code || err.message);
            res.status(500).json({ error: err.code || err.message || 'Errore interno' });
        }
    }
);

async function sendResendInvitoEmail({ apiKey, to, link, nome, mansione, province, nuovoAccount }) {
    const html = buildInvitoEmailHtml({ link, nome, mansione, province, nuovoAccount });
    const subject = nuovoAccount
        ? 'Benvenuto/a in Last Mile — imposta la tua password'
        : 'Il tuo ruolo su Last Mile è stato aggiornato';
    const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            from: 'Last Mile <noreply@last-mile.it>',
            to: [to],
            reply_to: 'risorse.umane@last-mile.it',
            subject,
            html,
        }),
    });
    if (!r.ok) {
        const body = await r.text();
        throw new Error(`Resend error: ${r.status} ${body.substring(0, 200)}`);
    }
}

// ═══════════════════════════════════════════════════════════════════
// LEADERBOARD — precalcolo schedulato
// Sostituisce il rebuild client-side della dashboard. Gira ogni ora in
// Europe/Rome, ricalcola mese corrente sempre + mese precedente nei
// primi 10 giorni del mese (per catturare scritture late).
//
// Scrive per mese:
//   • leaderboard/{YYYY-MM}        → classifica generale anonima (app vecchie)
//   • leaderboard/{YYYY-MM}_{PROV} → classifica anonima della provincia con montepremi,
//                                    premi: l'app legge solo quella del driver
//   • leaderboardFull/{YYYY-MM}    → gestionale: generale + province con nomi reali
// Regole premi (montepremi fisso per provincia, zero danni, patente, tetto 1.000 €/anno) in leaderboard-core.js.
// ═══════════════════════════════════════════════════════════════════

function meseInRome(date) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Rome',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(date);
    const y = parts.find(p => p.type === 'year').value;
    const m = parts.find(p => p.type === 'month').value;
    const d = parts.find(p => p.type === 'day').value;
    return { mese: `${y}-${m}`, year: parseInt(y, 10), month: parseInt(m, 10), day: parseInt(d, 10) };
}

function mesePrecedente(meseStr) {
    const [y, m] = meseStr.split('-').map(Number);
    const prev = new Date(Date.UTC(y, m - 2, 1));
    return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function buildLeaderboardForMese(mese, prevMesePositions, anagByCognome, premiAnno) {
    const oggi = giornoInRome(new Date());
    // Consegne del mese + tempi (durataMin registrata dall'app driver) + giorni lavorati
    const repSnap = await db.collection('reportDriver').where('mese', '==', mese).get();
    const consegnePerDriver = {};
    const tempoPerDriver = {}; // { minuti, consegneConTempo }
    const giorniPerDriver = {}; // Set di giorni YYYY-MM-DD con almeno una consegna
    repSnap.forEach(doc => {
        const d = doc.data();
        const drv = ((d.driver || '') + '').toUpperCase().trim();
        if (!drv) return;
        const n = d.numConsegne || 0;
        consegnePerDriver[drv] = (consegnePerDriver[drv] || 0) + n;
        if (n > 0) {
            const dt = d.data && typeof d.data.toDate === 'function' ? d.data.toDate() : (d.data ? new Date(d.data) : null);
            if (dt && !isNaN(dt)) {
                if (!giorniPerDriver[drv]) giorniPerDriver[drv] = new Set();
                giorniPerDriver[drv].add(giornoInRome(dt));
            }
        }
        if (d.durataMin > 0 && n > 0) {
            if (!tempoPerDriver[drv]) tempoPerDriver[drv] = { minuti: 0, consegneConTempo: 0 };
            tempoPerDriver[drv].minuti += d.durataMin;
            tempoPerDriver[drv].consegneConTempo += n;
        }
    });

    // Danni del mese (filtra annullati; deriva mese da campo data se mancante)
    const danniSnap = await db.collection('danni').get();
    const danniPerDriver = {};
    danniSnap.forEach(doc => {
        const d = doc.data();
        if (d.stato === 'annullato') return;
        let m = d.mese;
        if (!m) {
            const dt = d.data;
            if (dt && typeof dt.toDate === 'function') m = dt.toDate().toISOString().slice(0, 7);
            else if (typeof dt === 'string') m = dt.substring(0, 7);
        }
        if (m !== mese) return;
        const drv = ((d.driver || '') + '').toUpperCase().trim();
        if (!drv) return;
        danniPerDriver[drv] = (danniPerDriver[drv] || 0) + 1;
    });

    // Costruisci classifica + score
    // Bonus velocità: tempo medio per consegna nel mese (da orari inizio/fine
    // giro dell'app). Vale solo con almeno 10 consegne con tempo registrato,
    // per evitare medie casuali su pochi dati. I mesi/driver senza orari
    // (report vecchi) non sono penalizzati: bonus semplicemente assente.
    const SOGLIA_CONSEGNE_TEMPO = 10;
    const drivers = Object.keys(consegnePerDriver).map(drv => {
        const consegne = consegnePerDriver[drv];
        const numDanni = danniPerDriver[drv] || 0;

        const t = tempoPerDriver[drv];
        let tempoMedioMin = null;
        let bonusVelocita = 0;
        if (t && t.consegneConTempo >= SOGLIA_CONSEGNE_TEMPO) {
            tempoMedioMin = Math.round(t.minuti / t.consegneConTempo * 10) / 10;
            if (tempoMedioMin < 20) bonusVelocita = 30;
            else if (tempoMedioMin < 25) bonusVelocita = 15;
        }

        let score = consegne + bonusVelocita;
        if (numDanni === 0) score += 50;
        score -= numDanni * 30;
        const a = anagByCognome[drv];
        const patenteOk = !!(a && a.patenteVerifica && a.patenteVerifica.stato === 'verificata' && (!a.scadenzaPatente || a.scadenzaPatente >= oggi));
        return {
            driver: drv,
            citta: a && a.citta ? String(a.citta).toUpperCase().trim() : '',
            consegne,
            giorni: giorniPerDriver[drv] ? giorniPerDriver[drv].size : 0,
            danni: numDanni,
            bonusZeroDanni: numDanni === 0,
            tempoMedioMin,
            bonusVelocita,
            patenteOk,
            score: Math.max(0, score),
        };
    });
    drivers.sort((a, b) => b.score - a.score);

    // Attacca trend: posizione mese precedente (1-indexed)
    drivers.forEach((d, i) => {
        const posPrec = prevMesePositions ? prevMesePositions[d.driver] : null;
        d.posPrec = posPrec || null;
    });

    // Versione anonima (letta dai driver): NESSUN dato identificativo.
    // `h` = sha256(email)[0:16] — l'app calcola lo stesso hash della propria
    // email per riconoscere la riga "SEI TU" e derivare il nickname.
    // Driver senza email in anagrafica: hash del cognome con prefisso
    // (non ricostruibile lato client, quindi comunque anonimo).
    const anonDi = (d) => {
        const a = anagByCognome[d.driver];
        const email = a && a.email ? String(a.email).toLowerCase().trim() : null;
        const h = crypto.createHash('sha256')
            .update(email || ('cognome:' + d.driver))
            .digest('hex')
            .slice(0, 16);
        return {
            h,
            consegne: d.consegne,
            giorni: d.giorni,
            danni: d.danni,
            bonusZeroDanni: d.bonusZeroDanni,
            tempoMedioMin: d.tempoMedioMin,
            bonusVelocita: d.bonusVelocita,
            score: d.score,
            posPrec: d.posPrec,
            ...(d.posizione ? { posizione: d.posizione, premiabile: d.premiabile, motiviNonPremiabile: d.motiviNonPremiabile, premio: d.premio, premioRidotto: !!d.premioRidotto, premiAnno: d.premiAnno || 0 } : {}),
        };
    };
    const anon = drivers.map(anonDi);

    // Versione full (letta da admin): include nome reale dall'anagrafica
    const fullDi = (d) => {
        const a = anagByCognome[d.driver];
        return {
            driver: d.driver,
            cognome: a && a.cognome ? a.cognome : d.driver,
            nome: a && a.nome ? a.nome : '',
            email: a && a.email ? a.email : '',
            citta: d.citta,
            consegne: d.consegne,
            giorni: d.giorni,
            danni: d.danni,
            bonusZeroDanni: d.bonusZeroDanni,
            tempoMedioMin: d.tempoMedioMin,
            bonusVelocita: d.bonusVelocita,
            patenteOk: d.patenteOk,
            score: d.score,
            posPrec: d.posPrec,
            ...(d.posizione ? { posizione: d.posizione, premiabile: d.premiabile, motiviNonPremiabile: d.motiviNonPremiabile, premio: d.premio, premioRidotto: !!d.premioRidotto, premiAnno: d.premiAnno || 0 } : {}),
        };
    };
    const full = drivers.map(fullDi);

    // Classifiche per provincia (CT, ME, PA, SR) con montepremi fisso e premi.
    // La posizione nel mese precedente qui è quella della classifica di provincia.
    const inCorso = meseInRome(new Date()).mese === mese;
    const provinceAnon = {}, provinceFull = {};
    LB.PROVINCE_PREMI.forEach(p => {
        const c = LB.classificaProvincia(p, drivers.filter(d => d.citta === p), null, premiAnno || {});
        const prevProv = prevMesePositions && prevMesePositions.province && prevMesePositions.province[p];
        c.drivers.forEach(d => { d.posPrec = (prevProv && prevProv[d.driver]) || null; });
        const base = { provincia: p, nome: c.nome, nDriver: c.nDriver, consegne: c.consegne, montepremi: c.montepremi, importi: c.importi };
        provinceAnon[p] = Object.assign({}, base, { drivers: c.drivers.map(anonDi) });
        provinceFull[p] = Object.assign({}, base, { premi: c.premi, drivers: c.drivers.map(fullDi) });
    });

    return { anon, full, provinceAnon, provinceFull, inCorso };
}

// Premi già maturati nell'anno per driver (tetto fringe benefit 1.000 €): somma dei premi
// dei mesi chiusi dal primo mese della classifica (LB.REGOLE.attivaDal).
async function loadPremiAnno(mese) {
    const out = {};
    for (const m of LB.mesiTetto(mese)) {
        try {
            const doc = await db.collection('leaderboardFull').doc(m).get();
            const prov = doc.exists && doc.data().province;
            if (!prov) continue;
            Object.keys(prov).forEach(p => {
                const c = prov[p] || {};
                (c.premi || []).forEach(pr => { out[pr.driver] = (out[pr.driver] || 0) + (Number(pr.importo) || 0); });
            });
        } catch (e) { console.warn('[leaderboard] premi anno', m, e.message); }
    }
    return out;
}

async function loadPrevMesePositions(mesePrec) {
    try {
        // Legge leaderboardFull (non anon): serve il cognome per il match,
        // che nella versione anonima non esiste più.
        const doc = await db.collection('leaderboardFull').doc(mesePrec).get();
        if (!doc.exists) return null;
        const data = doc.data();
        const map = { province: {} };
        (data.drivers || []).forEach((d, i) => { map[d.driver] = i + 1; });
        Object.keys(data.province || {}).forEach(p => {
            map.province[p] = {};
            ((data.province[p] || {}).drivers || []).forEach((d, i) => { map.province[p][d.driver] = i + 1; });
        });
        return map;
    } catch (e) {
        console.warn('[leaderboard] prev mese load:', e.message);
        return null;
    }
}

async function precalcoloMese(mese, anagByCognome) {
    const prevPositions = await loadPrevMesePositions(mesePrecedente(mese));
    const premiAnno = await loadPremiAnno(mese);
    const { anon, full, provinceAnon, provinceFull, inCorso } = await buildLeaderboardForMese(mese, prevPositions, anagByCognome, premiAnno);

    // Guard: non scrivere doc vuoto se non c'è nulla da rappresentare
    if (anon.length === 0) {
        console.log(`[leaderboard] ${mese}: 0 driver — skip write`);
        return { mese, nDrivers: 0, skipped: true };
    }

    // Le classifiche per provincia (con premi) esistono solo dal mese di partenza:
    // per i mesi precedenti si scrive solo la classifica generale, senza premi.
    const conProvince = mese >= LB.REGOLE.attivaDal;
    const ts = admin.firestore.FieldValue.serverTimestamp();
    const batch = db.batch();
    batch.set(db.collection('leaderboard').doc(mese), {
        mese,
        drivers: anon,
        totalDrivers: anon.length,
        lastUpdate: ts,
    });
    if (conProvince) {
        LB.PROVINCE_PREMI.forEach(p => {
            batch.set(db.collection('leaderboard').doc(mese + '_' + p), Object.assign({ mese, inCorso, regole: LB.REGOLE, lastUpdate: ts }, provinceAnon[p]));
        });
    }
    batch.set(db.collection('leaderboardFull').doc(mese), Object.assign({
        mese,
        drivers: full,
        totalDrivers: full.length,
        inCorso,
        lastUpdate: ts,
    }, conProvince ? { province: provinceFull, regole: LB.REGOLE } : {}));
    await batch.commit();
    const riep = conProvince
        ? LB.PROVINCE_PREMI.map(p => `${p} ${provinceFull[p].nDriver} drv/${provinceFull[p].consegne} cons/€${provinceFull[p].montepremi}`).join(', ')
        : 'solo classifica generale (prima di ' + LB.REGOLE.attivaDal + ')';
    console.log(`[leaderboard] ${mese}: ${anon.length} driver aggiornati — ${riep}`);
    return { mese, nDrivers: anon.length, skipped: false, province: riep };
}

// Anagrafica per cognome (cardinalità bassa, letta una volta per esecuzione)
async function caricaAnagByCognome() {
    const anagByCognome = {};
    try {
        const snap = await db.collection('driverAnagrafica').get();
        snap.forEach(doc => {
            const data = doc.data();
            const k = ((data.cognome || '') + '').toUpperCase().trim();
            if (k) anagByCognome[k] = data;
        });
    } catch (e) {
        console.warn('[leaderboard] anagrafica load:', e.message);
    }
    return anagByCognome;
}

// Uso da CLI (backfill dei mesi passati): non è una Cloud Function, il deploy la ignora
exports.cliPrecalcoloMese = async (mese) => precalcoloMese(mese, await caricaAnagByCognome());

async function eseguiPrecalcolo() {
    const now = meseInRome(new Date());
    const anagByCognome = await caricaAnagByCognome();

    const mesi = [now.mese];
    // Nei primi 10 giorni del mese, aggiorna anche il mese precedente
    // per catturare consegne/danni inseriti in ritardo
    if (now.day <= 10) mesi.push(mesePrecedente(now.mese));

    const results = [];
    for (const m of mesi) {
        try {
            results.push(await precalcoloMese(m, anagByCognome));
        } catch (e) {
            console.error(`[leaderboard] errore ${m}:`, e.message);
            results.push({ mese: m, error: e.message });
        }
    }
    return results;
}

exports.precalcolaLeaderboard = onSchedule(
    {
        schedule: 'every 1 hours',
        timeZone: 'Europe/Rome',
        region: 'europe-west1',
        memory: '256MiB',
        timeoutSeconds: 120,
    },
    async () => {
        const results = await eseguiPrecalcolo();
        console.log('[leaderboard] schedule done:', JSON.stringify(results));
    }
);

// Trigger manuale (admin): utile per backfill o test post-deploy.
// Accetta opzionalmente { mese: 'YYYY-MM' } per ricalcolare un mese specifico.
exports.rebuildLeaderboard = onRequest(
    {
        region: 'europe-west1',
        cors: ALLOWED_ORIGINS,
    },
    async (req, res) => {
        const origin = req.headers.origin || '';
        const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
        res.set('Access-Control-Allow-Origin', allowedOrigin);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');

        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

        // Solo superadmin/staff possono triggerare manualmente
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }

        let email = '';
        try {
            const decoded = await admin.auth().verifyIdToken(idToken);
            email = (decoded.email || '').toLowerCase();
        } catch (e) {
            res.status(401).json({ error: 'Token non valido' });
            return;
        }
        const ADMIN_EMAILS = ['amministrazione@avrlogisticarl.com', 'michela@avrlogisticarl.com', 'alessandra@avrlogisticarl.com', 'guido@last-mile.it'];
        if (!ADMIN_EMAILS.includes(email)) { res.status(403).json({ error: 'Non autorizzato' }); return; }

        const meseSpecifico = (req.body && req.body.mese) || null;

        try {
            if (meseSpecifico && /^\d{4}-\d{2}$/.test(meseSpecifico)) {
                const r = await precalcoloMese(meseSpecifico, await caricaAnagByCognome());
                res.json({ success: true, result: r });
            } else {
                const results = await eseguiPrecalcolo();
                res.json({ success: true, results });
            }
        } catch (e) {
            console.error('[rebuildLeaderboard]', e);
            res.status(500).json({ error: e.message });
        }
    }
);

function buildInvitoEmailHtml({ link, nome, mansione, province, nuovoAccount }) {
    const provinceStr = Array.isArray(province) && province.length
        ? province.map(p => `<span style="display:inline-block;background:rgba(56,189,248,0.10);color:#38bdf8;padding:2px 10px;border-radius:6px;font-weight:600;font-size:11px;margin-right:4px">${p}</span>`).join('')
        : '';
    const titolo = nuovoAccount ? `Benvenuto/a, ${nome}` : `Ciao ${nome}`;
    const messaggio = nuovoAccount
        ? 'Il Superadmin ti ha invitato/a a usare <strong style="color:#e2e8f0">Last Mile Delivery Hub</strong>. Clicca sul bottone qui sotto per impostare la tua password ed entrare.'
        : 'Il tuo ruolo su <strong style="color:#e2e8f0">Last Mile Delivery Hub</strong> è stato aggiornato. Puoi già accedere con la tua password attuale, oppure usare il bottone qui sotto per reimpostarla.';
    const ctaLabel = nuovoAccount ? 'Imposta password ed entra' : 'Reimposta password';
    return `<!DOCTYPE html>
<html lang="it">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Last Mile Hub — Invito</title>
</head>
<body style="margin:0;padding:0;background:#060910;font-family:'Helvetica Neue',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#060910;padding:40px 16px">
  <tr><td align="center">
    <table width="100%" style="max-width:520px;background:#111620;border-radius:16px;border:1px solid rgba(148,163,184,0.10);overflow:hidden">

      <tr>
        <td style="background:#0d1117;padding:28px 40px;text-align:center;border-bottom:1px solid rgba(56,189,248,0.15)">
          <div style="font-size:13px;letter-spacing:3px;font-weight:700;color:#38bdf8;text-transform:uppercase;margin-bottom:4px">LAST MILE</div>
          <div style="font-size:11px;color:#7c8db5;letter-spacing:1px">DELIVERY HUB</div>
        </td>
      </tr>

      <tr>
        <td style="padding:36px 40px">
          <h1 style="margin:0 0 14px;font-size:22px;font-weight:700;color:#e2e8f0;line-height:1.3">${titolo}</h1>
          <p style="margin:0 0 24px;font-size:14px;color:#7c8db5;line-height:1.7">${messaggio}</p>

          <table cellpadding="0" cellspacing="0" width="100%" style="background:#0d1117;border-radius:10px;border:1px solid rgba(148,163,184,0.08);margin-bottom:28px">
            <tr>
              <td style="padding:16px 18px">
                <div style="font-size:11px;color:#4a5878;letter-spacing:1.5px;font-weight:700;text-transform:uppercase;margin-bottom:6px">Il tuo ruolo</div>
                <div style="font-size:15px;color:#e2e8f0;font-weight:600">${mansione}</div>
                ${provinceStr ? `<div style="margin-top:10px">${provinceStr}</div>` : ''}
              </td>
            </tr>
          </table>

          <table cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td align="center" style="padding-bottom:32px">
                <a href="${link}"
                   style="display:inline-block;background:linear-gradient(135deg,#38bdf8 0%,#22d3ee 100%);color:#080b12;font-weight:700;font-size:15px;text-decoration:none;border-radius:10px;padding:14px 40px;letter-spacing:0.3px">
                  ${ctaLabel}
                </a>
              </td>
            </tr>
          </table>

          <p style="margin:0 0 6px;font-size:12px;color:#7c8db5;line-height:1.6">
            Se il bottone non funziona, copia e incolla questo link nel browser:
          </p>
          <p style="margin:0 0 28px;font-size:11px;color:#4a5878;word-break:break-all;line-height:1.8;background:#0d1117;padding:10px 14px;border-radius:6px;border:1px solid rgba(148,163,184,0.08)">
            ${link}
          </p>

          <div style="border-top:1px solid rgba(148,163,184,0.08);padding-top:20px">
            <p style="margin:0;font-size:12px;color:#4a5878;line-height:1.8">
              ⏱️ Il link è valido per <strong style="color:#7c8db5">1 ora</strong>.<br>
              🔒 Se non aspettavi questo invito, ignora questa email o contatta l'amministrazione.
            </p>
          </div>
        </td>
      </tr>

      <tr>
        <td style="background:#0d1117;padding:18px 40px;text-align:center;border-top:1px solid rgba(148,163,184,0.08)">
          <p style="margin:0;font-size:11px;color:#4a5878;line-height:1.7">
            Last Mile &mdash; AVR Logistic S.r.l.<br>
            <a href="https://dashboard.last-mile.it" style="color:#38bdf8;text-decoration:none">
              dashboard.last-mile.it
            </a>
          </p>
        </td>
      </tr>

    </table>
  </td></tr>
</table>
</body>
</html>`;
}

function buildEmailHtml(link) {
    return `<!DOCTYPE html>
<html lang="it">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Reimposta la tua password — Last Mile</title>
</head>
<body style="margin:0;padding:0;background:#060910;font-family:'Helvetica Neue',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#060910;padding:40px 16px">
  <tr><td align="center">
    <table width="100%" style="max-width:520px;background:#111620;border-radius:16px;border:1px solid rgba(148,163,184,0.10);overflow:hidden">

      <!-- Header -->
      <tr>
        <td style="background:#0d1117;padding:28px 40px;text-align:center;border-bottom:1px solid rgba(56,189,248,0.15)">
          <div style="font-size:13px;letter-spacing:3px;font-weight:700;color:#38bdf8;text-transform:uppercase;margin-bottom:4px">LAST MILE</div>
          <div style="font-size:11px;color:#7c8db5;letter-spacing:1px">DELIVERY HUB</div>
        </td>
      </tr>

      <!-- Body -->
      <tr>
        <td style="padding:36px 40px">
          <h1 style="margin:0 0 14px;font-size:22px;font-weight:700;color:#e2e8f0;line-height:1.3">
            Reimposta la tua password
          </h1>
          <p style="margin:0 0 28px;font-size:14px;color:#7c8db5;line-height:1.7">
            Abbiamo ricevuto una richiesta di reimpostazione della password per il tuo account
            Last Mile Delivery Hub. Clicca sul bottone qui sotto per impostarne una nuova.
          </p>

          <!-- CTA -->
          <table cellpadding="0" cellspacing="0" width="100%">
            <tr>
              <td align="center" style="padding-bottom:32px">
                <a href="${link}"
                   style="display:inline-block;background:linear-gradient(135deg,#38bdf8 0%,#22d3ee 100%);color:#080b12;font-weight:700;font-size:15px;text-decoration:none;border-radius:10px;padding:14px 40px;letter-spacing:0.3px">
                  Reimposta password
                </a>
              </td>
            </tr>
          </table>

          <!-- Link fallback -->
          <p style="margin:0 0 6px;font-size:12px;color:#7c8db5;line-height:1.6">
            Se il bottone non funziona, copia e incolla questo link nel browser:
          </p>
          <p style="margin:0 0 28px;font-size:11px;color:#4a5878;word-break:break-all;line-height:1.8;background:#0d1117;padding:10px 14px;border-radius:6px;border:1px solid rgba(148,163,184,0.08)">
            ${link}
          </p>

          <!-- Avvisi -->
          <div style="border-top:1px solid rgba(148,163,184,0.08);padding-top:20px">
            <p style="margin:0;font-size:12px;color:#4a5878;line-height:1.8">
              ⏱️ Il link è valido per <strong style="color:#7c8db5">1 ora</strong> dal momento della richiesta.<br>
              🔒 Se non hai richiesto il reset della password, ignora questa email — il tuo account rimane al sicuro.
            </p>
          </div>
        </td>
      </tr>

      <!-- Footer -->
      <tr>
        <td style="background:#0d1117;padding:18px 40px;text-align:center;border-top:1px solid rgba(148,163,184,0.08)">
          <p style="margin:0;font-size:11px;color:#4a5878;line-height:1.7">
            Last Mile &mdash; AVR Logistic S.r.l.<br>
            <a href="https://dashboard.last-mile.it" style="color:#38bdf8;text-decoration:none">
              dashboard.last-mile.it
            </a>
          </p>
        </td>
      </tr>

    </table>
  </td></tr>
</table>
</body>
</html>`;
}

// ═══════════════════════════════════════════════════════════
// PUSH NOTIFICATIONS — Driver App (Web Push via VAPID)
// Il client (driveravrapp/js/push.js) salva la PushSubscription in
// pushSubscriptions/{auto} con email, driver (cognome), subscription.
// Qui si invia con web-push; subscription morte (404/410) → delete doc.
// Payload atteso dal service worker dell'app: { title, body, url? }.
// ═══════════════════════════════════════════════════════════

function giornoInRome(date) {
    const r = meseInRome(date);
    return `${r.mese}-${String(r.day).padStart(2, '0')}`;
}

function initWebpush() {
    webpush.setVapidDetails(
        'mailto:guido@last-mile.it',
        VAPID_PUBLIC_KEY.value().trim(),
        VAPID_PRIVATE_KEY.value().trim()
    );
}

// Invia il payload a una lista di doc pushSubscriptions.
// Ritorna { sent, dead }: le subscription scadute vengono eliminate.
async function inviaPushASubs(subs, payload) {
    const body = JSON.stringify(payload);
    let sent = 0, dead = 0;
    await Promise.all(subs.map(async s => {
        try {
            await webpush.sendNotification(s.subscription, body);
            sent++;
        } catch (e) {
            if (e.statusCode === 404 || e.statusCode === 410) {
                dead++;
                await db.collection('pushSubscriptions').doc(s.id).delete().catch(() => {});
            } else {
                console.warn('[push] invio fallito', s.email, e.statusCode || e.message);
            }
        }
    }));
    return { sent, dead };
}

// Carica le subscription per una lista di email (chunk da 30 per il limite 'in')
async function subsPerEmails(emails) {
    const subs = [];
    for (let i = 0; i < emails.length; i += 30) {
        const snap = await db.collection('pushSubscriptions')
            .where('email', 'in', emails.slice(i, i + 30)).get();
        snap.forEach(doc => subs.push({ id: doc.id, ...doc.data() }));
    }
    return subs;
}

// 21:00 — promemoria ai driver con turno ancora aperto oggi e nessun report
exports.pushPromemoriaReport = onSchedule(
    {
        schedule: '0 21 * * *',
        timeZone: 'Europe/Rome',
        region: 'europe-west1',
        secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY],
    },
    async () => {
        const oggi = giornoInRome(new Date());
        const mese = oggi.slice(0, 7);

        const turniSnap = await db.collection('turniDriver').where('data', '==', oggi).get();
        const conTurnoAperto = new Set();
        turniSnap.forEach(doc => {
            const t = doc.data();
            if (t.email && !t.oraFine) conTurnoAperto.add(t.email.toLowerCase());
        });
        if (conTurnoAperto.size === 0) { console.log('[push] promemoria: nessun turno aperto'); return; }

        // Report di oggi: filtro sul mese (indice esistente) + check giorno in memoria
        const repSnap = await db.collection('reportDriver').where('mese', '==', mese).get();
        const conReport = new Set();
        repSnap.forEach(doc => {
            const r = doc.data();
            const dt = r.data && typeof r.data.toDate === 'function' ? r.data.toDate() : null;
            if (dt && giornoInRome(dt) === oggi && r.driverEmail) conReport.add(r.driverEmail.toLowerCase());
        });

        const daAvvisare = [...conTurnoAperto].filter(em => !conReport.has(em));
        if (daAvvisare.length === 0) { console.log('[push] promemoria: tutti hanno già il report'); return; }

        initWebpush();
        const subs = await subsPerEmails(daAvvisare);
        const r = await inviaPushASubs(subs, {
            title: 'Last Mile Driver',
            body: 'Ricordati di registrare le consegne di oggi 📦',
            url: './',
        });
        console.log(`[push] promemoria: ${daAvvisare.length} driver, ${subs.length} device, sent=${r.sent} dead=${r.dead}`);
    }
);

// 19:30 lun-sab — stimolo quotidiano: consegne segnate oggi e posizione nella classifica
// della propria provincia, a tutti i driver con l'app registrata alle notifiche.
async function eseguiStimoloClassifica(dryRun) {
    const now = new Date();
    const oggi = giornoInRome(now);
    const mese = oggi.slice(0, 7);
    if (mese < LB.REGOLE.attivaDal) return { skipped: 'classifica non ancora attiva' };

    const subsSnap = await db.collection('pushSubscriptions').get();
    const subsPerEmail = {};
    subsSnap.forEach(doc => {
        const s = { id: doc.id, ...doc.data() };
        const em = (s.email || '').toLowerCase();
        if (em) (subsPerEmail[em] = subsPerEmail[em] || []).push(s);
    });
    const emails = Object.keys(subsPerEmail);
    if (emails.length === 0) return { sent: 0, motivo: 'nessuna subscription' };

    const anagPerEmail = {};
    (await db.collection('driverAnagrafica').get()).forEach(doc => {
        const a = doc.data();
        if (a.email) anagPerEmail[a.email.toLowerCase()] = a;
    });

    const lbDoc = await db.collection('leaderboardFull').doc(mese).get();
    const province = (lbDoc.exists && lbDoc.data().province) || {};
    const entryPerEmail = {};
    Object.keys(province).forEach(p => {
        (province[p].drivers || []).forEach(d => { if (d.email) entryPerEmail[d.email.toLowerCase()] = d; });
    });

    // Consegne segnate oggi per driver
    const consegneOggi = {};
    (await db.collection('reportDriver').where('mese', '==', mese).get()).forEach(doc => {
        const r = doc.data();
        const dt = r.data && typeof r.data.toDate === 'function' ? r.data.toDate() : null;
        if (!dt || giornoInRome(dt) !== oggi || !r.driverEmail) return;
        const em = r.driverEmail.toLowerCase();
        consegneOggi[em] = (consegneOggi[em] || 0) + (r.numConsegne || 0);
    });

    const giorno = Number(oggi.slice(8, 10));
    const giorniRestanti = LB.giorniNelMese(mese) - giorno;
    const seed = Math.floor(now.getTime() / 86400000);
    const messaggi = [];
    for (const em of emails) {
        const a = anagPerEmail[em];
        if (a && a.attivo === false) continue;
        const prov = a && a.citta ? String(a.citta).toUpperCase().trim() : '';
        const c = LB.PROVINCE_PREMI.includes(prov) ? province[prov] : null;
        const entry = c ? entryPerEmail[em] || null : null;
        const importi = (c && c.importi) || [];
        const terzo = c && importi.length ? (c.drivers || []).find(d => d.posizione === importi.length) : null;
        const body = LB.messaggioStimolo({
            consegneOggi: consegneOggi[em] || 0,
            classifica: c ? { nome: c.nome, importi, montepremi: c.montepremi, nDriver: c.nDriver } : null,
            entry,
            terzoScore: terzo ? terzo.score : null,
            giorniRestanti,
        }, seed);
        messaggi.push({ email: em, subs: subsPerEmail[em], body });
    }
    if (dryRun) return { mese, oggi, messaggi: messaggi.map(m => ({ email: m.email, device: m.subs.length, body: m.body })) };

    initWebpush();
    let sent = 0, dead = 0;
    for (const m of messaggi) {
        const r = await inviaPushASubs(m.subs, { title: 'Last Mile Driver · Classifica', body: m.body, url: './' });
        sent += r.sent; dead += r.dead;
    }
    console.log(`[push] stimolo classifica ${oggi}: ${messaggi.length} driver, sent=${sent} dead=${dead}`);
    return { sent, dead, driver: messaggi.length };
}

exports.pushStimoloClassifica = onSchedule(
    {
        schedule: '30 19 * * 1-6',
        timeZone: 'Europe/Rome',
        region: 'europe-west1',
        secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY],
    },
    async () => { await eseguiStimoloClassifica(false); }
);

// Uso da CLI (anteprima dei testi senza inviare): non è una Cloud Function, il deploy la ignora
exports.cliStimoloClassifica = async () => eseguiStimoloClassifica(true);

// Ritorno creato dall'app driver → costoFattura e costoDriver li scrive il server
// (ritorni-core.js): l'app non li manda più e quelli di un'app vecchia ancora
// aperta vengono sovrascritti. L'update non tocca `stato`, quindi
// pushEsitoRitorno qui sotto non notifica nulla.
const Ritorni = require('./ritorni-core.js');

exports.ritornoCostiServer = onDocumentCreated(
    { document: 'ritorni/{id}', region: 'europe-west1' },
    async (event) => {
        const r = event.data && event.data.data();
        if (!r || r.fonte !== 'driver_app') return;
        const email = String(r.driverEmail || '').toLowerCase();
        const a = email ? await db.collection('driverAnagrafica').where('email', '==', email).limit(1).get() : null;
        const costi = Ritorni.costiRitorno(r, a && !a.empty ? a.docs[0].data() : null);
        try {
            await event.data.ref.update(costi);
        } catch (e) {
            // Ritorno cancellato dal driver subito dopo la creazione: niente da aggiornare
            if (e.code !== 5) throw e;
        }
    }
);

// Cambio stato ritorno (accettato/rifiutato) → notifica al driver
exports.pushEsitoRitorno = onDocumentUpdated(
    {
        document: 'ritorni/{id}',
        region: 'europe-west1',
        secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY],
    },
    async (event) => {
        const before = event.data.before.data();
        const after = event.data.after.data();
        if (before.stato === after.stato) return;
        if (after.stato !== 'accettato' && after.stato !== 'rifiutato') return;
        const email = (after.driverEmail || '').toLowerCase();
        if (!email) return;

        const esito = after.stato === 'accettato' ? 'accettato ✓' : 'rifiutato ✕';
        initWebpush();
        const subs = await subsPerEmails([email]);
        const r = await inviaPushASubs(subs, {
            title: 'Last Mile Driver',
            body: `Il tuo ritorno per ${after.cliente || 'il cliente'} è stato ${esito}`,
            url: './',
        });
        console.log(`[push] esito ritorno ${event.params.id} → ${email}: sent=${r.sent}`);
    }
);

// Segnalazione risolta → notifica al driver
exports.pushEsitoSegnalazione = onDocumentUpdated(
    {
        document: 'segnalazioni/{id}',
        region: 'europe-west1',
        secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY],
    },
    async (event) => {
        const before = event.data.before.data();
        const after = event.data.after.data();
        if (before.stato === after.stato || after.stato !== 'risolta') return;
        const email = (after.driverEmail || '').toLowerCase();
        if (!email) return;

        initWebpush();
        const subs = await subsPerEmails([email]);
        const r = await inviaPushASubs(subs, {
            title: 'Last Mile Driver',
            body: `La tua segnalazione «${after.tipoLabel || after.tipo || ''}» è stata risolta ✓`,
            url: './',
        });
        console.log(`[push] esito segnalazione ${event.params.id} → ${email}: sent=${r.sent}`);
    }
);

// Ultimo giorno del mese, 18:00 — podio ai top 3 della classifica.
// Cron senza supporto 'L': gira il 28-31 e scatta solo se domani è il giorno 1.
exports.pushPodioMensile = onSchedule(
    {
        schedule: '0 18 28-31 * *',
        timeZone: 'Europe/Rome',
        region: 'europe-west1',
        secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY],
    },
    async () => {
        const now = new Date();
        const domani = meseInRome(new Date(now.getTime() + 24 * 60 * 60 * 1000));
        if (domani.day !== 1) return; // non è l'ultimo giorno del mese

        const mese = meseInRome(now).mese;
        const doc = await db.collection('leaderboardFull').doc(mese).get();
        if (!doc.exists) { console.log(`[push] podio: leaderboardFull/${mese} assente`); return; }
        // Vincitori per provincia (premi già assegnati saltando i non premiabili)
        const province = doc.data().province || {};
        const vincitori = [];
        Object.keys(province).forEach(p => {
            const c = province[p];
            (c.premi || []).forEach((x, i) => vincitori.push({ ...x, nome: c.nome, medaglia: ['🥇', '🥈', '🥉'][i] || '🏅' }));
        });
        if (vincitori.length === 0) return;

        initWebpush();
        for (const v of vincitori) {
            const cognome = (v.driver || '').toUpperCase().trim();
            if (!cognome) continue;
            // Match per cognome: pushSubscriptions.driver è il cognome uppercase
            const snap = await db.collection('pushSubscriptions').where('driver', '==', cognome).get();
            const subs = [];
            snap.forEach(d => subs.push({ id: d.id, ...d.data() }));
            if (subs.length === 0) continue;
            const r = await inviaPushASubs(subs, {
                title: 'Last Mile Driver',
                body: `${v.medaglia} Sei sul podio di ${v.nome}! Hai chiuso il mese ${v.posizione}° in classifica: premio €${v.importo} (buono Q8 o Amazon, scegli tu) 🏆`,
                url: './',
            });
            console.log(`[push] podio ${mese} ${v.nome}: ${cognome} ${v.posizione}° €${v.importo} sent=${r.sent}`);
        }
    }
);


// ═══════════════════════════════════════════════════════════════════
// CONTROLLI AUTOMATICI GIORNALIERI — sentinella dati, ore 8:30.
// Fonte: rapporti dell'app driver (reportDriver) e anagrafica.
// Verifica la giornata di ieri e manda email SOLO se trova anomalie:
//   1. filiali mute (attive nei 7gg precedenti ma 0 rapporti ieri)
//   2. lunedì: patenti scadute/mancanti/non verificate, driver senza rapporti da >3 gg
// ═══════════════════════════════════════════════════════════════════
exports.controlliAutomatici = onSchedule(
    {
        schedule: '30 8 * * *',
        timeZone: 'Europe/Rome',
        region: 'europe-west1',
        secrets: [RESEND_API_KEY],
        timeoutSeconds: 300,
        memory: '512MiB',
    },
    async () => {
        const db = admin.firestore();
        const fmt = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(d);
        const oggi = fmt(new Date());
        const ieri = fmt(new Date(Date.now() - 86400000));
        const ieriDom = new Date(Date.now() - 86400000).getUTCDay() === 0;
        const mese = ieri.slice(0, 7);
        const dayOf = (v) => { const d = v && v.toDate ? v.toDate() : new Date(v); return isNaN(d) ? null : fmt(d); };
        const norm = (s) => String(s || '').toUpperCase().replace(/['\u2019` ]/g, '').trim();

        const [repSnap, anagSnap] = await Promise.all([
            db.collection('reportDriver').where('mese', '==', mese).get(),
            db.collection('driverAnagrafica').get(),
        ]);

        // Patenti: scadute e mancanti bloccano l'app driver; qui si avvisa
        // l'ufficio. Solo il lunedì per non ripetere ogni giorno le stesse
        // righe finché il driver non aggiorna.
        const lunedi = new Date().getUTCDay() === 1;
        const patScadute = [], patInScadenza = [], patMancanti = [], patRespinte = [], patNonVerificate = [];
        const giorniA = (ymd) => Math.round((new Date(ymd + 'T12:00:00Z') - new Date(oggi + 'T12:00:00Z')) / 86400000);
        const attivi = new Set();
        anagSnap.forEach((d) => {
            const x = d.data();
            if (x.attivo === false || !x.cognome) return;
            if (x.email) attivi.add(x.email.toLowerCase());
            const nome = x.cognome + ' ' + (x.nome || '');
            const pv = x.patenteVerifica || null;
            if (pv && pv.stato === 'respinta') patRespinte.push(nome + ' (' + String(pv.motivo || '').slice(0, 70) + ')');
            else if (!pv || pv.stato !== 'verificata') patNonVerificate.push(nome);
            if (!x.numeroPatente || !/^\d{4}-\d{2}-\d{2}$/.test(x.scadenzaPatente || '')) patMancanti.push(nome);
            else {
                const g = giorniA(x.scadenzaPatente);
                if (g < 0) patScadute.push(nome + ' (' + x.scadenzaPatente + ')');
                else if (g <= 30) patInScadenza.push(nome + ' (' + x.scadenzaPatente + ', ' + g + ' gg)');
            }
        });

        // Rapporti app driver: filiali "mute" (attive nei 7 gg precedenti, zero ieri)
        // e driver attivi senza alcun rapporto da più di 3 giorni.
        const filialeIeri = {}, filialePrima = {}, ultimoReport = {};
        const da7 = fmt(new Date(Date.now() - 8 * 86400000));
        repSnap.forEach((d) => {
            const r = d.data();
            const day = dayOf(r.data);
            if (!day) return;
            const fil = String(r.filiale || '?') + (r.filialeNome ? ' ' + r.filialeNome : '');
            const n = r.numConsegne || 0;
            if (day === ieri) filialeIeri[fil] = (filialeIeri[fil] || 0) + n;
            else if (day < ieri && day >= da7) filialePrima[fil] = (filialePrima[fil] || 0) + n;
            const e = (r.driverEmail || '').toLowerCase();
            if (e && day > (ultimoReport[e] || '')) ultimoReport[e] = day;
        });

        const anomalie = [];
        if (lunedi) {
            if (patScadute.length) anomalie.push('🔴 <b>Patente scaduta</b> (driver bloccato nell\'app finché non dichiara il rinnovo): ' + patScadute.join(', '));
            if (patInScadenza.length) anomalie.push('🟡 <b>Patente in scadenza</b> (entro 30 gg): ' + patInScadenza.join(', '));
            if (patMancanti.length) anomalie.push('⚪ <b>Patente non inserita</b> nell\'app (driver bloccato al prossimo accesso): ' + patMancanti.join(', '));
            if (patRespinte.length) anomalie.push('🟠 <b>Patente respinta dalla verifica AI</b> (foto non valide o dati non coerenti — da controllare in Anagrafica): ' + patRespinte.join('; '));
            if (patNonVerificate.length) anomalie.push('⚪ <b>Patente non ancora verificata con foto</b>: ' + patNonVerificate.join(', '));
        }
        if (!ieriDom) {
            Object.keys(filialePrima).forEach((fil) => {
                if (filialePrima[fil] >= 10 && !filialeIeri[fil]) anomalie.push('🟠 <b>Filiale ' + fil + ' muta</b>: ' + filialePrima[fil] + ' consegne nei 7gg precedenti, zero rapporti ieri.');
            });
        }
        const limite = fmt(new Date(Date.now() - 4 * 86400000));
        const senzaReport = [];
        anagSnap.forEach((d) => {
            const x = d.data();
            if (x.attivo === false || !x.email) return;
            const e = x.email.toLowerCase();
            if (!ultimoReport[e] || ultimoReport[e] < limite) senzaReport.push(x.cognome + ' ' + (x.nome || '') + (ultimoReport[e] ? ' (ultimo ' + ultimoReport[e].split('-').reverse().join('/') + ')' : ' (nessuno nel mese)'));
        });
        if (senzaReport.length && lunedi) anomalie.push('🟡 <b>App non usata da più di 3 giorni</b>: ' + senzaReport.join(', '));

        if (anomalie.length === 0) { console.log('[controlliAutomatici] ' + ieri + ': tutto ok'); return; }

        const html = '<div style="font-family:sans-serif;max-width:560px"><h2 style="color:#0f1d3d">Controlli automatici — ' + ieri + '</h2><ul style="line-height:1.9">' +
            anomalie.map((a) => '<li>' + a + '</li>').join('') +
            '</ul><p style="color:#64748b;font-size:13px">Report generato automaticamente ogni mattina alle 8:30 — solo quando ci sono anomalie. Dettagli su <a href="https://dashboard.last-mile.it">dashboard.last-mile.it</a></p></div>';

        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY.value(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                from: 'Last Mile <noreply@last-mile.it>',
                to: ['guido@last-mile.it', 'risorse.umane@last-mile.it'],
                subject: '⚠️ Controlli Last Mile ' + ieri + ': ' + anomalie.length + ' anomalie',
                html,
            }),
        });
        if (!res.ok) throw new Error('Resend: ' + res.status + ' ' + (await res.text()).slice(0, 200));
        console.log('[controlliAutomatici] ' + ieri + ': ' + anomalie.length + ' anomalie, email inviata');
    }
);


// ═══════════════════════════════════════════════════════════════════
// STATO DRIVER → AUTH — il toggle Disattiva in anagrafica blocca DAVVERO
// l'app: alla modifica di `attivo` l'utente Firebase Auth viene
// disabilitato/riabilitato (il login smette di funzionare subito).
// ═══════════════════════════════════════════════════════════════════
exports.syncStatoDriver = onDocumentUpdated(
    { document: 'driverAnagrafica/{id}', region: 'europe-west1' },
    async (event) => {
        const prima = event.data.before.data();
        const dopo = event.data.after.data();
        if (prima.attivo === dopo.attivo) return;
        const email = (dopo.email || '').toLowerCase().trim();
        if (!email) return;
        try {
            const user = await admin.auth().getUserByEmail(email);
            const disabled = dopo.attivo === false;
            if (user.disabled !== disabled) {
                await admin.auth().updateUser(user.uid, { disabled });
                console.log('[syncStatoDriver] ' + email + ' → ' + (disabled ? 'DISABILITATO' : 'riabilitato'));
            }
        } catch (e) {
            if (e.code === 'auth/user-not-found') { console.log('[syncStatoDriver] ' + email + ': nessun utente Auth'); return; }
            throw e;
        }
    }
);

// ═══════════════════════════════════════════════════════════════════
// PULIZIA ANAGRAFICA — ogni notte: i driver disattivati da oltre 90
// giorni vengono ARCHIVIATI in driverArchivio (non eliminati: il cognome
// e gli alias servono per l'attribuzione storica delle consegne) e
// l'utente Auth viene rimosso. Email di riepilogo a HR.
// ═══════════════════════════════════════════════════════════════════
exports.pulisciAnagrafica = onSchedule(
    { schedule: '15 7 * * *', timeZone: 'Europe/Rome', region: 'europe-west1', secrets: [RESEND_API_KEY] },
    async () => {
        const db = admin.firestore();
        const soglia = new Date(Date.now() - 90 * 86400000);
        const snap = await db.collection('driverAnagrafica').where('attivo', '==', false).get();
        const archiviati = [];
        for (const doc of snap.docs) {
            const x = doc.data();
            const dis = x.disattivatoIl && x.disattivatoIl.toDate ? x.disattivatoIl.toDate() : null;
            if (!dis || dis > soglia) continue;
            await db.collection('driverArchivio').doc(doc.id).set(Object.assign({}, x, {
                archiviatoIl: admin.firestore.FieldValue.serverTimestamp(),
            }));
            await doc.ref.delete();
            if (x.email) {
                try { const u = await admin.auth().getUserByEmail(x.email.toLowerCase()); await admin.auth().deleteUser(u.uid); }
                catch (e) { if (e.code !== 'auth/user-not-found') console.warn('[pulisciAnagrafica] auth:', e.message); }
            }
            archiviati.push((x.cognome || doc.id) + ' ' + (x.nome || ''));
        }
        if (archiviati.length === 0) { console.log('[pulisciAnagrafica] niente da archiviare'); return; }
        console.log('[pulisciAnagrafica] archiviati:', archiviati.join(', '));
        const html = '<div style="font-family:sans-serif"><h3>Anagrafica driver — archiviazione automatica</h3>' +
            '<p>Driver disattivati da oltre 90 giorni, spostati in archivio (accesso app rimosso, storico consegne conservato):</p>' +
            '<ul>' + archiviati.map((n) => '<li>' + n + '</li>').join('') + '</ul></div>';
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY.value(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                from: 'Last Mile <noreply@last-mile.it>',
                to: ['guido@last-mile.it', 'risorse.umane@last-mile.it'],
                subject: 'Anagrafica: ' + archiviati.length + ' driver archiviati automaticamente',
                html,
            }),
        });
        if (!res.ok) console.warn('[pulisciAnagrafica] email:', res.status);
    }
);

// ═══════════════════════════════════════════════════════════════════
// FATTURAZIONE ELETTRONICA — Fatture in Cloud (API v2)
// Secrets: FIC_TOKEN (token manuale FIC), FIC_COMPANY_ID.
// Logica in fic-handlers.js (testabile); qui solo auth/CORS/wiring.
// Chi può approvare/inviare: superadmin hardcoded + mansione 'amministratore'.
// ═══════════════════════════════════════════════════════════════════
const FIC_TOKEN = defineSecret('FIC_TOKEN');
const FIC_COMPANY_ID = defineSecret('FIC_COMPANY_ID');
const { createFicClient } = require('./fic-client.js');
const { createHandlers, HttpError: FicHttpError } = require('./fic-handlers.js');

const FIC_SUPERADMIN_EMAILS = ['amministrazione@avrlogisticarl.com', 'guido@last-mile.it'];
async function canFatturare(callerEmail) {
    if (FIC_SUPERADMIN_EMAILS.includes(callerEmail)) return true;
    try {
        const doc = await db.collection('utenti').doc(callerEmail).get();
        if (!doc.exists) return false;
        const d = doc.data();
        return d.mansione === 'amministratore' && d.attivo !== false;
    } catch (e) {
        console.error('[canFatturare] lookup error:', e.message);
        return false;
    }
}

function ficEndpoint(nome, azione) {
    return onRequest(
        { secrets: [FIC_TOKEN, FIC_COMPANY_ID], region: 'europe-west1', cors: ALLOWED_ORIGINS, timeoutSeconds: 120 },
        async (req, res) => {
            const origin = req.headers.origin || '';
            res.set('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
            res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
            res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
            if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
            if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

            const authHeader = req.headers.authorization || '';
            const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
            if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
            let caller;
            try {
                const decoded = await admin.auth().verifyIdToken(idToken);
                caller = { uid: decoded.uid, email: (decoded.email || '').toLowerCase() };
            } catch (e) { res.status(401).json({ error: 'Sessione non valida, rifai il login' }); return; }
            if (!(await canFatturare(caller.email))) { res.status(403).json({ error: 'Solo superadmin e amministratori possono gestire la fatturazione elettronica' }); return; }
            if (!checkRateLimit('fic:' + caller.email)) { res.status(429).json({ error: 'Troppe richieste, attendi un minuto' }); return; }

            const handlers = createHandlers({
                db,
                getFic: async () => createFicClient({ token: FIC_TOKEN.value(), companyId: FIC_COMPANY_ID.value() }),
            });
            try {
                const out = await handlers[azione](req.body || {}, caller);
                // Log audit minimale: mai token, mai anagrafiche
                console.log('[' + nome + ']', caller.uid, req.body && req.body.mese, out && out.stato);
                res.status(200).json(out);
            } catch (e) {
                const status = e instanceof FicHttpError ? e.status : 500;
                if (status >= 500) console.error('[' + nome + '] ' + (e.message || e));
                res.status(status).json({ error: e.message || 'Errore interno', dettagli: e.extra || null });
            }
        }
    );
}

exports.ficCreaFattura = ficEndpoint('ficCreaFattura', 'creaFattura');
exports.ficInviaSdi = ficEndpoint('ficInviaSdi', 'inviaSdi');
exports.ficStato = ficEndpoint('ficStato', 'stato');
exports.ficProssimoNumero = ficEndpoint('ficProssimoNumero', 'prossimoNumero');

// ═══════════════════════════════════════════════════════════════════
// SYNC FATTURE FIC → fattureMese/{YYYY-MM} (Report Finanziario)
// Ricavi = fatture emesse ai clienti Last Mile/Arena (config/fic.cliente.ficClientId +
// config/fic.clientiAvr), costi = fatture ricevute. Il mese è quello di
// COMPETENZA (fic-sync-core.js), non la data. Override manuali in
// fattureOverride/{emessa_<id>|ricevuta_<id>}, default fornitore in
// fornitori/{entityId}. Si ricostruisce tutto da FIC_SYNC_DA a ogni giro:
// poche centinaia di documenti, così gli override valgono anche a ritroso.
// ═══════════════════════════════════════════════════════════════════
const FicSync = require('./fic-sync-core.js');
const FIC_SYNC_DA = '2026-07'; // primo mese fatturato tramite Fatture in Cloud

async function ficListaTutta(fic, path, q) {
    const out = [];
    for (let page = 1; page <= 50; page++) {
        const r = await fic.request('GET', path + '&fieldset=detailed&per_page=100&page=' + page + '&q=' + encodeURIComponent(q));
        (r && r.data || []).forEach((d) => out.push(d));
        if (!r || !r.last_page || page >= r.last_page) break;
    }
    return out;
}

// Fatture ricevute non ancora registrate su FIC dei soli fornitori in elenco
// (fic-sync-core.js): la competenza si legge dalle righe dell'XML.
async function ficDaRegistrare(fic, c, elenco, fornitori, overrides, daData) {
    const perNome = {};
    Object.keys(fornitori).forEach((id) => { perNome[FicSync.nomeChiave(fornitori[id].nome)] = { ...fornitori[id], id: Number(id) }; });
    const out = [];
    for (let page = 1; page <= 20; page++) {
        const r = await fic.request('GET', c + '/received_documents/pending?fieldset=detailed&per_page=100&page=' + page);
        for (const d of (r && r.data) || []) {
            if (d.document_type !== 'expense' || !FicSync.daRegistrareAmmessa(d, elenco)) continue;
            if (String(d.emission_date || d.date || '').slice(0, 10) < daData) continue;
            let righe = [];
            try {
                const x = d.attachment_url ? await fetch(d.attachment_url) : null;
                if (x && x.ok) righe = FicSync.testoDaXml(Buffer.from(await x.arrayBuffer()).toString('utf8'));
            } catch (e) { console.warn('[ficSync] xml da registrare', d.id, e.message || e); }
            out.push(FicSync.normalizzaDaRegistrare(d, righe, perNome[FicSync.nomeChiave(d.supplier_name)], overrides['ricevuta_P' + d.id]));
        }
        if (!r || !r.last_page || page >= r.last_page) break;
    }
    return out;
}

async function eseguiFicSync() {
    const fic = createFicClient({ token: FIC_TOKEN.value(), companyId: FIC_COMPANY_ID.value() });
    const cfg = (await db.collection('config').doc('fic').get()).data() || {};
    const clientiAvr = new Set([cfg.cliente && cfg.cliente.ficClientId].concat(cfg.clientiAvr || []).filter(Boolean).map(Number));
    const overrides = {};
    (await db.collection('fattureOverride').get()).forEach((d) => { overrides[d.id] = d.data(); });
    const fornitori = {};
    (await db.collection('fornitori').get()).forEach((d) => { fornitori[d.id] = d.data(); });
    const c = '/c/' + encodeURIComponent(fic.companyId);
    const daData = FIC_SYNC_DA + '-01';

    const emesseRaw = await ficListaTutta(fic, c + '/issued_documents?type=invoice', "date >= '" + daData + "'");
    const emesse = emesseRaw
        .filter((d) => d.entity && clientiAvr.has(Number(d.entity.id)))
        .map((d) => FicSync.normalizzaEmessa(d, overrides['emessa_' + d.id]));
    const avvisi = [];
    try {
        // Permesso FIC separato ("Note di credito"): se manca si va avanti senza
        const noteCredito = await ficListaTutta(fic, c + '/issued_documents?type=credit_note', "date >= '" + daData + "'");
        noteCredito.filter((d) => d.entity && clientiAvr.has(Number(d.entity.id))).forEach((d) => {
            const n = FicSync.normalizzaEmessa(d, overrides['emessa_' + d.id]);
            n.imponibile = -n.imponibile; n.iva = -n.iva; n.lordo = -n.lordo; n.descrizione = 'NOTA DI CREDITO — ' + n.descrizione;
            emesse.push(n);
        });
    } catch (e) {
        avvisi.push('Note di credito emesse non lette (permesso token): ' + (e.message || e));
        console.warn('[ficSync] note di credito:', e.message || e);
    }

    let ricevute = [], ricevuteDisponibili = true, ricevuteErrore = null;
    try {
        const spese = await ficListaTutta(fic, c + '/received_documents?type=expense', "date >= '" + daData + "'");
        ricevute = spese.map((d) => FicSync.normalizzaRicevuta(d, fornitori[String(d.entity && d.entity.id)], overrides['ricevuta_' + d.id]));
        try {
            const ncPassive = await ficListaTutta(fic, c + '/received_documents?type=passive_credit_note', "date >= '" + daData + "'");
            ncPassive.forEach((d) => {
                const n = FicSync.normalizzaRicevuta(d, fornitori[String(d.entity && d.entity.id)], overrides['ricevuta_' + d.id]);
                n.imponibile = -n.imponibile; n.iva = -n.iva; n.lordo = -n.lordo; n.descrizione = 'NOTA DI CREDITO — ' + n.descrizione;
                ricevute.push(n);
            });
        } catch (e) { avvisi.push('Note di credito ricevute non lette (permesso token): ' + (e.message || e)); }
        try {
            const daReg = await ficDaRegistrare(fic, c, cfg.fornitoriDaRegistrare, fornitori, overrides, daData);
            daReg.forEach((r) => ricevute.push(r));
        } catch (e) { avvisi.push('Fatture da registrare non lette: ' + (e.message || e)); }
    } catch (e) {
        // Token senza permesso "documenti ricevuti": i ricavi si aggiornano lo stesso
        ricevuteDisponibili = false;
        ricevuteErrore = e.message || String(e);
        console.warn('[ficSync] ricevute non disponibili:', ricevuteErrore);
    }

    const gruppi = FicSync.raggruppaPerMese(emesse, ricevute);
    const adesso = new Date().toISOString();
    const mesiScritti = [];
    // Tutti i mesi da FIC_SYNC_DA al corrente (+1 per competenze future), anche vuoti: così
    // un mese svuotato da un override non resta con dati vecchi.
    const corrente = giornoInRome(new Date()).slice(0, 7);
    for (let m = FIC_SYNC_DA; m <= FicSync.meseShift(corrente, 1); m = FicSync.meseShift(m, 1)) {
        const g = gruppi[m] || { mese: m, emesse: [], ricevute: [], totali: { ricaviImponibile: 0, ricaviIva: 0, ricaviLordo: 0, costiImponibile: 0, costiIva: 0, costiLordo: 0, costiPerVoce: {}, nEmesse: 0, nRicevute: 0, nDaClassificare: 0 } };
        await db.collection('fattureMese').doc(m).set({ ...g, mese: m, aggiornatoIl: adesso, ricevuteDisponibili, ricevuteErrore, avvisi });
        mesiScritti.push(m);
    }
    // Mesi con competenza fuori finestra (override strani): scritti comunque
    for (const m of Object.keys(gruppi)) {
        if (mesiScritti.includes(m)) continue;
        await db.collection('fattureMese').doc(m).set({ ...gruppi[m], aggiornatoIl: adesso, ricevuteDisponibili, ricevuteErrore, avvisi });
        mesiScritti.push(m);
    }
    const riep = { emesse: emesse.length, ricevute: ricevute.length, ricevuteDisponibili, ricevuteErrore, avvisi, mesi: mesiScritti.length, aggiornatoIl: adesso };
    await db.collection('config').doc('ficSync').set(riep);
    return riep;
}

exports.ficSyncFatture = onRequest(
    { secrets: [FIC_TOKEN, FIC_COMPANY_ID], region: 'europe-west1', cors: ALLOWED_ORIGINS, timeoutSeconds: 300 },
    async (req, res) => {
        const origin = req.headers.origin || '';
        res.set('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
        let email = '';
        try { email = ((await admin.auth().verifyIdToken(idToken)).email || '').toLowerCase(); } catch (e) { res.status(401).json({ error: 'Sessione non valida, rifai il login' }); return; }
        if (!(await canFatturare(email))) { res.status(403).json({ error: 'Solo superadmin e amministratori' }); return; }
        if (!checkRateLimit('ficsync:' + email)) { res.status(429).json({ error: 'Troppe richieste, attendi un minuto' }); return; }
        try {
            const out = await eseguiFicSync();
            console.log('[ficSyncFatture]', email, JSON.stringify(out));
            res.json({ ok: true, ...out });
        } catch (e) {
            console.error('[ficSyncFatture]', e.message || e);
            res.status(500).json({ error: e.message || 'Errore sync Fatture in Cloud' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════════
// BUSTE PAGA — PDF caricati dal gestionale in Storage bustePaga/{mese}/…,
// letti da Claude (bustepaga-core.js), un doc bustePaga/{mese}_{dipendente}
// per cedolino, poi ricalcolo di costiMensili/{mese} (netti per categoria).
// body: { mese: 'YYYY-MM', files: ['bustePaga/2026-09/x.pdf', …] }
// files vuoto = solo ricalcolo (dopo una cancellazione dal gestionale).
// ═══════════════════════════════════════════════════════════════════
const BustePaga = require('./bustepaga-core.js');
const BUSTA_MAX_BYTES = 50 * 1024 * 1024;

async function ricalcolaCostiMese(mese, anagrafica, cfg) {
    const snap = await db.collection('bustePaga').where('mese', '==', mese).get();
    const buste = [];
    // Riclassifica ogni cedolino con la config corrente (es. nuovo nome in washhub)
    for (const d of snap.docs) {
        const b = d.data();
        if (b.stato === 'ok' && anagrafica) {
            const cat = BustePaga.categoriaDipendente({ cognome: b.cognome, nome: b.nome, codice_fiscale: b.codiceFiscale }, anagrafica, cfg);
            if (cat.categoria !== b.categoria || (cat.citta || null) !== (b.citta || null)) {
                Object.assign(b, { categoria: cat.categoria, driverId: cat.driverId, driverEmail: cat.driverEmail, citta: cat.citta, avvisi: (b.avvisi || []).filter((a) => !/contato come ufficio/.test(a)) });
                await d.ref.update({ categoria: b.categoria, driverId: b.driverId, driverEmail: b.driverEmail, citta: b.citta, avvisi: b.avvisi });
            }
        }
        buste.push(b);
    }
    const t = BustePaga.ricalcolaCosti(buste);
    // stato del mese: 'bozza' finché resta almeno un cedolino caricato come bozza (script CLI), altrimenti 'definitivo'
    const nBozze = buste.filter((b) => b.bozza === true).length;
    const upd = { mese, compensiDriver: t.compensiDriver, nettoRizzuto: t.nettoRizzuto, nettoFaro: t.nettoFaro, hr: t.hr,
        bustePaga: { n: t.nBuste, nDriver: t.nDriver, nUfficio: t.nUfficio, nWashhub: t.nWashhub, washhubNetti: t.washhub, lordoTotale: t.lordoTotale, costoAziendaTotale: t.costoAziendaTotale, perCitta: t.perCitta,
            imponibileInps: t.imponibileInps, imponibileInpsWashhub: t.imponibileInpsWashhub, ritenuteDipendente: t.ritenuteDipendente, ritenuteDipendenteWashhub: t.ritenuteDipendenteWashhub, tfrMese: t.tfrMese, tfrMeseWashhub: t.tfrMeseWashhub,
            // quota dell'F24 (unico per Last Mile S.r.l.) attribuibile a Wash Hub, in proporzione all'imponibile INPS
            quotaWashhubF24: (t.imponibileInps + t.imponibileInpsWashhub) > 0 ? Math.round(t.imponibileInpsWashhub / (t.imponibileInps + t.imponibileInpsWashhub) * 10000) / 10000 : 0,
            stato: nBozze ? 'bozza' : 'definitivo', nBozze,
            aggiornatoIl: new Date().toISOString() } };
    // la nota del caricamento bozze (script CLI) decade quando il mese è definitivo
    if (!nBozze) upd.bustePaga.note = admin.firestore.FieldValue.delete();
    if (t.nBuste === 0) { upd.compensiDriver = admin.firestore.FieldValue.delete(); upd.nettoRizzuto = admin.firestore.FieldValue.delete(); upd.nettoFaro = admin.firestore.FieldValue.delete(); upd.hr = admin.firestore.FieldValue.delete(); }
    await db.collection('costiMensili').doc(mese).set(upd, { merge: true });
    return t;
}

// Motore comune (gestionale e posta): legge i PDF in Storage, scrive bustePaga/{id} e ricalcola il mese.
// bozza=true marca i cedolini come provvisori (mail "BOZZE …" del consulente).
async function elaboraBustePagaCore({ mese, files, email, bozza }) {
    const anagSnap = await db.collection('driverAnagrafica').get();
    const anagrafica = []; anagSnap.forEach((d) => anagrafica.push({ id: d.id, ...d.data() }));
    const cfgBp = (await db.collection('config').doc('bustePaga').get()).data() || {};
    const bucket = admin.storage().bucket();
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value().trim() });
    const modello = 'claude-opus-5-5';
    const esiti = [];
    const { PDFDocument } = require('pdf-lib');

    // Legge UNA pagina (un cedolino) con Claude
    async function leggiPagina(pdfB64) {
        const msg = await client.messages.parse({
            model: modello,
            max_tokens: 4096,
            system: BustePaga.SYSTEM_PROMPT,
            messages: [{
                role: 'user',
                content: [
                    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 } },
                    { type: 'text', text: 'Trascrivi i dati del cedolino nel formato richiesto. Il mese atteso dall\'ufficio è ' + mese + ': se il cedolino riporta un periodo diverso, indicalo comunque fedelmente. Se la pagina è solo una continuazione senza nome del lavoratore, imposta is_busta_paga=false.' },
                ],
            }],
            output_config: { effort: 'medium', format: { type: 'json_schema', schema: BustePaga.BUSTA_SCHEMA } },
        });
        if (msg.stop_reason === 'refusal') throw new Error('Lettura rifiutata dal modello');
        if (!msg.parsed_output) throw new Error('Risposta non interpretabile');
        return msg.parsed_output;
    }

    // Il consulente manda spesso un PDF unico con tutti i cedolini: una
    // pagina = un cedolino. Si spezza per pagina e si legge in parallelo (5 alla volta).
    async function paginePdf(buf) {
        const src = await PDFDocument.load(buf, { ignoreEncryption: true });
        const n = src.getPageCount();
        if (n <= 1) return [buf.toString('base64')];
        const out = [];
        for (let i = 0; i < Math.min(n, 150); i++) {
            const d = await PDFDocument.create();
            const [pg] = await d.copyPages(src, [i]);
            d.addPage(pg);
            out.push(Buffer.from(await d.save()).toString('base64'));
        }
        return out;
    }

    for (const path of files) {
        const nomeFile = path.split('/').pop();
        try {
            const file = bucket.file(path);
            const [exists] = await file.exists();
            if (!exists) { esiti.push({ file: path, stato: 'errore', messaggio: 'File non trovato' }); continue; }
            const [meta] = await file.getMetadata();
            if (Number(meta.size || 0) > BUSTA_MAX_BYTES) { esiti.push({ file: path, stato: 'errore', messaggio: 'PDF troppo grande (max 50 MB)' }); continue; }
            const [buf] = await file.download();
            const pagine = await paginePdf(buf);

            const letture = new Array(pagine.length);
            let idx = 0;
            await Promise.all(new Array(Math.min(5, pagine.length)).fill(0).map(async () => {
                while (idx < pagine.length) {
                    const i = idx++;
                    try { letture[i] = { ok: true, e: await leggiPagina(pagine[i]) }; }
                    catch (err) { letture[i] = { ok: false, err: err.message || String(err) }; }
                }
            }));

            // Unione per dipendente: se un cedolino occupa due pagine tengo la lettura col netto
            const perId = {};
            letture.forEach((l, i) => {
                const pag = pagine.length > 1 ? ' (pag. ' + (i + 1) + ')' : '';
                if (!l.ok) { esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + pag + ': ' + l.err }); return; }
                const e = l.e;
                if (!e.is_busta_paga) { if (pagine.length === 1) esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + ': non sembra un cedolino' + (e.note ? ' — ' + e.note : '') }); return; }
                if (!e.leggibile || (!e.cognome && !e.codice_fiscale)) { esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + pag + ': cedolino non leggibile' + (e.note ? ' — ' + e.note : '') }); return; }
                const id = BustePaga.idBusta(mese, e);
                if (!perId[id] || (e.netto_a_pagare > 0 && !(perId[id].netto_a_pagare > 0))) perId[id] = e;
            });

            for (const id of Object.keys(perId)) {
                const e = perId[id];
                const cat = BustePaga.categoriaDipendente(e, anagrafica, cfgBp);
                const avvisi = [];
                if (e.periodo && e.periodo !== mese) avvisi.push('Il cedolino è di ' + e.periodo + ', caricato su ' + mese);
                if (!(e.netto_a_pagare > 0)) avvisi.push('Netto a pagare non trovato');
                if (cat.categoria === 'ufficio') avvisi.push('Non è in anagrafica driver: contato come ufficio (HR)');
                if (e.note) avvisi.push(e.note);
                const doc = {
                    mese, periodoCedolino: e.periodo || null,
                    cognome: e.cognome || '', nome: e.nome || '', codiceFiscale: (e.codice_fiscale || '').toUpperCase(),
                    netto: Number(e.netto_a_pagare) || 0, lordo: Number(e.totale_competenze) || 0, costoAzienda: Number(e.costo_azienda) || 0,
                    imponibileInps: Number(e.imponibile_inps) || 0, contributiDipendente: Number(e.contributi_dipendente) || 0, irpefNetta: Number(e.irpef_netta) || 0, addizionali: Number(e.addizionali) || 0, tfrMese: Number(e.tfr_mese) || 0,
                    categoria: cat.categoria, driverId: cat.driverId, driverEmail: cat.driverEmail, citta: cat.citta,
                    file: path, stato: 'ok', avvisi, modello,
                    elaboratoIl: new Date().toISOString(), elaboratoDa: email,
                };
                if (bozza) doc.bozza = true;
                await db.collection('bustePaga').doc(id).set(doc);
                esiti.push({ file: path, stato: 'ok', id, dipendente: (e.cognome + ' ' + e.nome).trim(), netto: doc.netto, categoria: cat.categoria, avvisi });
            }
        } catch (err) {
            esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + ': ' + (err.message || err) });
            console.error('[elaboraBustePaga] ' + path + ': ' + (err.message || err));
        }
    }

    const totali = await ricalcolaCostiMese(mese, anagrafica, cfgBp);
    console.log('[elaboraBustePaga]', email, mese, files.length + ' file, ok=' + esiti.filter((x) => x.stato === 'ok').length, JSON.stringify(totali));
    return { ok: true, mese, esiti, totali };
}

exports.elaboraBustePaga = onRequest(
    { secrets: [ANTHROPIC_API_KEY], region: 'europe-west1', cors: ALLOWED_ORIGINS, timeoutSeconds: 540, memory: '2GiB' },
    async (req, res) => {
        const origin = req.headers.origin || '';
        res.set('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
        let email = '';
        try { email = ((await admin.auth().verifyIdToken(idToken)).email || '').toLowerCase(); } catch (e) { res.status(401).json({ error: 'Sessione non valida, rifai il login' }); return; }
        if (!(await canFatturare(email))) { res.status(403).json({ error: 'Solo superadmin e amministratori' }); return; }

        const body = req.body || {};
        const mese = String(body.mese || '');
        if (!/^\d{4}-\d{2}$/.test(mese)) { res.status(400).json({ error: 'Mese non valido' }); return; }
        const files = (Array.isArray(body.files) ? body.files : []).map(String).filter((p) => p.startsWith('bustePaga/' + mese + '/') && p.toLowerCase().endsWith('.pdf')).slice(0, 60);

        res.json(await elaboraBustePagaCore({ mese, files, email }));
    }
);

// ═══════════════════════════════════════════════════════════════════
// F24 — PDF delle deleghe (o quietanze) caricati dal gestionale in Storage
// f24/{mese}/…, letti da Claude (f24-core.js). Le deleghe del mese stanno in
// costiMensili/{mese}.f24Doc.moduli[] e il campo f24 = somma dei saldi: così
// il P&L usa l'F24 reale al posto del valore inserito a mano.
// body: { mese: 'YYYY-MM', files: ['f24/2026-09/x.pdf', …], rimuovi?: '<id delega>' }
// ═══════════════════════════════════════════════════════════════════
const F24 = require('./f24-core.js');
const F24_MAX_BYTES = 10 * 1024 * 1024;

// Motore comune (gestionale e posta): legge le deleghe, aggiorna costiMensili/{mese}.f24 e f24Doc.
async function elaboraF24Core({ mese, files, rimuovi, email }) {
    const ref = db.collection('costiMensili').doc(mese);
    const cur = (await ref.get()).data() || {};
    let moduli = (cur.f24Doc && Array.isArray(cur.f24Doc.moduli)) ? cur.f24Doc.moduli.slice() : [];
    if (rimuovi) moduli = moduli.filter((m) => m.id !== rimuovi);
    const esiti = [];

    if (files.length) {
        const bucket = admin.storage().bucket();
        const Anthropic = require('@anthropic-ai/sdk');
        const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value().trim() });
        const modello = 'claude-opus-5-5';
        for (const path of files) {
            const nomeFile = path.split('/').pop();
            try {
                const file = bucket.file(path);
                const [exists] = await file.exists();
                if (!exists) { esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + ': file non trovato' }); continue; }
                const [meta] = await file.getMetadata();
                if (Number(meta.size || 0) > F24_MAX_BYTES) { esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + ': PDF troppo grande (max 10 MB)' }); continue; }
                const [buf] = await file.download();
                const msg = await client.messages.parse({
                    model: modello,
                    max_tokens: 8192,
                    system: F24.SYSTEM_PROMPT,
                    messages: [{
                        role: 'user',
                        content: [
                            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buf.toString('base64') } },
                            { type: 'text', text: 'Trascrivi tutte le deleghe F24 presenti nel documento nel formato richiesto. L\'ufficio le sta imputando al mese di competenza ' + mese + ' (stipendi di quel mese): riporta comunque fedelmente i periodi di riferimento stampati.' },
                        ],
                    }],
                    output_config: { effort: 'medium', format: { type: 'json_schema', schema: F24.F24_SCHEMA } },
                });
                if (msg.stop_reason === 'refusal') throw new Error('lettura rifiutata dal modello');
                const e = msg.parsed_output;
                if (!e) throw new Error('risposta non interpretabile');
                if (!e.is_f24) { esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + ': non sembra un F24' + (e.note ? ' — ' + e.note : '') }); continue; }
                if (!e.leggibile || !(e.deleghe || []).length) { esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + ': F24 non leggibile' + (e.note ? ' — ' + e.note : '') }); continue; }
                e.deleghe.forEach((d, i) => {
                    const m = F24.moduloDaDelega(mese, d, i, path, { modello, elaboratoIl: new Date().toISOString(), elaboratoDa: email });
                    if (e.note && i === 0) m.avvisi.push(e.note);
                    moduli = moduli.filter((x) => x.id !== m.id);
                    moduli.push(m);
                    esiti.push({ file: path, stato: 'ok', id: m.id, saldo: m.saldo, dataVersamento: m.dataVersamento, avvisi: m.avvisi });
                });
            } catch (err) {
                esiti.push({ file: path, stato: 'errore', messaggio: nomeFile + ': ' + (err.message || err) });
                console.error('[elaboraF24] ' + path + ': ' + (err.message || err));
            }
        }
    }

    moduli.sort((a, b) => String(a.dataVersamento || '').localeCompare(String(b.dataVersamento || '')));
    // la quietanza di una delega già nel mese non è un secondo F24: un modulo solo, niente doppia somma
    const unione = F24.unisciQuietanze(moduli);
    moduli = unione.moduli;
    unione.uniti.forEach((u) => {
        esiti.filter((x) => x.stato === 'ok' && x.id === u.tolto).forEach((x) => { x.stato = 'duplicato'; x.unitoA = u.tenuto; x.messaggio = x.file.split('/').pop() + ': quietanza o copia di una delega già presente, non sommata'; });
        console.log('[elaboraF24] ' + mese + ': ' + u.tolto + ' unito a ' + u.tenuto);
    });
    const r = F24.riepilogoF24(moduli);
    const upd = { mese };
    if (r.n > 0) {
        upd.f24 = r.totale;
        upd.f24Doc = { n: r.n, totale: r.totale, perSezione: r.perSezione, moduli, aggiornatoIl: new Date().toISOString(), aggiornatoDa: email };
    } else {
        // nessuna delega rimasta: si torna al valore manuale/default
        upd.f24Doc = admin.firestore.FieldValue.delete();
        if (cur.f24Doc) upd.f24 = admin.firestore.FieldValue.delete();
    }
    await ref.set(upd, { merge: true });
    console.log('[elaboraF24]', email, mese, files.length + ' file, ok=' + esiti.filter((x) => x.stato === 'ok').length + (rimuovi ? ', rimosso ' + rimuovi : ''), JSON.stringify(r));
    return { ok: true, mese, esiti, riepilogo: r, moduli };
}

exports.elaboraF24 = onRequest(
    { secrets: [ANTHROPIC_API_KEY], region: 'europe-west1', cors: ALLOWED_ORIGINS, timeoutSeconds: 300, memory: '1GiB' },
    async (req, res) => {
        const origin = req.headers.origin || '';
        res.set('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
        let email = '';
        try { email = ((await admin.auth().verifyIdToken(idToken)).email || '').toLowerCase(); } catch (e) { res.status(401).json({ error: 'Sessione non valida, rifai il login' }); return; }
        if (!(await canFatturare(email))) { res.status(403).json({ error: 'Solo superadmin e amministratori' }); return; }

        const body = req.body || {};
        const mese = String(body.mese || '');
        if (!/^\d{4}-\d{2}$/.test(mese)) { res.status(400).json({ error: 'Mese non valido' }); return; }
        const files = (Array.isArray(body.files) ? body.files : []).map(String).filter((p) => p.startsWith('f24/' + mese + '/') && p.toLowerCase().endsWith('.pdf')).slice(0, 20);
        const rimuovi = typeof body.rimuovi === 'string' && body.rimuovi ? body.rimuovi : null;

        res.json(await elaboraF24Core({ mese, files, rimuovi, email }));
    }
);

// 03:30 — allineamento notturno (nuove fatture ricevute arrivano dallo SDI a qualsiasi ora)
exports.ficSyncNotturno = onSchedule(
    { schedule: '30 3 * * *', timeZone: 'Europe/Rome', region: 'europe-west1', secrets: [FIC_TOKEN, FIC_COMPANY_ID], timeoutSeconds: 300 },
    async () => { const out = await eseguiFicSync(); console.log('[ficSyncNotturno]', JSON.stringify(out)); }
);

// ═══════════════════════════════════════════════════════════════════
// POSTA AMMINISTRATIVA — buste paga e F24 dalle mail del consulente del lavoro
// (M&R Consulting) senza caricamenti a mano. Legge le caselle Workspace in
// config/posta.caselle (delega a livello di dominio keyless, gmail-dwd.js),
// prende le mail con PDF del mittente, ricava il MESE DI COMPETENZA dall'oggetto
// ("INVIO DOCUMENTI MESE LUGLIO 2026"), salva i PDF in Storage e li passa agli
// stessi motori del gestionale (elaboraBustePagaCore / elaboraF24Core). Gli F24
// letti vengono anche creati su Fatture in Cloud (Gestione F24) con il PDF.
// Idempotente: postaElaborata/{casella_messageId} e postaAllegati/{sha256}.
// Le buste di un mese già definitivo nel gestionale non vengono rilette.
// ═══════════════════════════════════════════════════════════════════
const Posta = require('./posta-core.js');
const Gmail = require('./gmail-dwd.js');
const POSTA_DEFAULT = { attivo: true, caselle: ['risorse.umane@last-mile.it', 'guido@last-mile.it'], mittenti: ['giovannirametta51@gmail.com'], dal: '2026-07-01', maxMessaggi: 300 };

async function eseguiPosta() {
    const cfg = Object.assign({}, POSTA_DEFAULT, (await db.collection('config').doc('posta').get()).data() || {});
    if (cfg.attivo === false) return { saltato: 'config/posta.attivo = false' };
    const bucket = admin.storage().bucket();
    const riepilogo = { messaggi: 0, nuovi: 0, allegati: 0, buste: [], f24: [], errori: [] };
    const q = Posta.queryGmail(cfg.mittenti, cfg.dal);
    for (const casella of cfg.caselle) {
        let gm, ids;
        try { gm = Gmail.creaGmail(casella, await Gmail.tokenGmail(casella)); ids = await gm.cercaMessaggi(q, cfg.maxMessaggi); }
        catch (e) { riepilogo.errori.push(casella + ': ' + e.message); console.error('[posta] ' + casella + ': ' + e.message); continue; }
        riepilogo.messaggi += ids.length;
        for (const id of ids.reverse()) { // dal più vecchio: le bozze prima delle definitive
            const ref = db.collection('postaElaborata').doc(casella.replace(/[^a-z0-9]/gi, '_') + '_' + id);
            if ((await ref.get()).exists) continue;
            riepilogo.nuovi++;
            let msg;
            try { msg = await gm.messaggio(id); } catch (e) { riepilogo.errori.push(id + ': ' + e.message); continue; }
            const oggetto = Posta.header(msg.payload, 'Subject');
            const mese = Posta.meseDaOggetto(oggetto);
            const bozza = Posta.isBozza(oggetto);
            const record = { casella, messageId: id, oggetto, da: Posta.header(msg.payload, 'From'), dataMail: Posta.header(msg.payload, 'Date'), mese, bozza, allegati: [], elaboratoIl: new Date().toISOString() };
            if (!Posta.pertinente(oggetto)) { record.stato = 'non_pertinente'; await ref.set(record); continue; } // UNILAV, assunzioni, malattie…
            const allegati = Posta.allegatiDaPayload(msg.payload).filter((a) => Posta.tipoAllegato(a.nome, a.mimeType, oggetto));
            if (!mese) { record.stato = 'mese_non_trovato'; await ref.set(record); riepilogo.errori.push('"' + oggetto + '": mese non riconosciuto nell\'oggetto'); continue; }
            if (!allegati.length) { record.stato = 'senza_pdf'; await ref.set(record); continue; }

            const perTipo = { buste: [], f24: [] };
            for (const a of allegati) {
                const tipo = Posta.tipoAllegato(a.nome, a.mimeType, oggetto);
                const esito = { nome: a.nome, tipo, size: a.size };
                try {
                    const buf = await gm.allegato(id, a.attachmentId);
                    const sha = crypto.createHash('sha256').update(buf).digest('hex');
                    esito.sha = sha;
                    const dup = await db.collection('postaAllegati').doc(sha).get();
                    if (dup.exists) { esito.stato = 'duplicato'; esito.file = dup.data().file; record.allegati.push(esito); continue; }
                    const path = (tipo === 'f24' ? 'f24/' : 'bustePaga/') + mese + '/posta_' + sha.slice(0, 8) + '_' + Posta.nomeFileSicuro(a.nome);
                    await bucket.file(path).save(buf, { contentType: 'application/pdf', resumable: false, metadata: { metadata: { origine: 'posta', casella, messageId: id } } });
                    await db.collection('postaAllegati').doc(sha).set({ file: path, tipo, mese, casella, messageId: id, nome: a.nome, salvatoIl: new Date().toISOString() });
                    esito.file = path; esito.stato = 'salvato';
                    perTipo[tipo].push(path);
                    riepilogo.allegati++;
                } catch (e) { esito.stato = 'errore'; esito.messaggio = e.message; riepilogo.errori.push(a.nome + ': ' + e.message); }
                record.allegati.push(esito);
            }

            const chi = 'posta:' + casella;
            if (perTipo.buste.length) {
                const cur = (await db.collection('costiMensili').doc(mese).get()).data() || {};
                const nGia = (cur.bustePaga && Number(cur.bustePaga.n)) || 0;
                // le bozze non toccano mai un mese che ha già cedolini; le definitive sovrascrivono le bozze, mai un mese definitivo
                if (bozza && nGia > 0) {
                    record.buste = { stato: 'saltato', motivo: 'bozze ignorate: ' + mese + ' ha già ' + nGia + ' cedolini' };
                } else if (!bozza && nGia > 0 && cur.bustePaga.stato === 'definitivo') {
                    record.buste = { stato: 'saltato', motivo: 'buste paga ' + mese + ' già caricate e definitive (' + nGia + ' cedolini)' };
                } else {
                    try {
                        const out = await elaboraBustePagaCore({ mese, files: perTipo.buste, email: chi, bozza });
                        record.buste = { stato: 'ok', ok: out.esiti.filter((x) => x.stato === 'ok').length, errori: out.esiti.filter((x) => x.stato !== 'ok').map((x) => x.messaggio).slice(0, 30), totali: out.totali };
                        riepilogo.buste.push(mese + (bozza ? ' (bozze)' : '') + ': ' + record.buste.ok + ' cedolini');
                    } catch (e) { record.buste = { stato: 'errore', messaggio: e.message }; riepilogo.errori.push('buste ' + mese + ': ' + e.message); }
                }
            }
            if (perTipo.f24.length) {
                try {
                    // la quietanza arriva in una mail del mese successivo ("QUIETANZA AGOSTO"): se la stessa
                    // delega (scadenza + saldo) è già su un mese vicino, qui si toglie e là si marca quietanzata
                    const vicini = [];
                    for (const mv of Posta.mesiVicini(mese, 2, 1)) {
                        const dv = (await db.collection('costiMensili').doc(mv).get()).data();
                        if (dv && dv.f24Doc && Array.isArray(dv.f24Doc.moduli)) dv.f24Doc.moduli.forEach((x) => vicini.push(Object.assign({ _mese: mv }, x)));
                    }
                    let out = await elaboraF24Core({ mese, files: perTipo.f24, rimuovi: null, email: chi });
                    for (const e of out.esiti.filter((x) => x.stato === 'ok')) {
                        const mio = out.moduli.find((x) => x.id === e.id);
                        const uguale = mio && Posta.trovaModuloUguale(vicini, mio);
                        if (!uguale) continue;
                        out = await elaboraF24Core({ mese, files: [], rimuovi: e.id, email: chi });
                        e.stato = 'duplicato'; e.messaggio = 'stessa delega già su ' + uguale._mese;
                        if (mio.quietanzato && !uguale.quietanzato) {
                            const refV = db.collection('costiMensili').doc(uguale._mese);
                            const dv = (await refV.get()).data() || {};
                            const mods = (dv.f24Doc && dv.f24Doc.moduli || []).map((x) => x.id === uguale.id ? Object.assign({}, x, { quietanzato: true, quietanzaFile: mio.file }) : x);
                            await refV.update({ 'f24Doc.moduli': mods });
                        }
                    }
                    const nuovi = out.esiti.filter((x) => x.stato === 'ok');
                    record.f24 = { stato: 'ok', esiti: out.esiti };
                    riepilogo.f24.push(mese + ': ' + (nuovi.map((x) => x.saldo).join(' + ') || 'nessuna delega') + (out.esiti.some((x) => x.stato !== 'ok') ? ' (con errori)' : ''));
                    if (nuovi.length) record.f24.fic = await allineaF24SuFic(mese, nuovi.map((x) => x.id));
                } catch (e) { record.f24 = { stato: 'errore', messaggio: e.message }; riepilogo.errori.push('F24 ' + mese + ': ' + e.message); }
            }
            record.stato = 'elaborato';
            await ref.set(record);
        }
    }
    // Deleghe degli ultimi mesi ancora senza F24 su FIC (errore precedente, o caricate dal gestionale): riprova
    for (const mv of [oggiMese()].concat(Posta.mesiVicini(oggiMese(), 3, 0))) {
        try {
            const dv = (await db.collection('costiMensili').doc(mv).get()).data();
            const daFare = ((dv && dv.f24Doc && dv.f24Doc.moduli) || []).filter((x) => !(x.fic && x.fic.taxId)).map((x) => x.id);
            if (daFare.length) riepilogo.ficRiallineati = (riepilogo.ficRiallineati || []).concat((await allineaF24SuFic(mv, daFare)).map((e) => mv + ' ' + e.id + ': ' + e.fic + (e.messaggio ? ' (' + e.messaggio + ')' : '')));
        } catch (e) { riepilogo.errori.push('riallineo FIC ' + mv + ': ' + e.message); }
    }
    return riepilogo;
}
function oggiMese() { return new Date().toISOString().slice(0, 7); }

// Crea su Fatture in Cloud (Gestione F24) le deleghe appena lette, con il PDF allegato.
// Se Guido l'aveva già caricato a mano (stessa scadenza e importo) si aggancia a quello.
async function allineaF24SuFic(mese, ids) {
    const ref = db.collection('costiMensili').doc(mese);
    const cur = (await ref.get()).data() || {};
    const moduli = (cur.f24Doc && Array.isArray(cur.f24Doc.moduli)) ? cur.f24Doc.moduli.slice() : [];
    const fic = createFicClient({ token: FIC_TOKEN.value(), companyId: FIC_COMPANY_ID.value() });
    const c = '/c/' + encodeURIComponent(fic.companyId);
    const esistenti = ((await fic.request('GET', c + '/taxes?per_page=100&fieldset=detailed')) || {}).data || [];
    // conto di pagamento: FIC lo pretende per gli F24 "pagati" (quello predefinito, altrimenti il primo)
    const conti = ((await fic.request('GET', c + '/info/payment_accounts')) || {}).data || [];
    const conto = conti.find((a) => a.is_default) || conti.find((a) => /bpm/i.test(a.name || '')) || conti[0] || null;
    const bucket = admin.storage().bucket();
    const oggi = new Date().toISOString().slice(0, 10);
    const esiti = [];
    for (const m of moduli) {
        if (!ids.includes(m.id) || (m.fic && m.fic.taxId)) continue;
        try {
            const gia = Posta.trovaTaxFic(esistenti, m);
            if (gia) {
                const diff = Math.round(((Number(gia.amount) || 0) - m.saldo) * 100) / 100;
                m.fic = { taxId: gia.id, stato: 'esistente', importoFic: gia.amount, dataFic: gia.due_date, il: new Date().toISOString() };
                if (Math.abs(diff) >= 0.01) m.avvisi = (m.avvisi || []).concat(['Su FIC risulta ' + Number(gia.amount).toFixed(2) + ' € con scadenza ' + gia.due_date + ' (differenza ' + diff.toFixed(2) + ' €)']);
                esiti.push({ id: m.id, fic: 'esistente', taxId: gia.id }); continue;
            }
            const [buf] = await bucket.file(m.file).download();
            const fd = new FormData();
            const nome = Posta.nomeFileSicuro(m.file.split('/').pop());
            fd.append('filename', nome);
            fd.append('attachment', new Blob([buf], { type: 'application/pdf' }), nome);
            const up = await fetch('https://api-v2.fattureincloud.it' + c + '/taxes/attachment', { method: 'POST', headers: { Authorization: 'Bearer ' + FIC_TOKEN.value() }, body: fd });
            if (!up.ok) throw new Error('allegato FIC HTTP ' + up.status + ': ' + (await up.text()).slice(0, 200));
            const token = ((await up.json()).data || {}).attachment_token;
            const pagato = !!(m.quietanzato || (m.dataVersamento && m.dataVersamento <= oggi)) && !!conto;
            const creato = await fic.request('POST', c + '/taxes', { data: {
                amount: m.saldo, description: Posta.descrizioneF24Fic(m, mese), due_date: m.dataVersamento || oggi,
                status: pagato ? 'paid' : 'not_paid',
                ...(pagato ? { payment_account: { id: conto.id }, paid_date: m.dataVersamento || oggi } : {}),
                ...(token ? { attachment_token: token } : {}),
            } });
            const taxId = creato && creato.data && creato.data.id;
            m.fic = { taxId: taxId || null, stato: 'creato', il: new Date().toISOString() };
            esiti.push({ id: m.id, fic: 'creato', taxId });
        } catch (e) {
            m.fic = { stato: 'errore', messaggio: e.message, il: new Date().toISOString() };
            esiti.push({ id: m.id, fic: 'errore', messaggio: e.message });
            console.error('[posta] FIC F24 ' + m.id + ': ' + e.message);
        }
    }
    await ref.update({ 'f24Doc.moduli': moduli });
    return esiti;
}

// 04:00 — dopo la sync FIC delle 03:30. Avviabile anche a mano (POST all'URL con identity token).
exports.postaNotturna = onSchedule(
    { schedule: '0 4 * * *', timeZone: 'Europe/Rome', region: 'europe-west1', secrets: [ANTHROPIC_API_KEY, FIC_TOKEN, FIC_COMPANY_ID], timeoutSeconds: 540, memory: '2GiB' },
    async () => { const out = await eseguiPosta(); console.log('[postaNotturna]', JSON.stringify(out)); }
);

// ═══════════════════════════════════════════════════════════════════
// VERIFICA PATENTE — AI (Claude, visione)
// Il driver carica fronte/retro su Storage in patenti/{uid}/{fronte|retro}.jpg
// e chiama questa function: Claude trascrive il documento, la logica pura
// (patente-core.js) lo confronta con l'anagrafica e decide verificata/respinta.
// SOLO questa function scrive numeroPatente/scadenzaPatente (rules: il driver
// non può più autodichiararli). Log senza dati personali.
// ═══════════════════════════════════════════════════════════════════
const PATENTE_MAX_TENTATIVI_24H = 8;
const PATENTE_MAX_BYTES = 6 * 1024 * 1024;

exports.verificaPatente = onRequest(
    {
        secrets: [ANTHROPIC_API_KEY],
        region: 'europe-west1',
        cors: ALLOWED_ORIGINS,
        timeoutSeconds: 120,
        memory: '1GiB',
    },
    async (req, res) => {
        const origin = req.headers.origin || '';
        res.set('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }

        // 1. Autenticazione: il chiamante è il driver stesso
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
        let uid = '', email = '';
        try {
            const decoded = await admin.auth().verifyIdToken(idToken);
            uid = decoded.uid; email = (decoded.email || '').toLowerCase();
        } catch (e) { res.status(401).json({ error: 'Token non valido' }); return; }
        if (!email) { res.status(401).json({ error: 'Account senza email' }); return; }

        // 2. Anagrafica del driver
        const snap = await db.collection('driverAnagrafica').where('email', '==', email).limit(1).get();
        if (snap.empty) { res.status(403).json({ error: 'Driver non censito in anagrafica' }); return; }
        const ref = snap.docs[0].ref;
        const anag = snap.docs[0].data();
        if (anag.attivo === false) { res.status(403).json({ error: 'Account disattivato' }); return; }

        // 3. Anti-abuso: max tentativi nelle 24h (costo API)
        const oraMs = Date.now();
        const tentativi = (Array.isArray(anag.patenteTentativi) ? anag.patenteTentativi : [])
            .filter((t) => oraMs - new Date(t).getTime() < 86400000);
        if (tentativi.length >= PATENTE_MAX_TENTATIVI_24H) {
            res.status(429).json({ error: 'Hai raggiunto il numero massimo di tentativi per oggi: riprova domani o scrivi a risorse.umane@last-mile.it' });
            return;
        }
        tentativi.push(new Date(oraMs).toISOString());
        await ref.update({ patenteTentativi: tentativi });

        // 4. Foto da Storage (percorsi fissi per uid: il client non può puntare altrove)
        const bucket = admin.storage().bucket();
        const immagini = [];
        for (const lato of ['fronte', 'retro']) {
            const file = bucket.file('patenti/' + uid + '/' + lato + '.jpg');
            const [exists] = await file.exists();
            if (!exists) { res.status(400).json({ error: 'Manca la foto del ' + lato + ' della patente' }); return; }
            const [meta] = await file.getMetadata();
            const size = Number(meta.size || 0);
            const ctype = String(meta.contentType || 'image/jpeg');
            if (size > PATENTE_MAX_BYTES) { res.status(400).json({ error: 'Foto ' + lato + ' troppo grande (max 6 MB)' }); return; }
            if (!/^image\/(jpeg|png|webp)$/.test(ctype)) { res.status(400).json({ error: 'Formato foto ' + lato + ' non supportato' }); return; }
            const [buf] = await file.download();
            immagini.push({ lato, ctype, b64: buf.toString('base64') });
        }

        // 5. Claude: trascrizione strutturata del documento
        const Anthropic = require('@anthropic-ai/sdk');
        const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY.value().trim() });
        let estratto = null, modello = 'claude-opus-5';
        try {
            const msg = await client.messages.parse({
                model: modello,
                max_tokens: 2048,
                system: PatenteCore.SYSTEM_PROMPT,
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'text', text: 'Immagine 1: FRONTE della patente.' },
                        { type: 'image', source: { type: 'base64', media_type: immagini[0].ctype, data: immagini[0].b64 } },
                        { type: 'text', text: 'Immagine 2: RETRO della patente.' },
                        { type: 'image', source: { type: 'base64', media_type: immagini[1].ctype, data: immagini[1].b64 } },
                        { type: 'text', text: 'Trascrivi i campi della patente nel formato richiesto. Data di oggi: ' + giornoInRome(new Date()) + '.' },
                    ],
                }],
                output_config: { effort: 'medium', format: { type: 'json_schema', schema: PatenteCore.PATENTE_SCHEMA } },
            });
            if (msg.stop_reason === 'refusal') throw new Error('Il sistema di verifica ha rifiutato le immagini');
            estratto = msg.parsed_output;
            if (!estratto) throw new Error('Risposta non interpretabile');
        } catch (e) {
            const status = Number(e.status || 0);
            const msg = String(e.message || '');
            console.error('[verificaPatente] uid ' + uid + ': ' + (status ? 'HTTP ' + status + ' ' : '') + msg);
            // Errore lato nostro (credito API, chiave, configurazione): non dipende dal driver
            // e non si risolve riprovando → messaggio onesto e NON contiamo il tentativo.
            const nostro = status === 401 || status === 403 || status === 402 || /credit balance|billing|api key|authentication/i.test(msg);
            const transitorio = !nostro && (status === 0 || status === 429 || status >= 500);
            const motivo = nostro
                ? 'Verifica sospesa per un problema tecnico dell\'azienda: non dipende da te né dalle foto. La direzione è già avvisata, riprova più tardi.'
                : transitorio
                    ? 'Verifica automatica non disponibile: riprova tra qualche minuto'
                    : 'Il sistema non ha accettato le foto: scattale di nuovo, nitide e con la patente intera nell\'inquadratura';
            const upd = { patenteVerifica: { stato: 'errore', motivo, il: new Date(oraMs).toISOString() } };
            if (nostro || transitorio) upd.patenteTentativi = tentativi.slice(0, -1); // il tentativo non viene scalato
            await ref.update(upd).catch((e2) => console.error('[verificaPatente] update errore fallito: ' + e2.message));
            res.status(nostro || transitorio ? 502 : 400).json({ error: motivo, ritenta: !nostro });
            return;
        }

        // 6. Decisione
        const oggi = giornoInRome(new Date());
        const esito = PatenteCore.valutaPatente(estratto, anag, oggi);
        const verifica = {
            stato: esito.stato, motivo: esito.motivo, il: new Date(oraMs).toISOString(), modello,
            foto: { fronte: 'patenti/' + uid + '/fronte.jpg', retro: 'patenti/' + uid + '/retro.jpg' },
            estratto: {
                cognome: estratto.cognome || '', nome: estratto.nome || '', numero: esito.numero || PatenteCore.norm(estratto.numero),
                dataNascita: estratto.data_nascita || '', dataRilascio: estratto.data_rilascio || '', dataScadenza: estratto.data_scadenza || '',
                categorie: Array.isArray(estratto.categorie) ? estratto.categorie : [], paese: estratto.paese || '', note: estratto.note || '',
            },
        };
        const upd = { patenteVerifica: verifica };
        if (esito.stato === 'verificata') {
            upd.numeroPatente = esito.numero;
            upd.scadenzaPatente = esito.scadenza;
        } else if (esito.numero && esito.scadenza) {
            // Scaduta ma letta con certezza: il documento fa fede (blocco reale nell'app)
            upd.numeroPatente = esito.numero;
            upd.scadenzaPatente = esito.scadenza;
        }
        await ref.update(upd);
        console.log('[verificaPatente] uid ' + uid + ': ' + esito.stato + (esito.motivo ? ' (' + esito.motivo.slice(0, 60) + ')' : ''));
        res.json({ ok: true, stato: esito.stato, motivo: esito.motivo, numero: esito.stato === 'verificata' ? esito.numero : null, scadenza: esito.scadenza });
    }
);

// ═══════════════════════════════════════════════════════════════════
// PUSH MANUALE dal gestionale (direzione + Risorse Umane)
// body: { a: 'tutti' | 'emails' | 'patente' | 'noapp', emails?: [], titolo, testo, url? }
// Ritorna chi è raggiungibile (ha almeno un device iscritto) e chi no.
// Ogni invio viene registrato in pushLog/{auto}.
// ═══════════════════════════════════════════════════════════════════
exports.pushInvia = onRequest(
    { secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY], region: 'europe-west1', cors: ALLOWED_ORIGINS, timeoutSeconds: 60 },
    async (req, res) => {
        const origin = req.headers.origin || '';
        res.set('Access-Control-Allow-Origin', ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]);
        res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
        if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
        const authHeader = req.headers.authorization || '';
        const idToken = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : '';
        if (!idToken) { res.status(401).json({ error: 'Token mancante' }); return; }
        let callerEmail = '';
        try { callerEmail = ((await admin.auth().verifyIdToken(idToken)).email || '').toLowerCase(); } catch (e) { res.status(401).json({ error: 'Token non valido' }); return; }
        if (!(await canManageDriverAccess(callerEmail))) { res.status(403).json({ error: 'Non autorizzato' }); return; }

        const body = req.body || {};
        const titolo = String(body.titolo || 'Last Mile').trim().slice(0, 60);
        const testo = String(body.testo || '').trim().slice(0, 300);
        const url = /^\.\/|^https:\/\/appdriver\.last-mile\.it/.test(String(body.url || '')) ? String(body.url) : './';
        if (!testo) { res.status(400).json({ error: 'Testo mancante' }); return; }

        // Destinatari: sempre driver attivi con email
        const anagSnap = await db.collection('driverAnagrafica').where('attivo', '!=', false).get();
        const oggi = giornoInRome(new Date());
        const tutti = [];
        anagSnap.forEach((d) => { const x = d.data(); if (x.email) tutti.push({ email: x.email.toLowerCase(), nome: (x.cognome + ' ' + (x.nome || '')).trim(), x }); });
        let target = tutti;
        const a = String(body.a || 'emails');
        if (a === 'emails') {
            const set = new Set((Array.isArray(body.emails) ? body.emails : []).map((e) => String(e).toLowerCase()));
            target = tutti.filter((t) => set.has(t.email));
        } else if (a === 'patente') {
            target = tutti.filter((t) => { const x = t.x; const pv = x.patenteVerifica; return !x.numeroPatente || !x.scadenzaPatente || x.scadenzaPatente < oggi || !(pv && pv.stato === 'verificata'); });
        } else if (a === 'noapp') {
            const mese = oggi.slice(0, 7);
            const rep = await db.collection('reportDriver').where('mese', '==', mese).get();
            const ultimo = {};
            rep.forEach((d) => { const r = d.data(); const dt = r.data && r.data.toDate ? giornoInRome(r.data.toDate()) : ''; const e = (r.driverEmail || '').toLowerCase(); if (dt > (ultimo[e] || '')) ultimo[e] = dt; });
            const limite = giornoInRome(new Date(Date.now() - 3 * 86400000));
            target = tutti.filter((t) => (ultimo[t.email] || '') < limite);
        }
        if (target.length === 0) { res.json({ ok: true, inviati: 0, raggiunti: [], nonRaggiunti: [] }); return; }

        initWebpush();
        const subs = await subsPerEmails(target.map((t) => t.email));
        const r = await inviaPushASubs(subs, { title: titolo, body: testo, url });
        const conDevice = new Set(subs.map((s) => (s.email || '').toLowerCase()));
        const raggiunti = target.filter((t) => conDevice.has(t.email)).map((t) => t.nome);
        const nonRaggiunti = target.filter((t) => !conDevice.has(t.email)).map((t) => t.nome);
        await db.collection('pushLog').add({ ts: new Date().toISOString(), da: callerEmail, a, titolo, testo, destinatari: target.length, device: subs.length, inviati: r.sent, morti: r.dead, raggiunti, nonRaggiunti });
        res.json({ ok: true, inviati: r.sent, device: subs.length, raggiunti, nonRaggiunti });
    }
);

// 18:30 — ai responsabili di zona: ritorni ancora da confermare nelle loro
// province (push al device registrato dal gestionale; email se non ne hanno).
exports.pushRitorniDaConfermare = onSchedule(
    { schedule: '30 18 * * *', timeZone: 'Europe/Rome', region: 'europe-west1', secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, RESEND_API_KEY] },
    async () => {
        const oggi = giornoInRome(new Date());
        const mese = oggi.slice(0, 7);
        const utSnap = await db.collection('utenti').where('mansione', '==', 'responsabile').get();
        const responsabili = [];
        utSnap.forEach((d) => {
            const u = d.data();
            if (u.attivo === false || !Array.isArray(u.province) || !u.province.length) return;
            responsabili.push({ email: d.id.toLowerCase(), nome: u.nome || d.id, province: u.province.map((p) => String(p).toUpperCase()) });
        });
        if (!responsabili.length) { console.log('[push] ritorni: nessun responsabile'); return; }

        const ritSnap = await db.collection('ritorni').where('mese', '==', mese).get();
        const pendenti = [];
        ritSnap.forEach((d) => {
            const r = d.data();
            if (r.stato === 'accettato' || r.stato === 'rifiutato') return;
            const dt = r.data && typeof r.data.toDate === 'function' ? giornoInRome(r.data.toDate()) : String(r.data || '').slice(0, 10);
            pendenti.push({ area: String(r.area || '').toUpperCase(), giorno: dt, driver: r.driverNome || r.driver || '?', filiale: r.filialeNome || r.filiale || '?', n: r.numRitorni || 0 });
        });

        initWebpush();
        for (const resp of responsabili) {
            const miei = pendenti.filter((p) => resp.province.includes(p.area));
            if (!miei.length) continue;
            const diOggi = miei.filter((p) => p.giorno === oggi).length;
            const testo = miei.length + (miei.length === 1 ? ' ritorno' : ' ritorni') + ' da confermare' + (diOggi ? ' (' + diOggi + ' di oggi)' : '') + ' — ' + resp.province.join(', ');
            const subs = await subsPerEmails([resp.email]);
            let r = { sent: 0 };
            if (subs.length) r = await inviaPushASubs(subs, { title: 'Ritorni da confermare 🔄', body: testo, url: 'https://dashboard.last-mile.it/', tag: 'ritorni-' + oggi });
            if (!r.sent) {
                const righe = miei.sort((a, b) => a.giorno.localeCompare(b.giorno)).map((p) => '<li>' + p.giorno.split('-').reverse().join('/') + ' — ' + p.driver + ' · ' + p.filiale + ' · ' + p.n + ' ritorn' + (p.n === 1 ? 'o' : 'i') + '</li>').join('');
                const html = '<div style="font-family:sans-serif;max-width:560px"><p>Ciao ' + resp.nome.split(' ')[0] + ',</p><p>' + testo + ':</p><ul style="line-height:1.8">' + righe + '</ul>' +
                    '<p>Confermali dal gestionale: <a href="https://dashboard.last-mile.it">dashboard.last-mile.it</a> → Ritorni.</p>' +
                    '<p style="color:#64748b;font-size:13px">Attiva le notifiche nel gestionale per ricevere questo avviso come push invece che via email.</p></div>';
                const res = await fetch('https://api.resend.com/emails', {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY.value(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ from: 'Last Mile <noreply@last-mile.it>', to: [resp.email], subject: '🔄 ' + testo, html }),
                });
                if (!res.ok) console.warn('[push] ritorni email fallita', resp.email, res.status);
            }
            console.log('[push] ritorni ' + resp.email + ': ' + miei.length + ' pendenti, device=' + subs.length + ', push=' + r.sent);
        }
    }
);

// 1° del mese 8:00 — a Risorse Umane il riepilogo dei ritorni ACCETTATI del mese
// appena chiuso (li aggiunge alla fattura Arena), con CSV allegato; in coda
// gli eventuali ritorni ancora in attesa, che non vanno fatturati finché non confermati.
exports.emailRitorniMensili = onSchedule(
    { schedule: '0 8 1 * *', timeZone: 'Europe/Rome', region: 'europe-west1', secrets: [RESEND_API_KEY] },
    async () => {
        const mese = mesePrecedente(giornoInRome(new Date()).slice(0, 7));
        const [anno, mm] = mese.split('-');
        const meseLabel = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'][parseInt(mm, 10) - 1] + ' ' + anno;
        const PREZZO = Ritorni.PREZZO_RITORNO;
        const snap = await db.collection('ritorni').where('mese', '==', mese).get();
        const accettati = [], inAttesa = [];
        snap.forEach((d) => {
            const r = d.data();
            const giorno = r.data && typeof r.data.toDate === 'function' ? giornoInRome(r.data.toDate()) : String(r.data || '').slice(0, 10);
            const riga = { giorno, area: r.area || '', filiale: String(r.filiale || ''), filialeNome: r.filialeNome || '', driver: r.driverNome || r.driver || '', cliente: r.cliente || '', motivo: r.motivoLabel || r.motivo || '', n: r.numRitorni || 0, gestitoDa: r.gestitoDa || '' };
            if (r.stato === 'accettato') accettati.push(riga);
            else if (r.stato !== 'rifiutato') inAttesa.push(riga);
        });
        const perFiliale = {};
        accettati.forEach((r) => {
            const k = r.filiale + ' ' + r.filialeNome;
            perFiliale[k] = perFiliale[k] || { area: r.area, n: 0 };
            perFiliale[k].n += r.n;
        });
        const totale = accettati.reduce((s, r) => s + r.n, 0);
        const eur = (v) => '€ ' + v.toFixed(2).replace('.', ',');
        const righeFil = Object.keys(perFiliale).sort().map((k) => '<tr><td style="padding:4px 10px">' + k + '</td><td style="padding:4px 10px">' + perFiliale[k].area + '</td><td style="padding:4px 10px;text-align:right">' + perFiliale[k].n + '</td><td style="padding:4px 10px;text-align:right">' + eur(perFiliale[k].n * PREZZO) + '</td></tr>').join('');
        const csv = ['data;area;filiale;filialeNome;driver;cliente;motivo;ritorni;importo;confermatoDa']
            .concat(accettati.sort((a, b) => a.giorno.localeCompare(b.giorno)).map((r) => [r.giorno.split('-').reverse().join('/'), r.area, r.filiale, r.filialeNome, r.driver, r.cliente, r.motivo, r.n, (r.n * PREZZO).toFixed(2).replace('.', ','), r.gestitoDa].map((v) => '"' + String(v).replace(/"/g, '""') + '"').join(';')))
            .join('\r\n');
        const html = '<div style="font-family:sans-serif;max-width:640px"><h2 style="color:#0f1d3d">Ritorni ' + meseLabel + ' — da aggiungere in fattura</h2>' +
            '<p><strong>' + totale + ' ritorni accettati</strong> × ' + eur(PREZZO) + ' = <strong>' + eur(totale * PREZZO) + '</strong> + IVA</p>' +
            (righeFil ? '<table style="border-collapse:collapse;font-size:14px"><tr style="background:#eef1f6"><th style="padding:4px 10px;text-align:left">Filiale</th><th style="padding:4px 10px">Prov.</th><th style="padding:4px 10px">Ritorni</th><th style="padding:4px 10px">Importo</th></tr>' + righeFil + '</table>' : '<p>Nessun ritorno accettato nel mese.</p>') +
            (inAttesa.length ? '<p style="color:#b45309;margin-top:18px"><strong>⚠️ ' + inAttesa.length + ' ritorni ancora in attesa di conferma</strong> (non inclusi): ' + inAttesa.map((r) => r.giorno.split('-').reverse().join('/') + ' ' + r.driver + ' · ' + r.filialeNome).join('; ') + '. Da far confermare ai responsabili di zona prima di fatturare.</p>' : '') +
            '<p style="color:#64748b;font-size:13px">Il dettaglio riga per riga è nel CSV allegato. Generato automaticamente il 1° del mese da <a href="https://dashboard.last-mile.it">dashboard.last-mile.it</a> → Ritorni.</p></div>';
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY.value(), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                from: 'Last Mile <noreply@last-mile.it>',
                to: ['risorse.umane@last-mile.it'],
                cc: ['guido@last-mile.it'],
                subject: '🔄 Ritorni ' + meseLabel + ': ' + totale + ' da fatturare (' + eur(totale * PREZZO) + ')' + (inAttesa.length ? ' — ' + inAttesa.length + ' in attesa' : ''),
                html,
                attachments: [{ filename: 'ritorni_' + mese + '.csv', content: Buffer.from('﻿' + csv, 'utf8').toString('base64') }],
            }),
        });
        if (!res.ok) throw new Error('Resend: ' + res.status + ' ' + (await res.text()).slice(0, 200));
        console.log('[ritorni] riepilogo ' + mese + ': ' + totale + ' accettati, ' + inAttesa.length + ' in attesa, email inviata');
    }
);

// Lunedì 9:00 — push patente a chi è bloccato o in scadenza (≤30 gg) o non verificato
exports.pushPatenteSettimanale = onSchedule(
    { schedule: '0 9 * * 1', timeZone: 'Europe/Rome', region: 'europe-west1', secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY] },
    async () => {
        const oggi = giornoInRome(new Date());
        const tra30 = giornoInRome(new Date(Date.now() + 30 * 86400000));
        const snap = await db.collection('driverAnagrafica').where('attivo', '!=', false).get();
        const gruppi = { scaduta: [], mancante: [], scadenza: [], nonverificata: [] };
        snap.forEach((d) => {
            const x = d.data(); if (!x.email) return; const e = x.email.toLowerCase();
            if (!x.numeroPatente || !x.scadenzaPatente) gruppi.mancante.push(e);
            else if (x.scadenzaPatente < oggi) gruppi.scaduta.push(e);
            else if (!(x.patenteVerifica && x.patenteVerifica.stato === 'verificata')) gruppi.nonverificata.push(e);
            else if (x.scadenzaPatente <= tra30) gruppi.scadenza.push(e);
        });
        const msg = {
            scaduta: 'La tua patente risulta scaduta: rinnovala e fotografala nell\'app per sbloccare il turno.',
            mancante: 'Manca la tua patente nell\'app: fotografa fronte e retro dal Profilo.',
            nonverificata: 'Verifica la patente con una foto dal Profilo: dal 6 ottobre l\'app resta bloccata finché non lo fai.',
            scadenza: 'La tua patente scade entro 30 giorni: prenota il rinnovo e poi aggiornala nell\'app.',
        };
        initWebpush();
        for (const k of Object.keys(gruppi)) {
            if (!gruppi[k].length) continue;
            const subs = await subsPerEmails(gruppi[k]);
            const r = await inviaPushASubs(subs, { title: 'Patente 🪪', body: msg[k], url: './' });
            console.log('[push] patente ' + k + ': ' + gruppi[k].length + ' driver, ' + subs.length + ' device, sent=' + r.sent);
        }
    }
);

// ═══════════════════════════════════════════════════════════════════
// PRESENZE — presenzeDriver/{email}_{YYYY-MM-DD}: un doc per driver e
// giorno, ricalcolato a ogni turno aperto e a ogni rapporto inserito,
// modificato o cancellato nell'app driver (presenze-core.js). La CF
// scrive solo i campi app; causale e nota restano del gestionale.
// ═══════════════════════════════════════════════════════════════════
const Presenze = require('./presenze-core.js');

async function aggiornaPresenza(email, data) {
    email = String(email || '').trim().toLowerCase();
    if (!email || !/^\d{4}-\d{2}-\d{2}$/.test(data || '')) return;
    // Giorno di Roma = UTC-1/-2: finestra larga e filtro esatto in memoria
    const base = new Date(data + 'T00:00:00Z');
    const da = new Date(base.getTime() - 3 * 3600e3), a = new Date(base.getTime() + 27 * 3600e3);
    const [tSnap, rSnap, aSnap] = await Promise.all([
        db.collection('turniDriver').where('email', '==', email).where('data', '==', data).get(),
        db.collection('reportDriver').where('driverEmail', '==', email).where('data', '>=', da).where('data', '<', a).orderBy('data', 'desc').get(),
        db.collection('driverAnagrafica').where('email', '==', email).limit(1).get(),
    ]);
    const rapporti = rSnap.docs.map((d) => d.data()).filter((r) => {
        const dt = Presenze.toDate(r.data);
        return dt && Presenze.giornoRoma(dt) === data;
    });
    const campi = Presenze.campiApp({
        email, data,
        turni: tSnap.docs.map((d) => d.data()),
        rapporti,
        anag: aSnap.empty ? null : aSnap.docs[0].data(),
    });
    const ref = db.collection('presenzeDriver').doc(Presenze.idPresenza(email, data));
    if (!campi.presenteApp && !(await ref.get()).exists) return;
    await ref.set({ ...campi, aggiornatoIl: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
}

exports.presenzaDaTurno = onDocumentCreated(
    { document: 'turniDriver/{id}', region: 'europe-west1' },
    async (event) => {
        const t = event.data && event.data.data();
        if (t) await aggiornaPresenza(t.email, t.data);
    }
);

exports.presenzaDaRapporto = onDocumentWritten(
    { document: 'reportDriver/{id}', region: 'europe-west1' },
    async (event) => {
        // Prima e dopo: un rapporto spostato di giorno o cancellato aggiorna entrambi i giorni
        const chiavi = new Set();
        [event.data.before, event.data.after].forEach((snap) => {
            const r = snap && snap.exists ? snap.data() : null;
            const dt = r && Presenze.toDate(r.data);
            if (r && r.driverEmail && dt) chiavi.add(r.driverEmail.toLowerCase() + '|' + Presenze.giornoRoma(dt));
        });
        for (const k of chiavi) {
            const [email, data] = k.split('|');
            await aggiornaPresenza(email, data);
        }
    }
);

// ═══════════════════════════════════════════════════════════════════
// ASSENZE — richiesteAssenza/{id} dall'app driver (assenze-core.js).
// Ferie/permessi: in_attesa → approvata|rifiutata dal responsabile di
// provincia (o HR); malattia: registrata subito (solo numero di
// protocollo, mai il certificato). Attive → causale in presenzeDriver
// sui giorni del periodo, con richiestaId per poterle togliere.
// ═══════════════════════════════════════════════════════════════════
const Assenze = require('./assenze-core.js');

async function applicaAssenzaAPresenze(id, prima, dopo) {
    const r = dopo || prima;
    const email = String(r.email || '').toLowerCase();
    const giorni = new Set([...(prima ? Assenze.giorniTra(prima.dal, prima.al) : []), ...(dopo ? Assenze.giorniTra(dopo.dal, dopo.al) : [])]);
    if (!email || !giorni.size) return { metti: [], togli: [], saltati: [] };
    const refs = {};
    giorni.forEach((g) => { refs[g] = db.collection('presenzeDriver').doc(Presenze.idPresenza(email, g)); });
    const snaps = await db.getAll(...Object.values(refs));
    const esistenti = {};
    snaps.forEach((s) => { if (s.exists) esistenti[s.data().data] = s.data(); });
    const piano = Assenze.pianoPresenze(prima, dopo, id, esistenti);
    const FV = admin.firestore.FieldValue;
    const batch = db.batch();
    piano.metti.forEach((g) => batch.set(refs[g], {
        email, data: g, mese: g.slice(0, 7), driver: r.driver || '', driverNome: r.driverNome || '', citta: r.citta || '',
        causale: r.tipo, nota: Assenze.TIPI[r.tipo].label + ' da app' + (r.protocollo ? ', prot. ' + r.protocollo : ''),
        modificatoDa: 'app: ' + (r.decisaDa || email), modificatoIl: FV.serverTimestamp(), richiestaId: id,
    }, { merge: true }));
    piano.togli.forEach((g) => batch.update(refs[g], { causale: null, nota: '', richiestaId: FV.delete(), modificatoDa: 'app: annullata', modificatoIl: FV.serverTimestamp() }));
    if (piano.metti.length || piano.togli.length) await batch.commit();
    return piano;
}

async function responsabiliDi(citta) {
    const snap = await db.collection('utenti').where('mansione', '==', 'responsabile').where('province', 'array-contains', citta).get();
    return snap.docs.filter((d) => d.data().attivo !== false).map((d) => d.id.toLowerCase());
}

exports.richiestaAssenzaCreata = onDocumentCreated(
    { document: 'richiesteAssenza/{id}', region: 'europe-west1', secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY] },
    async (event) => {
        const id = event.params.id;
        let r = event.data.data();
        // Nome e provincia dall'anagrafica, non dal client
        const a = await db.collection('driverAnagrafica').where('email', '==', String(r.email || '').toLowerCase()).limit(1).get();
        if (!a.empty) {
            const x = a.docs[0].data();
            const fix = { driver: String(x.cognome || '').toUpperCase(), driverNome: (String(x.cognome || '').toUpperCase() + ' ' + (x.nome || '')).trim(), citta: String(x.citta || '').toUpperCase() };
            await event.data.ref.update(fix);
            r = { ...r, ...fix };
        }
        const piano = await applicaAssenzaAPresenze(id, null, r);
        initWebpush();
        const resp = r.citta ? await responsabiliDi(r.citta) : [];
        const p = Assenze.pushNuova(r);
        const res = resp.length ? await inviaPushASubs(await subsPerEmails(resp), { ...p, url: './' }) : { sent: 0 };
        console.log(`[assenze] nuova ${id} ${r.tipo} ${r.email} ${r.dal}..${r.al} → presenze +${piano.metti.length}, push responsabili ${resp.join(',') || '-'} sent=${res.sent}`);
    }
);

exports.richiestaAssenzaAggiornata = onDocumentUpdated(
    { document: 'richiesteAssenza/{id}', region: 'europe-west1', secrets: [VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY] },
    async (event) => {
        const prima = event.data.before.data(), dopo = event.data.after.data();
        if (prima.stato === dopo.stato && prima.dal === dopo.dal && prima.al === dopo.al) return;
        const piano = await applicaAssenzaAPresenze(event.params.id, prima, dopo);
        let sent = 0;
        if (prima.stato === 'in_attesa' && (dopo.stato === 'approvata' || dopo.stato === 'rifiutata')) {
            initWebpush();
            sent = (await inviaPushASubs(await subsPerEmails([String(dopo.email).toLowerCase()]), { ...Assenze.pushEsito(dopo), url: './' })).sent;
        }
        console.log(`[assenze] ${event.params.id} ${prima.stato} → ${dopo.stato}: presenze +${piano.metti.length} -${piano.togli.length} saltati ${piano.saltati.length}, push driver sent=${sent}`);
    }
);
