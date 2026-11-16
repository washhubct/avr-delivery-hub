// DELIVERY HUB v2 — Report Finanziario (P&L mensile)
// Dal 05/10/2026 i numeri vengono da Fatture in Cloud (fattureMese/{mese},
// scritta dalla CF ficSyncFatture per mese di COMPETENZA): ricavi = fatture
// emesse ad Arena, costi = fatture ricevute classificate per voce.
// I fogli Decò non sono più la fonte: le consegne per città arrivano dai
// rapporti dell'app driver (reportDriver) e servono solo a ripartire.
// Buste paga e F24 arrivano dai PDF letti dalle CF elaboraBustePaga/elaboraF24
// (costiMensili); le altre voci senza fattura restano manuali in costiMensili.

var COSTI_VOCI = [
    { key: 'compensiDriver', label: 'Stipendi/compensi driver' },
    { key: 'nettoRizzuto', label: 'Netto busta paga — Rizzuto', default: 1500 },
    { key: 'nettoFaro', label: 'Netto busta paga — Faro', default: 2000 },
    { key: 'hr', label: 'HR', default: 1000, daFattura: true },
    { key: 'finance', label: 'Finance', default: 2500, daFattura: true },
    { key: 'consulenteLavoro', label: 'Consulente del lavoro', default: 600, daFattura: true },
    { key: 'carburante', label: 'Carburante (netto)', default: 2000, daFattura: true },
    { key: 'f24', label: 'F24 / Tasse', default: 7000 },
    { key: 'costoMezzi', label: 'Costo mezzi / Noleggio', default: 0, daFattura: true },
    { key: 'altro', label: 'Altro', default: 0, daFattura: true }
];
var VOCI_FATTURA = COSTI_VOCI.filter(function(v) { return v.daFattura; });
var VOCI_BUSTE = ['compensiDriver', 'nettoRizzuto', 'nettoFaro', 'hr']; // compilate dalla CF elaboraBustePaga
var AZIENDE_FATTURA = { lastmile: 'Last Mile', washhub: 'Wash Hub', da_classificare: 'Da classificare' };
var AREA_LABELS_RF = { CT: 'Catania', ME: 'Messina', EN: 'Enna', SR: 'Siracusa', PA: 'Palermo' };

var rfState = { fm: null, costi: null, mostraWashHub: false };

async function loadFattureMese(mese) {
    try {
        var doc = await db.collection('fattureMese').doc(mese).get();
        return doc.exists ? doc.data() : null;
    } catch (e) { console.warn('fattureMese load:', e); return null; }
}

