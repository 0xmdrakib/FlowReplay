"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useState, type KeyboardEvent } from "react";

export function MarketingHeader({ showPricing }: { showPricing: boolean }) {
  const [open, setOpen] = useState(false);
  const downloadLabel = showPricing ? "Pricing" : "Download";

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 801px)");
    function closeOnDesktop(event: MediaQueryListEvent) {
      if (event.matches) setOpen(false);
    }
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  function closeAndFocus(hash: string) {
    setOpen(false);
    document.getElementById(hash)?.focus({ preventScroll: true });
  }

  return (
    <header className="m-header" onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        setOpen(false);
        document.getElementById("site-menu-button")?.focus();
      }
    }}>
      <div className="m-container m-header-inner">
        <Link className="m-brand" href="/" aria-label="FlowReplay home">
          <Image src="/brand-icon.png" alt="" width={34} height={34} priority /> FlowReplay
        </Link>
        <nav className="m-desktop-nav" aria-label="Primary navigation">
          <a href="#product">Product</a><a href="#workflow">Workflow</a><a href="#privacy">Privacy</a><a href="#download">{downloadLabel}</a>
        </nav>
        <div className="m-header-actions">
          <a className="m-button m-small m-secondary" href="/dashboard">Account</a>
          <button id="site-menu-button" className="m-menu-toggle" type="button" aria-label={open ? "Close navigation" : "Open navigation"} aria-expanded={open} aria-controls="site-menu" onClick={() => setOpen(!open)}>
            <span />
          </button>
        </div>
      </div>
      <nav className="m-container m-mobile-nav" id="site-menu" aria-label="Mobile navigation" hidden={!open}>
        {["Product", "Workflow", "Privacy", downloadLabel].map((label) => {
          const id = label === downloadLabel ? "download" : label.toLowerCase();
          return <a key={id} href={`#${id}`} onClick={() => closeAndFocus(id)}>{label}</a>;
        })}
        <a href="/dashboard">Account</a>
      </nav>
    </header>
  );
}

const actions = [
  { type: "Navigate", name: "Open request form", detail: "/requests/new" },
  { type: "Type", name: "Enter request title", detail: "Project access review" },
  { type: "Select", name: "Choose department", detail: "Operations" },
];

export function WorkflowPreview() {
  const [progress, setProgress] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      const next = progress + 1;
      setProgress(next);
      if (next === actions.length) setPlaying(false);
    }, window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 520);
    return () => window.clearTimeout(timer);
  }, [playing, progress]);

  function play() {
    setProgress(0);
    setPlaying(true);
  }

  return (
    <div className="m-preview">
      <header className="m-preview-header">
        <div>
          <p>Interactive example</p>
          <h2 id="preview-heading">Follow a replay</h2>
        </div>
        <button type="button" className="m-button m-primary m-small" onClick={play} disabled={playing}>{playing ? "Replaying…" : progress ? "Play again" : "Play preview"}</button>
      </header>
      <div className="m-preview-grid">
        <div className="m-profile m-source">
          <span className="m-profile-mark" aria-hidden="true"><i /></span>
          <p>Source Chrome profile</p>
          <h3>Recorder</h3>
          <span className="m-preview-state">Workflow captured</span>
        </div>
        <ol className="m-sequence" aria-label="Recorded action sequence">
          {actions.map((action, index) => (
            <li key={action.type} data-complete={index < progress}>
              <span className="m-step-number" aria-hidden="true">{index < progress ? "✓" : index + 1}</span>
              <span><strong>{action.name}</strong><small>{action.detail}</small></span>
              <span className="m-step-type">{index < progress ? "Verified" : action.type}</span>
            </li>
          ))}
        </ol>
        <div className="m-profile m-target">
          <span className="m-profile-mark" aria-hidden="true"><i /></span>
          <p>Destination Chrome profile</p>
          <h3>Replay target</h3>
          <span className="m-preview-state" aria-live="polite">{playing ? `${progress} of ${actions.length} verified` : progress === actions.length ? "Replay verified" : "Ready to replay"}</span>
        </div>
      </div>
    </div>
  );
}

const steps = [
  { id: "capture", label: "Capture", title: "Record in your source profile", description: "Open the starting page, begin recording, then save the entry. FlowReplay keeps the actions in order.", details: [["Start page", "Request form"], ["Activity", "Clicks, typing, and selections"], ["Destination", "Saved entries"]] },
  { id: "review", label: "Review", title: "Check the saved values", description: "Open an entry to inspect the fields and edit a value before running the workflow again.", details: [["Request title", "Project access review"], ["Department", "Operations"], ["Starting page", "portal.example.test/requests/new"]] },
  { id: "replay", label: "Replay", title: "Run in your target profile", description: "Run one entry or the queue. FlowReplay opens the saved start page and checks the results as it goes.", details: [["Start page", "Loaded"], ["Request title", "Verified"], ["Department", "Verified"]] },
];

export function WorkflowDetails() {
  const [selected, setSelected] = useState(0);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const last = steps.length - 1;
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = index === last ? 0 : index + 1; break;
      case "ArrowLeft": next = index === 0 ? last : index - 1; break;
      case "Home": next = 0; break;
      case "End": next = last; break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
    document.getElementById(`step-${steps[next].id}`)?.focus();
  }

  return (
    <div className="m-details">
      <div className="m-tabs" role="tablist" aria-label="Explore the workflow">
        {steps.map((step, index) => (
          <button type="button" key={step.id} id={`step-${step.id}`} role="tab" aria-selected={selected === index} aria-controls={`panel-${step.id}`} tabIndex={selected === index ? 0 : -1} onClick={() => setSelected(index)} onKeyDown={(event) => navigate(event, index)}>{step.label}</button>
        ))}
      </div>
      {steps.map((step, index) => (
        <section key={step.id} role="tabpanel" id={`panel-${step.id}`} aria-labelledby={`step-${step.id}`} tabIndex={0} hidden={selected !== index}>
          <h3>{step.title}</h3>
          <p>{step.description}</p>
          <dl>{step.details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        </section>
      ))}
    </div>
  );
}
