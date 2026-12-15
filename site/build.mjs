// Builds the landing page into dist/ from src/ and site.config.json.
// No dependencies: `node build.mjs` (Node 18+).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(readFileSync(join(here, 'site.config.json'), 'utf8'));
const src = join(here, 'src');
const out = join(here, 'dist');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const warnings = [];
const placeholder = (what) => warnings.push(what);

const name = cfg.name || 'Weft';
const email = cfg.contactEmail || '';
if (!email || /example\.(com|org|net)$/.test(email)) placeholder(`contactEmail is "${email}" (a placeholder address)`);

// Buttons whose target isn't set yet point at the "Get access" section,
// which tells visitors checkout isn't open and shows the contact address.
const link = (url, label) => {
  if (url) return url;
  placeholder(`${label} is empty, so its button goes to the Get access section`);
  return '#get-access';
};
const mail = (subject) => `mailto:${email}?subject=${encodeURIComponent(subject)}`;

const price = (p, label) => {
  if (p) return esc(p);
  placeholder(`prices.${label} is empty, so the plan shows "Price coming soon"`);
  return 'Price coming soon';
};

if (!cfg.domain) placeholder('domain is empty, so the page has no canonical address');
if (!cfg.extensionUrl) placeholder('extensionUrl is empty, so "Get the extension" opens the extension folder in the repo');
if (!cfg.demoUrl) placeholder('demoUrl is empty, so "Book a demo" opens an email to contactEmail');

const base = cfg.domain ? `https://${cfg.domain.replace(/^https?:\/\//, '').replace(/\/$/, '')}` : '';
const values = {
  name: esc(name),
  tagline: esc(cfg.tagline || ''),
  email: esc(email),
  repoUrl: esc(cfg.repoUrl),
  downloadUrl: esc(cfg.downloadUrl || cfg.repoUrl),
  extensionUrl: esc(cfg.extensionUrl || `${cfg.repoUrl}/tree/main/extension`),
  soloTrial: esc(link(cfg.checkout?.soloTrial, 'checkout.soloTrial')),
  soloBuy: esc(link(cfg.checkout?.soloBuy, 'checkout.soloBuy')),
  teamTrial: esc(link(cfg.checkout?.teamTrial, 'checkout.teamTrial')),
  teamBuy: esc(link(cfg.checkout?.teamBuy, 'checkout.teamBuy')),
  demoUrl: esc(cfg.demoUrl || mail(`${name} demo`)),
  accessMail: esc(mail(`${name} early access`)),
  priceSolo: price(cfg.prices?.solo, 'solo'),
  priceTeam: price(cfg.prices?.team, 'team'),
  priceEnterprise: price(cfg.prices?.enterprise, 'enterprise'),
  canonical: base ? `<link rel="canonical" href="${esc(base)}/">\n<meta property="og:url" content="${esc(base)}/">` : '',
  year: String(new Date().getFullYear()),
  // Hide the "checkout isn't open yet" section once every checkout link is set.
  accessHidden: Object.values(cfg.checkout || {}).every(Boolean) && Object.keys(cfg.checkout || {}).length ? ' hidden' : '',
};

const fill = (text, file) =>
  text.replace(/\{\{(\w+)\}\}/g, (m, key) => {
    if (!(key in values)) throw new Error(`${file}: unknown placeholder ${m}`);
    return values[key];
  });

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of readdirSync(src)) {
  const text = readFileSync(join(src, f), 'utf8');
  writeFileSync(join(out, f), /\.(html|css|svg|txt|xml)$/.test(f) ? fill(text, f) : text);
}

console.log(`Built ${name} into dist/`);
if (warnings.length) {
  console.log('\nStill placeholders (see site/README.md):');
  for (const w of warnings) console.log(`  - ${w}`);
}