async function renderReportFinanziario() {
    var mese = state.meseCorrente;
    if (!mese) return;

    var fm = await loadFattureMese(mese);
    rfState.fm = fm;
    var emesse = (fm && fm.emesse) || [];
    var ricevute = (fm && fm.ricevute) || [];
    var tot = (fm && fm.totali) || { ricaviImponibile: 0, ricaviIva: 0, ricaviLordo: 0, costiImponibile: 0, costiPerVoce: {}, nDaClassificare: 0 };

    // Avviso stato sync
    var avviso = document.getElementById('rfAvvisoFic');
    if (avviso) {
        if (!fm) {
            avviso.style.display = 'block';
            avviso.innerHTML = '⚠️ Nessun dato da Fatture in Cloud per ' + meseLabel(mese) + '. Premi <strong>Aggiorna da FIC</strong>.';
        } else if (fm.ricevuteDisponibili === false) {
            avviso.style.display = 'block';
            avviso.innerHTML = '⚠️ Fatture <strong>ricevute</strong> non disponibili: il token Fatture in Cloud non ha il permesso "Documenti ricevuti". I ricavi sono aggiornati, i costi restano manuali.' + (fm.ricevuteErrore ? ' <span style="color:var(--text-muted)">(' + escapeHtml(fm.ricevuteErrore) + ')</span>' : '');
        } else if (tot.nDaClassificare > 0) {
            avviso.style.display = 'block';
            avviso.innerHTML = '🏷️ <strong>' + tot.nDaClassificare + ' fatture ricevute da classificare</strong> (Last Mile o Wash Hub?): finché non le assegni contano tra i costi Last Mile.';
        } else {
            avviso.style.display = 'none';
        }
    }
    var agg = document.getElementById('rfAggiornatoIl');
    if (agg) agg.textContent = fm && fm.aggiornatoIl ? 'Aggiornato ' + new Date(fm.aggiornatoIl).toLocaleString('it-IT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';

    // === RICAVI: fatture emesse del mese di competenza ===
    var ricaviHtml = emesse.map(function(e) {
        var fonte = e.competenzaFonte === 'manuale' ? '✎' : e.competenzaFonte === 'testo' ? '' : '<span title="Competenza stimata: mese precedente alla data" style="color:var(--warning)">≈</span>';
        var stile = e.escludi ? 'opacity:.45;text-decoration:line-through' : '';
        return '<tr style="' + stile + '">' +
            '<td><strong>' + escapeHtml(e.numero) + '</strong><div style="font-size:11px;color:var(--text-light)">' + formatDateIt(e.data) + ' · ' + escapeHtml(e.statoSdi || '—') + '</div></td>' +
            '<td style="font-size:12px">' + escapeHtml(e.descrizione) + ' ' + fonte + '</td>' +
            '<td style="text-align:right">' + formatCurrency(e.imponibile) + '</td>' +
            '<td style="text-align:right">' + formatCurrency(e.iva) + '</td>' +
            '<td style="text-align:right"><strong>' + formatCurrency(e.lordo) + '</strong></td>' +
            '<td><button class="btn btn-sm" title="Cambia mese di competenza / escludi" onclick="rfEditEmessa(\'' + e.ficId + '\')">✏️</button></td>' +
        '</tr>';
    }).join('');
    document.getElementById('rfTblRicavi').innerHTML = ricaviHtml || '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:24px">Nessuna fattura emessa con competenza ' + meseLabel(mese) + '</td></tr>';
    document.getElementById('rfTotImponibile').innerHTML = '<strong>' + formatCurrency(tot.ricaviImponibile) + '</strong>';
    document.getElementById('rfTotIva').innerHTML = formatCurrency(tot.ricaviIva);
    document.getElementById('rfTotLordo').innerHTML = '<strong>' + formatCurrency(tot.ricaviLordo) + '</strong>';

    // === COSTI: voci da fattura (FIC) + voci manuali (costiMensili) ===
    var costiData = (await loadCostiMese(mese)) || {};
    rfState.costi = costiData;
    var perVoce = tot.costiPerVoce || {};
    var haRicevute = !!(fm && fm.ricevuteDisponibili !== false && ricevute.length);
    var compensiDriver = parseFloat(costiData.compensiDriver) || 0;
    var valori = {};
    var totCosti = 0, costiHtml = '';
    var haBuste = !!(costiData.bustePaga && costiData.bustePaga.n > 0);
    COSTI_VOCI.forEach(function(v) {
        var val, origine = '';
        if (v.daFattura && haRicevute && perVoce[v.key] !== undefined) { val = perVoce[v.key]; origine = ' <span style="font-size:10px;color:var(--accent)">(da fatture)</span>'; }
        else if (haBuste && VOCI_BUSTE.indexOf(v.key) >= 0) { val = parseFloat(costiData[v.key]) || 0; origine = ' <span style="font-size:10px;color:var(--accent)">(da buste paga)</span>'; }
        else if (v.key === 'f24') {
            // F24 unico per la società: dai PDF caricati (f24Doc) o a mano; la quota Wash Hub
            // (pro-quota imponibile INPS dalle buste) non è un costo Last Mile
            var haF24 = !!(costiData.f24Doc && costiData.f24Doc.n > 0);
            var q = (haBuste && costiData.bustePaga.quotaWashhubF24 > 0) ? costiData.bustePaga.quotaWashhubF24 : 0;
            val = (costiData.f24 !== undefined ? parseFloat(costiData.f24) || 0 : v.default) * (1 - q);
            var note = [];
            if (haF24) note.push('da ' + costiData.f24Doc.n + ' F24 caricat' + (costiData.f24Doc.n === 1 ? 'o' : 'i'));
            if (q) note.push('quota Last Mile ' + Math.round((1 - q) * 100) + '%, il ' + Math.round(q * 100) + '% è Wash Hub');
            origine = note.length ? ' <span style="font-size:10px;color:var(--accent)">(' + note.join('; ') + ')</span>' : '';
        }
        else if (v.key === 'compensiDriver') val = compensiDriver;
        else val = costiData[v.key] !== undefined ? parseFloat(costiData[v.key]) || 0 : (v.default || 0);
        valori[v.key] = val;
        totCosti += val;
        costiHtml += '<tr><td>' + v.label + origine + '</td><td style="text-align:right">' + formatCurrency(val) + '</td></tr>';
    });
    document.getElementById('rfTblCosti').innerHTML = costiHtml;
    document.getElementById('rfTotCosti').innerHTML = '<strong>' + formatCurrency(totCosti) + '</strong>';

    // === FATTURE RICEVUTE (dettaglio con classificazione) ===
    var ricEl = document.getElementById('rfTblRicevute');
    if (ricEl) {
        var selA = function(r) {
            return '<select class="input" style="padding:4px 6px;font-size:12px;margin:0" onchange="rfClassifica(\'' + r.ficId + '\',\'' + (r.fornitoreId || '') + '\',\'azienda\',this.value)">' +
                Object.keys(AZIENDE_FATTURA).map(function(k) { return '<option value="' + k + '"' + (r.azienda === k ? ' selected' : '') + '>' + AZIENDE_FATTURA[k] + '</option>'; }).join('') + '</select>';
        };
        var selV = function(r) {
            return '<select class="input" style="padding:4px 6px;font-size:12px;margin:0" onchange="rfClassifica(\'' + r.ficId + '\',\'' + (r.fornitoreId || '') + '\',\'voce\',this.value)">' +
                VOCI_FATTURA.map(function(v) { return '<option value="' + v.key + '"' + (r.voce === v.key ? ' selected' : '') + '>' + v.label + '</option>'; }).join('') + '</select>';
        };
        // Le fatture dei fornitori Wash Hub non riguardano Last Mile: nascoste di default
        var nWashHub = ricevute.filter(function(r) { return r.azienda === 'washhub'; }).length;
        var visibili = rfState.mostraWashHub ? ricevute : ricevute.filter(function(r) { return r.azienda !== 'washhub'; });
        var rigaWH = nWashHub ? '<tr><td colspan="6" style="font-size:12px;color:var(--text-muted);text-align:center">' + nWashHub + ' fatture di fornitori Wash Hub ' + (rfState.mostraWashHub ? 'mostrate' : 'nascoste') + ' — <a href="#" onclick="rfState.mostraWashHub=!rfState.mostraWashHub;renderReportFinanziario();return false">' + (rfState.mostraWashHub ? 'nascondi' : 'mostra') + '</a></td></tr>' : '';
        ricEl.innerHTML = rigaWH + visibili.map(function(r) {
            var stile = (r.escludi || r.azienda === 'washhub') ? 'opacity:.5' : '';
            var fonte = r.competenzaFonte === 'manuale' ? ' ✎' : '';
            // Fattura su più mesi: qui c'è la sola quota del mese
            var quota = r.ripartita ? '<div style="font-size:11px;color:var(--accent)" title="Ripartita in parti uguali su ' + escapeHtml(r.ripartita.mesi.map(meseLabel).join(', ')) + '">quota di ' + r.ripartita.mesi.length + ' mesi · fattura ' + formatCurrency(r.ripartita.imponibile) + '</div>' : '';
            var daReg = r.daRegistrare ? ' <span title="Arrivata su Fatture in Cloud, non ancora registrata (si registra dopo il pagamento)" style="font-size:10px;color:var(--warning)">da registrare</span>' : '';
            return '<tr style="' + stile + '">' +
                '<td>' + formatDateIt(r.data) + fonte + '<div style="font-size:11px;color:var(--text-light)">' + escapeHtml(r.numero || '') + daReg + '</div></td>' +
                '<td><strong>' + escapeHtml(r.fornitore) + '</strong><div style="font-size:11px;color:var(--text-muted)">' + escapeHtml(r.descrizione) + '</div></td>' +
                '<td style="text-align:right">' + formatCurrency(r.imponibile) + '<div style="font-size:11px;color:var(--text-light)">lordo ' + formatCurrency(r.lordo) + '</div>' + quota + '</td>' +
                '<td>' + selA(r) + '</td>' +
                '<td>' + selV(r) + '</td>' +
                '<td><button class="btn btn-sm" title="Cambia mese di competenza / escludi" onclick="rfEditRicevuta(\'' + r.ficId + '\')">✏️</button></td>' +
            '</tr>';
        }).join('');
        if (!ricEl.innerHTML) ricEl.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:24px">' + (fm && fm.ricevuteDisponibili === false ? 'Fatture ricevute non disponibili (permesso token FIC)' : 'Nessuna fattura ricevuta con competenza ' + meseLabel(mese)) + '</td></tr>';
    }

    await renderBustePaga(mese, costiData);
    renderF24(mese, costiData);

    // === CONSEGNE E MARGINE PER CITTÀ (rapporti app driver) ===
    var perCitta = {};
    var totConsegne = 0;
    (state.reportDriver || []).forEach(function(r) {
        var area = r.area || '?';
        perCitta[area] = perCitta[area] || { consegne: 0 };
        perCitta[area].consegne += r.numConsegne || 0;
        totConsegne += r.numConsegne || 0;
    });
    var cittaEl = document.getElementById('rfTblCitta');
    if (cittaEl) {
        var driverPerCitta = {}, totDriverAttivi = 0;
        (state.driverList || []).forEach(function(dr) {
            if (dr.attivo === false) return;
            driverPerCitta[dr.citta || '?'] = (driverPerCitta[dr.citta || '?'] || 0) + 1;
            totDriverAttivi++;
        });
        var costiUfficio = totCosti - valori.compensiDriver;
        // Stipendi driver per città: dalle buste paga (netti reali per città del
        // driver in anagrafica) quando ci sono, altrimenti quota fissa sui driver attivi
        var nettiCitta = (costiData.bustePaga && costiData.bustePaga.perCitta) || null;
        if (nettiCitta) Object.keys(nettiCitta).forEach(function(a) { if (!perCitta[a]) perCitta[a] = { consegne: 0 }; });
        var cittaHtml = '', tcCons = 0, tcFatt = 0, tcCosti = 0, tcMarg = 0;
        Object.keys(perCitta).sort(function(a, b) { return perCitta[b].consegne - perCitta[a].consegne; }).forEach(function(area) {
            var x = perCitta[area];
            var quotaCons = totConsegne > 0 ? x.consegne / totConsegne : 0;
            var fatt = tot.ricaviImponibile * quotaCons; // pro-quota consegne app
            var quotaDriver = nettiCitta ? (nettiCitta[area] || 0) : (totDriverAttivi > 0 ? valori.compensiDriver * ((driverPerCitta[area] || 0) / totDriverAttivi) : 0);
            var quota = quotaDriver + costiUfficio * quotaCons;
            var marg = fatt - quota;
            var margPct = fatt > 0 ? Math.round(marg / fatt * 100) : 0;
            var col = marg >= 0 ? 'var(--success)' : 'var(--danger)';
            tcCons += x.consegne; tcFatt += fatt; tcCosti += quota; tcMarg += marg;
            cittaHtml += '<tr>' +
                '<td><strong>' + area + '</strong> — ' + (AREA_LABELS_RF[area] || area) + '<div style="font-size:10px;color:var(--text-light)">' + (driverPerCitta[area] || 0) + ' driver</div></td>' +
                '<td style="text-align:right">' + x.consegne + '</td>' +
                '<td style="text-align:right">' + formatCurrency(fatt) + '</td>' +
                '<td style="text-align:right;color:var(--text-muted)" title="Driver (' + (nettiCitta ? 'netti buste paga' : 'quota fissa') + '): ' + formatCurrency(quotaDriver) + ' · Ufficio (pro-quota): ' + formatCurrency(costiUfficio * quotaCons) + '">' + formatCurrency(quota) + '</td>' +
                '<td style="text-align:right;font-weight:700;color:' + col + '">' + formatCurrency(marg) + '</td>' +
                '<td style="text-align:right;font-weight:700;color:' + col + '">' + margPct + '%</td>' +
            '</tr>';
        });
        if (cittaHtml) {
            cittaHtml += '<tr class="totals-row"><td><strong>TOTALE</strong></td>' +
                '<td style="text-align:right"><strong>' + tcCons + '</strong></td>' +
                '<td style="text-align:right"><strong>' + formatCurrency(tcFatt) + '</strong></td>' +
                '<td style="text-align:right"><strong>' + formatCurrency(tcCosti) + '</strong></td>' +
                '<td style="text-align:right"><strong style="color:' + (tcMarg >= 0 ? 'var(--success)' : 'var(--danger)') + '">' + formatCurrency(tcMarg) + '</strong></td>' +
                '<td style="text-align:right"><strong>' + (tcFatt > 0 ? Math.round(tcMarg / tcFatt * 100) : 0) + '%</strong></td></tr>';
        }
        cittaEl.innerHTML = cittaHtml || '<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">Nessun rapporto driver nel mese</td></tr>';
    }

    // === KPI ===
    var revenue = tot.ricaviImponibile - totCosti;
    document.getElementById('rfFatturato').textContent = formatCurrency(tot.ricaviImponibile);
    document.getElementById('rfCosti').textContent = formatCurrency(totCosti);
    document.getElementById('rfRevenue').textContent = formatCurrency(revenue);
    document.getElementById('rfRevenue').style.color = revenue >= 0 ? 'var(--success)' : 'var(--danger)';
    document.getElementById('rfConsegne').textContent = formatNumber(totConsegne);

    // === RIEPILOGO P&L ===
    var pct = tot.ricaviImponibile > 0 ? Math.round((revenue / tot.ricaviImponibile) * 100) : 0;
    var righe = COSTI_VOCI.map(function(v) { return valori[v.key] ? plRow(v.label, -valori[v.key], true) : ''; }).join('');
    document.getElementById('rfRiepilogo').innerHTML =
        '<div style="display:flex;flex-direction:column;gap:8px;padding:8px 0">' +
            plRow('Fatturato imponibile (' + emesse.filter(function(e) { return !e.escludi; }).length + ' fatture)', tot.ricaviImponibile, false) +
            plRow('IVA', tot.ricaviIva, false) +
            plRow('Fatturato lordo', tot.ricaviLordo, false) +
            '<div style="border-top:2px solid var(--border);margin:4px 0"></div>' +
            righe +
            '<div style="border-top:2px solid var(--accent);margin:4px 0"></div>' +
            '<div style="display:flex;justify-content:space-between;padding:12px 0;font-size:18px">' +
                '<span style="font-weight:800;color:' + (revenue >= 0 ? 'var(--success)' : 'var(--danger)') + '">REVENUE (Utile netto)</span>' +
                '<span style="font-weight:800;color:' + (revenue >= 0 ? 'var(--success)' : 'var(--danger)') + '">' + formatCurrency(revenue) + ' (' + pct + '%)</span>' +
            '</div>' +
        '</div>';

    await renderStoricoFinanziario();
}

function formatDateIt(ymd) {
    if (!ymd) return '—';
    var p = String(ymd).slice(0, 10).split('-');
    return p.length === 3 ? p[2] + '/' + p[1] + '/' + p[0] : ymd;
}

function plRow(label, value, isCosto) {
    var color = isCosto ? 'var(--danger)' : 'var(--text)';
    return '<div style="display:flex;justify-content:space-between;padding:4px 0">' +
        '<span style="color:var(--text-muted)">' + label + '</span>' +
        '<span style="color:' + color + ';font-weight:600">' + (isCosto ? formatCurrency(Math.abs(value)) : formatCurrency(value)) + '</span></div>';
}

// ── Sync e classificazione (scrivono override/fornitori, poi risincronizzano) ──
async function rfSyncFic() {
    var btn = document.getElementById('btnRfSync');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Sincronizzo…'; }
    try {
        var out = await ficCall('ficSyncFatture', {});
        toast('Fatture aggiornate: ' + out.emesse + ' emesse, ' + out.ricevute + ' ricevute', 'success');
        await renderReportFinanziario();
    } catch (e) {
        toast('Sync FIC fallita: ' + e.message, 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = '🔄 Aggiorna da FIC'; }
    }
}

// azienda/voce: si salvano sul FORNITORE (valgono per tutte le sue fatture).
async function rfClassifica(ficId, fornitoreId, campo, valore) {
    try {
        var r = (rfState.fm && rfState.fm.ricevute || []).find(function(x) { return String(x.ficId) === String(ficId); });
        if (fornitoreId) {
            var upd = { nome: r ? r.fornitore : '', aggiornatoIl: new Date().toISOString(), aggiornatoDa: state.user.email };
            upd[campo] = valore;
            await db.collection('fornitori').doc(String(fornitoreId)).set(upd, { merge: true });
        } else {
            var ov = {}; ov[campo] = valore;
            await db.collection('fattureOverride').doc('ricevuta_' + ficId).set(ov, { merge: true });
        }
        await rfSyncFic();
    } catch (e) { toast('Errore: ' + e.message, 'error'); }
}

function rfEditEmessa(ficId) { rfEditCompetenza('emessa', ficId); }
function rfEditRicevuta(ficId) { rfEditCompetenza('ricevuta', ficId); }

// Mesi da `da` ad `a` compresi (al più 13: oltre i 12 il salvataggio rifiuta)
function rfMesiTra(da, a) {
    var out = [], p = da.split('-').map(Number), y = p[0], m = p[1];
    for (var k = da; k <= a && out.length < 13; k = y + '-' + String(m).padStart(2, '0')) { out.push(k); m++; if (m > 12) { m = 1; y++; } }
    return out;
}

// Elenco dei mesi scelti nella finestra: null se il periodo non è valido
function rfMesiScelti() {
    var da = document.getElementById('rfOvMese').value, el = document.getElementById('rfOvMeseFino'), a = el ? el.value : '';
    if (!/^\d{4}-\d{2}$/.test(da) || (a && !/^\d{4}-\d{2}$/.test(a)) || (a && a < da)) return null;
    var mesi = a ? rfMesiTra(da, a) : [da];
    return mesi.length > 12 ? null : mesi;
}

function rfAnteprimaQuote(importo) {
    var el = document.getElementById('rfOvQuote'), mesi = rfMesiScelti();
    if (!el) return;
    if (!mesi) el.textContent = 'Periodo non valido (al più 12 mesi, il secondo dopo il primo).';
    else if (mesi.length < 2) el.textContent = 'Tutta la fattura su ' + meseLabel(mesi[0]) + '.';
    else el.textContent = mesi.length + ' mesi in parti uguali: ' + formatCurrency(importo / mesi.length) + ' al mese (' + mesi.map(meseLabel).join(', ') + ').';
}

function rfEditCompetenza(tipo, ficId) {
    var lista = (rfState.fm && rfState.fm[tipo === 'emessa' ? 'emesse' : 'ricevute']) || [];
    var r = lista.find(function(x) { return String(x.ficId) === String(ficId); });
    if (!r) return;
    // Ricevuta su più mesi: la riga porta la quota, qui si lavora sull'importo intero
    var intero = r.ripartita ? r.ripartita.imponibile : r.imponibile;
    var mesi = r.ripartita ? r.ripartita.mesi : [r.meseCompetenza];
    var fino = tipo === 'ricevuta' ? '<div class="form-group"><label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px">Fino al mese (solo se la fattura copre più mesi)</label>' +
        '<input type="month" id="rfOvMeseFino" class="input" value="' + escapeHtml(mesi.length > 1 ? mesi[mesi.length - 1] : '') + '" oninput="rfAnteprimaQuote(' + Number(intero) + ')">' +
        '<div id="rfOvQuote" style="font-size:12px;color:var(--text-muted);margin-top:6px"></div></div>' : '';
    var html = '<p style="color:var(--text-muted);font-size:13px;margin-bottom:12px">' + escapeHtml(r.descrizione || r.fornitore || r.cliente || '') + '<br>' + formatDateIt(r.data) + ' · ' + formatCurrency(intero) + '</p>' +
        '<div class="form-group"><label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px">Mese di competenza</label>' +
        '<input type="month" id="rfOvMese" class="input" value="' + escapeHtml(mesi[0]) + '"' + (fino ? ' oninput="rfAnteprimaQuote(' + Number(intero) + ')"' : '') + '></div>' + fino +
        '<label style="display:flex;align-items:center;gap:8px;margin:12px 0;font-size:13px"><input type="checkbox" id="rfOvEscludi"' + (r.escludi ? ' checked' : '') + '> Escludi dal report</label>' +
        '<button class="btn btn-primary" style="width:100%" onclick="rfSalvaCompetenza(\'' + tipo + '\',\'' + ficId + '\')">Salva</button>';
    openModal('Competenza fattura ' + escapeHtml(r.numero || ''), html);
    if (fino) rfAnteprimaQuote(intero);
}

async function rfSalvaCompetenza(tipo, ficId) {
    var mesi = rfMesiScelti();
    if (!mesi) { toast('Mese non valido', 'error'); return; }
    try {
        var ov = { meseCompetenza: mesi[0], escludi: document.getElementById('rfOvEscludi').checked, aggiornatoIl: new Date().toISOString(), aggiornatoDa: state.user.email };
        // Più mesi: il sync ripartisce in parti uguali; elenco vuoto = un mese solo (toglie una ripartizione di prima)
        if (tipo === 'ricevuta') ov.mesiCompetenza = mesi.length > 1 ? mesi : [];
        await db.collection('fattureOverride').doc(tipo + '_' + ficId).set(ov, { merge: true });
        closeModal();
        await rfSyncFic();
    } catch (e) { toast('Errore: ' + e.message, 'error'); }
}

// ── Costi manuali (voci senza fattura) ──
async function loadCostiMese(mese) {
    try {
        var doc = await db.collection('costiMensili').doc(mese).get();
        if (doc.exists) return doc.data();
    } catch(e) { console.warn('Costi load:', e); }
    return null;
}

async function saveCostiMese(mese, data) {
    try {
        await db.collection('costiMensili').doc(mese).set(data, { merge: true });
        toast('Costi salvati', 'success');
    } catch(e) { toast('Errore: ' + e.message, 'error'); }
}

function openEditCosti() {
    var mese = state.meseCorrente;
    var fm = rfState.fm;
    var perVoce = (fm && fm.totali && fm.totali.costiPerVoce) || {};
    var haRicevute = !!(fm && fm.ricevuteDisponibili !== false && (fm.ricevute || []).length);
    var costi = rfState.costi || {};
    var haBuste = !!(costi.bustePaga && costi.bustePaga.n > 0);
    var html = '<p style="margin-bottom:16px;color:var(--text-muted);font-size:13px">Costi manuali per <strong>' + meseLabel(mese) + '</strong>. Le voci coperte da fatture ricevute o buste paga sono già compilate e non si modificano qui.</p>';
    COSTI_VOCI.forEach(function(v) {
        var daFic = v.daFattura && haRicevute && perVoce[v.key] !== undefined;
        var daBuste = haBuste && VOCI_BUSTE.indexOf(v.key) >= 0;
        var daF24 = v.key === 'f24' && !!(costi.f24Doc && costi.f24Doc.n > 0);
        var nota = daFic ? ' <span style="color:var(--accent)">(da fatture: ' + formatCurrency(perVoce[v.key]) + ')</span>' : daBuste ? ' <span style="color:var(--accent)">(da buste paga: ' + formatCurrency(parseFloat(costi[v.key]) || 0) + ')</span>' : daF24 ? ' <span style="color:var(--accent)">(da F24 caricati: ' + formatCurrency(parseFloat(costi.f24) || 0) + ')</span>' : '';
        html += '<div class="form-group" style="margin-bottom:10px">' +
            '<label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px">' + v.label + nota + '</label>' +
            '<input type="number" id="costo_' + v.key + '" class="input" value="' + (v.default || 0) + '" step="0.01" style="margin-bottom:0"' + ((daFic || daBuste || daF24) ? ' disabled' : '') + '>' +
            '</div>';
    });
    html += '<button class="btn btn-primary" onclick="doSaveCosti()" style="width:100%;margin-top:12px">Salva costi</button>';
    openModal('Costi mensili — ' + meseLabel(mese), html);
    loadCostiMese(mese).then(function(data) {
        if (!data) return;
        COSTI_VOCI.forEach(function(v) {
            var el = document.getElementById('costo_' + v.key);
            if (el && data[v.key] !== undefined) el.value = data[v.key];
        });
    });
}

async function doSaveCosti() {
    var btn = document.querySelector('[onclick="doSaveCosti()"]');
    if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    var mese = state.meseCorrente;
    var data = { mese: mese, updatedAt: new Date().toISOString() };
    COSTI_VOCI.forEach(function(v) {
        var el = document.getElementById('costo_' + v.key);
        if (el && !el.disabled) data[v.key] = parseFloat(el.value) || 0;
    });
    try {
        await saveCostiMese(mese, data);
        closeModal();
        renderReportFinanziario();
    } catch (e) {
        toast('Errore salvataggio costi', 'error');
        console.error('doSaveCosti error:', e);
    } finally {
        if (btn) btn.disabled = false;
    }
}

// ── Storico: ricavi da fattureMese, costi da fattureMese (voci da fattura) + costiMensili ──
async function renderStoricoFinanziario() {
    var el = document.getElementById('rfTblStorico');
    try {
        var mesi = [];
        var now = new Date();
        for (var i = 0; i < 12; i++) {
            var d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            mesi.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
        }
        var fmMap = {}, costiMap = {};
        (await db.collection('fattureMese').where('mese', '>=', mesi[mesi.length - 1]).get()).forEach(function(doc) { fmMap[doc.id] = doc.data(); });
        // costiMensili è riservata al superadmin: per gli altri lo storico mostra solo i ricavi
        try {
            (await db.collection('costiMensili').where('mese', '>=', mesi[mesi.length - 1]).get()).forEach(function(doc) { costiMap[doc.id] = doc.data(); });
        } catch (e) { console.warn('storico costi non leggibili:', e.message); }

        var html = '';
        var serie = []; // per il grafico: { mese, ricavi, costi, revenue, haDati }
        mesi.forEach(function(m) {
            var fm = fmMap[m], costi = costiMap[m] || {};
            var tot = fm && fm.totali;
            if (!tot && !Object.keys(costi).length) {
                serie.push({ mese: m, ricavi: 0, costi: 0, revenue: 0, haDati: false });
                html += '<tr style="opacity:0.4"><td>' + meseLabel(m) + '</td><td colspan="4" style="text-align:center;color:var(--text-muted);font-size:12px">Nessun dato</td></tr>';
                return;
            }
            var perVoce = (tot && tot.costiPerVoce) || {};
            var haRicevute = !!(fm && fm.ricevuteDisponibili !== false && (fm.ricevute || []).length);
            var totC = 0;
            var qWH = (costi.bustePaga && costi.bustePaga.n > 0 && costi.bustePaga.quotaWashhubF24) || 0;
            COSTI_VOCI.forEach(function(v) {
                if (v.daFattura && haRicevute && perVoce[v.key] !== undefined) totC += perVoce[v.key];
                else if (v.key === 'compensiDriver') totC += parseFloat(costi.compensiDriver) || 0;
                else if (v.key === 'f24') totC += (costi.f24 !== undefined ? parseFloat(costi.f24) || 0 : v.default) * (1 - qWH);
                else totC += costi[v.key] !== undefined ? parseFloat(costi[v.key]) || 0 : (v.default || 0);
            });
            var ricavi = tot ? tot.ricaviImponibile : 0;
            var rev = ricavi - totC;
            serie.push({ mese: m, ricavi: ricavi, costi: totC, revenue: rev, haDati: !!tot });
            html += '<tr' + (m === state.meseCorrente ? ' style="background:rgba(34,197,94,0.05)"' : '') + '><td>' + (m === state.meseCorrente ? '<strong>' + meseLabel(m) + '</strong>' : meseLabel(m)) + '</td>' +
                '<td style="text-align:right">' + (tot ? formatCurrency(ricavi) : '—') + '</td>' +
                '<td style="text-align:right">' + formatCurrency(totC) + '</td>' +
                '<td style="text-align:right;font-weight:700;color:' + (rev >= 0 ? 'var(--success)' : 'var(--danger)') + '">' + (tot ? formatCurrency(rev) : '—') + '</td>' +
                '<td style="text-align:right">' + (tot ? (tot.nEmesse || 0) + ' / ' + (tot.nRicevute || 0) : '—') + '</td></tr>';
        });
        el.innerHTML = html || '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">Nessun dato</td></tr>';
        renderGraficoStorico(serie.reverse());
    } catch(e) {
        console.warn('storico:', e);
        el.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">Errore caricamento storico</td></tr>';
    }
}

// ── Buste paga: upload PDF in blocco → CF elaboraBustePaga (Claude legge il cedolino) ──
var CATEGORIA_BUSTA = { driver: 'Driver', rizzuto: 'Rizzuto', faro: 'Faro', ufficio: 'Ufficio / HR', washhub: 'Wash Hub (escluso)' };

async function renderBustePaga(mese, costiData) {
    var el = document.getElementById('rfTblBuste');
    if (!el) return;
    var riep = document.getElementById('rfBusteRiepilogo');
    try {
        var snap = await db.collection('bustePaga').where('mese', '==', mese).get();
        var buste = [];
        snap.forEach(function(d) { buste.push(Object.assign({ id: d.id }, d.data())); });
        buste.sort(function(a, b) { return (a.categoria + a.cognome).localeCompare(b.categoria + b.cognome); });
        var bp = costiData && costiData.bustePaga;
        if (riep) riep.textContent = bp && bp.n ? bp.n + ' cedolini Last Mile · netti driver ' + formatCurrency(costiData.compensiDriver || 0) + ' · lordo ' + formatCurrency(bp.lordoTotale || 0) + (bp.ritenuteDipendente ? ' · ritenute dipendenti ' + formatCurrency(bp.ritenuteDipendente) : '') + (bp.nWashhub ? ' · Wash Hub: ' + bp.nWashhub + ' cedolini, netti ' + formatCurrency(bp.washhubNetti || 0) + ', ' + Math.round((bp.quotaWashhubF24 || 0) * 100) + '% dell\'F24 (esclusi)' : '') : '';
        el.innerHTML = buste.map(function(b) {
            var avvisi = (b.avvisi || []).length ? '<div style="font-size:11px;color:var(--warning)">⚠️ ' + escapeHtml(b.avvisi.join(' · ')) + '</div>' : '';
            return '<tr' + (b.categoria === 'washhub' ? ' style="opacity:.5"' : '') + '>' +
                '<td><strong>' + escapeHtml((b.cognome + ' ' + b.nome).trim()) + '</strong><div style="font-size:11px;color:var(--text-light)">' + escapeHtml(b.codiceFiscale || '') + '</div>' + avvisi + '</td>' +
                '<td><span class="badge badge-info">' + (CATEGORIA_BUSTA[b.categoria] || b.categoria) + (b.citta ? ' · ' + escapeHtml(b.citta) : '') + '</span></td>' +
                '<td style="text-align:right"><strong>' + formatCurrency(b.netto) + '</strong></td>' +
                '<td style="text-align:right;color:var(--text-muted)">' + formatCurrency(b.lordo) + '</td>' +
                '<td style="text-align:right;color:var(--text-muted)">' + (b.costoAzienda ? formatCurrency(b.costoAzienda) : '—') + '</td>' +
                '<td><a href="#" onclick="rfApriBusta(\'' + escapeHtml(b.file) + '\');return false" title="Apri PDF">📄</a> ' +
                    '<button class="btn btn-sm btn-danger" title="Elimina cedolino" onclick="rfEliminaBusta(\'' + escapeHtml(b.id) + '\')">🗑️</button></td>' +
            '</tr>';
        }).join('') || '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);padding:24px">Nessuna busta paga caricata per ' + meseLabel(mese) + '</td></tr>';
    } catch (e) {
        console.warn('buste paga:', e);
        el.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-muted)">Errore caricamento buste paga</td></tr>';
    }
}

