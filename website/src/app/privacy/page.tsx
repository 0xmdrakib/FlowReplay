import type { Metadata } from "next";
import Link from "next/link";
import "../marketing.css";

export const metadata: Metadata = { title: "Privacy policy" };

export default function PrivacyPage() {
  return (
    <div className="marketing">
      <main className="m-container m-policy">
        <Link className="m-button m-secondary m-small" href="/">FlowReplay home</Link>
        <h1>Privacy policy</h1>
        <p>This policy describes how FlowReplay handles data in the Windows app and on flowreplay.rakibhq.xyz.</p>

        <section aria-labelledby="google-account">
          <h2 id="google-account">Google sign-in</h2>
          <p>FlowReplay receives your Google account identifier, verified email, profile name and profile image. We use this information to sign you in, display your profile and connect licenses and access codes to your account. The administrator’s verified Google identity also controls access to service operations.</p>
          <p>We store your account, session records and encrypted OAuth tokens in the hosted database. Session records can include an IP address and browser information. Google handles account authentication and consent.</p>
        </section>

        <section aria-labelledby="desktop-and-billing">
          <h2 id="desktop-and-billing">Desktop and billing data</h2>
          <p>Your browser profiles, workflow recordings and replay results stay on your computer. The licensed edition sends a device identifier and basic computer and app version information to verify activation on one computer.</p>
          <p>Where checkout is available, NOWPayments processes payments. FlowReplay shares the order identifier, price and selected currency with the provider and retains payment status and license records to provide access and support.</p>
        </section>

        <section aria-labelledby="storage-and-requests">
          <h2 id="storage-and-requests">Storage and privacy requests</h2>
          <p>Vercel hosts the service and Neon hosts its database. We retain account and activation information to provide access, and keep billing and security records as needed for support, dispute handling and legal obligations.</p>
          <p>Use the support address displayed on the Google consent screen to request a copy, correction or deletion of your hosted account data. You can also remove FlowReplay’s sign-in connection in your Google Account.</p>
        </section>
      </main>
    </div>
  );
}
