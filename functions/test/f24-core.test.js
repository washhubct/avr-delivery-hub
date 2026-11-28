'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const F = require('../f24-core.js');

const delega = {
    data_versamento: '2026-10-16', codice_fiscale: '06183200879', saldo_finale: 18250.5,
    erario_debito: 9000.5, erario_credito: 0, inps_debito: 10000, inps_credito: 1000, regioni_debito: 200, regioni_credito: 0,
    enti_locali_debito: 50, enti_locali_credito: 0, altri_debito: 0, altri_credito: 0,
    periodi: ['2026-09'], quietanzato: true, note: '',
    tributi: [
        { sezione: 'erario', codice: '1001', periodo: '2026-09', debito: 9000.5, credito: 0 },
        { sezione: 'inps', codice: 'DM10', periodo: '2026-09', debito: 10000, credito: 0 },
        { sezione: 'inps', codice: 'DM10', periodo: '2026-08', debito: 0, credito: 1000 },
        { sezione: 'regioni', codice: '3802', periodo: '2026-09', debito: 200, credito: 0 },
        { sezione: 'enti_locali', codice: '3848', periodo: '2026-09', debito: 50, credito: 0 },
    ],
};

test('id stabile: data + saldo in centesimi; senza data usa la posizione', () => {
    assert.equal(F.idDelega('2026-09', delega, 0), '2026-09_20261016_1825050');
    assert.equal(F.idDelega('2026-09', { data_versamento: '', saldo_finale: 10 }, 2), '2026-09_SENZADATA_1000_2');
});

test('modulo: sezioni, totali, periodi e nessun avviso quando il saldo torna', () => {
    const m = F.moduloDaDelega('2026-09', delega, 0, 'f24/2026-09/x.pdf');
    assert.equal(m.saldo, 18250.5);
    assert.equal(m.totDebiti, 19250.5);
    assert.equal(m.totCrediti, 1000);
    assert.deepEqual(m.sezioni.inps, { debito: 10000, credito: 1000 });
    assert.deepEqual(m.periodi, ['2026-08', '2026-09']);
    assert.equal(m.quietanzato, true);
    assert.deepEqual(m.avvisi, []);
});

test('modulo: avvisi per periodo diverso dal mese e saldo che non torna', () => {
    const m = F.moduloDaDelega('2026-10', Object.assign({}, delega, { saldo_finale: 17000, note: 'ravvedimento' }), 0, 'f');
    assert.equal(m.avvisi.length, 3);
    assert.match(m.avvisi[0], /Periodo di riferimento 2026-08, 2026-09, caricato su 2026-10/);
    assert.match(m.avvisi[1], /non torna/);
    assert.equal(m.avvisi[2], 'ravvedimento');
});

test('modulo: delega a saldo zero segnalata', () => {
    const m = F.moduloDaDelega('2026-09', Object.assign({}, delega, { saldo_finale: 0, inps_credito: 10250.5, erario_credito: 9000.5, periodi: [], tributi: [] }), 0, 'f');
    assert.deepEqual(m.avvisi, ['Delega a saldo zero (compensazione)']);
});

test('riepilogo: totale = somma saldi, per sezione netto crediti', () => {
    const a = F.moduloDaDelega('2026-09', delega, 0, 'f');
    const b = F.moduloDaDelega('2026-09', Object.assign({}, delega, { data_versamento: '2026-10-20', saldo_finale: 300, erario_debito: 0, inps_debito: 0, inps_credito: 0, regioni_debito: 0, enti_locali_debito: 0, altri_debito: 300, tributi: [], periodi: [] }), 0, 'g');
    const r = F.riepilogoF24([a, b]);
    assert.equal(r.n, 2);
    assert.equal(r.totale, 18550.5);
    assert.deepEqual(r.perSezione, { erario: 9000.5, inps: 9000, regioni: 200, enti_locali: 50, altri: 300 });
    assert.deepEqual(F.riepilogoF24([]), { n: 0, totale: 0, perSezione: { erario: 0, inps: 0, regioni: 0, enti_locali: 0, altri: 0 } });
});