async function rfCaricaBuste(files) {
    var mese = state.meseCorrente;
    var lista = Array.prototype.slice.call(files || []).filter(function(f) { return /\.pdf$/i.test(f.name); });
    if (!lista.length) { toast('Seleziona uno o più PDF', 'error'); return; }
    var stato = document.getElementById('rfBusteStato');
    var input = document.getElementById('rfBusteFile');
    if (input) input.disabled = true;
    try {
        var paths = [];
        for (var i = 0; i < lista.length; i++) {
            if (stato) stato.textContent = 'Carico ' + (i + 1) + '/' + lista.length + ': ' + lista[i].name;
            var safe = lista[i].name.replace(/[^A-Za-z0-9._-]+/g, '_');
            var path = 'bustePaga/' + mese + '/' + Date.now() + '_' + safe;
            await firebase.storage().ref(path).put(lista[i], { contentType: 'application/pdf' });
            paths.push(path);
        }
        if (stato) stato.textContent = 'Lettura dei cedolini in corso (un PDF con tutte le buste va bene: circa 1 minuto ogni 30 pagine)…';
        var out = await ficCall('elaboraBustePaga', { mese: mese, files: paths });
        var ok = out.esiti.filter(function(x) { return x.stato === 'ok'; }).length;
        var ko = out.esiti.filter(function(x) { return x.stato !== 'ok'; });
        if (stato) stato.innerHTML = ok + ' cedolini letti' + (ko.length ? ', <span style="color:var(--danger)">' + ko.length + ' non letti</span>: ' + ko.map(function(x) { return escapeHtml(x.file.split('/').pop() + ' (' + x.messaggio + ')'); }).join('; ') : '');
        toast(ok + ' buste paga elaborate', ko.length ? 'error' : 'success');
        await renderReportFinanziario();
    } catch (e) {
        if (stato) stato.textContent = 'Errore: ' + e.message;
        toast('Errore buste paga: ' + e.message, 'error');
    } finally {
        if (input) { input.disabled = false; input.value = ''; }
    }
}

