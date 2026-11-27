const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
(async()=>{
 const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 try {const page=await browser.newPage({viewport:{width:1400,height:950}});const errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('http://127.0.0.1:8076',{waitUntil:'domcontentloaded'});await page.waitForTimeout(2000);console.log(JSON.stringify({title:await page.title(),body:(await page.locator('body').innerText()).slice(0,700),scripts:await page.locator('script[src]').evaluateAll(es=>es.map(e=>e.src)),loader:await page.evaluate(()=>typeof window.__ModuleLoader__),errors}));}
 finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
