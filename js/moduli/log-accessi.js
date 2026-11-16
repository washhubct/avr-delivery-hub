// DELIVERY HUB v2 — Log Accessi (con supporto accessi driver app)

var LOG_RUOLI = {
    superadmin: { label: 'Admin', badge: 'badge-warn' },
    amministratore: { label: 'Amministratore', badge: 'badge-ok' },
    risorse_umane: { label: 'Risorse umane', badge: 'badge-ok' },
    responsabile: { label: 'Responsabile', badge: 'badge-ok' },
    staff: { label: 'Staff', badge: 'badge-ok' },
    driver: { label: 'Driver', badge: 'badge-info' }
};

// Righe del periodo già lette: ricerca e filtro ruolo lavorano su queste senza rileggere Firestore
var logState = { giorni: 0, rows: null };

// Log del periodo da ENTRAMBE le collection: accessLog (dashboard) e driverAccessLog (app driver)
async function caricaLogAccessi(giorni) {
    var da = new Date();
    da.setHours(0, 0, 0, 0);
    da.setDate(da.getDate() - (giorni - 1));
    var results = await Promise.all([
        db.collection('accessLog').where('timestamp', '>=', da).orderBy('timestamp', 'desc').get(),
        db.collection('driverAccessLog').where('timestamp', '>=', da).orderBy('timestamp', 'desc').get().catch(function() { return null; })
    ]);
    var rows = [];
    results[0].forEach(function(doc) {
        var d = doc.data();
        d._source = 'dashboard';
        rows.push(d);
    });
    if (results[1]) {
        results[1].forEach(function(doc) {
            var d = doc.data();
            d._source = 'driver-app';
            // Dall'app i responsabili arrivano con il loro ruolo; i log vecchi senza ruolo sono driver
            if (!d.ruolo) d.ruolo = 'driver';
            if (!d.dispositivo) d.dispositivo = 'Mobile';
            rows.push(d);
        });
    }
    return rows;
}

// usaCache = true dai filtri della toolbar: non rilegge se il periodo è lo stesso
async function renderLogAccessi(usaCache) {
    var tbody = document.getElementById('tblLogAccessi');
    var searchTerm = document.getElementById('searchLog') ? document.getElementById('searchLog').value.toUpperCase().trim() : '';
    var filterRuolo = document.getElementById('filterRuolo') ? document.getElementById('filterRuolo').value : '';
    var giorni = parseInt(document.getElementById('filterLogPeriodo') ? document.getElementById('filterLogPeriodo').value : '30', 10) || 30;

    try {
        if (!usaCache || !logState.rows || logState.giorni !== giorni) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px">Caricamento...</td></tr>';
            logState.rows = await caricaLogAccessi(giorni);
            logState.giorni = giorni;
        }
        var rows = logState.rows.slice();

        // Ordina tutti per timestamp desc
        rows.sort(function(a, b) {
            var ta = a.timestamp ? a.timestamp.toDate().getTime() : 0;
            var tb = b.timestamp ? b.timestamp.toDate().getTime() : 0;
            return tb - ta;
        });

        // Filtri
        if (searchTerm) {
            rows = rows.filter(function(r) {
                return (r.email || '').toUpperCase().indexOf(searchTerm) >= 0 ||
                       (r.nome || '').toUpperCase().indexOf(searchTerm) >= 0 ||
                       (r.cognome || '').toUpperCase().indexOf(searchTerm) >= 0;
            });
        }
        if (filterRuolo) {
            rows = rows.filter(function(r) { return r.ruolo === filterRuolo; });
        }

        updateLogStats(rows);

        if (rows.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:40px">Nessun risultato</td></tr>';
            return;
        }

        tbody.innerHTML = rows.map(function(r) {
            var ts = r.timestamp ? r.timestamp.toDate() : null;
            var dataOra = ts ? ts.toLocaleDateString('it-IT', {day:'2-digit',month:'2-digit',year:'numeric'}) + ' ' + ts.toLocaleTimeString('it-IT', {hour:'2-digit',minute:'2-digit'}) : escapeHtml(r.data || '—');

            var ruolo = Object.prototype.hasOwnProperty.call(LOG_RUOLI, r.ruolo) ? LOG_RUOLI[r.ruolo] : { label: r.ruolo || '—', badge: 'badge-info' };

            var deviceIcon = r.dispositivo === 'Mobile' ? '📱' : '💻';

            // Sorgente: dashboard o app driver
            var sourceLabel = r._source === 'driver-app'
                ? '<span class="badge" style="font-size:9px;padding:2px 6px;background:rgba(99,102,241,0.1);color:var(--primary)">APP</span>'
                : '<span class="badge" style="font-size:9px;padding:2px 6px">WEB</span>';

            return '<tr>' +
                '<td>' + dataOra + '</td>' +
                '<td><strong>' + escapeHtml(r.email || '—') + '</strong></td>' +
                '<td><span class="badge ' + ruolo.badge + '">' + escapeHtml(ruolo.label) + '</span></td>' +
                '<td>' + deviceIcon + ' ' + escapeHtml(r.dispositivo || '—') + '</td>' +
                '<td>' + sourceLabel + '</td>' +
                '<td style="font-size:11px;color:var(--text-light)">' + escapeHtml(r.data || '—') + '</td>' +
            '</tr>';
        }).join('');
    } catch (e) {
        console.error('renderLogAccessi error:', e);
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--danger)">Errore caricamento log — riprova</td></tr>';
    }
}

function updateLogStats(rows) {
    var oggi = new Date().toLocaleDateString('it-IT', {day:'2-digit',month:'2-digit',year:'numeric'});
    var accessiOggi = rows.filter(function(r) { return r.data === oggi; }).length;
    var driverUnici = new Set(rows.filter(function(r) { return r.ruolo === 'driver'; }).map(function(r) { return r.email; })).size;
    var totaleAccessi = rows.length;

    var driverLoggati = new Set(rows.filter(function(r) { return r.ruolo === 'driver'; }).map(function(r) { return r.email; }));
    var driverTotali = state.driverList ? state.driverList.filter(function(d) { return d.email; }).length : 0;
    var maiLoggati = driverTotali - driverLoggati.size;
    if (maiLoggati < 0) maiLoggati = 0;

    document.getElementById('logAccessiOggi').textContent = accessiOggi;
    document.getElementById('logDriverUnici').textContent = driverUnici;
    document.getElementById('logTotale').textContent = totaleAccessi;
    document.getElementById('logMaiLoggati').textContent = maiLoggati;
}
