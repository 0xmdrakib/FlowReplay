# FlowReplay

FlowReplay is a local-first Windows app that records an ordered browser workflow in one Chrome profile and replays it later in another with action-by-action verification.

[Website](https://flowreplay.rakibhq.xyz/) · [Windows downloads](https://github.com/0xmdrakib/FlowReplay/releases/latest) · [FlowReplay account](https://flowreplay.rakibhq.xyz/dashboard)

---

## Features

- Separate Recorder and Entry Target Chrome profiles
- Explicit Open, Record, Save, Run Next, and Run All controls
- Ordered clicks, typing, choices, keys, scrolling, frames, SPA changes, and navigation
- Multi-page and multi-link workflow replay from the recorded starting URL
- Destination field values preserved for copy, cut, and paste operations
- DOM state verification with fail-closed mismatch handling
- Local durable SQLite storage with an atomic JSON fallback
- Failed-entry isolation so one failure does not damage the remaining queue
- Local recordings, browser profiles, editable values, and replay history

## Requirements

- Windows 10 or Windows 11
- Google Chrome

## Official Windows edition

Download the Windows setup executable or the ZIP containing the same installer from [GitHub Releases](https://github.com/0xmdrakib/FlowReplay/releases/latest). Sign in to FlowReplay with Google to purchase annual or lifetime access through NOWPayments. Copy your license key from the customer dashboard and use it to activate the official Windows build. Each license can be active on one computer at a time. The dashboard can release the active computer before you move the license.

## Build from source

Install Node.js 22.12 or newer and run `npm ci` followed by `npm start`. Run `npm run dist` to package a self-built Windows installer in `dist/`. Source builds run locally without an account or license.

Maintainers can build the licensed edition with `npm run dist:official`. It writes the installer to `dist-official/` and uses the official FlowReplay license API. Set `FLOWREPLAY_LICENSE_API_URL` during packaging to target a different HTTPS deployment.

See the [website setup guide](website/README.md) for Google sign-in, Neon, admin access, NOWPayments, and the Vercel deployment.

## Workflow

1. Open the Recorder profile and navigate to the starting page.
2. Start recording, complete the browser workflow, and save the entry.
3. Open the Entry Target profile.
4. Run the next entry or the complete queue. FlowReplay opens the saved start URL and replays the ordered history.

Replay stops the affected entry when a control or resulting value cannot be verified. Passwords, file uploads, OTPs, CAPTCHAs, and browser-security-controlled inputs are intentionally unsupported.

## Responsible Use

Use FlowReplay only on websites and workflows you own or are authorized to automate. Review an entry before final submission whenever the data is sensitive or legally significant.

## License

The source code is available under the [MIT License](LICENSE).
