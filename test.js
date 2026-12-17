// Logic tests. All phone numbers are obviously fake fixtures (050000000x).
process.env.LEADHUNTER_DATA='/tmp/leadhunter-test-'+Date.now()+'.json';
const assert=require('assert');const app=require('./api/app');const T=app._test;let n=0;
const ok=(c,m)=>{assert(c,m);n++;console.log('✓',m)};
// phone normalization
ok(T.normalizePhone('0500000001')==='+966500000001','normalize 05… → +9665…');
ok(T.normalizePhone('+966 500 000 001')==='+966500000001','normalize +966 with spaces');
ok(T.normalizePhone('500000002')==='+966500000002','normalize bare 5xxxxxxxx');
ok(T.normalizePhone('00966500000003')==='+966500000003','normalize 00966…');
ok(T.normalizePhone('٠٥٠٠٠٠٠٠٠٤')==='+966500000004','normalize Arabic-Indic digits');
ok(T.normalizePhone('123')===null&&T.normalizePhone('abc')===null,'invalid phones rejected');
// import: dedupe (same number in two formats), invalid, opt-out preserved
const csv=['name,phone,company,city,quantity,status',
 'أحمد تجريبي,0500000001,شركة أ,الرياض,10,مهتم',
 'مكرر,+966500000001,,,1,جديد',
 'سارة تجريبية,0500000002,,جدة,1,جديد',
 'رافض تجريبي,0500000003,,,,غير راغب',
 'رقم خاطئ,123,,,,جديد',
 'بدون رقم,abc,,,,جديد',
 'محمد تجريبي,966500000004,شركة ب,الدمام,5,حيشتري'].join('\n');
const imp=T.importLeads(csv,[],'test');
ok(imp.report.total===7&&imp.report.imported===4,'import total 7 imported 4');
ok(imp.report.duplicates===1&&imp.report.invalid===2,'import duplicates 1 invalid 2');
ok(imp.report.optOut===1,'import opt-out counted 1');
const again=T.importLeads(csv,imp.leads.map(l=>l.phone),'test');
ok(again.report.imported===0&&again.report.duplicates===5,'re-import all duplicates (dedupe vs existing)');
const plain=T.importLeads('0500000009\n0500000010',[],'list');
ok(plain.report.imported===2&&plain.leads[0].status==='جديد','headerless phone list import');
// scoring: explainable, hand-computed
const hot=imp.leads.find(l=>l.status==='حيشتري');const hs=T.scoreLead(hot);
// حيشتري 40 + اسم 10 + شركة 15 + مدينة 5 + كمية5 →12 = 82
ok(hs.score===82&&hs.grade==='hot','score حيشتري = 82 hot (hand total)');
ok(hs.factors.length===5&&/rule-based/.test(hs.method),'score factors explainable + labelled rule-based');
const opt=imp.leads.find(l=>l.status==='غير راغب');
ok(T.scoreLead(opt).grade==='blocked','opt-out grade blocked');
// draft rules
const offer={product:'Dash Cam Ultra',price:'1399',discount:'200',finalPrice:'1199',features:'تصوير ليلي واضح'};
let d=T.draftOutreach(opt,offer,true);
ok(!d.ok&&d.code==='OPT_OUT','draft REFUSED for opt-out even with approval');
d=T.draftOutreach(hot,offer,false);
ok(!d.ok&&d.code==='APPROVAL_REQUIRED','draft requires explicit approval flag');
d=T.draftOutreach(hot,offer,true);
ok(d.ok&&d.draft.includes('Dash Cam Ultra')&&d.draft.includes('1199')&&d.draft.includes('إيقاف'),'draft allowed with approval, uses offer fields + opt-out line');
// analytics from actual leads
const a=T.analytics(imp.leads);
ok(a.total===4&&a.optOut===1&&a.contactable===3,'analytics total/optOut/contactable');
ok(a.byStatus['مهتم']===1&&a.byStatus['حيشتري']===1&&a.byStatus['غير راغب']===1,'analytics by status');
ok(a.conversionRate===66.7,'conversion (مهتم+حيشتري)/contactable = 66.7%');
// HTTP: auth, isolation, import, status history, draft refusal end-to-end
async function call(method,path,body,token){let status,data;
 const req={method,url:path,headers:token?{authorization:'Bearer '+token}:{},async*[Symbol.asyncIterator](){if(body)yield Buffer.from(JSON.stringify(body))}};
 const res={writeHead(s){status=s},end(x){try{data=JSON.parse(x)}catch(e){data=x}}};
 await app(req,res);return{status,data}}
