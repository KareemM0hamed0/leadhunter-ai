// LeadHunter AI — B2B lead management. Leads come ONLY from user import / manual entry;
// this code never invents leads. Opt-out (غير راغب) leads are blocked from outreach
// drafts server-side. Scoring is transparent and rule-based (no external AI service).
// Node, zero dependencies. Runs locally via server.js and on Vercel as a serverless function.
// State is in-memory + data.json locally; for production persistence connect a database.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const DATA_FILE=process.env.LEADHUNTER_DATA||path.join(__dirname,'..','data.json');
const STATUSES=['جديد','مهتم','حيشتري','غير راغب','لم يرد','تواصل وقت آخر'];
const OPT_OUT='غير راغب';
const PLANS={free:{name:'Free',maxLeads:500,maxMembers:2,price:0},starter:{name:'Starter',maxLeads:10000,maxMembers:5,price:199},pro:{name:'Pro',maxLeads:100000,maxMembers:20,price:499}};
let S={users:[],workspaces:[],leads:[],sessions:{},seq:1};
try{if(fs.existsSync(DATA_FILE))S=Object.assign(S,JSON.parse(fs.readFileSync(DATA_FILE,'utf8')))}catch(e){}
const save=()=>{try{fs.writeFileSync(DATA_FILE,JSON.stringify(S))}catch(e){}};
const id=()=>'id'+(S.seq++);
const now=()=>new Date().toISOString();
const hash=p=>{const s=crypto.randomBytes(8).toString('hex');return s+':'+crypto.scryptSync(p,s,32).toString('hex')};
const verify=(p,h)=>{try{const[s,x]=h.split(':');return crypto.timingSafeEqual(Buffer.from(x,'hex'),crypto.scryptSync(p,s,32))}catch(e){return false}};

