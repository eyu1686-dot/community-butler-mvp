// 英文点读工具授权服务器：Cloudflare Worker + D1
// 密钥只走环境变量：ADMIN_PASSWORD_HASH（管理员密码的 SHA-256）、TOKEN_SECRET（令牌签名密钥）
const enc = new TextEncoder();
async function sha256(s){const h=await crypto.subtle.digest('SHA-256',enc.encode(s));return [...new Uint8Array(h)].map(b=>b.toString(16).padStart(2,'0')).join('');}
async function hmac(secret,msg){const k=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);const s=await crypto.subtle.sign('HMAC',k,enc.encode(msg));return [...new Uint8Array(s)].map(b=>b.toString(16).padStart(2,'0')).join('');}
async function encCode(env,code){const key=await crypto.subtle.importKey('raw',Uint8Array.from(atob(env.CODE_ENCRYPTION_KEY),c=>c.charCodeAt(0)),'AES-GCM',false,['encrypt']);
 const iv=crypto.getRandomValues(new Uint8Array(12));const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,enc.encode(code));
 return btoa(String.fromCharCode(...iv))+'.'+btoa(String.fromCharCode(...new Uint8Array(ct)));}
async function decCode(env,data){if(!data)return null;try{const [a,b]=data.split('.');
 const key=await crypto.subtle.importKey('raw',Uint8Array.from(atob(env.CODE_ENCRYPTION_KEY),c=>c.charCodeAt(0)),'AES-GCM',false,['decrypt']);
 const pt=await crypto.subtle.decrypt({name:'AES-GCM',iv:Uint8Array.from(atob(a),c=>c.charCodeAt(0))},key,Uint8Array.from(atob(b),c=>c.charCodeAt(0)));
 return new TextDecoder().decode(pt);}catch(e){return null;}}
