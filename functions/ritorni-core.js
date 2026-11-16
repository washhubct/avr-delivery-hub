'use strict';
// LAST MILE — Ritorni: i costi di un ritorno li decide il server, non l'app
// driver. La CF ritornoCostiServer li scrive alla creazione del documento e
// sovrascrive quelli mandati da un'app vecchia ancora aperta.
// Logica pura, testabile con node --test.

const PREZZO_RITORNO = 6.90;       // fatturato ad Arena per ogni ritorno
const COSTO_DRIVER_DEFAULT = 3.50; // se in anagrafica manca costoConsegna

// Campi di costo di un ritorno creato dall'app driver; null per le altre fonti.
// anag (facoltativa) = doc driverAnagrafica del driver.
function costiRitorno(ritorno, anag) {
    if (!ritorno || ritorno.fonte !== 'driver_app') return null;
    const cc = Number(anag && anag.costoConsegna);
    return { costoFattura: PREZZO_RITORNO, costoDriver: cc > 0 ? Math.round(cc * 100) / 100 : COSTO_DRIVER_DEFAULT };
}

module.exports = { PREZZO_RITORNO, COSTO_DRIVER_DEFAULT, costiRitorno };
