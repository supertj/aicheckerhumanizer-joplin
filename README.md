# AI Checker Humanizer for Joplin

Select text in a note and run it through the <a href="https://aicheckerhumanizer.com/ai-detector">AI detector</a> from AI Checker Humanizer, or rewrite it to sound more natural. The plugin uses the [AI Checker Humanizer](https://aicheckerhumanizer.com/) API with your own API key.

## What it does

- **Check selection for AI** sends the selected text. When there's enough text for a verdict, it shows an AI score from 0 to 100 and a label: Likely AI-written, Mixed or Likely human-written; otherwise it tells you why there's no verdict. For English and Portuguese, the result also lists up to 20 sentences flagged as likely AI-written or suspicious. Spanish and French get a verdict for the text as a whole.
- **Humanize selection** replaces the selected text with the rewrite. Keep the passage selected in the same note until the rewrite is ready. If the selection has changed or moved by then, or you've switched notes, the rewrite goes to your clipboard and the note is left alone.
- **Show API credit balance** shows how many credits you have left.

The commands are in the Tools menu and in the note editor's right-click menu. They work in the Markdown editor.

A verdict needs at least 150 words of English, or 200 words of Spanish, Portuguese or French. One check takes up to 10,000 words and one rewrite up to 3,000.

Our detector checks the full rewrite when all three of these hold: the selection has at least 150 English words, at least 80% of its words are English, and every paragraph to be rewritten is in English. If the detector doesn't rate the rewrite as likely human, your text stays as it was and no credits are used.

## Get an API key

1. Sign in at [aicheckerhumanizer.com](https://aicheckerhumanizer.com/) with Google or a code sent to your email.
2. On your [account page](https://aicheckerhumanizer.com/account#api), create an API key. It starts with `ach_live_` and is shown only once.
3. In Joplin, open Settings → AI Checker Humanizer and paste the key. Run **Show API credit balance** to make sure it works.

Your first key comes with 5,000 trial credits for 30 days if your email is verified and isn't a disposable address. That's enough for about 1,000 words of rewriting, or 5,000 words of checks.

## Pricing

API credits are prepaid and separate from the website's plans. They last 12 months.

| Pack | Price | Credits |
|---|---|---|
| Starter | $10 | 250,000 |
| Growth | $50 | 1,500,000 (+20%) |
| Scale | $200 | 6,500,000 (+30%) |

A check costs 1 credit per scored word, and only when it returns a verdict. A rewrite costs 5 credits per original word of each chunk that was rewritten; chunks shorter than 10 words count as 10. Chunks that fail or come back unchanged cost nothing. With the Starter pack that works out to $0.04 per 1,000 words checked and $0.20 per 1,000 words rewritten. Current prices are on the [pricing page](https://aicheckerhumanizer.com/pricing#api).

## Settings

- **API key**: your `ach_live_` key. Joplin tries to save the key in your system keychain. If it can't, it saves the key unencrypted in its local settings database.
- **Rewrite mode**: Standard (default), Academic, Casual or Concise.
- **Rewrite strength**: Light, Medium (default) or Heavy. Controls how much the wording changes in chunk-by-chunk rewrites. When our detector checks the full English rewrite, only Rewrite mode is used.

## Privacy

- The plugin connects to `https://aicheckerhumanizer.com/api/v1` only when you run one of its commands. A check sends only the selected text; a rewrite sends the selected text with your mode and strength. Every request carries your API key. Other notes, titles and attachments are never sent.
- No telemetry, no analytics.
- What we keep on our side, for how long, and which providers process the text is set out in our [privacy policy](https://aicheckerhumanizer.com/privacy).
- The plugin sends a request ID (`Idempotency-Key`) when it starts a check or rewrite, and reuses it when it retries. The "API requests" section of the privacy policy explains what we keep for such requests.

## Install

In Joplin: Tools → Options → Plugins (on macOS, Joplin → Settings → Plugins), search for "AI Checker Humanizer" and install it.

## Build

```sh
npm ci
npm run typecheck
npm test
npm run dist
```

`npm run dist` writes the plugin file to `publish/com.aicheckerhumanizer.joplin.jpl`. The API is documented at [aicheckerhumanizer.com/docs/api](https://aicheckerhumanizer.com/docs/api). Questions and bug reports: [GitHub issues](https://github.com/supertj/aicheckerhumanizer-joplin/issues) or support@aicheckerhumanizer.com.

## License

MIT
