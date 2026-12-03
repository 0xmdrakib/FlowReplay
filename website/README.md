# FlowReplay website

The landing page, customer portal, admin console, and license API live in this Next.js application. The portal follows the [ChromeMirror architecture](https://github.com/0xmdrakib/ChromeMirror/tree/7f6b925fc9f547b3eaf4477b04c9255cf550801a) with FlowReplay-specific identity, keys, purchases, and release settings.

## Configure the service

1. Create a dedicated FlowReplay Neon database and copy `.env.example` to `.env.local` for local development. Set `DATABASE_URL` to the Neon connection string. Run `npm ci` and `npm run db:migrate` in this directory.
2. Generate independent 32-byte random values for `BETTER_AUTH_SECRET`, `LICENSE_JWT_SECRET`, `REDEEM_CODE_PEPPER`, and `LICENSE_KEY_ENCRYPTION_KEY`. Store the encryption key as base64. Keep the values in the deployment’s server-side environment and secret manager.
3. Configure a Google OAuth web application with the callback `https://flowreplay.rakibhq.xyz/api/auth/callback/google`. Use the corresponding callback for a separate localhost or staging OAuth app. Set the client ID and secret. Set both `BETTER_AUTH_URL` and `NEXT_PUBLIC_APP_URL` to the same canonical application origin. Set the Google Auth Platform privacy policy link to `https://flowreplay.rakibhq.xyz/privacy`.
4. Sign in with the intended administrator’s Google account. Require Google 2-Step Verification on that account. In Neon, find the verified account’s `account.account_id` where `account.provider_id = 'google'` and `account.user_id` matches the FlowReplay user ID. Set `ADMIN_EMAIL` and `ADMIN_GOOGLE_SUBJECT` to that account’s verified email and numeric Google subject. Both must match for server-side administrative access.
5. Configure the NOWPayments merchant wallet, enable the USDT and USDC networks you want to accept, and set `NOWPAYMENTS_API_KEY` and `NOWPAYMENTS_IPN_SECRET`. Use the sandbox API for the first test, then set `NOWPAYMENTS_API_URL=https://api.nowpayments.io/v1` with the production merchant credentials. Payment notifications are sent to `/api/payments/nowpayments/ipn`. Checkout becomes available when both credentials are present.
6. Deploy the Vercel project with **Root Directory** set to `website` and the Next.js framework preset. Publish the official Windows installer and a ZIP containing that installer to GitHub Releases. The download links use the latest release by default. Set `NEXT_PUBLIC_DOWNLOAD_URL` to override the customer dashboard download link for a self-hosted deployment. Rebuild or redeploy after changing public environment variables.

Annual access is USD 20 for 365 days and can be extended with another purchase. Lifetime access is USD 30. These are one-time checkouts. Use the admin console to reconcile a payment or review a refund against the customer’s license history.

New crypto payments use the provider’s standard rate and quote deadline. The portal can refresh an expired quote on a waiting payment after verifying that no funds were detected. A failed or closed payment can be retried from Payment history with a new network selection.

License verification uses short-lived sessions, a single device binding, and encrypted local storage on Windows. The official app rechecks online while running. Previously verified activations can continue during a network outage for up to seven days, bounded by the annual expiry.

## Verification commands

```sh
npm run typecheck
npm test
npm run build
npm run start
```

Use a separate staging database, Google OAuth app, and NOWPayments sandbox credentials to verify the live callback before enabling purchases.