// ---------- Phone normalization (Saudi-first, generic international fallback) ----------
function normalizePhone(raw){
  let d=String(raw??'').replace(/[٠-٩]/g,c=>'٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/\D/g,'');
  if(!d)return null;
  if(d.startsWith('00'))d=d.slice(2);
  if(d.startsWith('966')&&d.length===12&&d[3]==='5')return '+'+d;          // 9665xxxxxxxx
  if(d.length===10&&d.startsWith('05'))return '+966'+d.slice(1);           // 05xxxxxxxx
  if(d.length===9&&d.startsWith('5'))return '+966'+d;                      // 5xxxxxxxx
  if(d.length>=10&&d.length<=15&&!d.startsWith('0'))return '+'+d;          // other intl
  return null;
}
const isOptOut=lead=>lead.status===OPT_OUT||lead.optOut===true;

// ---------- Transparent rule-based scoring (explainable, NOT external AI) ----------
function scoreLead(lead){
  const f=[];const add=(label,points)=>{if(points)f.push({label,points})};
  add('الحالة: '+lead.status,{'حيشتري':40,'مهتم':30,'تواصل وقت آخر':15,'جديد':10,'لم يرد':5,'غير راغب':0}[lead.status]||0);
  if(lead.name)add('يوجد اسم',10);
  if(lead.company)add('يوجد اسم شركة/منشأة',15);
  if(lead.email)add('يوجد بريد إلكتروني',10);
  if(lead.city)add('توجد مدينة',5);
  const q=Number(lead.quantity)||0;
  add('الكمية المطلوبة: '+q,q>=10?20:q>=5?12:q>=2?6:q>=1?2:0);
  if(lead.followUp)add('موعد متابعة محدد',5);
  if(lead.notes)add('توجد ملاحظات',5);
  const score=Math.min(100,f.reduce((a,x)=>a+x.points,0));
  const grade=isOptOut(lead)?'blocked':score>=70?'hot':score>=40?'warm':'cold';
  return{score,grade,factors:f,method:'تقييم بقواعد شفافة محسوبة على السيرفر (rule-based) — ليس خدمة ذكاء اصطناعي خارجية'};
}

// ---------- CSV parsing + lead import (dedupe by normalized phone) ----------
function parseDelimited(text){
  text=String(text||'').replace(/^﻿/,'');
  const first=text.split(/\r?\n/)[0]||'';
  const delim=first.includes('\t')?'\t':(first.split(';').length>first.split(',').length?';':',');
  const rows=[];let row=[],cell='',q=false;
  for(let i=0;i<text.length;i++){const c=text[i];
    if(q){if(c==='"'){if(text[i+1]==='"'){cell+='"';i++}else q=false}else cell+=c}
    else if(c==='"')q=true;
    else if(c===delim){row.push(cell);cell=''}
    else if(c==='\n'){row.push(cell);rows.push(row);row=[];cell=''}
    else if(c!=='\r')cell+=c;
  }
  if(cell!==''||row.length){row.push(cell);rows.push(row)}
  return rows.filter(r=>r.some(c=>String(c).trim()!=='')).map(r=>r.map(c=>String(c).trim()));
}
const COLS={phone:['phone','mobile','رقم','الجوال','الهاتف','رقم الجوال','whatsapp','واتساب'],
  name:['name','الاسم','اسم العميل','customer'],company:['company','الشركة','المنشأة','business'],
  city:['city','المدينة'],email:['email','البريد','الإيميل','الايميل'],
  quantity:['quantity','qty','الكمية','العدد'],status:['status','الحالة'],
  notes:['notes','note','ملاحظات','الملاحظات'],source:['source','المصدر']};
function importLeads(text,existingPhones,defaultSource){
  const rows=parseDelimited(text);
  const report={total:0,imported:0,duplicates:0,invalid:0,optOut:0};
  const leads=[];if(!rows.length)return{leads,report};
  const head=rows[0].map(h=>h.toLowerCase());
  const map={};for(const k in COLS)map[k]=head.findIndex(h=>COLS[k].some(s=>h===s||h.includes(s)));
  const hasHeader=Object.values(map).some(i=>i>=0);
  const data=hasHeader?rows.slice(1):rows;           // headerless = plain phone list
  if(!hasHeader)map.phone=0;
  const seen=new Set(existingPhones||[]);
  for(const r of data){
    report.total++;
    const get=k=>map[k]>=0?(r[map[k]]||''):'';
    const phone=normalizePhone(get('phone'));
    if(!phone){report.invalid++;continue}
    if(seen.has(phone)){report.duplicates++;continue}
    seen.add(phone);
    const st=STATUSES.includes(get('status'))?get('status'):'جديد';
    const lead={name:get('name'),phone,company:get('company'),city:get('city'),email:get('email'),
      quantity:Number(String(get('quantity')).replace(/[^\d.]/g,''))||0,status:st,optOut:st===OPT_OUT,
      notes:get('notes'),followUp:'',source:get('source')||defaultSource||'import'};
    if(lead.optOut)report.optOut++;
    leads.push(lead);report.imported++;
  }
  return{leads,report};
}

// ---------- Outreach draft (Saudi dialect template; approval-gated; opt-out refused) ----------
function draftOutreach(lead,offer,approved){
  if(isOptOut(lead))return{ok:false,code:'OPT_OUT',error:'هذا العميل «غير راغب» (do-not-contact) — ممنوع إنشاء مسودة تواصل له.'};
  if(approved!==true)return{ok:false,code:'APPROVAL_REQUIRED',error:'لازم توافق صراحةً على إنشاء المسودة أولًا (approved=true).'};
  const o=offer||{};
  const product=o.product||'منتجنا',price=o.price?` بسعر ${o.price} ريال`:'';
  const disc=o.discount?`، وعليك خصم ${o.discount} ريال`:'';
  const fin=o.finalPrice?` ويصير عليك بـ${o.finalPrice} ريال بس`:'';
  const feat=o.features?`\nمن مميزاته: ${o.features}`:'';
  const qty=Number(lead.quantity)>=2?`\nوبما إنك تحتاج ${lead.quantity} حبات، نقدر نرتب لك سعر كمية خاص.`:'';
  const draft=`حياك الله 🌹\nمعك فريق المبيعات، حبيت أعرض عليك ${product}${price}${disc}${fin}.${feat}${qty}\nإذا حاب تعرف التفاصيل أو تطلب، رد علينا هنا ونساعدك على طول.\nوإذا ما تبغى توصلك رسايل منا، رد بكلمة «إيقاف» ونوقف التواصل مباشرة.`;
  return{ok:true,draft,channel:'whatsapp',note:'مسودة فقط — لا تُرسل تلقائيًا؛ راجعها وأرسلها بنفسك.'};
}

// ---------- Analytics from actual leads only ----------
function analytics(leads){
  const byStatus={};STATUSES.forEach(s=>byStatus[s]=0);
  const bySource={},byCity={};let optOut=0,hot=0,scoreSum=0,due=0;
  const today=new Date().toISOString().slice(0,10);
  for(const l of leads){
    byStatus[l.status]=(byStatus[l.status]||0)+1;
    bySource[l.source||'import']=(bySource[l.source||'import']||0)+1;
    if(l.city)byCity[l.city]=(byCity[l.city]||0)+1;
    if(isOptOut(l)){optOut++;continue}
    const sc=scoreLead(l);scoreSum+=sc.score;if(sc.grade==='hot')hot++;
    if(l.followUp&&l.followUp<=today)due++;
  }
  const contactable=leads.length-optOut;
  const interested=(byStatus['مهتم']||0)+(byStatus['حيشتري']||0);
  return{total:leads.length,byStatus,bySource,byCity,optOut,contactable,hot,
    avgScore:contactable?Math.round(scoreSum/contactable):0,dueFollowUps:due,
    conversionRate:contactable?Math.round(interested/contactable*1000)/10:0,
    conversionNote:'نسبة (مهتم + حيشتري) من العملاء القابلين للتواصل (بدون «غير راغب»)'};
}
const escCSV=v=>{let s=String(v??'');if(/^[=+\-@\t\r]/.test(s))s="'"+s;return /[",\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s};

// ---------- HTTP API ----------
function json(res,code,obj){res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj))}
const pubUser=u=>({id:u.id,name:u.name,email:u.email,role:u.role});
const pubLead=l=>({...l,optOut:isOptOut(l),scoring:scoreLead(l)});
const memberOf=(ws,userId)=>ws&&ws.members.find(m=>m.userId===userId);
async function handler(req,res){
  const url=new URL(req.url,'http://x');const p=url.pathname;
  let body='';for await(const c of req)body+=c;let b={};try{b=body?JSON.parse(body):{}}catch(e){return json(res,400,{error:'JSON غير صالح'})}
  const token=(req.headers.authorization||'').replace('Bearer ','');const me=S.users.find(u=>u.id===S.sessions[token]);
  const wsFor=(wsId)=>{const ws=S.workspaces.find(w=>w.id===wsId);return memberOf(ws,me&&me.id)?ws:null};
  try{
  if(p==='/api/register'&&req.method==='POST'){
    if(!b.email||!(b.password||'').length)return json(res,400,{error:'الإيميل وكلمة المرور مطلوبان'});
    if(S.users.some(u=>u.email===b.email))return json(res,409,{error:'الإيميل مسجل'});
    const u={id:id(),name:b.name||'مستخدم',email:b.email,pass:hash(b.password),role:S.users.length===0?'superadmin':'user'};S.users.push(u);
    const ws={id:id(),name:b.workspace||'مساحة عملي',ownerId:u.id,plan:'free',members:[{userId:u.id,role:'owner'}],
      offer:{product:'',price:'',discount:'',finalPrice:'',features:''},
      externalSources:{note:'إعدادات فقط — لا يوجد اتصال فعلي بمصادر خارجية في هذه النسخة، والعملاء يدخلون بالاستيراد أو الإدخال اليدوي فقط.'}};
    S.workspaces.push(ws);
    const t=crypto.randomBytes(16).toString('hex');S.sessions[t]=u.id;save();
    return json(res,200,{token:t,user:pubUser(u),workspace:ws})}
  if(p==='/api/login'&&req.method==='POST'){const u=S.users.find(x=>x.email===b.email);
    if(!u||!verify(b.password||'',u.pass))return json(res,401,{error:'بيانات دخول غير صحيحة'});
    const t=crypto.randomBytes(16).toString('hex');S.sessions[t]=u.id;save();return json(res,200,{token:t,user:pubUser(u)})}
  if(!me)return json(res,401,{error:'سجّل الدخول أولًا'});
  if(p==='/api/bootstrap'){const wss=S.workspaces.filter(w=>memberOf(w,me.id));
    return json(res,200,{user:pubUser(me),workspaces:wss,statuses:STATUSES,plans:PLANS,
      note:'العملاء يدخلون بالاستيراد أو الإدخال اليدوي فقط — لا يتم اختراع أي عميل. الدفع في وضع تجريبي.'})}
  if(p==='/api/workspaces'&&req.method==='POST'){
    const ws={id:id(),name:b.name||'مساحة جديدة',ownerId:me.id,plan:'free',members:[{userId:me.id,role:'owner'}],
      offer:{product:'',price:'',discount:'',finalPrice:'',features:''},externalSources:{note:'إعدادات فقط — لا اتصال فعلي بمصادر خارجية.'}};
    S.workspaces.push(ws);save();return json(res,200,{workspace:ws})}
  if(p==='/api/workspaces/invite'&&req.method==='POST'){const ws=wsFor(b.workspaceId);if(!ws)return json(res,403,{error:'غير مصرح'});
    if(ws.members.length>=PLANS[ws.plan].maxMembers)return json(res,402,{error:'وصلت لحد أعضاء الخطة (الدفع تجريبي)'});
    const u=S.users.find(x=>x.email===b.email);if(!u)return json(res,404,{error:'لا يوجد مستخدم بهذا الإيميل'});
    if(!memberOf(ws,u.id))ws.members.push({userId:u.id,role:b.role||'viewer'});save();return json(res,200,{workspace:ws})}
  if(p==='/api/plan'&&req.method==='POST'){const ws=S.workspaces.find(w=>w.id===b.workspaceId);
    if(!ws||ws.ownerId!==me.id)return json(res,403,{error:'المالك فقط'});
    if(!PLANS[b.plan])return json(res,400,{error:'خطة غير معروفة'});ws.plan=b.plan;save();
    return json(res,200,{workspace:ws,note:'تم التفعيل في وضع الدفع التجريبي، بدون بطاقة حقيقية'})}
  if(p==='/api/settings'&&req.method==='POST'){const ws=wsFor(b.workspaceId);if(!ws)return json(res,403,{error:'غير مصرح'});
    if(b.offer)ws.offer={...ws.offer,...b.offer};
    if(b.externalSources)ws.externalSources={...b.externalSources,note:'إعدادات فقط — لا يوجد اتصال فعلي بمصادر خارجية في هذه النسخة.'};
    save();return json(res,200,{workspace:ws})}
  // ----- leads -----
  if(p==='/api/leads'&&req.method==='GET'){const ws=wsFor(url.searchParams.get('workspaceId'));if(!ws)return json(res,403,{error:'غير مصرح'});
    let list=S.leads.filter(l=>l.workspaceId===ws.id);
    const st=url.searchParams.get('status'),q=(url.searchParams.get('q')||'').trim();
    if(st)list=list.filter(l=>l.status===st);
    if(q)list=list.filter(l=>(l.name+l.phone+l.company+l.city).includes(q));
    return json(res,200,{leads:list.map(pubLead),total:list.length})}
  if(p==='/api/leads'&&req.method==='POST'){const ws=wsFor(b.workspaceId);if(!ws)return json(res,403,{error:'غير مصرح'});
    const phone=normalizePhone(b.phone);if(!phone)return json(res,400,{error:'رقم جوال غير صالح'});
    if(S.leads.some(l=>l.workspaceId===ws.id&&l.phone===phone))return json(res,409,{error:'الرقم موجود مسبقًا في هذه المساحة'});
    if(S.leads.filter(l=>l.workspaceId===ws.id).length>=PLANS[ws.plan].maxLeads)return json(res,402,{error:'وصلت لحد عملاء الخطة (الدفع تجريبي)'});
    const st=STATUSES.includes(b.status)?b.status:'جديد';
    const lead={id:id(),workspaceId:ws.id,name:b.name||'',phone,company:b.company||'',city:b.city||'',
      email:b.email||'',quantity:Number(b.quantity)||0,status:st,optOut:st===OPT_OUT,notes:b.notes||'',
      followUp:b.followUp||'',source:'manual',history:[{from:null,to:st,at:now(),by:me.id}],createdAt:now(),updatedAt:now()};
    S.leads.push(lead);save();return json(res,200,{lead:pubLead(lead)})}
  if(p==='/api/leads/import'&&req.method==='POST'){const ws=wsFor(b.workspaceId);if(!ws)return json(res,403,{error:'غير مصرح'});
    const existing=S.leads.filter(l=>l.workspaceId===ws.id).map(l=>l.phone);
    const {leads,report}=importLeads(b.text||'',existing,b.source||'import');
    if(!report.total)return json(res,400,{error:'لم نجد صفوفًا للاستيراد'});
    if(existing.length+leads.length>PLANS[ws.plan].maxLeads)return json(res,402,{error:`الاستيراد يتجاوز حد خطة ${PLANS[ws.plan].name} (${PLANS[ws.plan].maxLeads} عميل)`,report});
    for(const l of leads)S.leads.push({...l,id:id(),workspaceId:ws.id,
      history:[{from:null,to:l.status,at:now(),by:me.id}],createdAt:now(),updatedAt:now()});
    save();return json(res,200,{report})}
  const lead=S.leads.find(l=>l.id===(b.leadId||url.searchParams.get('leadId')));
  const leadWs=lead&&wsFor(lead.workspaceId);
  if(p==='/api/leads/update'&&req.method==='POST'){if(!lead||!leadWs)return json(res,403,{error:'غير مصرح'});
    if(b.status&&STATUSES.includes(b.status)&&b.status!==lead.status){
      lead.history.push({from:lead.status,to:b.status,at:now(),by:me.id});
      lead.status=b.status;lead.optOut=b.status===OPT_OUT;}
    for(const k of['name','company','city','email','notes','followUp'])if(b[k]!==undefined)lead[k]=b[k];
    if(b.quantity!==undefined)lead.quantity=Number(b.quantity)||0;
    lead.updatedAt=now();save();return json(res,200,{lead:pubLead(lead)})}
  if(p==='/api/leads/delete'&&req.method==='POST'){if(!lead||!leadWs)return json(res,403,{error:'غير مصرح'});
    S.leads=S.leads.filter(l=>l.id!==lead.id);save();return json(res,200,{ok:true})}
  if(p==='/api/leads/draft'&&req.method==='POST'){if(!lead||!leadWs)return json(res,403,{error:'غير مصرح'});
    const r=draftOutreach(lead,b.offer||leadWs.offer,b.approved);
    if(!r.ok)return json(res,r.code==='OPT_OUT'?403:400,r);
    return json(res,200,r)}
  if(p==='/api/analytics'){const ws=wsFor(url.searchParams.get('workspaceId'));if(!ws)return json(res,403,{error:'غير مصرح'});
    return json(res,200,{analytics:analytics(S.leads.filter(l=>l.workspaceId===ws.id))})}
  if(p==='/api/export'){const ws=wsFor(url.searchParams.get('workspaceId'));if(!ws)return json(res,403,{error:'غير مصرح'});
    const head=['name','phone','company','city','email','quantity','status','opt_out','score','source','follow_up','notes'];
    const lines=[head.join(',')].concat(S.leads.filter(l=>l.workspaceId===ws.id).map(l=>
      [l.name,l.phone,l.company,l.city,l.email,l.quantity,l.status,isOptOut(l)?'yes':'no',scoreLead(l).score,l.source,l.followUp,l.notes].map(escCSV).join(',')));
    res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="leads.csv"'});
    return res.end(lines.join('\n'))}
  return json(res,404,{error:'غير موجود'});
  }catch(e){return json(res,500,{error:String(e.message||e)})}
}
module.exports=handler;
module.exports._test={normalizePhone,scoreLead,importLeads,draftOutreach,analytics,parseDelimited,STATUSES,OPT_OUT,PLANS,getState:()=>S};
