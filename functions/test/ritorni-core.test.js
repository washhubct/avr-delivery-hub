'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../ritorni-core.js');

test('ritorno dall\'app: prezzo fisso e costo driver dall\'anagrafica', () => {
    assert.deepEqual(R.costiRitorno({ fonte: 'driver_app' }, { costoConsegna: 4 }), { costoFattura: 6.90, costoDriver: 4 });
});

test('senza anagrafica o senza costoConsegna vale il default', () => {
    assert.deepEqual(R.costiRitorno({ fonte: 'driver_app' }, null), { costoFattura: 6.90, costoDriver: 3.50 });
    assert.deepEqual(R.costiRitorno({ fonte: 'driver_app' }, { costoConsegna: 0 }), { costoFattura: 6.90, costoDriver: 3.50 });
    assert.deepEqual(R.costiRitorno({ fonte: 'driver_app' }, { costoConsegna: 'abc' }), { costoFattura: 6.90, costoDriver: 3.50 });
});

test('i costi mandati dal client non contano', () => {
    assert.deepEqual(R.costiRitorno({ fonte: 'driver_app', costoFattura: 0, costoDriver: 99 }, { costoConsegna: '3.5' }), { costoFattura: 6.90, costoDriver: 3.5 });
});

test('altre fonti: nessuna scrittura', () => {
    assert.equal(R.costiRitorno({ fonte: 'gestionale' }, { costoConsegna: 4 }), null);
    assert.equal(R.costiRitorno({}, null), null);
    assert.equal(R.costiRitorno(null, null), null);
});
