const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const esbuild = require('../verification/browser-deps/node_modules/esbuild');

(async () => {
 const react = esbuild.buildSync({stdin:{contents:"import * as React from 'react'; import * as ReactDOM from 'react-dom'; import {createRoot} from 'react-dom/client'; window.__react=React; window.__reactDOM=ReactDOM; window.__createRoot=createRoot;",resolveDir:path.join(root,'verification/browser-deps')},bundle:true,write:false,format:'iife',define:{'process.env.NODE_ENV':'"development"'}}).outputFiles[0].text;
 let trip = null, releases = 0, failStatus = false, saves = [], compactJob = null, compactCalls = 0;
 let guardConfig = {tripRatio:0.95,hardCeiling:true,compaction:{mode:'off',provider:'',model:''}};
 const server = http.createServer((req,res) => {
  const route = req.url.split('?')[0];
  if(route==='/react.js'){res.setHeader('Content-Type','text/javascript');res.end(react);return;}
  if(route==='/client.js'){res.setHeader('Content-Type','text/javascript');res.end(fs.readFileSync(path.join(root,'client.js')));return;}
  if(route==='/api/dsh-context-guardian.status'){
   res.setHeader('Content-Type','application/json');
   if(failStatus){res.statusCode=500;res.end(JSON.stringify({ok:false,error:{message:'temporary test failure'}}));return;}
   // Safe state mirrors df304639: a stale 256019 projection, DSH measures 92100.
   const pressure = trip ? {contextWindow:262144,projectedTokens:790112} : {contextWindow:262144,projectedTokens:256019,measuredTokens:92100};
   res.end(JSON.stringify({ok:true,value:{config:guardConfig,lastCompaction:null,sessions:[{sessionId:'test-session',pressure,compactJob,tripped:trip}]}}));return;
  }
  if(route==='/api/dsh-context-guardian.compact'){
   compactCalls++;compactJob={state:'running',startedAt:Date.now()};
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,value:{started:true}}));return;
  }
  if(route==='/api/dsh-context-guardian.routes'){
   assert.match(req.url,/sessionId=test-session/);
   res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,value:{routes:[{provider:'tx',model:'deepseek-v4.1-flash',contextWindow:1000000},{provider:'yapi-gpt-default',model:'gpt-6.1-sol',contextWindow:262144}]}}));return;
  }
  if(route==='/api/dsh-context-guardian.config'){
   let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    res.setHeader('Content-Type','application/json');const patch=JSON.parse(body);saves.push(patch);const c=patch.compaction;
    if(c.mode!=='off'&&(!c.provider||!c.model)){res.statusCode=400;res.end(JSON.stringify({ok:false,error:{code:'config/incomplete-compaction',message:'启用压缩模型时，服务商和模型都必须填写'}}));return;}
    guardConfig={...guardConfig,compaction:c};res.end(JSON.stringify({ok:true,value:{config:guardConfig}}));
   });return;
  }
  if(route==='/api/dsh-context-guardian.release'){releases++;trip=null;res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,value:{released:true}}));return;}
  res.setHeader('Content-Type','text/html');res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body style="background:#141414;color:#eee;font-family:Arial"><header id="header"></header><main id="history"></main></body></html>');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const browser = await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 try {
  const page=await browser.newPage({viewport:{width:1400,height:950}});const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:'+server.address().port);
  await page.addScriptTag({url:'/react.js'});
  await page.evaluate(()=>{window.__ModuleLoader__={load(m){window.guardPlugin=m.factory(n=>{if(n==='react')return window.__react;if(n==='react-dom')return window.__reactDOM;throw Error(n);});}};});
  await page.addScriptTag({url:'/client.js'});
  await page.evaluate(()=>{
   const components={},dicts={};const ctx={
    effect(fn){return fn();},
    locale:{register(ns,dict){dicts[ns]=dict.zh;return()=>{};}},
    uiConversation:{events:{register(def){window.warningDef=def;}}},
    slots:{inject(_name,fn){fn();},register(meta,C){components[meta.name]=C;return()=>{};}},
   };
   window.guardPlugin.apply(ctx);
   window.testT=(key,args={})=>(dicts.contextGuardian[key]||key).replace(/\{(\w+)\}/g,(_,name)=>String(args[name]??'{'+name+'}'));
   window.testComponents=components;
   window.headerRoot=window.__createRoot(document.getElementById('header'));
   window.headerRoot.render(window.__react.createElement(window.__react.StrictMode,null,window.__react.createElement(components['conversation.session.header.actions'],{sessionId:'test-session',t:window.testT})));
  });
  const meter=page.getByRole('meter');await meter.waitFor();
  // The gauge shows DSH's own 92.1K (35.1%), not the stale 256019 projection (97.7%).
  assert.equal(await meter.getAttribute('aria-valuenow'),'35');
  assert.match(await meter.innerText(),/35\.1%/);
  assert.match(await meter.getAttribute('title'),/DSH 实时测量/);
  const settings=page.getByRole('dialog',{name:'指定上下文压缩模型'});
  await page.getByRole('button',{name:'压缩模型',exact:true}).click();await settings.waitFor();
  await settings.getByRole('button',{name:/tx \/ deepseek-v4\.1-flash/}).click();
  await settings.getByRole('button',{name:'保存'}).click();
  await settings.getByRole('radio',{name:'压缩时总是使用指定模型'}).check();
  await settings.getByLabel('模型（model）').fill('');
  await settings.getByRole('button',{name:'保存'}).click();
  await settings.getByRole('alert').filter({hasText:'保存失败'}).waitFor();
  assert.match(await settings.innerText(),/服务商和模型都必须填写/);
  await settings.getByRole('button',{name:/tx \/ deepseek-v4\.1-flash/}).click();
  await settings.getByRole('radio',{name:/仅当上下文超出当前模型窗口时/}).check();
  await settings.getByRole('button',{name:'保存'}).click();
  await settings.getByRole('status').waitFor();
  assert.deepEqual(saves.at(-1),{compaction:{mode:'overflow',provider:'tx',model:'deepseek-v4.1-flash'}});
  await settings.getByRole('button',{name:'关闭'}).click();await settings.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'压缩模型 · 已指定'}).waitFor({timeout:6000});
  trip={at:1,numerator:790112,denominator:262144,ratio:790112/262144,reason:'hard-ceiling',provider:'test',model:'test-model'};
  const dialog=page.getByRole('alertdialog');await dialog.waitFor({timeout:6000});
  assert.match(await dialog.innerText(),/上下文越界，已强制停止对话/);assert.match(await dialog.innerText(),/301.4%/);
  const css=await dialog.evaluate(e=>({host:getComputedStyle(e.parentElement).position,rect:e.getBoundingClientRect().toJSON()}));assert.equal(css.host,'fixed');assert(css.rect.x>100&&css.rect.y>100);
  await page.screenshot({path:path.join(root,'verification/context-alert.png')});
  failStatus=true;await page.waitForTimeout(2300);assert(await dialog.isVisible(),'network error must not erase existing alert');failStatus=false;
  await dialog.getByRole('button',{name:'知道了，关闭提示'}).click();await dialog.waitFor({state:'hidden'});
  assert.equal(await page.locator('.ctxguard-alert-host').evaluate(e=>getComputedStyle(e).display),'none');
  await page.getByRole('button',{name:'上下文越界 · 已停止'}).click();await dialog.waitFor();
  await dialog.getByRole('button',{name:'我已处理，解除停放'}).click();await dialog.waitFor({state:'hidden'});assert.equal(releases,1);
  await page.waitForTimeout(2200);
  trip={at:2,numerator:800000,denominator:262144,ratio:800000/262144,reason:'hard-ceiling'};
  await dialog.waitFor({timeout:6000});assert.match(await dialog.innerText(),/305.2%/);
  // The overflow dialog itself offers compaction, with the model it will use.
  assert.match(await dialog.innerText(),/上下文放不进当前模型窗口时，自动改用 tx \/ deepseek-v4\.1-flash/);
  await dialog.getByRole('button',{name:'压缩上下文'}).click();
  await dialog.getByRole('status').filter({hasText:'压缩进行中'}).waitFor({timeout:6000});
  assert.equal(compactCalls,1);
  assert.equal(await dialog.getByRole('button',{name:'正在压缩…'}).isDisabled(),true);
  compactJob={state:'failed',startedAt:compactJob.startedAt,endedAt:Date.now(),message:'压缩模型没能生成可用的摘要：boom'};
  await dialog.getByRole('alert').filter({hasText:'压缩失败：压缩模型没能生成可用的摘要：boom'}).waitFor({timeout:6000});
  await dialog.getByRole('button',{name:'压缩上下文'}).click();
  await dialog.getByRole('status').filter({hasText:'压缩进行中'}).waitFor({timeout:6000});
  assert.equal(compactCalls,2);
  trip=null;compactJob={state:'done',startedAt:compactJob.startedAt,endedAt:Date.now(),empty:false};
  await dialog.waitFor({state:'hidden',timeout:6000});
  await page.getByText('压缩完成，上下文已回到窗口内。').waitFor({timeout:6000});
  // "设置压缩模型" on the dialog opens the settings and steps the alert aside.
  trip={at:3,numerator:800000,denominator:262144,ratio:800000/262144,reason:'hard-ceiling'};compactJob=null;
  await dialog.waitFor({timeout:6000});
  await dialog.getByRole('button',{name:'设置压缩模型'}).click();
  await settings.waitFor();await dialog.waitFor({state:'hidden'});
  await settings.getByRole('button',{name:'关闭'}).click();await dialog.waitFor();
  const history=await page.evaluate(()=>{
   const event={type:'turn/end',seq:35236,time:Date.now(),data:{turn:43,reason:{kind:'aborted',reason:{kind:'hook',reason:'上下文守卫：预测上下文 790112 tokens，模型窗口 262144 tokens，占 301.4%；已强制结束回合并停放会话，等待用户处理。'}}}};
   const def=window.warningDef,match=def.match(event);const context={id:match.id,key:'guardian:43',start:{event,location:{kind:'turn',turn:{steps:[]}}},matches:[],state:def.start({}, {event})};
   const node=def.buildViewNode(context);
   const other=def.match({...event,data:{...event.data,reason:{kind:'aborted',reason:{kind:'user'}}}});
   const old=window.guardPlugin.__test.guardCancel({...event,data:{...event.data,reason:{kind:'aborted',reason:{kind:'hook',reason:'context-guardian: projected request exceeds the context window'}}}});
   window.__createRoot(document.getElementById('history')).render(window.__react.createElement(window.testComponents['conversation.chat.node'],{node,t:window.testT}));
   return {groupTree:node.groupTree,matched:match.role,other,old};
  });assert.equal(history.groupTree,'turn');assert.equal(history.matched,'start');assert.equal(history.other,null);assert.equal(history.old,true);
  await page.locator('.ctxguard-history').waitFor();const historyText=await page.locator('.ctxguard-history').innerText();
  assert.match(historyText,/790112 tokens/);assert.doesNotMatch(historyText,/预测上下文/);assert.match(historyText,/服务商用量采样/);
  await page.evaluate(()=>window.headerRoot.unmount());await dialog.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,checks:['safe gauge','strict mode','fixed Chinese alert','measurement details','network-failure retention','dismiss','reopen','release','retrip','core event history card','legacy cancellation','DSH-measured gauge','compaction model settings','compact button in overflow dialog','settings from overflow dialog','legacy wording explained','no browser errors'],releases}));
 } finally {await browser.close();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1;});
