// Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
// copyright and licensing details.
// Browser-only publishing: normal login, existing version slots, one save at most.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

const site = 'https://www.tashilgostar.com';
const dashboard = `${site}/dashboard/developer/modules/2401`;
const approved = 'کنترل کیفی شده';
const pending = 'در صف کنترل کیفی';
const temp = process.env.RUNNER_TEMP;
class Stop extends Error {}

function report(message) {
    // Only public release versions and fixed messages, never form data or URLs.
    console.log(`::notice::${message}`);
}

async function login(page, email, password) {
    await page.goto(dashboard, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const form = page.locator('form.oe_login_form[action="/web/login"][method="post"]');
    const user = form.locator('input[name="login"]');
    const pass = form.locator('input[name="password"]');
    const submit = form.locator('button[type="submit"]');
    await user.waitFor({ state: 'visible' });
    await pass.waitFor({ state: 'visible' });
    await submit.waitFor({ state: 'visible' });
    if (page.url().split('?')[0] !== `${site}/web/login`) {
        throw new Stop('Unexpected login destination. No credentials entered.');
    }
    if (!email || !password) {
        throw new Stop('Login form ready, but TASHILGOSTAR_EMAIL or TASHILGOSTAR_PASSWORD is missing.');
    }
    await user.fill(email);
    await pass.fill(password);
    await submit.click();
    await page.waitForURL(dashboard, { waitUntil: 'domcontentloaded', timeout: 45000 });
}

async function listing(page) {
    const form = page.locator('main form.appstore-module-edit-form');
    const save = form.locator('button.appstore-module-edit-save');
    await save.waitFor({ state: 'visible' });
    const fields = form.locator('.appstore-module-edit-field');
    const technical = await fields.locator('input[type="text"][disabled]').inputValue();
    if (page.url() !== dashboard || technical !== 'uniom_connector') {
        throw new Stop('Wrong module or dashboard address.');
    }
    const title = await fields.locator('input[type="text"]:enabled').inputValue();
    const description = await fields.locator('textarea').inputValue();
    const rows = new Map();
    const prices = [];
    for (const row of await form.locator('.appstore-module-edit-version-row').all()) {
        const series = await row.locator('input[type="text"][disabled]').inputValue();
        if (rows.has(series)) throw new Stop('Duplicate marketplace version rows.');
        rows.set(series, row);
        prices.push([series, await row.locator('input[type="number"]').inputValue()]);
    }
    const status = (await page.locator('main .appstore-module-edit-pill').innerText()).trim();
    return { rows, save, status, metadata: JSON.stringify([title, description, prices.sort()]) };
}

async function download(request, rows, series) {
    const row = rows.get(series);
    if (!row) throw new Stop(`No existing ${series} slot. This workflow never adds versions or prices.`);
    const link = await row.locator('a.appstore-module-edit-download').getAttribute('href');
    const url = new URL(link);
    if (url.origin !== 'https://s3.ir-thr-at1.arvanstorage.com' ||
        !url.pathname.startsWith(`/appstore/uniom_connector-${series}-`) || !url.pathname.endsWith('.zip')) {
        throw new Stop(`Unexpected download link for ${series}.`);
    }
    // Use the provided Download link with a separate, cookie-free request context.
    const response = await request.get(link, { maxRedirects: 0, timeout: 60000 });
    try {
        if (response.status() !== 200) throw new Stop(`Could not download the ${series} ZIP.`);
        return await response.body();
    } finally {
        await response.dispose();
    }
}

async function publish(page, request, packages, mode) {
    const original = await listing(page);
    const changes = [];
    for (const [series, path] of Object.entries(packages)) {
        const current = await download(request, original.rows, series);
        const newer = execFileSync('python3', ['scripts/tashilgostar.py', 'compare', series], {
            input: current, stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8',
        });
        const update = JSON.parse(newer);
        report(`${series}: ${update ? 'newer verified release available' : 'stored ZIP matches the verified release'}.`);
        if (update) changes.push([series, path]);
    }
    if (original.status === pending) report('The listing is awaiting quality review.');
    if (mode === 'check' || !changes.length) {
        report('No files uploaded and no changes submitted.');
        return;
    }
    if (original.status !== approved) {
        throw new Stop('Listing not approved. Wait for quality review before submitting changes.');
    }
    for (const [series, path] of changes) {
        const row = original.rows.get(series);
        const input = row.locator('input[type="file"][accept=".zip"]');
        await input.setInputFiles(path);
    }
    const staged = await listing(page);
    if (staged.metadata !== original.metadata || staged.status !== approved) {
        throw new Stop('Listing or review status changed. Nothing submitted.');
    }
    console.log('Submitting once. If verification fails, check the listing before retrying.');
    await staged.save.click();
    await page.getByText('تغییرات ذخیره شد.', { exact: true }).waitFor({ state: 'visible', timeout: 90000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const saved = await listing(page);
    if (original.metadata !== saved.metadata) throw new Stop('Listing metadata changed. Review module 2401.');
    for (const [series, path] of changes) {
        const uploaded = await download(request, saved.rows, series);
        if (!uploaded.equals(readFileSync(path))) throw new Stop(`Saved ${series} ZIP differs. Review module 2401.`);
    }
    report(saved.status === pending ? 'Saved ZIPs verified. Awaiting quality review.' :
        'Saved ZIPs verified. Check the dashboard for the approval status.');
}

async function main() {
    const { TASHILGOSTAR_EMAIL: email, TASHILGOSTAR_PASSWORD: password, MODE: mode } = process.env;
    delete process.env.TASHILGOSTAR_EMAIL;
    delete process.env.TASHILGOSTAR_PASSWORD;
    if (!['check', 'publish'].includes(mode)) throw new Stop('Choose check or publish.');
    const packages = JSON.parse(readFileSync(join(temp, 'releases.json'), 'utf8'));
    const { chromium, request } = require(join(temp, 'playwright-core'));
    const browser = await chromium.launch({ channel: 'chrome' });
    try {
        const page = await browser.newPage();
        page.setDefaultTimeout(20000);
        await login(page, email, password).catch(error => {
            if (error instanceof Stop) throw error;
            throw new Stop('Login failed. Check account access and any interactive verification requirements.');
        });
        report('Tashilgostar login succeeded.');
        const files = await request.newContext();
        try {
            await publish(page, files, packages, mode);
        } finally {
            await files.dispose();
        }
    } finally {
        await browser.close();
    }
}

// Browser exceptions can contain form values or signed URLs. Never log them.
main().catch(error => {
    const reason = error instanceof Stop ? error.message : 'Marketplace check failed. Review module 2401 before retrying.';
    console.error(`::error::${reason}`);
    process.exitCode = 1;
});