(async()=>{
 let r=await call('POST','/api/register',{name:'Kareem',email:'k@test',password:'secret1'});
 ok(r.data.user.role==='superadmin','first user Super Admin');const tokA=r.data.token,wsA=r.data.workspace.id;
 r=await call('POST','/api/register',{name:'Other',email:'o@test',password:'secret1'});
 ok(r.data.user.role==='user','second user normal');const tokB=r.data.token;
 r=await call('POST','/api/leads/import',{workspaceId:wsA,text:csv,source:'test'},tokA);
 ok(r.status===200&&r.data.report.imported===4&&r.data.report.duplicates===1,'HTTP import report counts');
 r=await call('GET','/api/leads?workspaceId='+wsA,null,tokB);
 ok(r.status===403,'workspace isolation: outsider cannot list leads');
 r=await call('GET','/api/leads?workspaceId='+wsA,null,tokA);
 const leads=r.data.leads;ok(leads.length===4,'owner lists 4 leads');
 const optLead=leads.find(l=>l.status==='غير راغب'),hotLead=leads.find(l=>l.status==='حيشتري');
 r=await call('POST','/api/leads/draft',{leadId:optLead.id,offer,approved:true},tokA);
 ok(r.status===403&&r.data.code==='OPT_OUT','HTTP draft for opt-out refused 403 server-side');
 r=await call('POST','/api/leads/draft',{leadId:hotLead.id,offer,approved:true},tokB);
 ok(r.status===403,'outsider cannot draft for someone else\'s lead');
 r=await call('POST','/api/leads/draft',{leadId:hotLead.id,offer,approved:true},tokA);
 ok(r.status===200&&r.data.draft.includes('1199'),'HTTP draft allowed with approval');
 r=await call('POST','/api/leads',{workspaceId:wsA,name:'يدوي',phone:'0500000001'},tokA);
 ok(r.status===409,'manual add duplicate phone → 409');
 r=await call('POST','/api/leads',{workspaceId:wsA,name:'يدوي تجريبي',phone:'0500000020',notes:'اتصل بعد الظهر',followUp:'2026-12-20'},tokA);
 ok(r.status===200&&r.data.lead.source==='manual','manual add works');
 const manualId=r.data.lead.id;
 r=await call('POST','/api/leads/update',{leadId:manualId,status:'مهتم'},tokA);
 ok(r.data.lead.status==='مهتم'&&r.data.lead.history.length===2&&r.data.lead.history[1].from==='جديد','status change recorded in history');
 r=await call('POST','/api/leads/update',{leadId:manualId,status:'غير راغب'},tokA);
 ok(r.data.lead.optOut===true,'moving to غير راغب sets opt-out block');
 r=await call('POST','/api/leads/draft',{leadId:manualId,offer,approved:true},tokA);
 ok(r.status===403,'newly opted-out lead immediately blocked from drafts');
 r=await call('GET','/api/analytics?workspaceId='+wsA,null,tokA);
 ok(r.data.analytics.total===5&&r.data.analytics.optOut===2,'HTTP analytics total 5 optOut 2');
 r=await call('POST','/api/settings',{workspaceId:wsA,offer,externalSources:{crm:'x'}},tokA);
 ok(/إعدادات فقط/.test(r.data.workspace.externalSources.note),'external sources settings-only honest note');
 r=await call('GET','/api/export?workspaceId='+wsA,null,tokA);
 ok(typeof r.data==='string'&&r.data.includes('opt_out')&&r.data.includes(',yes,'),'export CSV carries opt_out flag');
 console.log('LOGIC OK',n,'checks');
})().catch(e=>{console.error(e);process.exit(1)});
