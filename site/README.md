# Landing page

The product's landing page: a static site with no dependencies. The name, domain, links and prices all live in one file, `site.config.json`, and `node build.mjs` writes the finished site to `dist/`.

```bash
cd site
node build.mjs          # Node 18 or later
npx serve dist          # or open dist/index.html in a browser
```

The build lists every value that is still a placeholder.

## Changing the name or domain

Edit `site.config.json` and build again. `name` appears everywhere on the page (title, header, copy, footer), and `domain` sets the page's canonical address. The colours and type follow `weft_design_system.md`.

## Placeholders to fill

| Setting | Now | What to put there |
|---|---|---|
| `name` | `Weft` | The final product name. |
| `domain` | empty | The domain once it's bought, such as `getweftapp.com`. Empty means no canonical address. |
| `contactEmail` | `hello@example.com` | A real address. It's shown on the page and used by "Book a demo" and the "Checkout isn't open yet" section. |
| `downloadUrl` | the repo's Releases page | Fine as it is, but the repo has no release yet, so publish one before launch. |
| `extensionUrl` | empty | The VS Code Marketplace or Open VSX listing once the extension is published. Empty opens the repo's `extension/` folder. The extension's id isn't settled yet (`weftcode.weftcode` on main, `weftcode.weft` in PR 9); the Marketplace link is `https://marketplace.visualstudio.com/items?itemName=` followed by that id. |
| `demoUrl` | empty | A booking page (Cal.com, Calendly). Empty opens an email to `contactEmail`. |
| `checkout.soloTrial`, `soloBuy`, `teamTrial`, `teamBuy` | empty | Checkout links from Paddle, Lemon Squeezy or Razorpay once payments exist. Empty sends the button to a "Checkout isn't open yet" section, which disappears once all four are set. |
| `prices.solo`, `team`, `enterprise` | empty | Text such as `$12 per month`. Empty shows "Price coming soon". |

Also yours to decide before launch (see the enterprise layer's `docs/decisions-for-you.md`):

- **What's in each plan.** The page puts the admin server, policy and usage reports in Team, and SSO, SCIM, the audit log and self-hosting in Enterprise. That split is a draft.
- **The token saving.** The page gives no number, because processed history has only been tested against a stand-in API. Add one only after measuring real chats.

## Deploying for free

The site needs a host that serves files from `site/dist`. Each of these is free for a site like this.

**Cloudflare Pages**
1. Workers & Pages, Create, Pages, Connect to Git, pick this repo.
2. Root directory `site`, build command `node build.mjs`, output directory `dist`.
3. Custom domains: add the domain once it's bought.

**Vercel**
1. Add New Project, import this repo.
2. Root directory `site`, framework preset Other, build command `node build.mjs`, output directory `dist`.

**Netlify**: base directory `site`, build command `node build.mjs`, publish directory `site/dist`.

**GitHub Pages**: Settings, Pages, Source: GitHub Actions, then add `.github/workflows/site.yml`:

```yaml
name: Site
on:
  push:
    branches: [main]
    paths: [site/**]
permissions: { pages: write, id-token: write, contents: read }
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: github-pages
    steps:
      - uses: actions/checkout@v4
      - run: node site/build.mjs
      - uses: actions/upload-pages-artifact@v3
        with: { path: site/dist }
      - uses: actions/deploy-pages@v4
```

## Keeping it true

Every claim on the page comes from the repo's `README.md`, `docs/spec.md`, `docs/ide-extension.md` and the enterprise layer's docs. When a feature changes, change the page with it. Things the page leaves out on purpose:

- Signing in with a claude.ai account: Anthropic doesn't allow third-party apps to offer it, so the page says "your own Anthropic API key".
- Editors other than VS Code: the extension hasn't been tested in Antigravity, Cursor or Windsurf yet.
- Operating systems: the desktop app isn't packaged yet.
