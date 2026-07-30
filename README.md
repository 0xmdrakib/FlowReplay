# FlowReplay

FlowReplay is a local-first Windows app that records an ordered browser workflow in one Chrome profile and replays it later in another with action-by-action verification.

Website: [flowreplay.rakibhq.xyz](https://flowreplay.rakibhq.xyz/)

Download: [Latest GitHub Release](https://github.com/0xmdrakib/FlowReplay/releases/latest)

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
- No account, remote licensing, cloud database, or device fingerprinting

## Requirements

- Windows 10 or Windows 11
- Google Chrome

## Download

Open the [latest release](https://github.com/0xmdrakib/FlowReplay/releases/latest) and choose either:

1. `FlowReplay Setup <version>.exe`
2. `FlowReplay-Windows-<version>.zip`, containing only the same installer executable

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