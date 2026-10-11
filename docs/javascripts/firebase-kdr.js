/* Firebase RTDB: Batthew's worldwide counters.
   SDK loaded via CDN in main.html, this file inits and exposes helpers. */
(function () {
  'use strict';

  if (typeof firebase === 'undefined' || !firebase.database) {
    console.warn('[Coterie] Firebase SDK unavailable; Batthew KDR disabled.');
    return;
  }

  var app = firebase.initializeApp({
    apiKey: 'AIzaSyAEHxHwfggbE_O51EAkgTA1tq10aGqR5BU',
    authDomain: 'coterie-ttrpg.firebaseapp.com',
    databaseURL: 'https://coterie-ttrpg-default-rtdb.firebaseio.com',
    projectId: 'coterie-ttrpg',
    storageBucket: 'coterie-ttrpg.firebasestorage.app',
    messagingSenderId: '673995949420',
    appId: '1:673995949420:web:0702b25fb6db7c9acb5f49'
  });

  var db = firebase.database(app);
  var ref = db.ref('batthew');

  window.__kdrIncrement = function (key) {
    if (key !== 'bites' && key !== 'meals' && key !== 'deaths') return;
    ref.child(key).set(firebase.database.ServerValue.increment(1));
  };

  var KDR_TIMEOUT_MS = 8000;
  var readWaiters = null;

  window.__kdrRead = function (callback) {
    // Reopening while a read is pending joins that read instead of starting another.
    if (readWaiters) { readWaiters.push(callback); return; }
    var batch = readWaiters = [callback];
    var timer = setTimeout(function () { finish(null); }, KDR_TIMEOUT_MS);
    // A late answer from a timed-out read must not resolve the next read's batch.
    function finish(result) {
      if (readWaiters !== batch) return;
      readWaiters = null;
      clearTimeout(timer);
      batch.forEach(function (cb) {
        try { cb(result); } catch (e) { console.warn('[Coterie] KDR callback failed:', e); }
      });
    }
    ref.once('value', function (snap) {
      var val = snap.val() || {};
      finish({
        bites: val.bites || 0,
        meals: val.meals || 0,
        deaths: val.deaths || 0
      });
    }, function (err) {
      console.warn('[Coterie] KDR read failed:', err);
      finish(null);
    });
  };
})();
