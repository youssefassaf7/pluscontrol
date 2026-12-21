// Plus Control service worker: offline app shell + Web Push alerts for new requests.
const V='pluscontrol-v6',SHELL=['./','index.html','manifest.json','icons/icon-192.png','icons/icon-512.png',
'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js','https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js','https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js','https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.2/dist/jspdf.plugin.autotable.min.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(V).then(c=>Promise.all(SHELL.map(u=>c.add(u).catch(()=>{})))).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(function(k){return Promise.all(k.map(function(x){return x===V?null:caches.delete(x)}))}).then(function(){return self.clients.claim()}).then(function(){return self.clients.matchAll({type:'window'})}).then(function(cs){cs.forEach(function(c){try{c.postMessage({pcSw:'v5'})}catch(e){}})}))});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET')return;
// Navigations (the HTML) are never intercepted: the browser always goes to the network, so a new deploy is picked up on the next open.
if(e.request.mode==='navigate'||(e.request.destination==='document'))return;
if(u.hostname.endsWith('openstreetmap.org'))return;
e.respondWith(fetch(e.request).then(r=>{if(r.ok&&(u.origin===location.origin||u.hostname==='cdn.jsdelivr.net')){const cp=r.clone();caches.open(V).then(c=>c.put(e.request,cp))}return r}).catch(()=>caches.match(e.request)))})

// --- Web Push: show the alert even when the site is closed ---
self.addEventListener('push',e=>{
  let d={};
  try{d=e.data&&e.data.json?e.data.json():JSON.parse(e.data&&e.data.text?e.data.text():'{}')}catch(_){d={}}
  const title=d.title||'Plus Control';
  const opts={body:d.body||'New request',icon:'icons/icon-192.png',badge:'icons/icon-192.png',
    tag:d.tag||'pc-request',renotify:true,data:{url:d.url||'./?open=requests'},vibrate:[90,60,90]};
  e.waitUntil(self.registration.showNotification(title,opts));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const target=(e.notification.data&&e.notification.data.url)||'./?open=requests';
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(list=>{
    for(const c of list){if(c.url.indexOf(self.location.origin)===0){c.focus();try{c.postMessage({open:'requests'})}catch(_){};return}}
    return self.clients.openWindow(target);
  }));
});
