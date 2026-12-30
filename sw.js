// Mengo – Offline-Cache
var CACHE = "fk-v103";
var FILES = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png"];
self.addEventListener("install", function(e){ e.waitUntil(caches.open(CACHE).then(function(c){ return c.addAll(FILES); })); self.skipWaiting(); });
self.addEventListener("activate", function(e){ e.waitUntil(caches.keys().then(function(ks){ return Promise.all(ks.filter(function(k){ return k!==CACHE; }).map(function(k){ return caches.delete(k); })); })); self.clients.claim(); });
self.addEventListener("fetch", function(e){
  var req = e.request, url = new URL(req.url);
  if(req.method!=="GET" || url.origin!==location.origin) return; // Open Food Facts immer live
  // Seiten: zuerst Netz (damit Updates ankommen), offline aus dem Cache
  if(req.mode==="navigate"){
    e.respondWith(fetch(req).then(function(res){ if(res.ok){ var c = res.clone(); caches.open(CACHE).then(function(ca){ ca.put(req, c); }); } return res; }).catch(function(){ return caches.match(req).then(function(r){ return r || caches.match("./index.html"); }); }));
    return;
  }
  // Einstellungen vom Admin (Server-Adresse): immer zuerst frisch
  if(/\/config\.json$/.test(url.pathname)){
    e.respondWith(fetch(req, {cache:"no-store"}).then(function(res){ if(res.ok){ var c = res.clone(); caches.open(CACHE).then(function(ca){ ca.put(req, c); }); } return res; }).catch(function(){ return caches.match(req); }));
    return;
  }
  e.respondWith(caches.match(req).then(function(r){ return r || fetch(req).then(function(res){ if(res.ok){ var c = res.clone(); caches.open(CACHE).then(function(ca){ ca.put(req, c); }); } return res; }); }));
});

// ---------- Erinnerungen (Web-Push) ----------
// Der Server schickt nur einen leeren Anstoß; den Text holen wir hier ab.
function metaGet(k){ return caches.open("fk-meta").then(function(c){ return c.match(k); }).then(function(r){ return r ? r.text() : ""; }).catch(function(){ return ""; }); }
self.addEventListener("push", function(e){
  e.waitUntil(Promise.all([metaGet("/__server"), self.registration.pushManager.getSubscription()]).then(function(a){
    var server = a[0], sub = a[1];
    if(!server || !sub) return [];
    return fetch(server, {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({task:"push_poll", endpoint:sub.endpoint})}).then(function(r){ return r.json(); }).then(function(d){ return (d && d.items) || []; }).catch(function(){ return []; });
  }).then(function(items){
    if(!items.length) items = [{title:"⏰ Mengo", body:"Eine Aufgabe in deiner Freizeit startet jetzt.", tag:"mengo", url:"./"}];
    return Promise.all(items.map(function(it){
      return self.registration.showNotification(it.title, {body:it.body, tag:it.tag||undefined, icon:"./icon-192.png", badge:"./icon-192.png", data:{url:it.url||"./"}, renotify:true, vibrate:[200,100,200]});
    }));
  }));
});
self.addEventListener("notificationclick", function(e){
  e.notification.close();
  var url = new URL((e.notification.data && e.notification.data.url) || "./", self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({type:"window", includeUncontrolled:true}).then(function(cs){
    for(var i=0;i<cs.length;i++){ if(cs[i].url.indexOf(self.registration.scope)===0 && "focus" in cs[i]){ cs[i].postMessage({t:"openUrl", url:url}); return cs[i].focus(); } }
    return self.clients.openWindow(url);
  }));
});
