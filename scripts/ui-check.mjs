import puppeteer from 'puppeteer-core';
const base = 'http://127.0.0.1:4100';
const browser = await puppeteer.launch({
  executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/local/bin/chromium',
  headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900 });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

await page.goto(base, { waitUntil: 'networkidle2' });
await page.screenshot({ path: '/scratch/work/shot-login.png' });

// log in with the seeded demo account
await page.click('#login-form button[type=submit]');
await page.waitForSelector('#app:not(.hidden)', { timeout: 15000 });
await new Promise((r) => setTimeout(r, 600));
await page.screenshot({ path: '/scratch/work/shot-app.png' });

// one real conversation turn
await page.type('#chat-input', 'Order something spicy under 300 that arrives in 30 minutes, veg');
await page.click('#send');
try {
  await page.waitForFunction(() => {
    const b = [...document.querySelectorAll('.msg.assistant .bubble')].pop();
    return b && b.textContent.includes('Shall I place it');
  }, { timeout: 25000 });
} catch (e) {
  const dump = await page.evaluate(() => [...document.querySelectorAll('.msg')].map((m) => m.textContent.slice(0, 220)));
  console.log('TIMEOUT. messages:', JSON.stringify(dump, null, 1));
  console.log('console errors:', JSON.stringify(errors.slice(0, 8), null, 1));
  await page.screenshot({ path: '/scratch/work/shot-chat.png' });
  await browser.close();
  process.exit(0);
}
await new Promise((r) => setTimeout(r, 400));
await page.screenshot({ path: '/scratch/work/shot-chat.png' });

// confirm, then screenshot the placed order
await page.type('#chat-input', 'yes');
await page.click('#send');
await page.waitForFunction(() => {
  const b = [...document.querySelectorAll('.msg.assistant .bubble')].pop();
  return b && /order ord_/.test(b.textContent);
}, { timeout: 30000 });
await new Promise((r) => setTimeout(r, 1200));
await page.screenshot({ path: '/scratch/work/shot-order.png' });

console.log('console errors:', JSON.stringify(errors.slice(0, 6), null, 1));
await browser.close();