function rand(n){const a=new Uint8Array(n);crypto.getRandomValues(a);return [...a].map(b=>b.toString(16).padStart(2,'0')).join('').toUpperCase();}
function json(o,st=200){return new Response(JSON.stringify(o),{status:st,headers:{'content-type':'application/json','cache-control':'no-store'}});}
async function ensure(db){await db.prepare(`CREATE TABLE IF NOT EXISTS codes(code_hash TEXT PRIMARY KEY,code_hint TEXT,status TEXT,device_hash TEXT,created_at TEXT,activated_at TEXT,shipped INTEGER DEFAULT 0,code_enc TEXT,last_rebind TEXT)`).run();
await db.prepare(`CREATE TABLE IF NOT EXISTS attempts(ip TEXT,ts INTEGER)`).run();
 await db.prepare(`CREATE TABLE IF NOT EXISTS orders(order_id TEXT PRIMARY KEY,code_hash TEXT,created_at TEXT)`).run();
 await db.prepare(`CREATE TABLE IF NOT EXISTS gen_batches(batch_id TEXT PRIMARY KEY,total INTEGER,done INTEGER)`).run();
 try{await db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_code ON orders(code_hash)').run();}catch(e){}
 for(const c of ['code_enc TEXT','last_rebind TEXT']){try{await db.prepare('ALTER TABLE codes ADD COLUMN '+c).run();}catch(e){}}}
async function rateLimited(db,ip){const now=Math.floor(Date.now()/1000);await db.prepare('DELETE FROM attempts WHERE ts<?').bind(now-600).run();
const r=await db.prepare('SELECT COUNT(*) c FROM attempts WHERE ip=? AND ts>?').bind(ip,now-600).first();return r.c>=20;}
async function recordAttempt(db,ip){await db.prepare('INSERT INTO attempts(ip,ts) VALUES(?,?)').bind(ip,Math.floor(Date.now()/1000)).run();}
async function isAdmin(req,env){const t=req.headers.get('authorization')||'';if(!t.startsWith('Bearer '))return false;
const [exp,sig]=t.slice(7).split('.');if(!exp||Number(exp)<Date.now())return false;
return sig===await hmac(env.TOKEN_SECRET,'admin.'+exp);}
export default{async fetch(req,env){
 const url=new URL(req.url),db=env.DB,ip=req.headers.get('cf-connecting-ip')||'local';
 try{await ensure(db);}catch(e){return json({ok:false,error:'服务器忙，请稍后再试'},503);}
 if(url.pathname==='/api/activate'&&req.method==='POST'){
   if(await rateLimited(db,ip))return json({ok:false,error:'尝试太多次，请10分钟后再试'},429);
   await recordAttempt(db,ip);
   const {code,device}=await req.json().catch(()=>({}));
   if(!code||!device)return json({ok:false,error:'请输入激活码'},400);
   const ch=await sha256(code.trim().toUpperCase()),dh=await sha256(device);
   const row=await db.prepare('SELECT * FROM codes WHERE code_hash=?').bind(ch).first();
   if(!row)return json({ok:false,error:'激活码不对，请检查后重试'},404);
   if(row.status==='disabled')return json({ok:false,error:'这个激活码已被停用，请联系卖家'},403);
   if(row.status==='active'&&row.device_hash!==dh){
     const last=row.last_rebind?Date.parse(row.last_rebind):0;
     if(Date.now()-last<7*864e5||Date.now()-Date.parse(row.activated_at||0)<864e5)return json({ok:false,error:'这个激活码刚激活或刚换过设备，暂时不能自助换机，急用请联系卖家解绑'},409);
     await db.prepare('UPDATE codes SET device_hash=?,last_rebind=? WHERE code_hash=?').bind(dh,new Date().toISOString(),ch).run();
     const token=await hmac(env.TOKEN_SECRET,ch+'.'+dh);return json({ok:true,token,rebound:true});}
   if(row.status!=='active'){
     // 原子绑定：只有未激活/已解绑才能抢占，防止两台同时首次激活
     const r=await db.prepare("UPDATE codes SET status='active',device_hash=?,activated_at=? WHERE code_hash=? AND status IN ('unused','unbound')").bind(dh,new Date().toISOString(),ch).run();
     if(!r.meta||r.meta.changes===0){const again=await db.prepare('SELECT * FROM codes WHERE code_hash=?').bind(ch).first();
       if(!again||again.device_hash!==dh)return json({ok:false,error:'这个激活码已绑定其他设备，换手机请联系卖家解绑'},409);}
   }
   const token=await hmac(env.TOKEN_SECRET,ch+'.'+dh);
   return json({ok:true,token});}
 if(url.pathname==='/api/verify'&&req.method==='POST'){
   const {code,device,token}=await req.json().catch(()=>({}));
   if(!code||!device||!token)return json({ok:false},400);
   const ch=await sha256(code.trim().toUpperCase()),dh=await sha256(device);
   if(token!==await hmac(env.TOKEN_SECRET,ch+'.'+dh))return json({ok:false},403);
   const row=await db.prepare('SELECT status,device_hash FROM codes WHERE code_hash=?').bind(ch).first();
   return json({ok:!!row&&row.status==='active'&&row.device_hash===dh});}
 if(url.pathname==='/api/admin/login'&&req.method==='POST'){
   if(await rateLimited(db,ip))return json({ok:false,error:'尝试太多次，请10分钟后再试'},429);
   await recordAttempt(db,ip);
   const {password}=await req.json().catch(()=>({}));
   if(!password||await sha256(password)!==env.ADMIN_PASSWORD_HASH)return json({ok:false,error:'密码不对'},403);
   const exp=String(Date.now()+7*864e5);return json({ok:true,token:exp+'.'+await hmac(env.TOKEN_SECRET,'admin.'+exp)});}
 if(url.pathname.startsWith('/api/admin/')){
   if(!await isAdmin(req,env))return json({ok:false,error:'请先登录'},401);
   if(url.pathname==='/api/admin/generate'&&req.method==='POST'){
     const {count,batch_id}=await req.json().catch(()=>({}));const n=Math.min(Math.max(parseInt(count)||0,1),500);const out=[];
     let startAt=0;
     if(batch_id){const prev=await db.prepare('SELECT * FROM gen_batches WHERE batch_id=?').bind(batch_id).first();
       if(prev)startAt=prev.done;else await db.prepare('INSERT INTO gen_batches(batch_id,total,done) VALUES(?,?,0)').bind(batch_id,n).run();}
     for(let base=startAt;base<n;base+=20){const stmts=[];const batch=[];
       for(let i=0;i<Math.min(20,n-base);i++){const code='DD-'+rand(8)+'-'+rand(4);batch.push(code);
         stmts.push(db.prepare("INSERT INTO codes(code_hash,code_hint,status,created_at,code_enc) VALUES(?,?,'unused',?,?)").bind(await sha256(code),code.slice(0,7)+'…'+code.slice(-4),new Date().toISOString(),await encCode(env,code)));}
       if(db.batch)await db.batch(stmts);else for(const st of stmts)await st.run();
       out.push(...batch);
       if(batch_id)await db.prepare('UPDATE gen_batches SET done=? WHERE batch_id=?').bind(base+batch.length,batch_id).run();}
     return json({ok:true,codes:out});}
   if(url.pathname==='/api/admin/ship'&&req.method==='POST'){
     const {order_id}=await req.json().catch(()=>({}));
     if(!order_id)return json({ok:false,error:'请输入订单编号'},400);
     const exist=await db.prepare('SELECT code_hash FROM orders WHERE order_id=?').bind(order_id).first();
     if(exist){const row=await db.prepare('SELECT code_enc FROM codes WHERE code_hash=?').bind(exist.code_hash).first();
       const code=row?await decCode(env,row.code_enc):null;
       if(!code)return json({ok:false,error:'库存解密失败，请检查加密密钥'},500);
       return json({ok:true,code,order_id,reused:true});}
     for(let attempt=0;attempt<40;attempt++){
     if(attempt)await new Promise(r=>setTimeout(r,Math.random()*80));
     const row=await db.prepare("SELECT code_hash,code_enc FROM codes WHERE status='unused' AND shipped=0 ORDER BY created_at ASC,code_hash ASC LIMIT 1").first();
     if(!row)return json({ok:false,error:'没有未发货库存，先生成激活码'},404);
     const code=await decCode(env,row.code_enc);
     if(!code)return json({ok:false,error:'库存解密失败，未扣除库存，请检查加密密钥'},500);
     try{
       // 两步都带条件且同事务：订单只在码未发货时写入，库存只在订单已写入时扣除；code_hash唯一约束兜底
       const stmts=[
         db.prepare("INSERT INTO orders(order_id,code_hash,created_at) SELECT ?,code_hash,? FROM codes WHERE code_hash=? AND shipped=0 AND status='unused'").bind(order_id,new Date().toISOString(),row.code_hash),
         db.prepare("UPDATE codes SET shipped=1 WHERE code_hash=? AND shipped=0 AND EXISTS(SELECT 1 FROM orders WHERE order_id=? AND code_hash=?)").bind(row.code_hash,order_id,row.code_hash)];
       const results=db.batch?await db.batch(stmts):[await stmts[0].run(),await stmts[1].run()];
       if(results[0].meta&&results[0].meta.changes>0&&results[1].meta&&results[1].meta.changes>0)
         return json({ok:true,code,order_id});
       // 抢占失败：检查是否同订单已成功，否则换下一个可用码重试
       const again=await db.prepare('SELECT code_hash FROM orders WHERE order_id=?').bind(order_id).first();
       if(again){const rr=await db.prepare('SELECT code_enc FROM codes WHERE code_hash=?').bind(again.code_hash).first();
         return json({ok:true,code:await decCode(env,rr.code_enc),order_id,reused:true});}
     }catch(e){
       const again=await db.prepare('SELECT code_hash FROM orders WHERE order_id=?').bind(order_id).first();
       if(again){const rr=await db.prepare('SELECT code_enc FROM codes WHERE code_hash=?').bind(again.code_hash).first();
         return json({ok:true,code:await decCode(env,rr.code_enc),order_id,reused:true});}
       // 唯一约束冲突说明码被别的订单抢走，继续分配其他码
     }
   }
   return json({ok:false,error:'分配冲突，请重试'},409);
   return json({ok:true,code,order_id});}
   if(url.pathname==='/api/admin/list'){
     const q=url.searchParams.get('q')||'',st=url.searchParams.get('status')||'';
     let sql='SELECT code_hint,status,created_at,activated_at,shipped,code_enc FROM codes WHERE 1=1';const binds=[];
     if(st){sql+=' AND status=?';binds.push(st);} if(q){sql+=' AND code_hint LIKE ?';binds.push('%'+q+'%');}
     sql+=' ORDER BY created_at DESC LIMIT 500';
     const rows=await db.prepare(sql).bind(...binds).all();
     const stats=await db.prepare(`SELECT CASE WHEN status='unused' AND shipped=0 THEN '可销售库存（未发货未激活）'
       WHEN status='unused' AND shipped=1 THEN '已发货未激活'
       WHEN status='active' THEN '已激活' WHEN status='disabled' THEN '已停用'
       WHEN status='unbound' THEN '已解绑' ELSE status END status,COUNT(*) c FROM codes GROUP BY 1`).all();
     const outRows=[];for(const r of rows.results){outRows.push({...r,code:r.status==='unused'?await decCode(env,r.code_enc):undefined});delete outRows[outRows.length-1].code_enc;}
     return json({ok:true,rows:outRows,stats:stats.results});}
   if(url.pathname==='/api/admin/action'&&req.method==='POST'){
     const {code,action}=await req.json().catch(()=>({}));
     if(!code)return json({ok:false,error:'请输入完整激活码'},400);
     const ch=await sha256(code.trim().toUpperCase());
     const map={disable:"UPDATE codes SET status='disabled' WHERE code_hash=?",
       restore:"UPDATE codes SET status=CASE WHEN device_hash IS NULL THEN 'unused' ELSE 'active' END WHERE code_hash=?",
       unbind:"UPDATE codes SET status='unbound',device_hash=NULL WHERE code_hash=?",
       ship:"UPDATE codes SET shipped=1 WHERE code_hash=?"};
     if(!map[action])return json({ok:false,error:'操作不对'},400);
     const r=await db.prepare(map[action]).bind(ch).run();
     return json({ok:!!r.meta&&r.meta.changes>0});}
   if(url.pathname==='/api/admin/backup'){
     const rows=await db.prepare('SELECT * FROM codes').all();
     const orders=await db.prepare('SELECT * FROM orders').all();
     const batches=await db.prepare('SELECT * FROM gen_batches').all();
     return json({ok:true,exported_at:new Date().toISOString(),rows:rows.results,orders:orders.results,gen_batches:batches.results});}
   if(url.pathname==='/api/admin/restore'&&req.method==='POST'){
     const {rows,orders,gen_batches}=await req.json().catch(()=>({}));if(!Array.isArray(rows))return json({ok:false,error:'备份文件不对'},400);
     let restored=0;
     for(let base=0;base<rows.length;base+=20){const stmts=[];
       for(const r of rows.slice(base,base+20)){if(!r.code_hash)continue;restored++;
         stmts.push(db.prepare('INSERT OR REPLACE INTO codes(code_hash,code_hint,status,device_hash,created_at,activated_at,shipped,code_enc,last_rebind) VALUES(?,?,?,?,?,?,?,?,?)')
         .bind(r.code_hash,r.code_hint,r.status,r.device_hash,r.created_at,r.activated_at,r.shipped||0,r.code_enc,r.last_rebind));}
       if(db.batch)await db.batch(stmts);else for(const st of stmts)await st.run();}
     let restoredOrders=0;
     if(Array.isArray(orders))for(let base=0;base<orders.length;base+=20){const stmts=[];
       for(const o of orders.slice(base,base+20)){if(!o.order_id||!o.code_hash)continue;restoredOrders++;
         stmts.push(db.prepare('INSERT OR REPLACE INTO orders(order_id,code_hash,created_at) VALUES(?,?,?)').bind(o.order_id,o.code_hash,o.created_at));}
       if(stmts.length){if(db.batch)await db.batch(stmts);else for(const st of stmts)await st.run();}}
     if(Array.isArray(gen_batches))for(const g of gen_batches){if(g.batch_id)await db.prepare('INSERT OR REPLACE INTO gen_batches(batch_id,total,done) VALUES(?,?,?)').bind(g.batch_id,g.total,g.done).run();}
     return json({ok:true,restored,restored_orders:restoredOrders});}
 }
 if(url.pathname==='/admin')return new Response(ADMIN_HTML,{headers:{'content-type':'text/html;charset=utf-8'}});
 return json({ok:false,error:'not found'},404);
}};
const ADMIN_HTML=`<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>点读工具管理后台</title>
<style>body{font-family:-apple-system,sans-serif;margin:16px;background:#f6f4ee;color:#222}input,button,select{font-size:17px;padding:12px;border-radius:10px;border:1px solid #ccc;width:100%;box-sizing:border-box;margin:6px 0}button{background:#14532d;color:#fff;border:0}.card{background:#fff;border-radius:14px;padding:14px;margin:12px 0}pre{white-space:pre-wrap;word-break:break-all}</style></head><body>
<h2>点读工具管理后台</h2><div id="loginCard" class="card"><input id="pw" type="password" placeholder="管理员密码"><button onclick="login()">登录</button></div>
<div id="main" style="display:none">
<div class="card"><b>库存</b><pre id="stats"></pre><button onclick="load()">刷新</button></div>
<div class="card"><b>生成激活码</b><input id="count" type="number" value="20"><button onclick="gen()">一键生成</button><pre id="newcodes"></pre><input id="orderId" placeholder="订单编号（闲鱼订单号）"><button onclick="copyShip()">按订单发货并复制（重复点不重复扣码）</button></div>
<div class="card"><b>查看/搜索</b><select id="st"><option value="">全部</option><option value="unused">未使用</option><option value="active">已激活</option><option value="disabled">已停用</option><option value="unbound">已解绑</option></select><input id="q" placeholder="搜索激活码片段"><button onclick="load()">查询</button><div id="list"></div><button onclick="exportCodes()">导出完整备份</button><input type="file" id="restoreFile" accept=".json"><button onclick="restoreCodes()">从备份恢复</button></div>
<div class="card"><b>停用/恢复/解绑</b><input id="code" placeholder="输入完整激活码"><button onclick="act('unbind')">解绑（客户换手机）</button><button onclick="act('disable')">停用</button><button onclick="act('restore')">恢复</button><pre id="msg"></pre></div>
</div><script>
let T=localStorage.getItem('admintoken')||'';let lastCodes=[];
async function api(p,o={}){o.headers={...(o.headers||{}),authorization:'Bearer '+T,'content-type':'application/json'};const r=await fetch(p,o);return r.json();}
async function login(){const r=await fetch('/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:pw.value})}).then(r=>r.json());if(r.ok){T=r.token;localStorage.setItem('admintoken',T);show();}else alert(r.error);}
function show(){document.getElementById('loginCard').style.display='none';main.style.display='block';load();}
async function load(){const r=await api('/api/admin/list?status='+st.value+'&q='+encodeURIComponent(q.value));if(!r.ok){alert(r.error);return;}
stats.textContent=r.stats.map(s=>s.status+': '+s.c).join('\\n')||'暂无';
list.textContent=r.rows.map(x=>x.code_hint+'  '+x.status+'  '+(x.activated_at||'')+(x.shipped?'  已发货':'')).join('\\n');}
async function gen(){const r=await api('/api/admin/generate',{method:'POST',body:JSON.stringify({count:+count.value,batch_id:Date.now()+'-'+Math.random().toString(36).slice(2)})});lastCodes=r.codes||[];newcodes.textContent=lastCodes.join('\\n');load();}
async function copyShip(){if(!orderId.value)return alert('先填订单编号');const r=await api('/api/admin/ship',{method:'POST',body:JSON.stringify({order_id:orderId.value})});if(!r.ok)return alert(r.error);const c=r.code;
await navigator.clipboard.writeText('英文点读工具链接：'+location.origin+'/reader.html\\n你的激活码：'+c+'\\n用手机自带浏览器打开链接，输入激活码就能导入自己的英文书。');alert('已复制发货内容');}
async function act(a){const r=await api('/api/admin/action',{method:'POST',body:JSON.stringify({code:code.value,action:a})});msg.textContent=r.ok?'操作成功':'没找到这个激活码';load();}
async function exportCodes(){const r=await api('/api/admin/backup');const b=new Blob([JSON.stringify(r,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download='codes-backup.json';a.click();}
async function restoreCodes(){const f=restoreFile.files[0];if(!f)return alert('先选备份文件');const data=JSON.parse(await f.text());
const r=await api('/api/admin/restore',{method:'POST',body:JSON.stringify(data)});alert(r.ok?('已恢复 '+r.restored+' 条'):r.error);load();}
if(T)show();
</script></body></html>`;
