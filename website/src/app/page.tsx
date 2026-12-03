import Image from "next/image";
import Link from "next/link";
import { MarketingHeader, WorkflowPreview, WorkflowDetails } from "@/components/marketing-interactions";
import { siteCredit } from "@/components/site-footer";
import { checkoutConfigured, env, windowsReleaseUrl } from "@/lib/env";
import "./marketing.css";

const repository = env.NEXT_PUBLIC_GITHUB_REPO;

export default function Home() {
  return (
    <div className="marketing">
      <a className="m-skip" href="#main">Skip to content</a>
      <MarketingHeader showPricing={checkoutConfigured} />
      <main id="main" tabIndex={-1}>
        <section className="m-hero" aria-labelledby="landing-title">
          <div className="m-orbit" aria-hidden="true">
            <span className="m-orbit-inner" />
            <span className="m-orbit-node m-orbit-record"><i /></span>
            <span className="m-orbit-node m-orbit-replay"><i /></span>
          </div>
          <div className="m-container m-hero-content">
            <p className="m-kicker">Browser workflows for Windows</p>
            <h1 id="landing-title">Record once.<br /><span>Replay precisely.</span></h1>
            <p className="m-intro">Capture a workflow in one Chrome profile. Run it in another, in the same order, with each action verified.</p>
            <div className="m-actions">
              <a className="m-button m-primary" href="#download">Get FlowReplay</a>
              <a className="m-button m-secondary" href="#product">Try the preview</a>
            </div>
            <p className="m-compatibility">Windows 10 and 11 <span aria-hidden="true">·</span> Google Chrome required</p>
          </div>
        </section>

        <section className="m-container m-product" id="product" tabIndex={-1} aria-labelledby="preview-heading">
          <WorkflowPreview />
        </section>

        <section className="m-workflow" id="workflow" tabIndex={-1} aria-labelledby="workflow-title">
          <div className="m-container m-workflow-grid">
            <div>
              <p className="m-kicker">How it works</p>
              <h2 id="workflow-title">Two profiles.<br />One exact history.</h2>
              <p className="m-section-copy">Keep the source and target sessions separate. Choose when to start recording, what to save, and which entries to run.</p>
            </div>
            <WorkflowDetails />
          </div>
        </section>

        <section className="m-container m-privacy" id="privacy" tabIndex={-1} aria-labelledby="privacy-title">
          <p className="m-kicker">Verification and privacy</p>
          <h2 id="privacy-title">Built for work you need to trust.</h2>
          <div className="m-feature-grid">
            <article><h3>Verified action by action</h3><p>FlowReplay checks the resulting page state before continuing. A mismatch stops the affected entry. Run all continues with the remaining queue.</p></article>
            <article><h3>Separate Chrome sessions</h3><p>Recorder and Replay Target use distinct Chrome profiles. Each profile keeps its own logins and browsing data.</p></article>
            <article><h3>Recordings stay local</h3><p>Entries and replay results live on your device. Hosted accounts handle license activation separately.</p></article>
          </div>
        </section>

        <section className="m-container m-download" id="download" tabIndex={-1} aria-labelledby="download-title">
          <div className="m-download-heading">
            <h2 id="download-title">Choose how you run it.</h2>
            <p>Get the official Windows edition or build FlowReplay yourself from the MIT-licensed source.</p>
          </div>
          <div className="m-editions">
            <article className="m-edition m-edition-official">
              <h3>Official Windows edition</h3>
              <p>Ready-to-install Windows x64 build. Your license can be active on one computer at a time.</p>
              {checkoutConfigured ? <dl className="m-plans"><div><dt>Annual access</dt><dd>$20</dd></div><div><dt>Lifetime access</dt><dd>$30</dd></div></dl> : null}
              <div className="m-edition-actions">
                <a className="m-button m-primary" href={windowsReleaseUrl}>Download on GitHub</a>
                {checkoutConfigured ? <a className="m-button m-secondary" href="/dashboard">Choose a license</a> : null}
              </div>
            </article>
            <article className="m-edition">
              <h3>Build from source</h3>
              <p>Build and run FlowReplay locally using Node.js and Electron. The source build runs without a hosted license.</p>
              <a className="m-button m-secondary" href={repository}>View source on GitHub</a>
            </article>
          </div>
        </section>
      </main>

      <footer className="m-footer">
        <div className="m-container m-footer-inner">
          <Link className="m-brand" href="/" aria-label="FlowReplay home">
            <Image src="/brand-icon.png" alt="" width={31} height={31} /> FlowReplay
          </Link>
          <nav aria-label="Footer navigation">
            <a href="#workflow">Workflow</a><Link href="/privacy">Privacy policy</Link><a href="/dashboard">Account</a>
            <a href={repository}>Source</a><a href="/LICENSE.txt">MIT License</a>
          </nav>
          <p>{siteCredit}</p>
        </div>
      </footer>
    </div>
  );
}
