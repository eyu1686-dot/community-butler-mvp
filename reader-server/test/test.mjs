import worker from '../src/worker.js';
import assert from 'node:assert';
import crypto from 'node:crypto';
// 简易 D1 模拟（只实现 worker 用到的语句）
class DB{constructor(){this.codes=new Map();this.attempts=[];}
 prepare(sql){const db=this;return{bind(...a){this.a=a;return this;},
  async run(){const a=this.a||[];
    if(sql.startsWith('CREATE'))return{meta:{changes:0}};
    if(sql.startsWith('DELETE FROM attempts')){db.attempts=db.attempts.filter(t=>t.ts>=a[0]);return{meta:{changes:1}};}
    if(sql.startsWith('INSERT INTO attempts')){db.attempts.push({ip:a[0],ts:a[1]});return{meta:{changes:1}};}
    if(sql.startsWith('INSERT INTO codes')){db.codes.set(a[0],{code_hash:a[0],code_hint:a[1],status:'unused',device_hash:null,created_at:a[2],activated_at:null,shipped:0});return{meta:{changes:1}};}
    if(sql.includes("status='active',device_hash")){const r=db.codes.get(a[2]);if(r&&['unused','unbound'].includes(r.status)){r.status='active';r.device_hash=a[0];r.activated_at=a[1];return{meta:{changes:1}};}return{meta:{changes:0}};}
    const ch=a[0],r=db.codes.get(ch);if(!r)return{meta:{changes:0}};
    if(sql.includes("status='disabled'"))r.status='disabled';
    else if(sql.includes('CASE WHEN'))r.status=r.device_hash?'active':'unused';
    else if(sql.includes("status='unbound'")){r.status='unbound';r.device_hash=null;}
    else if(sql.includes('shipped=1'))r.shipped=1;
    return{meta:{changes:1}};},
  async first(){const a=this.a||[];
    if(sql.includes('COUNT(*) c FROM attempts'))return{c:db.attempts.filter(t=>t.ip===a[0]&&t.ts>a[1]).length};
    if(sql.includes('FROM codes WHERE'))return db.codes.get(a[0])||null;return null;},
  async all(){let rows=[...db.codes.values()];
    if(sql.includes('GROUP BY')){const m={};rows.forEach(r=>m[r.status]=(m[r.status]||0)+1);return{results:Object.entries(m).map(([status,c])=>({status,c}))};}
    return{results:rows};}};}}
const env={DB:new DB(),ADMIN_PASSWORD_HASH:crypto.createHash('sha256').update('test-admin-pw').digest('hex'),TOKEN_SECRET:'test-secret'};
const call=async(p,body,headers={})=>{const r=await worker.fetch(new Request('https://x'+p,{method:body?'POST':'GET',headers:{'content-type':'application/json',...headers},body:body?JSON.stringify(body):undefined}),env);return{st:r.status,j:await r.json().catch(()=>({}))};};
// 管理员登录
let r=await call('/api/admin/login',{password:'wrong'});assert.equal(r.st,403);
r=await call('/api/admin/login',{password:'test-admin-pw'});assert.ok(r.j.ok);const H={authorization:'Bearer '+r.j.token};
// 无登录不能生成
r=await call('/api/admin/generate',{count:1});assert.equal(r.st,401);
// 生成100个
r=await call('/api/admin/generate',{count:100},H);assert.equal(r.j.codes.length,100);assert.equal(new Set(r.j.codes).size,100);
const code=r.j.codes[0];
// 错误码
r=await call('/api/activate',{code:'DD-WRONG',device:'phoneA'});assert.equal(r.st,404);
// 首次激活
r=await call('/api/activate',{code,device:'phoneA'});assert.ok(r.j.ok);const token=r.j.token;
// 同设备重开验证
r=await call('/api/verify',{code,device:'phoneA',token});assert.ok(r.j.ok);
// 第二台设备拒绝
r=await call('/api/activate',{code,device:'phoneB'});assert.equal(r.st,409);
// 两台同时抢新码
const code2=(await call('/api/admin/generate',{count:1},H)).j.codes[0];
const both=await Promise.all([call('/api/activate',{code:code2,device:'p1'}),call('/api/activate',{code:code2,device:'p2'})]);
assert.equal(both.filter(x=>x.j.ok).length,1);
// 解绑后换机
r=await call('/api/admin/action',{code,action:'unbind'},H);assert.ok(r.j.ok);
r=await call('/api/activate',{code,device:'phoneB'});assert.ok(r.j.ok);
// 停用
await call('/api/admin/action',{code,action:'disable'},H);
r=await call('/api/activate',{code,device:'phoneB'});assert.equal(r.st,403);
// 恢复
await call('/api/admin/action',{code,action:'restore'},H);
r=await call('/api/activate',{code,device:'phoneB'});assert.ok(r.j.ok);
// 列表与备份
r=await call('/api/admin/list',null,H);assert.ok(r.j.rows.length>=100);
r=await call('/api/admin/backup',null,H);assert.ok(r.j.rows.length>=100);
// 频率限制
for(let i=0;i<25;i++)r=await call('/api/activate',{code:'DD-X',device:'z'});
assert.equal(r.st,429);
console.log('全部测试通过：登录/生成100/错误码/首次激活/重开验证/第二台拒绝/同时抢码只成一台/解绑换机/停用/恢复/列表/备份/限流');