async function rfApriBusta(path) {
    try { window.open(await firebase.storage().ref(path).getDownloadURL(), '_blank'); }
    catch (e) { toast('PDF non disponibile: ' + e.message, 'error'); }
}

async function rfEliminaBusta(id) {
    if (!confirm('Eliminare questo cedolino dal mese? Il PDF resta in archivio, i costi vengono ricalcolati.')) return;
    try {
        await db.collection('bustePaga').doc(id).delete();
        await ficCall('elaboraBustePaga', { mese: state.meseCorrente, files: [] });
        await renderReportFinanziario();
    } catch (e) { toast('Errore: ' + e.message, 'error'); }
}

// ── F24: upload PDF → CF elaboraF24 (Claude legge le deleghe) → costiMensili.f24 + f24Doc ──
var SEZIONI_F24 = { erario: 'Erario', inps: 'INPS', regioni: 'Regioni', enti_locali: 'Enti locali', altri: 'INAIL / altri' };

function renderF24(mese, costiData) {
    var el = document.getElementById('rfTblF24');
    if (!el) return;
    var riep = document.getElementById('rfF24Riepilogo');
    var doc = costiData && costiData.f24Doc;
    var moduli = (doc && doc.moduli) || [];
    if (riep) {
        if (doc && doc.n) {
            var sez = Object.keys(SEZIONI_F24).filter(function(k) { return doc.perSezione && doc.perSezione[k]; }).map(function(k) { return SEZIONI_F24[k] + ' ' + formatCurrency(doc.perSezione[k]); });
            riep.textContent = doc.n + ' F24 · totale ' + formatCurrency(doc.totale) + (sez.length ? ' · ' + sez.join(' · ') : '');
        } else riep.textContent = costiData && costiData.f24 !== undefined ? 'Valore manuale: ' + formatCurrency(costiData.f24) : '';
    }
    el.innerHTML = moduli.map(function(m) {
        var sez = Object.keys(SEZIONI_F24).filter(function(k) { return m.sezioni && m.sezioni[k] && (m.sezioni[k].debito || m.sezioni[k].credito); })
            .map(function(k) { var x = m.sezioni[k]; return SEZIONI_F24[k] + ' ' + formatCurrency(x.debito) + (x.credito ? ' <span style="color:var(--text-light)">(−' + formatCurrency(x.credito) + ')</span>' : ''); }).join('<br>');
        var avvisi = (m.avvisi || []).length ? '<div style="font-size:11px;color:var(--warning)">⚠️ ' + escapeHtml(m.avvisi.join(' · ')) + '</div>' : '';
        return '<tr>' +
            '<td><strong>' + formatDateIt(m.dataVersamento) + '</strong>' + (m.quietanzato ? '<div style="font-size:11px;color:var(--success)">quietanzato</div>' : '') + avvisi + '</td>' +
            '<td style="font-size:12px">' + (sez || '—') + '</td>' +
            '<td style="font-size:12px">' + ((m.periodi || []).map(meseLabel).join(', ') || '—') + '</td>' +
            '<td style="text-align:right"><strong>' + formatCurrency(m.saldo) + '</strong></td>' +
            '<td><a href="#" onclick="rfApriF24(\'' + escapeHtml(m.file) + '\');return false" title="Apri PDF">📄</a> ' +
                '<button class="btn btn-sm btn-danger" title="Elimina delega" onclick="rfEliminaF24(\'' + escapeHtml(m.id) + '\')">🗑️</button></td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:24px">Nessun F24 caricato per ' + meseLabel(mese) + (costiData && costiData.f24 !== undefined ? ' — vale il valore manuale ' + formatCurrency(costiData.f24) : '') + '</td></tr>';
}

async function rfCaricaF24(files) {
    var mese = state.meseCorrente;
    var lista = Array.prototype.slice.call(files || []).filter(function(f) { return /\.pdf$/i.test(f.name); });
    if (!lista.length) { toast('Seleziona uno o più PDF', 'error'); return; }
    var stato = document.getElementById('rfF24Stato');
    var input = document.getElementById('rfF24File');
    if (input) input.disabled = true;
    try {
        var paths = [];
        for (var i = 0; i < lista.length; i++) {
            if (stato) stato.textContent = 'Carico ' + (i + 1) + '/' + lista.length + ': ' + lista[i].name;
            var safe = lista[i].name.replace(/[^A-Za-z0-9._-]+/g, '_');
            var path = 'f24/' + mese + '/' + Date.now() + '_' + safe;
            await firebase.storage().ref(path).put(lista[i], { contentType: 'application/pdf' });
            paths.push(path);
        }
        if (stato) stato.textContent = 'Lettura degli F24 in corso…';
        var out = await ficCall('elaboraF24', { mese: mese, files: paths });
        var ok = out.esiti.filter(function(x) { return x.stato === 'ok'; });
        var ko = out.esiti.filter(function(x) { return x.stato !== 'ok'; });
        if (stato) stato.innerHTML = ok.length + ' deleghe lette, totale ' + formatCurrency(out.riepilogo.totale) + (ko.length ? ', <span style="color:var(--danger)">' + ko.length + ' non lette</span>: ' + ko.map(function(x) { return escapeHtml(x.messaggio); }).join('; ') : '');
        toast(ok.length + ' F24 elaborati', ko.length ? 'error' : 'success');
        await renderReportFinanziario();
    } catch (e) {
        if (stato) stato.textContent = 'Errore: ' + e.message;
        toast('Errore F24: ' + e.message, 'error');
    } finally {
        if (input) { input.disabled = false; input.value = ''; }
    }
}

async function rfApriF24(path) {
    try { window.open(await firebase.storage().ref(path).getDownloadURL(), '_blank'); }
    catch (e) { toast('PDF non disponibile: ' + e.message, 'error'); }
}

async function rfEliminaF24(id) {
    if (!confirm('Togliere questa delega dal mese? Il PDF resta in archivio, la voce F24 viene ricalcolata (senza deleghe torna al valore manuale).')) return;
    try {
        await ficCall('elaboraF24', { mese: state.meseCorrente, files: [], rimuovi: id });
        await renderReportFinanziario();
    } catch (e) { toast('Errore: ' + e.message, 'error'); }
}

// ── Grafico storico: barre affiancate ricavi/costi per mese (SVG inline, un solo asse €) ──
function renderGraficoStorico(serie) {
    var box = document.getElementById('rfChart');
    if (!box) return;
    var dati = serie.filter(function(d) { return d.haDati; });
    if (!dati.length) { box.innerHTML = ''; return; }
    // dal primo mese con dati in poi (niente mesi vuoti davanti)
    var primo = serie.findIndex(function(d) { return d.haDati; });
    serie = serie.slice(primo);
    var W = 900, H = 220, padL = 64, padR = 12, padT = 10, padB = 28;
    var innerW = W - padL - padR, innerH = H - padT - padB;
    var max = Math.max.apply(null, serie.map(function(d) { return Math.max(d.ricavi, d.costi); })) || 1;
    var step = Math.pow(10, Math.floor(Math.log10(max)));
    var tick = (max / step) <= 2 ? step / 2 : (max / step) <= 5 ? step : step * 2;
    var top = Math.ceil(max / tick) * tick;
    var y = function(v) { return padT + innerH - (v / top) * innerH; };
    var slot = innerW / serie.length;
    var barW = Math.max(6, Math.min(28, (slot - 12) / 2 - 1)); // 2 barre + 2px di aria tra loro
    var mn = ['Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu', 'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'];
    var k = function(v) { return v >= 1000 ? (v / 1000).toFixed(v % 1000 ? 1 : 0).replace('.', ',') + 'k' : String(v); };

    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Fatturato e costi per mese">';
    for (var v = 0; v <= top; v += tick) {
        svg += '<line class="rf-grid" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
               '<text class="rf-axis" x="' + (padL - 8) + '" y="' + (y(v) + 4) + '" text-anchor="end">€' + k(v) + '</text>';
    }
    serie.forEach(function(d, i) {
        var cx = padL + slot * i + slot / 2;
        var xR = cx - barW - 1, xC = cx + 1;
        var p = d.mese.split('-');
        svg += '<text class="rf-axis" x="' + cx + '" y="' + (H - 8) + '" text-anchor="middle">' + mn[parseInt(p[1], 10) - 1] + (p[1] === '01' || i === 0 ? ' ' + p[0].slice(2) : '') + '</text>';
        if (!d.haDati) return;
        var hR = Math.max(0, y(0) - y(d.ricavi)), hC = Math.max(0, y(0) - y(d.costi));
        svg += '<rect class="rf-bar ricavi" x="' + xR + '" y="' + (y(0) - hR) + '" width="' + barW + '" height="' + hR + '"/>' +
               '<rect class="rf-bar costi" x="' + xC + '" y="' + (y(0) - hC) + '" width="' + barW + '" height="' + hC + '"/>' +
               '<rect class="rf-hit" x="' + (padL + slot * i) + '" y="' + padT + '" width="' + slot + '" height="' + innerH + '" data-i="' + i + '"/>';
    });
    svg += '<line class="rf-grid" x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y(0) + '" y2="' + y(0) + '" style="stroke:var(--text-light)"/></svg>';
    box.innerHTML = '<div class="rf-legend"><span><i style="background:#0284c7"></i>Fatturato imponibile</span><span><i class="rf-legend-costi"></i>Costi</span></div>' + svg + '<div class="rf-tip"></div>';
    var li = box.querySelector('.rf-legend-costi'); if (li) li.style.background = document.documentElement.classList.contains('theme-light') ? '#7c3aed' : '#a855f7';
    var tip = box.querySelector('.rf-tip');
    box.querySelectorAll('.rf-hit').forEach(function(r) {
        r.addEventListener('mousemove', function(ev) {
            var d = serie[parseInt(r.dataset.i, 10)];
            tip.innerHTML = '<b>' + meseLabel(d.mese) + '</b><span>Fatturato ' + formatCurrency(d.ricavi) + '</span><span>Costi ' + formatCurrency(d.costi) + '</span><span style="color:' + (d.revenue >= 0 ? 'var(--success)' : 'var(--danger)') + ';font-weight:600">Revenue ' + formatCurrency(d.revenue) + (d.ricavi > 0 ? ' (' + Math.round(d.revenue / d.ricavi * 100) + '%)' : '') + '</span>';
            tip.style.display = 'block';
            var rb = box.getBoundingClientRect();
            var x = ev.clientX - rb.left + 14, yy = ev.clientY - rb.top - 10;
            if (x + tip.offsetWidth > rb.width) x = ev.clientX - rb.left - tip.offsetWidth - 14;
            tip.style.left = x + 'px'; tip.style.top = yy + 'px';
        });
        r.addEventListener('mouseleave', function() { tip.style.display = 'none'; });
    });
}
