"use client";

import Image from "next/image";
import Link from "next/link";
import { LoaderCircle, LogIn } from "lucide-react";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { SiteFooter } from "@/components/site-footer";
import { ThemeToggle } from "@/components/theme-toggle";

export function SignInPanel({ googleConfigured }: { googleConfigured: boolean }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function signIn() {
    setLoading(true);
    setError("");
    const result = await authClient.signIn.social({
      provider: "google",
      callbackURL: "/dashboard",
    });
    if (result?.error) {
      setError(result.error.message || "Google sign-in could not be started.");
      setLoading(false);
    }
  }

  return (
    <main className="sign-in-page">
      <section className="sign-in-panel">
        <ThemeToggle className="sign-in-theme-toggle" />
        <Link className="sign-in-brand" href="/" aria-label="FlowReplay home">
          <Image src="/brand-icon.png" alt="FlowReplay" width={46} height={46} priority />
          <span>
            <strong>FlowReplay</strong>
            <small>Hosted access console</small>
          </span>
        </Link>
        <div className="sign-in-copy">
          <h1>Sign in to FlowReplay.</h1>
          <p>Manage your license, active computer, purchases, and access codes.</p>
        </div>
        <button
          className="google-button"
          type="button"
          onClick={signIn}
          disabled={!googleConfigured || loading}
        >
          {loading ? <LoaderCircle className="spin" size={19} /> : <LogIn size={19} />}
          Continue with Google
        </button>
        {!googleConfigured ? (
          <p className="inline-alert">Google OAuth is awaiting production configuration.</p>
        ) : null}
        {error ? <p className="inline-alert error">{error}</p> : null}
        <footer className="sign-in-feature-footer">
          <span>One active computer per license</span>
          <span>One source and one replay target</span>
        </footer>
      </section>
      <aside className="sign-in-aside" aria-label="FlowReplay product preview">
        <div className="preview-window">
          <div className="preview-titlebar">
            <span />
            <span />
            <span />
            <strong>FlowReplay</strong>
          </div>
          <div className="preview-body">
            <nav>
              <span className="selected">Workflow</span>
              <span>Profiles</span>
              <span>Activity</span>
            </nav>
            <div className="preview-workspace">
              <header>
                <span>
                  <small>Example recording</small>
                  <strong>Request form replay</strong>
                </span>
                <i>Verified</i>
              </header>
              {["Open request form", "Enter request title", "Choose department"].map((name, index) => (
                <div className="preview-row" key={name}>
                  <b />
                  <span>
                    <strong>{name}</strong>
                    <small>{["Start page", "Project access review", "Operations"][index]}</small>
                  </span>
                  <em>Matched</em>
                </div>
              ))}
            </div>
          </div>
        </div>
      </aside>
      <SiteFooter className="sign-in-site-footer" />
    </main>
  );
}