// Caso reale di ottobre 2026: delega con scadenza 16/11 e ricevuta Entratel di addebito del 13/11
const modello = { id: '2026-10_20261116_2420245', file: 'f24/2026-10/cli_F24_ottobre_2026.pdf', dataVersamento: '2026-11-16', codiceFiscale: '06183200879', saldo: 24202.45, totDebiti: 28281.07, totCrediti: 4078.62, quietanzato: false, fic: { taxId: 2068370 },
    sezioni: { erario: { debito: 5476.57, credito: 4078.62 }, inps: { debito: 22562.97, credito: 0 }, regioni: { debito: 153.61, credito: 0 }, enti_locali: { debito: 87.92, credito: 0 }, altri: { debito: 0, credito: 0 } } };
const ricevuta = { id: '2026-10_20261113_2420245', file: 'f24/2026-10/posta_31a4b4ed_QUIETANZA.pdf', dataVersamento: '2026-11-13', codiceFiscale: '06183200879', saldo: 24202.45, totDebiti: 0, totCrediti: 0, quietanzato: true, sezioni: {} };

test('stessaDelega: la quietanza con data di addebito diversa dalla scadenza è la stessa delega', () => {
    assert.equal(F.soloRicevuta(ricevuta), true);
    assert.equal(F.soloRicevuta(modello), false);
    assert.equal(F.stessaDelega(modello, ricevuta), true);
    assert.equal(F.stessaDelega(modello, Object.assign({}, ricevuta, { saldo: 24202.40 })), false, 'saldo diverso');
    assert.equal(F.stessaDelega(modello, Object.assign({}, ricevuta, { codiceFiscale: 'ALTRO' })), false, 'codice fiscale diverso');
    assert.equal(F.stessaDelega(modello, Object.assign({}, ricevuta, { dataVersamento: '2026-12-16' })), false, 'un mese dopo');
    // due deleghe vere con lo stesso saldo in date diverse restano distinte
    assert.equal(F.stessaDelega(modello, Object.assign({}, modello, { id: 'z', dataVersamento: '2026-11-13' })), false);
    assert.equal(F.stessaDelega(modello, Object.assign({}, modello, { id: 'z' })), true, 'stessa data');
    assert.equal(F.stessaDelega({ saldo: 10 }, { saldo: 10 }), false, 'senza data non si decide');
});

test('unisciQuietanze: resta il modello con le sezioni, la quietanza non entra nelle somme', () => {
    for (const lista of [[ricevuta, modello], [modello, ricevuta]]) {
        const u = F.unisciQuietanze(lista);
        assert.equal(u.moduli.length, 1);
        const m = u.moduli[0];
        assert.equal(m.id, modello.id);
        assert.equal(m.quietanzato, true);
        assert.equal(m.quietanzaFile, ricevuta.file);
        assert.equal(m.quietanzaData, '2026-11-13');
        assert.equal(m.fic.taxId, 2068370);
        assert.deepEqual(u.uniti, [{ tenuto: modello.id, tolto: ricevuta.id, file: ricevuta.file }]);
        const r = F.riepilogoF24(u.moduli);
        assert.equal(r.n, 1);
        assert.equal(r.totale, 24202.45);
        assert.deepEqual(r.perSezione, { erario: 1397.95, inps: 22562.97, regioni: 153.61, enti_locali: 87.92, altri: 0 });
    }
    assert.equal(modello.quietanzato, false, 'non modifica gli oggetti in ingresso');
});

test('unisciQuietanze: deleghe diverse non si toccano', () => {
    const altra = Object.assign({}, modello, { id: 'inail', saldo: 310.2, totDebiti: 310.2, totCrediti: 0 });
    const u = F.unisciQuietanze([modello, altra]);
    assert.equal(u.moduli.length, 2);
    assert.deepEqual(u.uniti, []);
    assert.deepEqual(F.unisciQuietanze([]), { moduli: [], uniti: [] });
});
